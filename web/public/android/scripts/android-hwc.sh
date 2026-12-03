#!/bin/sh
# Guest: our composer module's log, the allocator's and surfaceflinger's
# errors (logcat -s, so nothing else crowds them out).
IPID=$(ps -o pid,args | awk '$2 == "/system/bin/init" && $3 == "second_stage" {print $1; exit}')
CH="nsenter -t $IPID -m -p -u -r -w"
echo "=== sys.use_memfd=$($CH /system/bin/getprop sys.use_memfd)"
echo "=== hwc-unkernel / HWComposer / gralloc:"
timeout 20 $CH /system/bin/logcat -d -b all -v time -s hwc-unkernel:* HWComposer:* minigbm:* cros_gralloc:* \
	AllocatorService:* gralloc4:* GraphicBufferAllocator:* Gralloc4:* 2>/dev/null | grep -v ld.config \
	| awk '{k=$0; sub(/^[0-9-]+ [0-9:.]+ /,"",k); gsub(/\( *[0-9]+\)/,"",k); if (!seen[k]++) print}' | cut -c1-200 | head -${H:-50}
echo "=== surfaceflinger E/W:"
timeout 20 $CH /system/bin/logcat -d -v time -s SurfaceFlinger:W RenderEngine:W 2>/dev/null | grep -v ld.config \
	| awk '{k=$0; sub(/^[0-9-]+ [0-9:.]+ /,"",k); gsub(/\( *[0-9]+\)/,"",k); if (!seen[k]++) print}' | cut -c1-200 | head -25
echo "=== everything the composer process logged:"
CP=$($CH /system/bin/pidof android.hardware.graphics.composer@2.4-service)
timeout 20 $CH /system/bin/logcat -d -b all -v time --pid=$CP 2>/dev/null | grep -v ld.config \
	| awk '{k=$0; sub(/^[0-9-]+ [0-9:.]+ /,"",k); gsub(/\( *[0-9]+\)/,"",k); if (!seen[k]++) print}' | cut -c1-200 | head -40
echo "=== surfaceflinger's allocation/import errors:"
SP=$($CH /system/bin/pidof surfaceflinger)
timeout 20 $CH /system/bin/logcat -d -b all -v time --pid=$SP '*:W' 2>/dev/null | grep -v ld.config \
	| awk '{k=$0; sub(/^[0-9-]+ [0-9:.]+ /,"",k); gsub(/\( *[0-9]+\)/,"",k); if (!seen[k]++) print}' | cut -c1-200 | head -30
