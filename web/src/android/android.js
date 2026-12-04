// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Kamil Pyc (Undroid, https://github.com/PycKamil/undroid: web/android.js, MIT),
// adapted for this fork: the SDK from source (../sdk.ts), and the machine kept in the cloud by the
// sync worker (../sync/, docs/cloud.md): /data is a tracked OPFS disk synced to R2, the suspended
// session goes with it, and the machine opens on any computer (?machine=<id>).
// Android 13 on unkernel in the browser, with GPU rendering: the Android SMP
// kernel, Alpine as the host userland that starts Android's init
// (android-init.sh), the GSI system, the vendor image (Mesa, minigbm,
// hwcomposer.unkernel) and a data disk, all read with Range requests; GL on
// the page's WebGL2 (virgl) and a virtio-gpu with 3D, whose scanout (what
// Android's composer shows) is painted into the canvas.
//
// Query: cpus= (2 or 4, default 4), mem= (MiB, 1024 or 2048, default 1024),
// wait= (seconds android-init.sh waits, 1800), idle=1 (draw the page, do not
// boot), net=0 (no relay; default on), wayland=0, codec2=1 (video decoders,
// off by default: docker/README.md), resume=0 (boot cold and discard the
// suspended session), headless=1 (resume without the display: docs/resume.md), autotap=, installapk=, data=idb and
// nettest= (tests).
import { createKernel, createAudioOut, vdecSupport, domCodeToLinux, BTN_LEFT, opfsAvailable, dataDiskInfo, encodeKwsparse, encodeSnapshot, decodeSnapshot } from "../sdk.ts";
import { startSyncWorker } from "../sync/client.ts";
import { browserNetSpec } from "../net.ts";
import wlandWasm from "wland/wland.wasm?url";

const q = new URLSearchParams(location.search);
const t0 = performance.now();
const secs = () => ((performance.now() - t0) / 1000).toFixed(1);

function log(s) {
	const line = `[android ${secs()}s] ${s}`;
	const el = document.getElementById("log");
	el.append(line + "\n");
	el.scrollTop = el.scrollHeight;
}
/**
 * The page around the screen: the boot screen (stage, progress, elapsed
 * time) until Android is ready, error screens, the status chips.
 */
const ui = (() => {
	const $ = (id) => document.getElementById(id);
	const boot = $("boot");
	let pct = 0, settle = null, t = 0, timer = 0, slowShown = false, detailed = false;
	const tick = () => {
		const s = (performance.now() - t0) / 1000;
		if (settle) pct = Math.max(pct, settle.from + (settle.to - settle.from) * (1 - Math.exp(-(s - settle.at) / 14)));
		$("boot-bar").style.width = `${pct.toFixed(1)}%`;
		$("boot-time").textContent = `${Math.floor(s)}s`;
		if (s > 120 && !slowShown && !detailed && !boot.hidden) {
			slowShown = true;
			$("boot-stage").textContent = "Taking longer than usual. A slower computer can need a few minutes.";
		}
	};
	timer = setInterval(tick, 250);
	return {
		/** A boot stage; `to`: creep toward this percentage while it lasts. */
		stage(text, at, to = at) {
			$("boot-stage").textContent = text;
			pct = Math.max(pct, at);
			settle = to > at ? { from: at, to, at: (performance.now() - t0) / 1000 } : null;
			tick();
		},
		/** Boot progress from the guest. Replaces the generic "still working" line. */
		detail(text) {
			detailed = true;
			$("boot-stage").textContent = text;
		},
		ready() {
			if (boot.hidden) return;
			pct = 100;
			tick();
			clearInterval(timer);
			boot.classList.add("fading");
			setTimeout(() => { boot.hidden = true; }, 650);
			$("screen-box").focus({ preventScroll: true });
		},
		error(title, text) {
			clearInterval(timer);
			boot.hidden = true;
			$("error-title").textContent = title;
			$("error-text").textContent = text;
			$("error").hidden = false;
		},
		/** A question over the screen: resolves with the label of the button pressed. */
		ask(title, text, labels) {
			boot.hidden = true;
			$("ask-title").textContent = title;
			$("ask-text").textContent = text;
			const row = $("ask-actions");
			row.replaceChildren();
			$("ask").hidden = false;
			return new Promise((resolve) => labels.forEach((label, i) => {
				const b = document.createElement("button");
				b.type = "button";
				b.className = i ? "ghost" : "primary";
				b.textContent = label;
				b.onclick = () => { $("ask").hidden = true; boot.hidden = false; resolve(label); };
				row.append(b);
			}));
		},
		chip(id, html, on = false) {
			const el = $(id);
			el.innerHTML = html;
			el.classList.toggle("on", on);
		},
	};
})();

if (/iPhone|iPad|iPod/.test(navigator.userAgent) && !document.documentElement.classList.contains("phone")) {
	const hint = document.getElementById("pwa-hint");
	if (hint) hint.hidden = false;
}

addEventListener("error", (e) => log(`error: ${e.message}`));
addEventListener("unhandledrejection", (e) => log(`error: ${e.reason?.stack || e.reason}`));

const SCRIPTS = ["android-chroot.sh", "android-init.sh", "android-boot.sh", "android-hwc.sh", "android-gfx.sh", "android-vintf.sh", "android-crash.sh",
	"android-net.sh", "android-timeline.sh", "android-install.sh", "android-webview.sh", "android-media.sh", "android-session.sh", "android-media-rm.dex.gz",
	"android-audio-hal.so.gz", "android-kernel-config.gz", "install-webview.apk.gz", "android-vdec.so.gz"];

// kwinput.touch=1: the tablet is a touchscreen (BTN_TOUCH, INPUT_PROP_DIRECT)
const CMDLINE = "console=hvc0 rdinit=/init kw.user=root printk.devkmsg=on log_buf_len=16M " +
	"selinux_permissive androidboot.hardware=waydroid kwinput.touch=1";

// Esc is Android's Back key (Generic.kl: 158); Android draws its own
// navigation bar
const KEY_BACK = 158;

/** Pointer on the canvas -> the touchscreen; keys -> the keyboard. */
function wireInput(vm, canvas) {
	const ev = () => vm.evdev;
	const at = (e) => {
		const r = canvas.getBoundingClientRect();
		return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
	};
	let down = false;
	canvas.addEventListener("pointerdown", (e) => {
		canvas.setPointerCapture(e.pointerId);
		down = true;
		ev()?.moveTo(...at(e));
		ev()?.tabletButton(BTN_LEFT, true);
		e.preventDefault();
	});
	canvas.addEventListener("pointermove", (e) => {
		if (down) ev()?.moveTo(...at(e));
	});
	const up = (e) => {
		if (!down) return;
		down = false;
		ev()?.moveTo(...at(e));
		ev()?.tabletButton(BTN_LEFT, false);
	};
	canvas.addEventListener("pointerup", up);
	canvas.addEventListener("pointercancel", up);
	canvas.addEventListener("wheel", (e) => {
		ev()?.tabletWheel(e.deltaY < 0 ? 1 : -1);
		e.preventDefault();
	}, { passive: false });
	const keys = { Escape: KEY_BACK };
	for (const [type, isDown] of [["keydown", true], ["keyup", false]]) {
		addEventListener(type, (e) => {
			const code = keys[e.code] ?? domCodeToLinux(e.code);
			if (code === undefined) return;
			ev()?.key(code, isDown);
			e.preventDefault();
		});
	}
}

/**
 * APK install: drop .apk files on the page (or pick them with the button).
 * Each is copied into Android's /data/local/tmp in pieces and installed with
 * its package manager (android-install.sh); the result shows on the screen.
 */
function wireApkInstall(exec, box, ready) {
	const drop = document.getElementById("drop");
	const status = document.getElementById("apk-status");
	const picks = ["apk-pick", "apk-fab"].map((id) => document.getElementById(id)).filter(Boolean);
	const input = document.getElementById("apk-file");
	let hideTimer = 0;
	const say = (msg, sticky = false) => {
		status.textContent = msg;
		status.classList.add("on");
		clearTimeout(hideTimer);
		if (!sticky) hideTimer = setTimeout(() => status.classList.remove("on"), 6000);
		log(`apk: ${msg}`);
	};
	const CHUNK = 8 << 20;
	let queue = Promise.resolve();
	const install = async (file) => {
		// .apk, or a bundle of a base APK and its splits: .apkm (APKMirror),
		// .xapk (APKPure), .apks (SAI, bundletool)
		const ext = /\.(apk|apkm|xapk|apks)$/i.exec(file.name)?.[1].toLowerCase();
		if (!ext) return say(`${file.name}: not an Android app (.apk, .apkm, .xapk or .apks)`);
		const path = `/android/data/local/tmp/install-${Date.now()}.${ext}`;
		// The package manager takes apps once Android has started
		let started = false;
		await Promise.race([ready, new Promise((r) => setTimeout(r, 300))]).then(() => { started = true; });
		if (!started || !ready.done) {
			say(`${file.name}: waiting for Android to finish starting…`, true);
			await ready;
		}
		const mb = (file.size / 1048576).toFixed(1);
		try {
			let r = await exec(`mkdir -p /android/data/local/tmp && : > ${path}`);
			if (r.exitCode !== 0) return say(`${file.name}: cannot copy (${r.stderr || r.exitCode})`);
			for (let off = 0; off < file.size; off += CHUNK) {
				say(`Copying ${file.name}: ${Math.min(100, Math.round(((off + CHUNK) / file.size) * 100))}% of ${mb} MB`, true);
				const piece = new Uint8Array(await file.slice(off, off + CHUNK).arrayBuffer());
				r = await exec(`cat >> ${path}`, { input: piece });
				if (r.exitCode !== 0) return say(`${file.name}: copy failed (${r.stderr || r.exitCode})`);
			}
			say(`Installing ${file.name}…`, true);
			r = await exec(`/mnt/host/android-install.sh ${path}`);
			const out = String(r.stdout || r.stderr || "").trim();
			if (r.exitCode === 0) return say(`Installed ${file.name}`);
			const why = /INSTALL_FAILED_NO_MATCHING_ABIS/.test(out)
				? "this download has no 64-bit ARM (arm64-v8a) code, and this Android runs 64-bit apps only. Look for an arm64-v8a variant of the app"
				: out || `exit ${r.exitCode}`;
			say(`${file.name}: not installed: ${why}`);
		} catch (e) {
			say(`${file.name}: ${e?.message || e}`);
		}
	};
	const enqueue = (files) => {
		for (const f of files) queue = queue.then(() => install(f));
	};

	// Drops anywhere on the page (the browser would otherwise open the file)
	const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
	let depth = 0;
	addEventListener("dragenter", (e) => {
		if (!hasFiles(e)) return;
		e.preventDefault();
		depth++;
		drop.classList.add("on");
	});
	addEventListener("dragover", (e) => {
		if (!hasFiles(e)) return;
		e.preventDefault();
		e.dataTransfer.dropEffect = "copy";
	});
	addEventListener("dragleave", (e) => {
		if (!hasFiles(e)) return;
		if (--depth <= 0) { depth = 0; drop.classList.remove("on"); }
	});
	addEventListener("drop", (e) => {
		if (!hasFiles(e)) return;
		e.preventDefault();
		depth = 0;
		drop.classList.remove("on");
		enqueue(e.dataTransfer.files);
	});
	// The button: a click on it is not a touch on Android's screen
	for (const pick of picks) {
		for (const type of ["pointerdown", "pointerup", "click"]) pick.addEventListener(type, (e) => e.stopPropagation());
		pick.addEventListener("click", () => input.click());
	}
	input.addEventListener("change", () => {
		enqueue(input.files);
		input.value = "";
	});
	enqueue.install = install;
	enqueue.say = say;
	return enqueue;
}

/**
 * WebView is not in the system image (it is ~170 MiB). A tiny "Install
 * WebView" app is; tapping it downloads the APK through the service worker
 * and installs it as com.android.webview.
 */
async function downloadWebviewApk(onProgress) {
	const m = await fetch("./img/webview.json", { cache: "no-cache" }).then((r) => {
		if (!r.ok) throw new Error(`webview.json: HTTP ${r.status}`);
		return r.json();
	});
	const out = new Uint8Array(m.size);
	const CHUNK = 8 << 20;
	for (let off = 0; off < m.size; off += CHUNK) {
		const end = Math.min(off + CHUNK, m.size) - 1;
		onProgress?.(off, m.size);
		const r = await fetch("./img/webview.img", { headers: { Range: `bytes=${off}-${end}` } });
		if (!r.ok) throw new Error(`webview: HTTP ${r.status}`);
		const piece = new Uint8Array(await r.arrayBuffer());
		out.set(piece, off);
	}
	onProgress?.(m.size, m.size);
	return new File([out], "webview.apk");
}

function wireOnDemandWebView(exec, ready, apk) {
	let busy = false, timer = 0;
	const tick = async () => {
		if (busy) return;
		const r = await exec("/mnt/host/android-webview.sh status").catch(() => null);
		const st = String(r?.stdout || "").trim().split("\n").pop();
		if (st === "ready") {
			clearInterval(timer);
			await exec("/mnt/host/android-webview.sh enable").catch(() => {});
			return;
		}
		if (st !== "request") return;
		busy = true;
		try {
			await exec("/mnt/host/android-webview.sh home").catch(() => {});
			apk.say("Downloading WebView…", true);
			const file = await downloadWebviewApk((n, d) => {
				apk.say(`Downloading WebView: ${Math.min(100, Math.round((n / d) * 100))}% of ${(d / 1048576).toFixed(0)} MB`, true);
			});
			await apk.install(file);
			const after = await exec("/mnt/host/android-webview.sh enable").catch(() => null);
			log(`webview: ${String(after?.stdout || "").trim().slice(0, 400)}`);
			apk.say("WebView is installed");
		} catch (e) {
			apk.say(`WebView: ${e?.message || e}`);
		} finally {
			busy = false;
		}
	};
	ready.then(() => {
		// The launcher deletes the icon if the stub is not installed yet, and
		// it will not notice a row written while it is on screen. Retry until
		// PackageManager has the app; pin() then restarts the launcher.
		let tries = 0;
		const place = async () => {
			tries++;
			const r = await exec("/mnt/host/android-webview.sh pin").catch((e) => ({ stdout: "", stderr: String(e?.message || e) }));
			const out = String(r?.stdout || r?.stderr || "").trim();
			log(`webview pin: ${out || "no reply"}`);
			if (out.startsWith("wait") && tries < 12) setTimeout(place, 5000);
		};
		place();
		timer = setInterval(() => { tick(); }, 1500);
		tick();
	});
}

/** autotap=X,Y@S[;X,Y@S...]: taps at pixels of the 540x960 screen S seconds after boot (tests). */
function autotaps(vm) {
	for (const t of (q.get("autotap") || "").split(";").filter(Boolean)) {
		const m = /^(\d+),(\d+)@(\d+)$/.exec(t);
		if (!m) continue;
		const [x, y, s] = m.slice(1).map(Number);
		setTimeout(() => {
			log(`autotap ${x},${y}`);
			vm.evdev?.moveTo((x + 0.5) / 540, (y + 0.5) / 960);
			vm.evdev?.tabletButton(BTN_LEFT, true);
			setTimeout(() => vm.evdev?.tabletButton(BTN_LEFT, false), 120);
		}, s * 1000);
	}
}

/** Paint the display (KMS fallback): the scanout's frames from the renderer (3D), else the 2D frame. */
function paint(vm, canvas, isSuperseded) {
	const ctx = canvas.getContext("2d");
	const st = { gl: 0, fb: 0 };
	let raf = 0;
	const frame = () => {
		if (isSuperseded()) {
			raf = 0;
			return;
		}
		const m = vm.display?.mode;
		if (m && (canvas.width !== m.width || canvas.height !== m.height)) {
			canvas.width = m.width;
			canvas.height = m.height;
		}
		const drew = vm.gl?.gpu?.drawFrame(ctx, false);
		if (drew) st.gl++;
		else if (drew === null && m) {
			const f = vm.frame();
			if (f) {
				ctx.putImageData(new ImageData(f.data, f.width), 0, 0);
				st.fb++;
			}
		}
		raf = requestAnimationFrame(frame);
	};
	st.kick = () => { if (!raf && !isSuperseded()) raf = requestAnimationFrame(frame); };
	st.kick();
	return st;
}

/** Wayland host (wland): serves wlandr on vsock:1023 with zero-copy virtio-gpu dmabuf + kwshm. */
function attachWayland(vm, box, stage, kmsCanvas, onActive) {
	const WAYLAND_PORT = 1023;
	const XRGB8888 = 0x34325258, XBGR8888 = 0x34324258;
	const st = { active: false, commits: 0, gpuCommits: 0, gpuImages: 0, shmReads: 0, activeWin: null };
	if (!vm.vsock || !vm.shm) return st;

	const fit = () => {
		const win = st.activeWin;
		if (!win) return;
		const el = win.element;
		const w = el.offsetWidth || 540, h = el.offsetHeight || 960;
		const bw = box.clientWidth || w, bh = box.clientHeight || h;
		el.style.transform = `scale(${bw / w}, ${bh / h})`;
	};
	new ResizeObserver(fit).observe(box);

	const buffers = {
		open: async (h) => vm.shm.openId(h.id),
		close: (f) => { void f.close(); },
		view: (f, off, len) => {
			if (!f.inPlace) return null;
			try { st.shmReads++; return f.views(off, len); } catch { return null; }
		},
		readv: (f, reads) => {
			st.shmReads++;
			if (f.inPlace) {
				try { for (const r of reads) f.readSync(r.offset, r.dst.length, r.dst); return; } catch {}
			}
			return Promise.all(reads.map(async (r) => { r.dst.set(await f.read(r.offset, r.dst.length)); }));
		},
		read: (f, off, dst) => buffers.readv(f, [{ offset: off, dst }]),
	};
	const gpu = vm.gl?.gpu ? {
		resolve(ref) {
			st.gpuCommits++;
			if (ref.offset !== 0) return null;
			const r = vm.gl.gpu.image(ref.resource, {
				width: ref.width,
				height: ref.height,
				opaque: ref.format === XRGB8888 || ref.format === XBGR8888,
				flipY: (ref.flags & 1) !== 0,
			});
			const done = (img) => { if (img) st.gpuImages++; return img; };
			return r instanceof Promise ? r.then(done) : done(r);
		},
		release(img) { img.close(); },
	} : undefined;

	const listener = vm.vsock.listen(WAYLAND_PORT);
	let loading = false, started = null, pending = null, idle = null;
	const take = () => {
		if (pending) { const c = pending; pending = null; return Promise.resolve(c); }
		return new Promise((r) => { idle = r; });
	};
	const linkIter = {
		[Symbol.asyncIterator]: () => ({
			next: async () => { const c = await take(); return c ? { value: c, done: false } : { value: undefined, done: true }; },
		}),
		close: () => listener.close(),
	};

	const start = async (first) => {
		loading = true;
		pending = first;
		log(`wayland: wlandr connected (vsock:${WAYLAND_PORT}); loading wland (${gpu ? "dmabuf virtgpu" : "kwshm"})`);
		const W = await import("wland/client");
		started = await W.createWland({
			container: stage,
			wasm: wlandWasm,
			link: W.createStreamLink(linkIter),
			buffers,
			...(gpu ? { gpu } : {}),
			scale: 1,
			webgl: "never",
			decorations: "client",
			autoFocus: false,
			shortcuts: false,
			clipboard: false,
			dnd: false,
			mount(win) {
				stage.append(win.element);
				st.activeWin = win;
				fit();
				log(`wayland: window mapped (${win.title || win.key})`);
			},
			unmount(win) {
				win.element.remove();
				if (st.activeWin === win) {
					st.activeWin = null;
					st.active = false;
					kmsCanvas.style.display = "";
					onActive(false);
				}
			},
			onEvent(ev) {
				if (ev.type === "commit") {
					st.commits++;
					fit();
					// Keep the KMS canvas until a real frame exists. Mapping an
					// empty Wayland window used to hide it and leave a black screen.
					if (!st.active && st.activeWin) {
						st.active = true;
						kmsCanvas.style.display = "none";
						onActive(true);
						log("wayland: first frame, KMS hidden");
					}
				}
				else if (ev.type === "open") log("wayland: compositor ready");
				else if (ev.type === "close") log("wayland: relay closed");
				else if (ev.type === "error") log(`wayland: error ${ev.detail}`);
			},
		});
		loading = false;
	};

	void (async () => {
		for (;;) {
			const c = await listener.accept();
			if (!c) return;
			if (idle) { const r = idle; idle = null; r(c); }
			else if (!started && !loading) start(c).catch((e) => log(`wayland: load failed: ${e?.message || e}`));
			else c.reset();
		}
	})();
	return st;
}

/**
 * /data: the SDK's persistent data disk, kept in the browser: in OPFS (the
 * browser's file storage for sites, several times faster than IndexedDB)
 * where it is allowed, else IndexedDB (a private window). A visitor's first
 * boot fills it from the template, the pre-booted /data (android-preboot.sh,
 * scripts/make-data-template.mjs); later boots use what is saved and skip
 * the template's download. A new template needs a new `version`: a saved
 * disk is only ever the one its version names.
 */
const DATA = { template: "./data-preboot-10.kwsparse.gz", size: 4 * 1024 ** 3 };
/**
 * /data, as the sync worker made it before the boot (the cloud's, if the machine is there): an OPFS
 * disk named after the machine, tracked (its changes are cut into packs and sent to R2). A machine
 * new to the cloud and to this browser starts from the pre-booted template; its first sync sends
 * that whole (zero blocks left out).
 */
async function dataDisk(sync, imported = null) {
	const where = { name: sync.name, version: sync.version, backend: "opfs" };
	const size = sync.size ?? DATA.size;
	const info = await dataDiskInfo(where).catch(() => null);
	let template;
	if (info?.complete) {
		template = encodeKwsparse({ size, blocks: [] });
		log(`/data: ${sync.how === "new" ? "this browser's disk" : `the cloud's disk (${sync.how})`}${info.bytes ? `, ${(info.bytes / 1048576).toFixed(0)} MiB` : ""}`);
	} else if (imported) {
		template = imported;
		log(`/data: a new disk from the imported file (${(template.length / 1048576).toFixed(0)} MiB); it goes to the cloud as it boots`);
	} else {
		const res = await fetch(DATA.template);
		if (!res.ok) throw new Error(`/data template: HTTP ${res.status}`);
		template = new Uint8Array(await res.arrayBuffer());
		log(`/data: a new disk from the pre-booted template (${(template.length / 1048576).toFixed(1)} MiB); it goes to the cloud as it boots`);
	}
	return { kind: "data", template, size, mode: "persistent", track: { channel: sync.channel }, ...where };
}

/**
 * The disk images: on the hosted site they are stored as pieces with a
 * manifest (scripts/build-site.mjs) and read through the service worker
 * (sw.js), which also keeps what was read for the next visit; where the
 * images are whole files (a local `npm run dev`) they are read directly.
 */
/** Alpine, the userland that starts Android's init. The site serves it as pieces. */
const DISTRO = "/distros/alpine.erofs";

/**
 * A local server reads whole files from run/ and distros/. The hosted site
 * stores the disks as pieces instead, so this list is only for `npm run dev`.
 * Returns the paths that are not there, as the README names them.
 */
async function missingLocalFiles() {
	const files = [
		["./kernel.wasm", "run/kernel.wasm"],
		["./base.cpio", "run/base.cpio"],
		["./system.img", "run/system.img"],
		["./vendor.img", "run/vendor.img"],
		[DATA.template, `run/${DATA.template.replace(/^\.\//, "")}`],
		[DISTRO, `distros/${DISTRO.slice(DISTRO.lastIndexOf("/") + 1)}`],
	];
	const missing = [];
	for (const [url, where] of files) {
		const ok = await fetch(url, { method: "HEAD" }).then((r) => r.ok).catch(() => false);
		if (!ok) missing.push(where);
	}
	return missing;
}

/**
 * The disk images: whole files with Range requests. Undroid's site stores them as pieces, which this
 * server assembles (web/server/android-images.ts; Undroid's service worker could not answer the kernel
 * worker, whose script is not under /android/).
 */
async function imageUrls() {
	return { system: "./img/system.img", vendor: "./img/vendor.img", distro: "./img/alpine.img", hosted: true };
}

/** One tab at a time owns /data (the SDK leaves the lock to the page): true if this one does. */
function lockData(machine) {
	if (!navigator.locks) return Promise.resolve(true);
	return new Promise((resolve) => {
		navigator.locks.request(`kwandroid:${machine}`, { ifAvailable: true }, (lock) => {
			resolve(!!lock);
			return lock ? new Promise(() => {}) : undefined; // held while the page lives
		});
	});
}

/**
 * The suspended session (Suspend, KW.suspend(); docs/android.md): the machine saved with the SDK's
 * snapshot({ commit }) and handed to the sync worker while the kernel waits at its snapshot point
 * (sessionPut: the disk is cut whole first, then the session is kept in this browser as 64 KiB chunks
 * and sent to R2 with the next head). The SDK seals /data at that point and a restore refuses a disk
 * written since, so a session is good for one resume. The SDK cannot save GPU state, so the guest
 * stops Android's display path before the snapshot and starts it after the resume
 * (android-session.sh).
 */
let cloud = null;
const session = {
	info: () => cloud.call("sessionInfo").then((m) => (m && typeof m.saved === "number" ? m : null), () => null),
	// The session's bytes move between the page and the sync worker (callMoving): about 500 MiB, never copied.
	load: async () => decodeSnapshot(await cloud.callMoving("sessionGet", [])),
	/** Keep `snap` with `meta`, replacing any saved session; resolves once it is stored in this browser (R2 follows). */
	async save(snap, meta, signal) {
		const bytes = encodeSnapshot(snap);
		const full = { ...meta, fingerprint: snap.fingerprint, disks: snap.disks, bytes: bytes.length };
		signal?.throwIfAborted();
		const r = await cloud.callMoving("sessionPut", [full, bytes], [bytes.buffer]);
		log(`session: ${r.chunks} chunks of 64 KiB, ${r.fresh} new (${r.gzipMiB} MiB gzipped), hashed in ${r.hashMs} ms, stored in ${r.writeMs} ms`);
		return full;
	},
	/** Forget it; with `saved`, only if it is still that one. */
	clear: (saved) => cloud.call("sessionClear", saved).catch(() => {}),
};
/** What a session must match to resume here (the SDK checks the kernel's build, devices and disks again). */
const SESSION_NEEDS = { kernel: "another kernel build", cpus: "CPUs", memoryMiB: "memory (MiB)", codec2: "codec2", wayland: "wayland", net: "network", data: "data disk" };
function sessionMismatch(meta, want) {
	for (const [k, what] of Object.entries(SESSION_NEEDS)) {
		// the kernel unknown here (no answer to HEAD): the SDK's fingerprint check decides
		if (k === "kernel" && !want.kernel) continue;
		if (JSON.stringify(meta[k]) !== JSON.stringify(want[k])) return { key: k, why: `it was saved with ${what} ${JSON.stringify(meta[k])}, this page has ${JSON.stringify(want[k])}` };
	}
	return null;
}
/** The session's needs a URL can set (sessionUrl()); any other mismatch is not fixed by a reload. */
const URL_SETTING = { cpus: "cpus", memoryMiB: "mem", codec2: "codec2", wayland: "wayland", net: "net" };
/** This page's URL with the query a session was saved with. */
function sessionUrl(meta) {
	const u = new URL(location.href);
	const set = (k, v, dflt) => (String(v) === String(dflt) ? u.searchParams.delete(k) : u.searchParams.set(k, v));
	set("cpus", meta.cpus, CPU_DEFAULT);
	set("mem", meta.memoryMiB, MEM_DEFAULT);
	set("codec2", meta.codec2 ? 1 : 0, 0);
	set("wayland", meta.wayland ? 1 : 0, 1);
	set("net", meta.net ? 1 : 0, 1);
	u.searchParams.delete("resume");
	return u.href;
}
/** The kernel's build as the server describes it, known before the boot (the snapshot's fingerprint is checked again by the SDK). */
async function kernelIdentity(url) {
	const r = await fetch(url, { method: "HEAD", cache: "no-cache" }).catch(() => null);
	if (!r?.ok) return null;
	return [r.headers.get("etag") || r.headers.get("last-modified") || "", r.headers.get("content-length") || ""].join(" ").trim() || null;
}
const ago = (t) => {
	const s = Math.max(0, Math.round((Date.now() - t) / 1000));
	return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 172800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
};
const mib = (n) => `${Math.round(n / 1048576)} MiB`;
/** The Suspended cover: Resume reloads (with the session's query), Discard deletes it and reloads cold. */
function showSuspended(text, meta, where = "") {
	document.getElementById("boot").hidden = true;
	document.getElementById("suspended-text").textContent = text;
	const w = document.getElementById("suspended-where");
	w.textContent = where;
	w.hidden = !where;
	document.getElementById("suspended").hidden = false;
	document.getElementById("session-resume").onclick = () => location.assign(meta ? sessionUrl(meta) : location.href);
	document.getElementById("session-discard").onclick = async () => {
		await session.clear();
		const u = new URL(location.href);
		u.searchParams.delete("resume");
		location.assign(u);
	};
}

/** Query chips: the selected half reloads with that param (omitted when it is the default). */
const CPU_DEFAULT = 4, MEM_DEFAULT = 1024, NET_DEFAULT = "1";
/** The machine's spec settings (the device that created it chose them): the defaults where the URL names none. */
let specSettings = {};
const setting = (k) => q.get(k) ?? specSettings[k] ?? null;
function guestCpus() {
	const n = Number(setting("cpus"));
	return Number.isFinite(n) && n > 0 ? n : CPU_DEFAULT;
}
function guestMem() {
	const n = Number(setting("mem"));
	return Number.isFinite(n) && n > 0 ? n : MEM_DEFAULT;
}
function guestNet() {
	return q.get("net") === "0" ? "0" : NET_DEFAULT;
}
function wireChoiceChip(id, param, current, fallback) {
	const el = document.getElementById(id);
	if (!el) return;
	for (const btn of el.querySelectorAll(`button[data-${param}]`)) {
		const v = btn.dataset[param];
		const on = String(v) === String(current);
		btn.setAttribute("aria-pressed", String(on));
		btn.addEventListener("click", () => {
			if (on) return;
			const u = new URL(location.href);
			if (String(v) === String(fallback)) u.searchParams.delete(param);
			else u.searchParams.set(param, v);
			location.assign(u);
		});
	}
}

/**
 * Suspend (the chip, KW.suspend()) and the hand-off (another computer asks for this device): the guest
 * stops Android's display path (android-session.sh quiesce: the GPU's state cannot be saved), the
 * sync worker's cuts pause, and the SDK parks the machine. While it waits at that point the session is
 * stored (session.save). A Suspend then stops the machine and, once everything is in R2, releases it
 * (nobody owns it: the next computer resumes it at once). A hand-off holds the machine while the sync
 * worker offers it, and stops it only if the other computer took it. If anything fails the machine
 * runs on and its display path starts again.
 */
function wireSuspend({ vm, exec, wake, want, ready }) {
	const chip = document.getElementById("chip-session");
	const btn = document.getElementById("session-suspend");
	let busy = false;
	const park = async (handoff = null) => {
		if (busy) throw new Error("a suspend is in progress");
		if (!ready.done) throw new Error("Android has not finished starting");
		busy = true;
		btn.disabled = true;
		btn.textContent = handoff ? "Moving…" : "Suspending…";
		const t0 = performance.now();
		const took = (t) => `${((performance.now() - t) / 1000).toFixed(1)} s`;
		let meta = null, handed = null, quiet = false;
		try {
			log(`${handoff ? `move to ${handoff.name}` : "suspend"}: stopping Android's display path (GPU state cannot be saved)`);
			const r = await exec("/mnt/host/android-session.sh quiesce", { timeout: 60_000 });
			quiet = true;
			const said = String(r.stdout || r.stderr).trim();
			if (r.exitCode !== 0) throw new Error(`the display path did not stop: ${said}`);
			log(`suspend: ${said} (${took(t0)}); saving`);
			const t1 = performance.now();
			// No cut may hold the disk at the snapshot point; the session's own cut runs in sessionPut.
			await cloud.call("pause");
			// A refusal before the copy leaves the machine running: one that passes (a vsock packet of an
			// exec in flight, a task that did not park in time) is tried again.
			for (let tries = 1; ; tries++) {
				try { await snapshot(); break; } catch (e) {
					if (meta || tries >= 12 || !/in flight|did not park/.test(String(e?.message)) || /virtio-gpu/.test(String(e?.message))) throw e;
					log(`suspend: ${e.message}; trying again`);
					await new Promise((r) => setTimeout(r, 500));
				}
			}
			async function snapshot() { await vm.snapshot({
				commitTimeoutMs: 120_000,
				commit: async (snap, signal) => {
					meta = await session.save(snap, { saved: Date.now(), ...want }, signal);
					void cloud.call("resume");
					// stored after the snapshot was given up: the machine runs on past it
					if (signal.aborted) { await session.clear(meta.saved); throw signal.reason; }
				},
				// parked while the sync worker sends it and the other computer decides
				...(handoff ? { hold: async () => (handed = await cloud.call("offer", handoff.id, handoff.device)) } : {}),
			}); }
			if (handoff && handed === "continue") {
				log(`move: ${handoff.name} did not take it; it runs on here`);
				await session.clear(meta.saved);
				throw Object.assign(new Error("not taken"), { quiet: true });
			}
			chip.hidden = true;
			if (handoff) {
				log(`move: ${handoff.name} took it (${mib(meta.bytes)}, ${took(t0)})`);
				ui.chip("chip-store", `Cloud <b>moved to ${handoff.name}</b>`);
				ui.ask("Moved", `This device now runs on ${handoff.name}. Reload to bring it back here.`, ["Bring it back"]).then(() => location.reload());
				return meta;
			}
			log(`suspend: ${mib(meta.bytes)} saved in ${took(t1)} (${took(t0)} in all); the machine is stopped; sending it to the cloud`);
			showSuspended(`Saved (${mib(meta.bytes)}). Sending it to the cloud…`, meta);
			const t2 = performance.now();
			const released = await cloud.call("release").catch((e) => { log(`suspend: release: ${e?.message || e}`); return false; });
			log(`suspend: in the cloud ${took(t2)} later${released ? "; released (the next computer resumes it at once)" : ""}`);
			ui.chip("chip-store", "Cloud <b>suspended</b>", true);
			showSuspended(`In the cloud (${mib(meta.bytes)}). Open this device's link on any computer to resume it there, or resume it here.`, meta, location.href);
			return meta;
		} catch (e) {
			if (!e?.quiet) log(`${handoff ? "move" : "suspend"}: not saved (${e?.message || e}); the machine runs on`);
			void cloud.call("resume");
			if (quiet) wake().then((r) => log(`display path started again (${String(r.stdout || "").trim().split("\n").join(", ")})`), () => {});
			if (!e?.quiet) throw e;
			return null;
		} finally {
			busy = false;
			btn.disabled = false;
			btn.textContent = "Suspend";
		}
	};
	btn.addEventListener("click", () => { park().catch(() => {}); });
	ready.then(() => { chip.hidden = false; });
	// Another computer opened this device and asks for it.
	cloud.onStatus((m) => {
		if (m.type !== "handoff-request" || !m.want) return;
		if (!ready.done || busy) { log(`move: ${m.want.name} asks for it, but Android is ${busy ? "busy" : "still starting"}; it stays here`); return; }
		log(`move: ${m.want.name} asks for this device`);
		park({ id: m.want.id, device: m.want.device, name: m.want.name }).catch(() => {});
	});
	window.KW.suspend = () => park();
	window.KW.session = () => session.info();
	window.KW.discardSession = () => session.clear();
}

/** The device (a machine in the cloud) this page opens: ?machine=, else the last one here, else a new one (?new: always). */
function machineId() {
	const u = new URL(location.href);
	let m = u.searchParams.get("machine");
	if (!m || !/^[A-Za-z0-9_-]{1,64}$/.test(m)) {
		const last = localStorage.getItem("kw.android.last");
		m = !u.searchParams.has("new") && last ? last
			: `android-${Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => "abcdefghijkmnpqrstuvwxyz23456789"[b % 32]).join("")}`;
	}
	localStorage.setItem("kw.android.last", m);
	u.searchParams.delete("new");
	u.searchParams.set("machine", m);
	history.replaceState(null, "", u);
	return m;
}

/**
 * ?import=1 on a new device: its /data from a file, a local Undroid's disk exported with
 * /android/export-data.js (a .kwsparse.gz of the same size). Null: start fresh.
 */
async function pickImport() {
	for (;;) {
		const go = await ui.ask("Start from your /data", "Choose the .kwsparse.gz file exported from your local Undroid (export-data.js). It becomes this device's /data, and the device's first sync uploads it to the cloud.", ["Choose file…", "Start fresh"]);
		if (go !== "Choose file…") return null;
		const file = await new Promise((resolve) => {
			const input = Object.assign(document.createElement("input"), { type: "file", accept: ".gz,.kwsparse" });
			input.onchange = () => resolve(input.files?.[0] ?? null);
			input.oncancel = () => resolve(null);
			input.click();
		});
		if (!file) continue;
		ui.stage(`Reading ${file.name}…`, 5);
		// Its header first: a kwsparse image of /data's size (gzipped or not).
		const stream = /\.gz$/.test(file.name) ? file.stream().pipeThrough(new DecompressionStream("gzip")) : file.stream();
		const reader = stream.getReader();
		const { value } = await reader.read();
		reader.cancel().catch(() => {});
		const magic = value ? new TextDecoder().decode(value.subarray(0, 8)) : "";
		const size = value && value.length >= 16 ? Number(new DataView(value.buffer, value.byteOffset).getBigUint64(8, true)) : 0;
		if (magic !== "KWSPARS1" || size !== DATA.size) {
			await ui.ask("Not a /data export", `${file.name} is ${magic === "KWSPARS1" ? `a disk of ${size / 1048576} MiB, not Undroid's ${DATA.size / 1048576} MiB /data` : "not a kwsparse image"}.`, ["Choose another"]);
			continue;
		}
		log(`import: ${file.name} (${(file.size / 1048576).toFixed(0)} MiB)`);
		return new Uint8Array(await file.arrayBuffer());
	}
}

/** The cloud line: where the device's state is, as the sync worker says. */
/**
 * The page's video decoder at work (docs/vdec.md): while Android plays a video through it, the frames a
 * second it gives the guest in a chip, and a line in the log every 10 s (the rate, the codec's latency
 * from an access unit to its frame, frames dropped).
 */
function watchVideo(vm) {
	if (!vm.vdec) return;
	const el = document.getElementById("chip-video");
	const given = (s) => s.draws + s.reads;
	let last = vm.vdec.stats, at = performance.now(), ticks = 0, sum = 0, from = last;
	setInterval(() => {
		const s = vm.vdec.stats, now = performance.now();
		const fps = (given(s) - given(last)) / ((now - at) / 1000);
		last = s;
		at = now;
		const playing = s.streams > 0 && fps > 0.2;
		el.hidden = !playing;
		if (!playing) { ticks = 0; sum = 0; from = s; return; }
		ui.chip("chip-video", `Video <b>${fps.toFixed(fps < 10 ? 1 : 0)} fps</b>`, true);
		sum += fps;
		if (++ticks % 5 === 0) {
			log(`video: ${(sum / 5).toFixed(1)} fps over 10 s (decoded on this page; ${Math.round(s.latencyMs)} ms mean decode latency, ${s.drops - from.drops} dropped, ${s.errors - from.errors} errors)`);
			sum = 0;
			from = s;
		}
	}, 2000);
}

function followCloud(machine) {
	const st = {};
	const line = () => {
		if (st.moved) return ui.chip("chip-store", `Cloud <b>moved to ${st.moved}</b>`);
		if (st.leaseLost) return ui.chip("chip-store", "Cloud <b>running elsewhere</b>");
		if (st.error && !st.lastPush) return ui.chip("chip-store", "Cloud <b>not reached</b>");
		ui.chip("chip-store", st.lastPush ? `Cloud <b>synced ${ago(st.lastPush)}</b>` : "Cloud <b>syncing…</b>", !!st.lastPush);
	};
	cloud.onStatus((m) => {
		Object.assign(st, m);
		if (m.type === "error") log(`sync: ${m.error}`);
		if (m.type === "log") log(`sync: ${m.msg}`);
		if (m.type === "conflict") log("sync: this browser had changes the cloud never got, on an older state: the cloud's state was taken");
		if (m.type === "lease-lost") log("sync: this device runs on another computer now; changes here are not saved");
		if (m.type === "pushed" || m.type === "error" || m.type === "lease-lost" || m.type === "moved") line();
	});
	setInterval(() => { if (st.lastPush && !st.moved) line(); }, 5000);
	line();
	document.getElementById("machine-id").textContent = machine;
	document.getElementById("machine").hidden = false;
	// Fork: a new device from the newest checkpoint with a running state (a Suspend makes one), else the
	// newest; copy on write (src/sync/worker.ts fork()). It opens in a new tab, opened now while the click allows it.
	const fork = document.getElementById("machine-fork");
	fork.onclick = async () => {
		const tab = window.open("about:blank", "_blank");
		fork.disabled = true;
		fork.textContent = "Forking…";
		try {
			const { entries } = await cloud.call("history");
			const cp = entries.find((e) => e.session) ?? entries[0];
			if (!cp) throw new Error("nothing saved yet: Suspend once, then fork");
			const r = await cloud.call("fork", cp.seq);
			const url = `${location.pathname}?machine=${encodeURIComponent(r.machine)}`;
			log(`fork: checkpoint #${cp.seq} (${cp.session ? "with its running state" : "its disk"}, ${ago(cp.time)}) is ${r.machine}`);
			if (tab) tab.location.href = url; else location.assign(url);
			fork.textContent = "Forked";
		} catch (e) {
			tab?.close();
			log(`fork: ${e?.message || e}`);
			fork.textContent = "Fork failed";
		}
		setTimeout(() => { fork.textContent = "Fork"; fork.disabled = false; }, 2500);
	};
	const copy = document.getElementById("machine-copy");
	copy.onclick = async () => {
		const u = new URL(location.href);
		for (const k of [...u.searchParams.keys()]) if (k !== "machine") u.searchParams.delete(k);
		await navigator.clipboard.writeText(u.href).catch(() => {});
		copy.textContent = "Copied";
		setTimeout(() => { copy.textContent = "Copy link"; }, 1500);
	};
}

/**
 * Another computer runs this device: ask to move it here (it parks there, is sent, and goes on here as it
 * was), or take it as the cloud last had it when that computer does not answer. True: taken without it.
 */
async function moveHere(busy) {
	const name = busy.owner.name;
	for (;;) {
		const go = await ui.ask("Running on another computer", `This device is running on ${name}. Move it here? It pauses there and goes on here.`, ["Move it here", "Not now"]);
		if (go !== "Move it here") { ui.error("Running elsewhere", `This device stays on ${name}. Reload to move it here.`); return new Promise(() => {}); }
		ui.stage(`Moving from ${name}…`, 3, 8);
		const r = await cloud.call("request");
		if (r.offered) {
			await cloud.call("accept", r.id);
			log(`move: moved here from ${name} (${mib(r.bytes ?? 0)} in ${((r.ms ?? 0) / 1000).toFixed(1)} s)`);
			return false;
		}
		if (r.why === "released") return false;
		const when = r.time ? new Date(r.time).toLocaleTimeString() : "its last save";
		const take = await ui.ask("No answer", r.why === "no answer"
			? `${name} does not answer (closed, asleep or offline). Take the device as it was saved at ${when}? Anything newer on ${name} is lost.`
			: `${name} kept the device.`, [r.why === "no answer" ? "Take it" : "Try again", "Not now"]);
		if (take === "Take it") { await cloud.call("takeover"); return true; }
		if (take === "Not now") { ui.error("Running elsewhere", `This device stays on ${name}. Reload to move it here.`); return new Promise(() => {}); }
	}
}

async function main() {
	// What this browser lacks for Android here, said plainly
	if (!crossOriginIsolated || typeof SharedArrayBuffer === "undefined")
		return ui.error("This browser can't run it", "Android needs shared memory between threads (cross-origin isolation), which this browser or page does not allow. Try a current Chrome, Edge, Firefox or Safari.");
	if (!document.createElement("canvas").getContext("webgl2"))
		return ui.error("No WebGL 2", "Android's graphics run on WebGL 2, which this browser has turned off or does not have. Check that hardware acceleration is on.");
	if (!(await opfsAvailable().catch(() => false)))
		return ui.error("No storage", "This device keeps its data in the browser's private file system (OPFS), which this browser or window does not allow (a private window?).");
	ui.stage("Preparing storage…", 3);
	const abs = (p) => new URL(p, location.href).href;
	const img = await imageUrls();
	if (!img.hosted) {
		const missing = await missingLocalFiles();
		if (missing.length) {
			log(`missing ${missing.join(", ")}`);
			ui.error("Images are not built",
				`These files are not in this checkout: ${missing.join(", ")}. Alpine is npm run fetch-alpine. The kernel and the Android images are built, as docker/README.md describes, and copied into run/. Then reload.`);
			return;
		}
	}
	const machineName = machineId();
	if (!(await lockData(machineName))) {
		log("already running in another tab");
		ui.error("Already open in another tab", "This device is running in another tab or window of this browser. Close it, then reload this page.");
		return;
	}
	// The device in the cloud: the sync worker pulls its disk and session before the boot (src/sync/worker.ts).
	ui.stage("Reaching the cloud…", 4);
	const kernel = await kernelIdentity("./kernel.wasm");
	const created = { cpus: String(guestCpus()), mem: String(guestMem()), codec2: q.get("codec2") === "1" ? "1" : "0", wayland: q.get("wayland") === "0" ? "0" : "1" };
	const spec = { v: 1, kind: "android", created: Date.now(), build: { kernel: kernel ?? "", linux: "" }, settings: created, needs: { cpus: Number(created.cpus), kernel: kernel ?? "" }, caps: { suspend: true } };
	cloud = startSyncWorker({ machine: machineName, base: `${location.origin}/_r2/v2/${machineName}`, size: DATA.size, spec });
	const start = await cloud.ready;
	if (start.spec && start.spec.kind !== "android") { location.replace(`/?machine=${encodeURIComponent(machineName)}`); return; }
	if (start.spec?.settings) specSettings = start.spec.settings;
	log(`cloud: device ${machineName} (${start.how}${start.spec ? `, created ${new Date(start.spec.created).toLocaleString()}` : ", new"})`);
	window.KW = { ...(window.KW ?? {}), fork: async (seq) => cloud.call("fork", seq), history: () => cloud.call("history") };
	const force = start.busy ? await moveHere(start.busy) : false;
	await cloud.call("begin", { force });
	followCloud(machineName);
	const cpus = guestCpus(), mem = guestMem();
	wireChoiceChip("chip-cpu", "cpus", cpus, CPU_DEFAULT);
	wireChoiceChip("chip-mem", "mem", mem, MEM_DEFAULT);
	wireChoiceChip("chip-net", "net", guestNet(), NET_DEFAULT);
	const useWayland = setting("wayland") !== "0";
	// codec2=1: Codec2 video decoders in the guest (android-media.sh). Off by default.
	const codec2 = setting("codec2") === "1";
	// With Codec2 on, video decodes on this page (WebCodecs, hardware where the browser has it) for the
	// codecs it takes: the guest's c2.kw.* decoders (docs/vdec.md). vdec=0 keeps the guest's software decoders.
	// (vdec=hevc,avc: that list, whatever the browser says: for tests where it cannot decode them.)
	const vdecQ = q.get("vdec");
	// What decodes is asked by decoding: a test key frame per codec (the SDK's vdecSupport()).
	const vdec = !codec2 || vdecQ === "0" ? [] : vdecQ && /^[a-z0-9,]+$/.test(vdecQ) && vdecQ !== "1" ? vdecQ.split(",")
		: await vdecSupport((m) => log(`kernel: ${m}`)).then((s) => ["hevc", "avc"].filter((c) => s.codecs[c]));
	log(`isolated=${crossOriginIsolated} cpus=${cpus} mem=${mem}MiB net=${guestNet() === "1" ? "on" : "off"} wayland=${useWayland} codec2=${codec2} vdec=${vdec.join(",") || "off"}`);
	// eth0: the SDK's user-mode network (DHCP 10.0.2.15, DNS); its TCP goes through the page's Wisp servers (../net.ts).
	// The same network as the Linux page's (../net.ts): this site's relay, and the fallback for the hosts it cannot reach.
	const netSpec = guestNet() === "0" ? undefined : browserNetSpec({ enabled: true, servers: null, routes: null });
	// pump=1: the relay's WebSockets read on a helper thread (js/core/ws-pump.ts), not the kernel's
	if (netSpec && q.get("pump") === "1") netSpec.backend.pump = true;
	const relay = netSpec ? netSpec.backend.servers : null;
	// The machine a saved session must match to resume here
	let imported = null;
	if (q.get("import") === "1") {
		const had = await dataDiskInfo({ name: start.name, version: start.version, backend: "opfs" }).catch(() => null);
		if (start.how !== "new" || had?.complete) log("import: this device has a /data already (in the cloud or here); nothing imported");
		else imported = await pickImport();
		const u = new URL(location.href);
		u.searchParams.delete("import");
		history.replaceState(null, "", u);
	}
	const data = await dataDisk({ ...start, channel: cloud.channel }, imported);
	// vdec: kept with a session, not needed to resume it: a browser that decodes other codecs sets the guest's
	// decoders again before Android's framework starts (android-media.sh vdec-update, below).
	const want = { kernel, cpus, memoryMiB: mem, codec2, wayland: useWayland, net: !!relay, vdec: vdec.join(","),
		data: { name: data.name, version: data.version, backend: data.backend } };
	let resume = null;
	const saved = await session.info();
	if (saved && q.get("resume") === "0") {
		// a cold boot writes /data, which leaves the session unusable
		log(`session: resume=0: the session saved ${ago(saved.saved)} is discarded; booting cold`);
		await session.clear();
	} else if (saved) {
		const bad = sessionMismatch(saved, want);
		if (bad?.key === "kernel") {
			log(`session: the one saved ${ago(saved.saved)} cannot resume: ${bad.why}; discarded, booting cold`);
			await session.clear();
		} else if (bad && URL_SETTING[bad.key] && !q.has(URL_SETTING[bad.key])) {
			// Not a setting this URL asked for: open it with the session's own
			log(`session: ${bad.why}; opening it with its own settings`);
			location.replace(sessionUrl(saved));
			return;
		} else if (bad) {
			// Settings in the URL: kept, and offered with its own
			log(`session: saved ${ago(saved.saved)}, not resumed: ${bad.why}`);
			showSuspended(`A session saved ${ago(saved.saved)} (${mib(saved.bytes)}) has other settings: ${bad.why}. Resume opens it with its own; Discard boots this page cold.`, saved);
			return;
		} else {
			ui.stage("Reading the saved session…", 4, 10);
			const t = performance.now();
			try {
				resume = { meta: saved, snap: await session.load() };
				log(`session: read ${mib(saved.bytes)} (saved ${ago(saved.saved)}) in ${((performance.now() - t) / 1000).toFixed(1)} s`);
			} catch (e) {
				log(`session: cannot read it (${e?.message || e}); discarded, booting cold`);
				await session.clear();
			}
		}
	}
	const audio = createAudioOut({ log: (m) => log(m) });
	const machine = (disk, restore) => createKernel({
		kernel: "./kernel.wasm",
		initrd: "./base.cpio",
		cmdline: CMDLINE,
		distro: img.distro,
		disks: [
			{ kind: "http", url: abs(img.system), readOnly: true },
			{ kind: "http", url: abs(img.vendor), readOnly: true },
			disk,
		],
		cpus,
		memoryMiB: mem,
		// CPU threads block (memory.atomic.wait32), which the page's main
		// thread may not: the kernel runs in a worker (virtio-gpu there,
		// its virgl renderer here)
		worker: true,
		gl: true,
		gpu: true,
		shm: useWayland,
		display: { width: 540, height: 960 },
		// the guest's sound card, played through Web Audio: the browser starts
		// it at the first click, tap or key press
		sound: audio,
		...(vdec.length ? { vdec: true } : {}),
		...(netSpec ? { net: netSpec } : {}),
		log: (m) => log(`kernel: ${m}`),
		// a saved session instead of a boot: its memory goes to the worker (read for this boot only)
		...(restore ? { restore, transferRestore: true } : {}),
	});
	let vm = null;
	if (resume) {
		ui.stage("Resuming the saved session…", 10);
		const t = performance.now();
		try {
			vm = await machine(data, resume.snap);
			log(`session: resumed in ${((performance.now() - t) / 1000).toFixed(1)} s`);
		} catch (e) {
			// another kernel build, a disk written since, other devices: the SDK says which
			log(`session: not resumed (${e?.message || e}); discarded, booting cold`);
			await session.clear();
		}
	}
	if (!vm) {
		ui.stage("Starting the Linux kernel…", 8);
		// after a refused restore, a disk spec of its own (that one went to the worker)
		vm = await machine(resume ? await dataDisk({ ...start, channel: cloud.channel }) : data);
		resume = null;
	}
	log(`${resume ? "resumed" : "booted"} (transport ${vm.transport})`);
	if (!resume) ui.stage("Starting the Linux kernel…", 14);
	const box = document.getElementById("screen-box");
	const canvas = document.getElementById("screen");
	const stage = document.getElementById("wl-stage");
	let wl = { active: false, commits: 0, gpuCommits: 0, gpuImages: 0, shmReads: 0, activeWin: null };
	const st = paint(vm, canvas, () => wl.active);
	if (useWayland) wl = attachWayland(vm, box, stage, canvas, (active) => { if (!active) st.kick(); });
	wireInput(vm, box);
	autotaps(vm);
	// The app flushes the guest's disks on quit and when hidden (KW.sync()).
	window.KW = { ...window.KW, started: true, sync: (opts) => vm.sync(opts), stats: () => vm.stats(), wayland: () => ({ ...wl, activeWin: !!wl.activeWin }), audio: () => audio.stats(), vdec: () => vm.vdec?.stats ?? null };
	watchVideo(vm);

	// Format concise JIT and block I/O telemetry from vm.stats().
	const fmtStats = () => {
		const s = vm.stats();
		const j = s?.jit, b = s?.block;
		const mb = (n) => ((n || 0) / 1048576).toFixed(1);
		const jit = j ? `compiled=${j.compiled} live=${j.live} ret=${j.retained}/${j.maxRetained} nudge=${j.gcNudges} ref=${j.refused} ms=${Math.round(j.compileMs || 0)}` : "none";
		const blk = b ? `r=${b.reads}(${mb(b.bytesRead)}M) w=${b.writes}(${mb(b.bytesWritten)}M) f=${b.flushes}` : "none";
		const wls = useWayland ? ` wl={act=${wl.active ? 1 : 0} c=${wl.commits} gpu=${wl.gpuImages}/${wl.gpuCommits} shm=${wl.shmReads}}` : "";
		return `jit={${jit}} blk={${blk}}${wls}`;
	};

	// exec as root; `timeout` is how long to wait for the guest's terminal
	// server (connect and handshake), not for the program
	const exec = (cmd, opts = {}) => vm.exec("sh", ["-c", cmd], { user: "root", timeout: 300_000, ...opts });
	// Tests: run a command in the guest as root (KW.exec("cmd") -> { exitCode, stdout, stderr })
	window.KW.exec = (cmd, opts) => exec(cmd, opts).then(({ exitCode, stdout, stderr }) => ({ exitCode, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }));
	// The bring-up scripts into the guest, then Android's init in the background.
	// A resumed machine has them, some running (not written over), but not
	// android-session.sh, which this page's may change.
	const vdecChanged = !!resume && codec2 && (resume.meta.vdec ?? "") !== vdec.join(",");
	for (const name of resume ? ["android-session.sh", ...(vdecChanged ? ["android-media.sh", "android-vdec.so.gz"] : [])] : SCRIPTS) {
		const res = await fetch(`./scripts/${name}`, { cache: "no-cache" });
		const input = name.endsWith(".gz") ? new Uint8Array(await res.arrayBuffer()) : await res.text();
		// A missing file comes back as the page (the single-page fallback): copying that would break the guest quietly
		// (a .gz that is HTML left the media stub empty, so video could not decode).
		const gz = typeof input !== "string" && input[0] === 0x1f && input[1] === 0x8b;
		if (!res.ok || (name.endsWith(".gz") ? !gz : /^\s*<(!doctype|html)/i.test(input))) {
			log(`copy ${name}: the server sent ${res.status} ${res.headers.get("content-type") ?? ""}, not the file; skipped`);
			continue;
		}
		const r = await exec(`mkdir -p /mnt/host && cat > /mnt/host/${name} && chmod 755 /mnt/host/${name}`, { input });
		if (r.exitCode !== 0) log(`copy ${name}: exit ${r.exitCode} ${r.stderr}`);
	}
	// Resolved when Android's boot has completed (the ready check below)
	let markReady;
	const androidReady = new Promise((r) => { markReady = r; });
	androidReady.then(() => { androidReady.done = true; });
	const installApks = wireApkInstall(exec, box, androidReady);
	wireOnDemandWebView(exec, androidReady, installApks);
	for (const id of ["apk-pick", "apk-fab"]) {
		const el = document.getElementById(id);
		if (el) el.disabled = false;
	}
	// installapk=URL@S (tests): install the APK at URL S seconds after boot,
	// as a dropped file would be
	// (several: URL@S;URL@S)
	for (const t of (q.get("installapk") || "").split(";").filter(Boolean)) {
		const ia = /^(.+)@(\d+)$/.exec(t);
		if (ia) setTimeout(async () => {
			const res = await fetch(ia[1]);
			const name = decodeURIComponent(new URL(ia[1], location.href).pathname.split("/").pop());
			installApks([new File([await res.blob()], name)]);
		}, Number(ia[2]) * 1000);
	}
	log(resume ? "starting Android's display path" : "scripts in the guest; starting Android's init");
	ui.stage("Starting system services…", 20, 92);
	// Ready: Android says its boot completed (then a moment for the launcher to draw).
	// One probe at a time. The old 2s poll started a new shell even when the last
	// getprop was still running, and the page logged nothing until this flipped.
	const probeCmd = "IPID=$(ps -o pid,args | awk '$2 == \"/system/bin/init\" && $3 == \"second_stage\" {print $1; exit}'); " +
		"if [ -z \"$IPID\" ]; then echo NOINIT; exit 0; fi; " +
		"timeout 8 nsenter -t \"$IPID\" -m -p -u -r -w /system/bin/getprop | " +
		"grep -E '^\\[(sys\\.boot_completed|init\\.svc\\.(zygote|system_server|surfaceflinger|bootanim))\\]:'";
	const watchBoot = async () => {
		if (androidReady.done) return;
		let text = "";
		try {
			const r = await exec(probeCmd, { timeout: 20_000 });
			text = String(r?.stdout || "");
		} catch (e) {
			log(`boot: probe failed (${e?.message || e}); ${fmtStats()}`);
			if (!androidReady.done) setTimeout(watchBoot, 10_000);
			return;
		}
		const props = {};
		for (const line of text.split("\n")) {
			const m = /^\[([^\]]+)\]: \[([^\]]*)\]/.exec(line.trim());
			if (m) props[m[1]] = m[2];
		}
		const svc = (n) => props[`init.svc.${n}`] || "down";
		if (props["sys.boot_completed"] === "1") {
			log("Android is ready (boot completed)");
			markReady();
			// nettest=1 (tests): Android's network report into the page's log
			if (q.get("nettest")) setTimeout(() => exec("NET_LOG=6 /mnt/host/android-net.sh")
				.then((r) => log(`nettest:\n${r.stdout}${r.stderr}`)), Number(q.get("nettest")) * 1000 || 20_000);
			ui.stage("Almost there…", 96);
			setTimeout(() => ui.ready(), 1500);
			return;
		}
		const noinit = text.includes("NOINIT");
		if (!text.trim()) log(`boot: no status yet; ${fmtStats()}`);
		else {
			if (noinit) ui.detail("Starting Android…");
			else if (svc("system_server") === "running") ui.detail("Starting the home screen…");
			else if (svc("zygote") === "running" || svc("surfaceflinger") === "running") ui.detail("Starting system services…");
			log(`boot: ${noinit ? "init not up yet" : `zygote=${svc("zygote")} system_server=${svc("system_server")} surfaceflinger=${svc("surfaceflinger")} bootanim=${svc("bootanim")}`}; ${fmtStats()}`);
		}
		if (!androidReady.done) setTimeout(watchBoot, 10_000);
	};
	// headless=1 (a resume only): start the allocator and media.swcodec, not the
	// display or the framework, which take minutes to start again; enough for the
	// app_process64 benches of docs/video-perf. KW.wake() starts the rest.
	const headless = !!resume && q.get("headless") === "1";
	if (!headless) setTimeout(watchBoot, 8_000);
	const wait = Number(q.get("wait") || 1800);
	const wake = (what = "") => exec(`ANDROID_WAYLAND=${useWayland ? 1 : 0} /mnt/host/android-session.sh wake ${what}`, { timeout: 60_000 });
	window.KW.wake = () => wake().then((r) => String(r.stdout || r.stderr).trim());
	if (resume) {
		// Android resumed with its display path stopped (Suspend): start it. Once the
		// guest answers the session is used up, since the machine writes /data again.
		const { saved: at } = resume.meta;
		// The session was saved on a browser that decodes other codecs: the guest's decoders for this one,
		// while media.swcodec and the framework are still stopped.
		const redo = vdecChanged
			? exec(`UNDROID_VDEC=${vdec.join(",")} /mnt/host/android-media.sh vdec-update`, { timeout: 60_000 })
				.then((r) => log(`session: saved with video decoders "${resume.meta.vdec ?? ""}", this browser has "${vdec.join(",")}": ${String(r.stdout || r.stderr).trim()}`))
				.catch((e) => log(`session: video decoders: ${e?.message || e}`))
			: Promise.resolve();
		redo.then(() => wake(headless ? "media" : "")).then((r) => {
			log(`session: ${headless ? "headless: allocator and codecs" : "display path"} started (${String(r.stdout || r.stderr).trim().split("\n").join(", ")})`);
			if (headless) {
				log("headless: Android's display stays off; KW.wake() starts it and the framework");
				markReady();
				ui.ready();
			}
			return session.clear(at);
		}).catch((e) => log(`session: wake: ${e?.message || e}`));
	} else {
		exec(`LOG_LINES=1 ANDROID_WAYLAND=${useWayland ? 1 : 0} UNDROID_CODEC2=${codec2 ? 1 : 0} UNDROID_VDEC=${vdec.join(",")} /mnt/host/android-init.sh ${wait} > /tmp/init-report.txt 2>&1`)
			.then((r) => log(`android-init.sh ended: exit ${r.exitCode}`)).catch((e) => log(`init: ${e}`));
	}
	wireSuspend({ vm, exec, wake, want, ready: androidReady });
	vm.gl?.ready?.then((r) => log(`GL renderer: ${r}`)).catch((e) => log(`GL: ${e}`));
}

// idle=1: draw the page and do not boot
if (q.get("idle") === "1") log("idle: not booting");
else main().catch((e) => {
	log(`error: ${e?.stack || e}`);
	ui.error("Android could not start", String(e?.message || e));
});
