// SPDX-License-Identifier: Apache-2.0
// kwvdec's guest side for Android: a Codec2 video decoder whose decoding is the page's WebCodecs
// (docs/vdec.md). Its interface follows AOSP's C2SoftHevcDec (frameworks/av, Apache-2.0); process()
// sends each access unit to the host over vsock and, for every decoded picture the host reports:
//   - with a Surface (the output pool is a BufferQueue): takes an RGBA buffer of the app's surface and
//     asks the host to draw the picture into its virtio-gpu resource. No CPU copy, no lock: the guest
//     only queues the buffer.
//   - without (a ByteBuffer decode): reads the picture back as NV12 and writes it into a YV12 block.
//
// Installed over libcodec2_soft_mpeg2dec.so (as c2.kw.hevc.decoder) and libcodec2_soft_h263dec.so (as
// c2.kw.avc.decoder): the software store loads a fixed list of library names (C2Store.cpp), so the
// library reads the name it was loaded under (dladdr). Not c2.android.*: Waydroid's frameworks patch
// forces SoftwareRenderer, three CPU locks a frame, for that prefix.
//#define LOG_NDEBUG 0
#define LOG_TAG "C2KwDec"
#include <log/log.h>

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/socket.h>
#include <unistd.h>
#include <sys/system_properties.h>
#include <linux/vm_sockets.h>
#include <drm/drm.h>
#include <drm/virtgpu_drm.h>

#include <atomic>
#include <condition_variable>
#include <deque>
#include <map>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <vector>

#include <C2AllocatorGralloc.h>
#include <C2PlatformSupport.h>
#include <SimpleC2Component.h>
#include <SimpleC2Interface.h>
#include <system/graphics.h>
#include <hardware/gralloc.h>

namespace android {

namespace {

constexpr uint32_t kVdecPort = 1026;
constexpr uint32_t kHostCid = 2;
constexpr size_t kMinInputBufferSize = 2 * 1024 * 1024;
/** Inputs the framework may have in flight without their output (C2PortActualDelayTuning). */
constexpr uint32_t kOutputDelay = 8;

struct Codec {
	const char *name;
	const char *mime;
	const char *wire; // docs/vdec.md `open`'s codec
	bool hevc;
};
const Codec kHevc = {"c2.kw.hevc.decoder", "video/hevc", "hevc", true};
const Codec kAvc = {"c2.kw.avc.decoder", "video/avc", "avc", false};

/** Which codec this copy of the library is: the file name it was loaded under. */
const Codec &thisCodec() {
	Dl_info info = {};
	if (dladdr(reinterpret_cast<void *>(&thisCodec), &info) && info.dli_fname && strstr(info.dli_fname, "h263")) return kAvc;
	return kHevc;
}

// --- minimal JSON, for the flat messages of docs/vdec.md ---------------------

std::string jsonValue(const std::string &j, const char *key, size_t from = 0, size_t to = std::string::npos) {
	std::string k = std::string("\"") + key + "\":";
	size_t at = j.find(k, from);
	if (at == std::string::npos || at >= to) return "";
	at += k.size();
	while (at < j.size() && j[at] == ' ') at++;
	if (at < j.size() && j[at] == '"') {
		size_t e = j.find('"', at + 1);
		return e == std::string::npos ? "" : j.substr(at + 1, e - at - 1);
	}
	size_t e = at;
	while (e < j.size() && j[e] != ',' && j[e] != '}' && j[e] != ']') e++;
	return j.substr(at, e - at);
}
int64_t jsonInt(const std::string &j, const char *key, int64_t def = -1) {
	std::string v = jsonValue(j, key);
	return v.empty() ? def : strtoll(v.c_str(), nullptr, 10);
}
bool jsonHas(const std::string &j, const char *key) { return j.find(std::string("\"") + key + "\":") != std::string::npos; }

// --- the link to the host ---------------------------------------------------

struct Msg {
	std::string json;
	std::vector<uint8_t> bin;
};

/** One vsock stream to the host's VdecHost: requests with replies, and notices. */
class Link {
public:
	~Link() { close(); }

	bool open() {
		mFd = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
		if (mFd < 0) { ALOGE("vsock socket: %s", strerror(errno)); return false; }
		sockaddr_vm a = {};
		a.svm_family = AF_VSOCK;
		a.svm_cid = kHostCid;
		a.svm_port = kVdecPort;
		if (connect(mFd, reinterpret_cast<sockaddr *>(&a), sizeof(a)) < 0) {
			ALOGE("vsock connect %u:%u: %s", kHostCid, kVdecPort, strerror(errno));
			::close(mFd);
			mFd = -1;
			return false;
		}
		mReader = std::thread([this] { readLoop(); });
		return true;
	}

	void close() {
		if (mFd >= 0) shutdown(mFd, SHUT_RDWR);
		if (mReader.joinable()) mReader.join();
		if (mFd >= 0) ::close(mFd);
		mFd = -1;
	}

	bool alive() {
		std::lock_guard<std::mutex> l(mMu);
		return mFd >= 0 && !mDead;
	}

	/** Send a message (no reply expected). */
	bool send(const std::string &json, const uint8_t *bin = nullptr, size_t n = 0, const uint8_t *bin2 = nullptr, size_t n2 = 0) {
		uint32_t jl = json.size(), pad = (4 - (jl & 3)) & 3;
		uint32_t total = jl + pad + n + n2; // after the 8-byte header, as kwva's
		std::vector<uint8_t> h(8 + jl + pad, 0);
		memcpy(h.data(), &total, 4);
		memcpy(h.data() + 4, &jl, 4);
		memcpy(h.data() + 8, json.data(), jl);
		std::lock_guard<std::mutex> l(mWriteMu);
		return writeAll(h.data(), h.size()) && writeAll(bin, n) && writeAll(bin2, n2);
	}

	/** Send a request and wait for its reply (false: no reply within ms, or the link is gone). */
	bool request(const std::string &fields, Msg *reply, int ms = 5000, const uint8_t *bin = nullptr, size_t n = 0) {
		uint32_t r;
		{
			std::lock_guard<std::mutex> l(mMu);
			r = ++mNext;
		}
		std::string json = "{\"r\":" + std::to_string(r) + (fields.empty() ? "" : "," + fields) + "}";
		if (!send(json, bin, n)) return false;
		std::unique_lock<std::mutex> l(mMu);
		bool got = mCv.wait_for(l, std::chrono::milliseconds(ms), [&] { return mReplies.count(r) || mDead; });
		if (!got || !mReplies.count(r)) return false;
		*reply = std::move(mReplies[r]);
		mReplies.erase(r);
		return true;
	}

	/** The next notice, waiting up to ms (0: only what is there). */
	bool notice(Msg *out, int ms) {
		std::unique_lock<std::mutex> l(mMu);
		if (ms > 0) mCv.wait_for(l, std::chrono::milliseconds(ms), [&] { return !mNotices.empty() || mDead; });
		if (mNotices.empty()) return false;
		*out = std::move(mNotices.front());
		mNotices.pop_front();
		return true;
	}

private:
	bool writeAll(const uint8_t *p, size_t n) {
		while (n) {
			ssize_t w = ::write(mFd, p, n);
			if (w < 0 && errno == EINTR) continue;
			if (w <= 0) return false;
			p += w;
			n -= w;
		}
		return true;
	}
	bool readAll(uint8_t *p, size_t n) {
		while (n) {
			ssize_t r = ::read(mFd, p, n);
			if (r < 0 && errno == EINTR) continue;
			if (r <= 0) return false;
			p += r;
			n -= r;
		}
		return true;
	}
	void readLoop() {
		for (;;) {
			uint32_t h[2];
			if (!readAll(reinterpret_cast<uint8_t *>(h), 8)) break;
			uint32_t total = h[0], jl = h[1], pad = (4 - (jl & 3)) & 3;
			if (total < jl + pad || total > (64u << 20)) break;
			std::vector<uint8_t> body(total);
			if (!readAll(body.data(), body.size())) break;
			Msg m;
			m.json.assign(reinterpret_cast<char *>(body.data()), jl);
			m.bin.assign(body.begin() + jl + pad, body.end());
			std::lock_guard<std::mutex> l(mMu);
			int64_t r = jsonInt(m.json, "r");
			if (r > 0) mReplies[uint32_t(r)] = std::move(m);
			else mNotices.push_back(std::move(m));
			mCv.notify_all();
		}
		std::lock_guard<std::mutex> l(mMu);
		mDead = true;
		mCv.notify_all();
	}

	int mFd = -1;
	std::thread mReader;
	std::mutex mWriteMu, mMu;
	std::condition_variable mCv;
	uint32_t mNext = 0;
	bool mDead = false;
	std::map<uint32_t, Msg> mReplies;
	std::deque<Msg> mNotices;
};

// --- gralloc buffer -> virtio-gpu resource ------------------------------------

/**
 * A gralloc buffer's virtio-gpu resource (minigbm over virgl: fds[0] is the buffer's dmabuf), imported into
 * this process's own render node. With `level` (the host's VDEC_DRAW_LEVEL, from its hello) it also asks the
 * host to draw frame `fid` into it: a TRANSFER_TO_HOST_3D in the GPU command stream that the host takes for
 * that (docs/vdec.md "Drawing in the command stream"), queued before anything that samples the buffer, so
 * nothing waits for it. Returns the resource id (0: none), and whether the draw was queued.
 */
uint32_t resourceOf(const C2Handle *c2h, uint32_t level = 0, uint32_t fid = 0, uint32_t w = 0, uint32_t h = 0, bool *drawn = nullptr) {
	static int drm = -1;
	static std::mutex mu;
	if (drawn) *drawn = false;
	native_handle_t *nh = UnwrapNativeCodec2GrallocHandle(c2h);
	if (!nh) return 0;
	uint32_t res = 0;
	if (nh->numFds > 0) {
		std::lock_guard<std::mutex> l(mu);
		if (drm < 0) drm = ::open("/dev/dri/renderD128", O_RDWR | O_CLOEXEC);
		if (drm >= 0) {
			drm_prime_handle p = {};
			p.fd = nh->data[0];
			if (ioctl(drm, DRM_IOCTL_PRIME_FD_TO_HANDLE, &p) == 0) {
				drm_virtgpu_resource_info ri = {};
				ri.bo_handle = p.handle;
				if (ioctl(drm, DRM_IOCTL_VIRTGPU_RESOURCE_INFO, &ri) == 0) res = ri.res_handle;
				else ALOGE("VIRTGPU_RESOURCE_INFO: %s", strerror(errno));
				if (res && level && drawn) {
					drm_virtgpu_3d_transfer_to_host t = {};
					t.bo_handle = p.handle;
					t.box.w = w;
					t.box.h = h;
					t.box.d = 1;
					t.level = level;
					t.offset = fid;
					if (ioctl(drm, DRM_IOCTL_VIRTGPU_TRANSFER_TO_HOST, &t) == 0) *drawn = true;
					else ALOGE("VIRTGPU_TRANSFER_TO_HOST (draw): %s", strerror(errno));
				}
				drm_gem_close c = {};
				c.handle = p.handle;
				ioctl(drm, DRM_IOCTL_GEM_CLOSE, &c);
			} else {
				ALOGE("PRIME_FD_TO_HANDLE: %s", strerror(errno));
			}
		}
	}
	native_handle_delete(nh);
	return res;
}

} // namespace

// --- input bytes --------------------------------------------------------------

/**
 * An input buffer's bytes, read from its pages, not through gralloc's lock. Without ION or dma-buf heaps the
 * input buffers are gralloc BLOB buffers, virtio-gpu resources whose guest pages both processes map: the
 * app's process writes the access unit into them, and its upload to the host may still be queued in its
 * Mesa (a transfer in its command stream, sent at its next flush). gralloc's lock for reading here asks the
 * host for the resource first, and that copy, older than the app's write, overwrites the pages: a third of
 * the access units came out partly stale. The pages themselves have the app's bytes: mmap the dmabuf.
 * Falls back to the lock (C2ReadView) where the handle has no dmabuf.
 */
/** Mappings of the input buffers' dmabufs, by the dmabuf's inode: the buffers come round again (a pool). */
class InputMaps {
public:
	~InputMaps() { clear(); }
	void clear() {
		for (auto &e : mMaps) munmap(e.second.first, e.second.second);
		mMaps.clear();
	}
	/** The whole dmabuf mapped for reading (kept), or null. */
	const uint8_t *map(int fd, size_t need) {
		struct stat st;
		if (fstat(fd, &st) != 0) return nullptr;
		auto it = mMaps.find(st.st_ino);
		if (it != mMaps.end() && it->second.second >= need) return static_cast<const uint8_t *>(it->second.first);
		off_t len = lseek(fd, 0, SEEK_END);
		if (len <= 0 || size_t(len) < need) return nullptr;
		void *m = mmap(nullptr, size_t(len), PROT_READ, MAP_SHARED, fd, 0);
		if (m == MAP_FAILED) return nullptr;
		if (it != mMaps.end()) munmap(it->second.first, it->second.second);
		// buffers of a pool that is gone stay mapped until then: not many, and only address space
		if (mMaps.size() >= 64) clear();
		mMaps[st.st_ino] = {m, size_t(len)};
		return static_cast<const uint8_t *>(m);
	}

private:
	std::map<ino_t, std::pair<void *, size_t>> mMaps;
};

struct InputView {
	const uint8_t *data = nullptr;
	size_t size = 0;
	InputView(const C2ConstLinearBlock &block, InputMaps &maps) {
		size = block.size();
		native_handle_t *nh = UnwrapNativeCodec2GrallocHandle(block.handle());
		if (nh && nh->numFds > 0) {
			const uint8_t *m = maps.map(nh->data[0], block.offset() + size);
			if (m) data = m + block.offset();
		}
		if (nh) native_handle_delete(nh);
		if (!data) {
			mView.reset(new C2ReadView(block.map().get()));
			if (!mView->error()) {
				data = mView->data();
				size = mView->capacity();
			}
		}
	}
	InputView(const InputView &) = delete;
	InputView &operator=(const InputView &) = delete;

private:
	std::unique_ptr<C2ReadView> mView;
};

// --- the component ------------------------------------------------------------

class C2KwDec : public SimpleC2Component {
public:
	class IntfImpl : public SimpleInterface<void>::BaseParams {
	public:
		IntfImpl(const std::shared_ptr<C2ReflectorHelper> &helper, const Codec &c)
			: SimpleInterface<void>::BaseParams(helper, c.name, C2Component::KIND_DECODER, C2Component::DOMAIN_VIDEO, c.mime) {
			noPrivateBuffers();
			noInputReferences();
			noOutputReferences();
			noInputLatency();
			noTimeStretch();

			addParameter(DefineParam(mActualOutputDelay, C2_PARAMKEY_OUTPUT_DELAY)
					.withConstValue(new C2PortActualDelayTuning::output(kOutputDelay))
					.build());
			addParameter(DefineParam(mAttrib, C2_PARAMKEY_COMPONENT_ATTRIBUTES)
					.withConstValue(new C2ComponentAttributesSetting(C2Component::ATTRIB_IS_TEMPORAL))
					.build());
			addParameter(DefineParam(mSize, C2_PARAMKEY_PICTURE_SIZE)
					.withDefault(new C2StreamPictureSizeInfo::output(0u, 320, 240))
					.withFields({C2F(mSize, width).inRange(2, 4096, 2), C2F(mSize, height).inRange(2, 4096, 2)})
					.withSetter(SizeSetter)
					.build());
			if (c.hevc) {
				addParameter(DefineParam(mProfileLevel, C2_PARAMKEY_PROFILE_LEVEL)
						.withDefault(new C2StreamProfileLevelInfo::input(0u, C2Config::PROFILE_HEVC_MAIN, C2Config::LEVEL_HEVC_MAIN_5_1))
						.withFields({C2F(mProfileLevel, profile).oneOf({C2Config::PROFILE_HEVC_MAIN, C2Config::PROFILE_HEVC_MAIN_STILL}),
								C2F(mProfileLevel, level).oneOf({C2Config::LEVEL_HEVC_MAIN_1, C2Config::LEVEL_HEVC_MAIN_2, C2Config::LEVEL_HEVC_MAIN_2_1,
										C2Config::LEVEL_HEVC_MAIN_3, C2Config::LEVEL_HEVC_MAIN_3_1, C2Config::LEVEL_HEVC_MAIN_4, C2Config::LEVEL_HEVC_MAIN_4_1,
										C2Config::LEVEL_HEVC_MAIN_5, C2Config::LEVEL_HEVC_MAIN_5_1, C2Config::LEVEL_HEVC_MAIN_5_2, C2Config::LEVEL_HEVC_HIGH_4,
										C2Config::LEVEL_HEVC_HIGH_4_1, C2Config::LEVEL_HEVC_HIGH_5, C2Config::LEVEL_HEVC_HIGH_5_1, C2Config::LEVEL_HEVC_HIGH_5_2})})
						.withSetter(ProfileLevelSetter)
						.build());
			} else {
				addParameter(DefineParam(mProfileLevel, C2_PARAMKEY_PROFILE_LEVEL)
						.withDefault(new C2StreamProfileLevelInfo::input(0u, C2Config::PROFILE_AVC_CONSTRAINED_BASELINE, C2Config::LEVEL_AVC_5_2))
						.withFields({C2F(mProfileLevel, profile).oneOf({C2Config::PROFILE_AVC_CONSTRAINED_BASELINE, C2Config::PROFILE_AVC_BASELINE,
										C2Config::PROFILE_AVC_MAIN, C2Config::PROFILE_AVC_CONSTRAINED_HIGH, C2Config::PROFILE_AVC_PROGRESSIVE_HIGH,
										C2Config::PROFILE_AVC_HIGH}),
								C2F(mProfileLevel, level).oneOf({C2Config::LEVEL_AVC_1, C2Config::LEVEL_AVC_1B, C2Config::LEVEL_AVC_1_1,
										C2Config::LEVEL_AVC_1_2, C2Config::LEVEL_AVC_1_3, C2Config::LEVEL_AVC_2, C2Config::LEVEL_AVC_2_1,
										C2Config::LEVEL_AVC_2_2, C2Config::LEVEL_AVC_3, C2Config::LEVEL_AVC_3_1, C2Config::LEVEL_AVC_3_2,
										C2Config::LEVEL_AVC_4, C2Config::LEVEL_AVC_4_1, C2Config::LEVEL_AVC_4_2, C2Config::LEVEL_AVC_5,
										C2Config::LEVEL_AVC_5_1, C2Config::LEVEL_AVC_5_2})})
						.withSetter(ProfileLevelSetter)
						.build());
			}
			addParameter(DefineParam(mMaxSize, C2_PARAMKEY_MAX_PICTURE_SIZE)
					.withDefault(new C2StreamMaxPictureSizeTuning::output(0u, 320, 240))
					.withFields({C2F(mSize, width).inRange(2, 4096, 2), C2F(mSize, height).inRange(2, 4096, 2)})
					.withSetter(MaxPictureSizeSetter, mSize)
					.build());
			addParameter(DefineParam(mMaxInputSize, C2_PARAMKEY_INPUT_MAX_BUFFER_SIZE)
					.withDefault(new C2StreamMaxBufferSizeInfo::input(0u, kMinInputBufferSize))
					.withFields({C2F(mMaxInputSize, value).any()})
					.calculatedAs(MaxInputSizeSetter, mMaxSize)
					.build());
			std::shared_ptr<C2StreamColorInfo::output> colorInfo = C2StreamColorInfo::output::AllocShared(
					{C2ChromaOffsetStruct::ITU_YUV_420_0()}, 0u, 8u, C2Color::YUV_420);
			helper->addStructDescriptors<C2ChromaOffsetStruct>();
			addParameter(DefineParam(mColorInfo, C2_PARAMKEY_CODED_COLOR_INFO).withConstValue(colorInfo).build());
			addParameter(DefineParam(mDefaultColorAspects, C2_PARAMKEY_DEFAULT_COLOR_ASPECTS)
					.withDefault(new C2StreamColorAspectsTuning::output(0u, C2Color::RANGE_UNSPECIFIED, C2Color::PRIMARIES_UNSPECIFIED,
							C2Color::TRANSFER_UNSPECIFIED, C2Color::MATRIX_UNSPECIFIED))
					.withFields({C2F(mDefaultColorAspects, range).inRange(C2Color::RANGE_UNSPECIFIED, C2Color::RANGE_OTHER),
							C2F(mDefaultColorAspects, primaries).inRange(C2Color::PRIMARIES_UNSPECIFIED, C2Color::PRIMARIES_OTHER),
							C2F(mDefaultColorAspects, transfer).inRange(C2Color::TRANSFER_UNSPECIFIED, C2Color::TRANSFER_OTHER),
							C2F(mDefaultColorAspects, matrix).inRange(C2Color::MATRIX_UNSPECIFIED, C2Color::MATRIX_OTHER)})
					.withSetter(DefaultColorAspectsSetter)
					.build());
			addParameter(DefineParam(mPixelFormat, C2_PARAMKEY_PIXEL_FORMAT)
					.withConstValue(new C2StreamPixelFormatInfo::output(0u, HAL_PIXEL_FORMAT_YCBCR_420_888))
					.build());
		}

		static C2R SizeSetter(bool, const C2P<C2StreamPictureSizeInfo::output> &oldMe, C2P<C2StreamPictureSizeInfo::output> &me) {
			C2R res = C2R::Ok();
			if (!me.F(me.v.width).supportsAtAll(me.v.width)) {
				res = res.plus(C2SettingResultBuilder::BadValue(me.F(me.v.width)));
				me.set().width = oldMe.v.width;
			}
			if (!me.F(me.v.height).supportsAtAll(me.v.height)) {
				res = res.plus(C2SettingResultBuilder::BadValue(me.F(me.v.height)));
				me.set().height = oldMe.v.height;
			}
			return res;
		}
		static C2R MaxPictureSizeSetter(bool, C2P<C2StreamMaxPictureSizeTuning::output> &me, const C2P<C2StreamPictureSizeInfo::output> &size) {
			me.set().width = c2_min(c2_max(me.v.width, size.v.width), 4096u);
			me.set().height = c2_min(c2_max(me.v.height, size.v.height), 4096u);
			return C2R::Ok();
		}
		static C2R MaxInputSizeSetter(bool, C2P<C2StreamMaxBufferSizeInfo::input> &me, const C2P<C2StreamMaxPictureSizeTuning::output> &maxSize) {
			me.set().value = c2_max((((maxSize.v.width + 63) / 64) * ((maxSize.v.height + 63) / 64) * 3072), uint32_t(kMinInputBufferSize));
			return C2R::Ok();
		}
		static C2R ProfileLevelSetter(bool, C2P<C2StreamProfileLevelInfo::input> &) { return C2R::Ok(); }
		static C2R DefaultColorAspectsSetter(bool, C2P<C2StreamColorAspectsTuning::output> &me) {
			if (me.v.range > C2Color::RANGE_OTHER) me.set().range = C2Color::RANGE_OTHER;
			if (me.v.primaries > C2Color::PRIMARIES_OTHER) me.set().primaries = C2Color::PRIMARIES_OTHER;
			if (me.v.transfer > C2Color::TRANSFER_OTHER) me.set().transfer = C2Color::TRANSFER_OTHER;
			if (me.v.matrix > C2Color::MATRIX_OTHER) me.set().matrix = C2Color::MATRIX_OTHER;
			return C2R::Ok();
		}

	private:
		std::shared_ptr<C2StreamProfileLevelInfo::input> mProfileLevel;
		std::shared_ptr<C2StreamPictureSizeInfo::output> mSize;
		std::shared_ptr<C2StreamMaxPictureSizeTuning::output> mMaxSize;
		std::shared_ptr<C2StreamMaxBufferSizeInfo::input> mMaxInputSize;
		std::shared_ptr<C2StreamColorInfo::output> mColorInfo;
		std::shared_ptr<C2StreamColorAspectsTuning::output> mDefaultColorAspects;
		std::shared_ptr<C2StreamPixelFormatInfo::output> mPixelFormat;
	};

	C2KwDec(const char *name, c2_node_id_t id, const std::shared_ptr<IntfImpl> &intf, const Codec &codec)
		: SimpleC2Component(std::make_shared<SimpleInterface<IntfImpl>>(name, id, intf)), mIntf(intf), mCodec(codec) {}
	~C2KwDec() override { onRelease(); }

	/**
	 * The client's flush: SimpleC2Component returns the works at once, but calls onFlush_sm() only with
	 * the next input. The frames of the works it returned must not be waited for meanwhile.
	 */
	c2_status_t flush_sm(flush_mode_t mode, std::list<std::unique_ptr<C2Work>> *const flushedWork) override {
		forget();
		return SimpleC2Component::flush_sm(mode, flushedWork);
	}

protected:
	c2_status_t onInit() override {
		mLink.reset(new Link());
		if (!mLink->open()) return C2_CORRUPTED;
		Msg m;
		if (!mLink->request("\"op\":\"hello\",\"version\":1", &m) || jsonHas(m.json, "err")) {
			ALOGE("hello: %s", m.json.c_str());
			return C2_CORRUPTED;
		}
		mGpuDraw = uint32_t(jsonInt(m.json, "gpuDraw", 0));
		if (!mLink->request(std::string("\"op\":\"open\",\"codec\":\"") + mCodec.wire + "\"", &m) || jsonHas(m.json, "err")) {
			ALOGE("open %s: %s", mCodec.wire, m.json.c_str());
			return C2_CORRUPTED;
		}
		ALOGI("%s: decoding on the host (%s)", mCodec.name, mGpuDraw ? "drawn in the GPU command stream" : "drawn on request");
		mStop = false;
		mOutput = std::thread([this] { outputLoop(); });
		return C2_OK;
	}
	c2_status_t onStop() override { return hostFlush() ? C2_OK : C2_CORRUPTED; }
	void onReset() override {
		hostFlush();
		mSignalledError = false;
		mSignalledEos = false;
	}
	void onRelease() override {
		mStop = true;
		if (mLink) mLink->close();
		if (mOutput.joinable()) mOutput.join();
		mLink.reset();
	}
	c2_status_t onFlush_sm() override {
		mSignalledEos = false;
		return hostFlush() ? C2_OK : C2_CORRUPTED;
	}

	/**
	 * Input only: each access unit goes to the host, and its work stays pending. Frames come back on the
	 * output thread (outputLoop), which completes the works with finish(): outputs do not wait for the next
	 * input, which Codec2 sends only once enough works are done.
	 */
	void process(const std::unique_ptr<C2Work> &work, const std::shared_ptr<C2BlockPool> &pool) override {
		work->result = C2_OK;
		work->workletsProcessed = 0u;
		work->worklets.front()->output.configUpdate.clear();
		work->worklets.front()->output.flags = work->input.flags;
		if (mSignalledError || mSignalledEos || !mLink || !mLink->alive()) {
			work->result = C2_BAD_VALUE;
			return;
		}
		const uint64_t index = work->input.ordinal.frameIndex.peeku();
		// While this runs the work is not pending yet: the output thread waits for it to return.
		struct InProcess {
			C2KwDec *d;
			InProcess(C2KwDec *dec, uint64_t i, const std::shared_ptr<C2BlockPool> &pool) : d(dec) {
				std::lock_guard<std::mutex> l(d->mMu);
				d->mPool = pool;
				d->mInProcess = i;
			}
			~InProcess() {
				std::lock_guard<std::mutex> l(d->mMu);
				d->mInProcess = UINT64_MAX;
				d->mCv.notify_all();
			}
		} inProcess(this, index, pool);
		const bool eos = work->input.flags & C2FrameData::FLAG_END_OF_STREAM;
		bool sent = false;
		if (!work->input.buffers.empty()) {
			const C2ConstLinearBlock block = work->input.buffers[0]->data().linearBlocks().front();
			InputView in(block, mInputMaps);
			if (!in.data) {
				work->result = C2_CORRUPTED;
				return;
			}
			const uint8_t *p = in.data;
			size_t n = in.size;
			if (work->input.flags & C2FrameData::FLAG_CODEC_CONFIG) {
				// Parameter sets out of band (an MP4's avcC/hvcC as Annex B; avc's SPS and PPS come as two
				// buffers): all of one run of them, sent before the next key frame.
				if (!mCsdOpen) mCsd.clear();
				mCsd.insert(mCsd.end(), p, p + n);
				mCsdOpen = true;
			} else if (n) {
				mCsdOpen = false;
				bool key = isKey(p, n);
				std::string j = "{\"op\":\"au\",\"ts\":" + std::to_string(index) + (key ? ",\"key\":true}" : "}");
				bool csd = key && !mCsd.empty() && !hasParamSets(p, n);
				{
					// pending before it is sent: its frame may come back before this returns
					std::lock_guard<std::mutex> l(mMu);
					mPending.insert(index);
					if (eos) mEosIndex = index;
				}
				if (!mLink->send(j, csd ? mCsd.data() : nullptr, csd ? mCsd.size() : 0, p, n)) {
					std::lock_guard<std::mutex> l(mMu);
					mPending.erase(index);
					fail(work, "the host is gone");
					return;
				}
				sent = true;
			}
		}
		if (!eos) {
			if (!sent) fillEmpty(work); // nothing to decode: done with no output
			return;
		}
		// End of stream: every frame out (this work's own, if it had data, comes back to here), then done.
		Msg m;
		if (!mLink->request("\"op\":\"drain\"", &m, 10000)) ALOGW("drain: no answer");
		std::shared_ptr<C2Buffer> own;
		std::vector<std::unique_ptr<C2Param>> updates;
		{
			std::unique_lock<std::mutex> l(mMu);
			mCv.wait_for(l, std::chrono::seconds(10), [&] { return mPending.empty(); });
			mPending.clear();
			mEosIndex = UINT64_MAX;
			own = std::move(mEosBuffer);
			updates = std::move(mEosUpdates);
		}
		fillEmpty(work);
		if (own) work->worklets.front()->output.buffers.push_back(own);
		for (auto &u : updates) work->worklets.front()->output.configUpdate.push_back(std::move(u));
		work->worklets.front()->output.flags = C2FrameData::FLAG_END_OF_STREAM;
		mSignalledEos = true;
	}

	c2_status_t drain(uint32_t drainMode, const std::shared_ptr<C2BlockPool> &pool) override {
		if (drainMode == NO_DRAIN) return C2_OK;
		if (drainMode == DRAIN_CHAIN) return C2_OMITTED;
		Msg m;
		if (!mLink || !mLink->request("\"op\":\"drain\"", &m, 10000)) return C2_CORRUPTED;
		std::unique_lock<std::mutex> l(mMu);
		mCv.wait_for(l, std::chrono::seconds(10), [&] { return mPending.empty(); });
		return C2_OK;
	}

private:
	/** The output thread: the host's notices as they come; each frame drawn into a block and its work done. */
	void outputLoop() {
		Msg m;
		while (!mStop) {
			if (!mLink->notice(&m, 200)) {
				if (!mLink->alive()) break;
				continue;
			}
			std::string ev = jsonValue(m.json, "ev");
			uint64_t ts = uint64_t(jsonInt(m.json, "ts", 0));
			if (ev == "error") {
				ALOGW("host decoder: %s", jsonValue(m.json, "msg").c_str());
				continue;
			}
			int64_t fid = jsonInt(m.json, "fid");
			std::shared_ptr<C2BlockPool> pool;
			uint64_t gen;
			{
				std::lock_guard<std::mutex> l(mMu);
				gen = mGen;
				pool = mPool;
				if (!mPending.count(ts)) { // flushed meanwhile
					if (ev == "frame") mLink->send("{\"op\":\"release\",\"fid\":" + std::to_string(fid) + "}");
					continue;
				}
			}
			std::shared_ptr<C2Buffer> buffer;
			std::vector<std::unique_ptr<C2Param>> updates;
			if (ev == "frame" && pool) {
				buffer = makeOutput(fid, uint32_t(jsonInt(m.json, "width", 0)), uint32_t(jsonInt(m.json, "height", 0)), pool, &updates);
			}
			{
				std::lock_guard<std::mutex> l(mMu);
				if (gen != mGen || !mPending.count(ts)) continue; // flushed while it was drawn
				if (ts == mEosIndex) {
					// the end of stream's own work is process()'s
					mEosBuffer = buffer;
					for (auto &u : updates) mEosUpdates.push_back(std::move(u));
					mPending.erase(ts);
					mCv.notify_all();
					continue;
				}
			}
			deliver(ts, gen, [&buffer, &updates](const std::unique_ptr<C2Work> &wk) {
				fillEmpty(wk);
				if (buffer) wk->worklets.front()->output.buffers.push_back(buffer);
				for (auto &u : updates) wk->worklets.front()->output.configUpdate.push_back(C2Param::Copy(*u));
				wk->result = C2_OK;
			});
			std::lock_guard<std::mutex> l(mMu);
			mPending.erase(ts);
			mCv.notify_all();
		}
	}

	/**
	 * finish() the work of `ts`. SimpleC2Component files a work as pending just after its process()
	 * returns, and a frame can come back before that: wait for process() to return, then try a few times
	 * (finish() fills only a work it finds). A work a flush took while it was in process() never becomes
	 * pending: given up after that.
	 */
	void deliver(uint64_t ts, uint64_t gen, const std::function<void(const std::unique_ptr<C2Work> &)> &fill) {
		{
			std::unique_lock<std::mutex> l(mMu);
			mCv.wait_for(l, std::chrono::seconds(2), [&] { return mInProcess != ts || gen != mGen; });
		}
		for (int i = 0; i < 50; i++) {
			bool done = false;
			finish(ts, [&](const std::unique_ptr<C2Work> &wk) { done = true; fill(wk); });
			if (done) return;
			{
				std::lock_guard<std::mutex> l(mMu);
				if (gen != mGen || !mPending.count(ts)) return;
			}
			usleep(1000);
		}
	}

	/** A decoded frame in a block: drawn by the host into a surface buffer, or read back into a YV12 one. */
	std::shared_ptr<C2Buffer> makeOutput(int64_t fid, uint32_t w, uint32_t h, const std::shared_ptr<C2BlockPool> &pool,
			std::vector<std::unique_ptr<C2Param>> *updates) {
		if (w != mWidth || h != mHeight) {
			mWidth = w;
			mHeight = h;
			C2StreamPictureSizeInfo::output size(0u, w, h);
			std::vector<std::unique_ptr<C2SettingResult>> failures;
			if (mIntf->config({&size}, C2_MAY_BLOCK, &failures) == C2_OK) updates->push_back(C2Param::Copy(size));
		}
		std::shared_ptr<C2GraphicBlock> block;
		c2_status_t err;
		Msg m;
		if (pool->getAllocatorId() == C2PlatformAllocatorStore::BUFFERQUEUE) {
			// The app's surface: an RGBA buffer the host draws the picture into, on the GPU.
			C2MemoryUsage usage = C2AndroidMemoryUsage::FromGrallocUsage(GRALLOC_USAGE_HW_TEXTURE | GRALLOC_USAGE_HW_COMPOSER);
			err = pool->fetchGraphicBlock(w, h, HAL_PIXEL_FORMAT_RGBA_8888, usage, &block);
			bool drawn = false;
			uint32_t res = err == C2_OK ? resourceOf(block->handle(), mGpuDraw, uint32_t(fid), w, h, &drawn) : 0;
			// no draw in the command stream (an older host, or the ioctl failed): ask over vsock and wait
			if (res && !drawn) {
				drawn = mLink->request("\"op\":\"draw\",\"fid\":" + std::to_string(fid) + ",\"res\":" + std::to_string(res) +
						",\"width\":" + std::to_string(w) + ",\"height\":" + std::to_string(h), &m) && !jsonHas(m.json, "err");
			}
			if (!drawn) {
				if (++mDrawFailures <= 5) ALOGE("draw into resource %u (fetch %d): %s", res, err, m.json.c_str());
				if (!res) mLink->send("{\"op\":\"release\",\"fid\":" + std::to_string(fid) + "}");
				return nullptr;
			}
		} else {
			// No surface: the pixels, into a YV12 block.
			C2MemoryUsage usage = {C2MemoryUsage::CPU_READ, C2MemoryUsage::CPU_WRITE};
			err = pool->fetchGraphicBlock((w + 127) & ~127u, h, HAL_PIXEL_FORMAT_YV12, usage, &block);
			if (err != C2_OK) {
				mLink->send("{\"op\":\"release\",\"fid\":" + std::to_string(fid) + "}");
				return nullptr;
			}
			if (!mLink->request("\"op\":\"read\",\"fid\":" + std::to_string(fid), &m) || jsonHas(m.json, "err")) return nullptr;
			C2GraphicView v = block->map().get();
			if (v.error()) return nullptr;
			copyNv12(m, v, w, h);
		}
		return createGraphicBuffer(block, C2Rect(w, h));
	}

	/** NV12 (docs/vdec.md `read`) into a planar 4:2:0 view, whatever its plane layout. */
	static void copyNv12(const Msg &m, C2GraphicView &v, uint32_t w, uint32_t h) {
		uint32_t pitch = uint32_t(jsonInt(m.json, "pitch", 0)), uvOff = uint32_t(jsonInt(m.json, "uvOffset", 0));
		uint32_t sw = uint32_t(jsonInt(m.json, "width", 0)), sh = uint32_t(jsonInt(m.json, "height", 0));
		w = std::min(w, sw);
		h = std::min(h, sh);
		const uint8_t *src = m.bin.data();
		if (m.bin.size() < size_t(uvOff) + size_t(pitch) * ((sh + 1) / 2)) return;
		const C2PlanarLayout &l = v.layout();
		uint8_t *const *dst = v.data();
		const C2PlaneInfo &Y = l.planes[C2PlanarLayout::PLANE_Y], &U = l.planes[C2PlanarLayout::PLANE_U], &V = l.planes[C2PlanarLayout::PLANE_V];
		for (uint32_t y = 0; y < h; y++) {
			uint8_t *d = dst[C2PlanarLayout::PLANE_Y] + int64_t(y) * Y.rowInc;
			if (Y.colInc == 1) memcpy(d, src + size_t(y) * pitch, w);
			else for (uint32_t x = 0; x < w; x++) d[x * Y.colInc] = src[size_t(y) * pitch + x];
		}
		for (uint32_t y = 0; y < (h + 1) / 2; y++) {
			const uint8_t *s = src + uvOff + size_t(y) * pitch;
			uint8_t *du = dst[C2PlanarLayout::PLANE_U] + int64_t(y) * U.rowInc, *dv = dst[C2PlanarLayout::PLANE_V] + int64_t(y) * V.rowInc;
			for (uint32_t x = 0; x < (w + 1) / 2; x++) {
				du[x * U.colInc] = s[2 * x];
				dv[x * V.colInc] = s[2 * x + 1];
			}
		}
	}

	/** The host's decoder reset; works pending here are SimpleC2Component's to return (flushed). */
	bool hostFlush() {
		forget();
		if (!mLink) return true;
		Msg m;
		return mLink->request("\"op\":\"flush\"", &m, 5000);
	}

	/** No frame of the inputs so far is waited for any more. */
	void forget() {
		std::lock_guard<std::mutex> l(mMu);
		mPending.clear();
		mGen++;
		mEosIndex = UINT64_MAX;
		mEosBuffer.reset();
		mEosUpdates.clear();
		mCv.notify_all();
	}

	void fail(const std::unique_ptr<C2Work> &work, const char *why) {
		ALOGE("%s", why);
		mSignalledError = true;
		work->workletsProcessed = 1u;
		work->result = C2_CORRUPTED;
	}
	static void fillEmpty(const std::unique_ptr<C2Work> &work) {
		work->worklets.front()->output.flags = (C2FrameData::flags_t)(work->input.flags & C2FrameData::FLAG_END_OF_STREAM);
		work->worklets.front()->output.buffers.clear();
		work->worklets.front()->output.ordinal = work->input.ordinal;
		work->workletsProcessed = 1u;
	}

	/** A key frame: avc IDR (5), hevc IRAP (16..23). */
	bool isKey(const uint8_t *p, size_t n) const {
		for (size_t i = 0; i + 3 < n; i++) {
			if (p[i] || p[i + 1] || p[i + 2] != 1) continue;
			uint8_t t = mCodec.hevc ? (p[i + 3] >> 1) & 0x3f : p[i + 3] & 0x1f;
			if (mCodec.hevc ? (t >= 16 && t <= 23) : t == 5) return true;
		}
		return false;
	}
	/** The access unit carries its SPS: avc 7, hevc 33. */
	bool hasParamSets(const uint8_t *p, size_t n) const {
		for (size_t i = 0; i + 3 < n; i++) {
			if (p[i] || p[i + 1] || p[i + 2] != 1) continue;
			uint8_t t = mCodec.hevc ? (p[i + 3] >> 1) & 0x3f : p[i + 3] & 0x1f;
			if (t == (mCodec.hevc ? 33 : 7)) return true;
		}
		return false;
	}

	// SimpleC2Component's size may differ a little from the header this was built against: room for that.
	char mSlack[256] = {};
	std::shared_ptr<IntfImpl> mIntf;
	const Codec &mCodec;
	std::unique_ptr<Link> mLink;
	std::thread mOutput;
	std::atomic<bool> mStop{false};
	// shared with the output thread
	std::mutex mMu;
	std::condition_variable mCv;
	std::set<uint64_t> mPending;
	std::shared_ptr<C2BlockPool> mPool;
	uint64_t mGen = 0; // a flush's count: frames of an earlier one are stale
	uint64_t mInProcess = UINT64_MAX; // the work process() has in hand
	uint64_t mEosIndex = UINT64_MAX;
	std::shared_ptr<C2Buffer> mEosBuffer;
	std::vector<std::unique_ptr<C2Param>> mEosUpdates;
	InputMaps mInputMaps; // process()'s thread only
	std::vector<uint8_t> mCsd;
	bool mCsdOpen = false;
	uint32_t mWidth = 0, mHeight = 0;
	uint32_t mDrawFailures = 0;
	uint32_t mGpuDraw = 0; // the host's VDEC_DRAW_LEVEL, 0: draws over vsock
	bool mSignalledError = false;
	bool mSignalledEos = false;
};

class C2KwDecFactory : public C2ComponentFactory {
public:
	C2KwDecFactory()
		: mHelper(std::static_pointer_cast<C2ReflectorHelper>(GetCodec2PlatformComponentStore()->getParamReflector())), mCodec(thisCodec()) {}
	c2_status_t createComponent(c2_node_id_t id, std::shared_ptr<C2Component> *const component, std::function<void(C2Component *)> deleter) override {
		*component = std::shared_ptr<C2Component>(new C2KwDec(mCodec.name, id, std::make_shared<C2KwDec::IntfImpl>(mHelper, mCodec), mCodec), deleter);
		return C2_OK;
	}
	c2_status_t createInterface(c2_node_id_t id, std::shared_ptr<C2ComponentInterface> *const interface,
			std::function<void(C2ComponentInterface *)> deleter) override {
		*interface = std::shared_ptr<C2ComponentInterface>(
				new SimpleInterface<C2KwDec::IntfImpl>(mCodec.name, id, std::make_shared<C2KwDec::IntfImpl>(mHelper, mCodec)), deleter);
		return C2_OK;
	}
	~C2KwDecFactory() override = default;

private:
	std::shared_ptr<C2ReflectorHelper> mHelper;
	const Codec &mCodec;
};

} // namespace android

extern "C" __attribute__((visibility("default"))) ::C2ComponentFactory *CreateCodec2Factory() {
	return new ::android::C2KwDecFactory();
}
extern "C" __attribute__((visibility("default"))) void DestroyCodec2Factory(::C2ComponentFactory *factory) {
	delete factory;
}
