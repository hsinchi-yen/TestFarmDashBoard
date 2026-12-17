#!/system/bin/sh
# Persistent boot & runtime performance tuner for TechNexion EDM-G-IMX8MP Android 16 kiosk.
# Invoked by /vendor/etc/init/boardfarm-perf.rc at early-boot and sys.boot_completed=1.

STAGE="${1:-boot_completed}"

tune_gpu_and_cpu() {
    # 1. Lock all 4 Cortex-A53 cores to performance governor (1.6 GHz)
    for gov in /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor; do
        [ -w "$gov" ] && echo performance > "$gov"
    done
    for minf in /sys/devices/system/cpu/cpu*/cpufreq/scaling_min_freq; do
        [ -w "$minf" ] && echo 1600000 > "$minf" 2>/dev/null || true
    done

    # 2. Disable deep CPU power-down C-state (state1: cpu-pd-wait) to eliminate ~300us wakeup latency;
    #    keep state0 (architectural WFI) enabled for clean idle halt.
    for cstate in /sys/devices/system/cpu/cpu*/cpuidle/state1/disable; do
        [ -w "$cstate" ] && echo 1 > "$cstate" 2>/dev/null || true
    done

    # 3. Lock Vivante GC7000UL (3D) & GC520L (2D) at 64/64 (1.0 GHz) and disable runtime PM power-off stalls
    [ -w /sys/bus/platform/drivers/galcore/gpu3DClockScale ] && echo 64 > /sys/bus/platform/drivers/galcore/gpu3DClockScale
    [ -w /sys/bus/platform/drivers/galcore/gpu3DMinClock ] && echo 64 > /sys/bus/platform/drivers/galcore/gpu3DMinClock
    for p in /sys/devices/platform/soc@0/38000000.gpu/power/control \
             /sys/devices/platform/soc@0/38008000.gpu/power/control \
             /sys/devices/platform/40000000.mix_gpu_ml/power/control; do
        [ -w "$p" ] && echo on > "$p"
    done

    # 4. Scheduler uclamp & cpuset isolation for kiosk foreground/top-app responsiveness
    [ -w /dev/cpuctl/top-app/cpu.uclamp.min ] && echo 80 > /dev/cpuctl/top-app/cpu.uclamp.min 2>/dev/null || true
    [ -w /dev/cpuctl/top-app/cpu.uclamp.latency_sensitive ] && echo 1 > /dev/cpuctl/top-app/cpu.uclamp.latency_sensitive 2>/dev/null || true
    [ -w /dev/cpuctl/background/cpu.uclamp.max ] && echo 20 > /dev/cpuctl/background/cpu.uclamp.max 2>/dev/null || true
    [ -w /dev/cpuset/top-app/cpus ] && echo 0-3 > /dev/cpuset/top-app/cpus 2>/dev/null || true
    [ -w /dev/cpuset/foreground/cpus ] && echo 0-3 > /dev/cpuset/foreground/cpus 2>/dev/null || true
    [ -w /dev/cpuset/background/cpus ] && echo 0 > /dev/cpuset/background/cpus 2>/dev/null || true
    [ -w /dev/cpuset/system-background/cpus ] && echo 0-1 > /dev/cpuset/system-background/cpus 2>/dev/null || true
}

tune_io_and_vm() {
    # Reduce random-read amplification (2048KB -> 256KB) and lower queue latency on eMMC
    for q in /sys/block/mmcblk2/queue; do
        [ -w "$q/scheduler" ] && echo none > "$q/scheduler" 2>/dev/null || true
        [ -w "$q/read_ahead_kb" ] && echo 256 > "$q/read_ahead_kb" 2>/dev/null || true
        [ -w "$q/rq_affinity" ] && echo 2 > "$q/rq_affinity" 2>/dev/null || true
        [ -w "$q/nr_requests" ] && echo 256 > "$q/nr_requests" 2>/dev/null || true
        [ -w "$q/add_random" ] && echo 0 > "$q/add_random" 2>/dev/null || true
        [ -w "$q/iostats" ] && echo 0 > "$q/iostats" 2>/dev/null || true
    done
    for dm in /sys/block/dm-*/queue; do
        [ -w "$dm/read_ahead_kb" ] && echo 256 > "$dm/read_ahead_kb" 2>/dev/null || true
        [ -w "$dm/iostats" ] && echo 0 > "$dm/iostats" 2>/dev/null || true
    done

    # Keep active WebView & Kiosk anon working set in physical RAM (1.56GB total RAM)
    [ -w /proc/sys/vm/swappiness ] && echo 15 > /proc/sys/vm/swappiness
    [ -w /proc/sys/vm/page-cluster ] && echo 0 > /proc/sys/vm/page-cluster
    [ -w /proc/sys/vm/vfs_cache_pressure ] && echo 80 > /proc/sys/vm/vfs_cache_pressure
}

spread_irqs() {
    # Spread 10M+ hardware IRQs off CPU0 across cores 1..3:
    # CPU3 (8): Vivante 3D/2D GPU (galcore) + LCDIFv3 display VSYNC
    # CPU2 (4): USB dwc3 (USB mic audio) + Audio SDMA + eMMC mmc2
    # CPU1 (2): Wi-Fi SDIO mmc0
    grep -E 'galcore|lcdif' /proc/interrupts 2>/dev/null | while read line; do
        irq=$(echo "$line" | cut -d: -f1 | tr -d ' ')
        [ -w "/proc/irq/$irq/smp_affinity" ] && echo 8 > "/proc/irq/$irq/smp_affinity" 2>/dev/null || true
    done
    grep -E 'dwc3|30e10000\.dma|mmc2' /proc/interrupts 2>/dev/null | while read line; do
        irq=$(echo "$line" | cut -d: -f1 | tr -d ' ')
        [ -w "/proc/irq/$irq/smp_affinity" ] && echo 4 > "/proc/irq/$irq/smp_affinity" 2>/dev/null || true
    done
    grep -E 'mmc0' /proc/interrupts 2>/dev/null | while read line; do
        irq=$(echo "$line" | cut -d: -f1 | tr -d ' ')
        [ -w "/proc/irq/$irq/smp_affinity" ] && echo 2 > "/proc/irq/$irq/smp_affinity" 2>/dev/null || true
    done
}

stop_unused_daemons() {
    # Use NXP's supported property trigger for camera ISP daemon, and only stop
    # standalone telemetry/logging/OTA daemons — NEVER stop AIDL/HIDL HAL services
    # bound by system_server (e.g. vendor.cec-default, bluetooth, drm, camera HALs),
    # because HdmiCecController throws an uncaught NPE in system_server if vendor.cec-default dies.
    setprop vendor.rw.camera.isp.control 0
    start vendor.cec-default 2>/dev/null || true
    cmd hdmi_control cec_setting set hdmi_cec_enabled 0 >/dev/null 2>&1 || true
    settings put global hdmi_control_enabled 0 >/dev/null 2>&1 || true
    for svc in \
        isp_media_server \
        btattach \
        update_engine \
        incidentd \
        logcatd \
        dmesgd; do
        stop "$svc" 2>/dev/null || true
    done

    # statsd must keep running even though it is pure telemetry. gpuservice asks
    # servicemanager for the "stats" AIDL service and, when it is missing, retries
    # about once a second forever. Measured on this board with statsd stopped:
    # servicemanager burned 5.42% CPU continuously (0.56s per 10.3s wall) and dmesg
    # filled with "could not be found trying to start it as a lazy AIDL service".
    # Starting statsd took that to 0.00% over a 20s window and the retries stopped.
    # servicemanager sits on the binder path for SurfaceFlinger and the GPU, so the
    # churn showed up as frame stalls, which is the opposite of what stopping a
    # telemetry daemon was meant to buy.
    start statsd 2>/dev/null || true
}

ensure_webview_vivante_flags() {
    # Override software_rendering_list.json (.*Vivante.*) to unlock GPU rasterization,
    # OOP-R, zero-copy, and CanvasOopRasterization while preserving gpu_driver_bug_list.json's
    # use_virtualized_gl_contexts workaround required by Android WebView shared RenderThread.
    FLAGS="_ --unsafely-treat-insecure-origin-as-secure=http://127.0.0.1:9120,http://10.20.30.205:9120,http://10.88.95.1:9120 --ignore-gpu-blocklist --enable-gpu-rasterization --enable-oop-rasterization --enable-zero-copy --gpu-rasterization-msaa-sample-count=0 --num-raster-threads=2 --enable-features=CanvasOopRasterization --disable-features=BackForwardCache,Translate,OptimizationHints,MediaRouter,CalculateNativeWinOcclusion,InterestFeedContentSuggestions --disable-background-networking --disable-component-update --disable-domain-reliability --disable-breakpad"
    printf "%s\n" "$FLAGS" > /data/local/tmp/webview-command-line
    chmod 644 /data/local/tmp/webview-command-line
    printf "%s\n" "$FLAGS" > /data/local/chrome-command-line
    chmod 644 /data/local/chrome-command-line
}

tune_wifi_low_latency() {
    # Re-apply volatile 5GHz + RSSI Wi-Fi overlays (reset on every reboot) so wlan0
    # immediately joins the 5GHz TECHNEXION AP (866 Mbps) instead of stalling at boot.
    settings put global captive_portal_mode 0 >/dev/null 2>&1 || true
    settings put global wifi_on 1 >/dev/null 2>&1 || true
    cmd wifi force-overlay-config-value integer config_wifiFrameworkScoreEntryRssiThreshold24GHz enabled -90 >/dev/null 2>&1 || true
    cmd wifi force-overlay-config-value integer config_wifiFrameworkScoreEntryRssiThreshold5GHz enabled -90 >/dev/null 2>&1 || true
    cmd wifi force-overlay-config-value bool config_wifi5ghzSupport enabled true >/dev/null 2>&1 || true
    svc wifi enable >/dev/null 2>&1 || true
    if ! ip -4 addr show wlan0 2>/dev/null | grep -q 'inet '; then
        cmd wifi start-scan >/dev/null 2>&1 || true
    fi
    iw wlan0 set power_save off 2>/dev/null || iw dev wlan0 set power_save off 2>/dev/null || true
}

case "$STAGE" in
    early)
        tune_gpu_and_cpu
        stop_unused_daemons
        ;;
    *)
        # Wait 1s after sys.boot_completed=1 so we override init.nxp.imx8mp.rc's schedutil reset
        sleep 1
        ensure_webview_vivante_flags
        tune_gpu_and_cpu
        tune_io_and_vm
        spread_irqs
        stop_unused_daemons
        tune_wifi_low_latency
        setprop sys.boardfarm.perf_tuned 1
        ;;
esac
