#!/system/bin/sh
# Installs /vendor/etc/init/boardfarm-perf.rc and /vendor/bin/boardfarm-perf-boot.sh
# Requires adb root + adb disable-verity (once) + adb remount on Android 16 userdebug.
set -eu

SRC_SH=/data/local/tmp/boardfarm-perf-boot.sh
DST_SH=/vendor/bin/boardfarm-perf-boot.sh
DST_RC=/vendor/etc/init/boardfarm-perf.rc

if [ ! -f "$SRC_SH" ]; then
    echo "missing $SRC_SH" >&2
    exit 1
fi

tr -d '\015' < "$SRC_SH" > "$DST_SH"
chmod 755 "$DST_SH"
chown root:shell "$DST_SH"
chcon u:object_r:vendor_file:s0 "$DST_SH" 2>/dev/null || true

cat > "$DST_RC" <<'EOF'
on early-init
    # Skip bootanimation entirely to free GPU + CPU + DDR bandwidth during boot
    setprop debug.sf.nobootanimation 1
    setprop debug.sf.latch_unsignaled 1
    setprop debug.sf.auto_latch_unsignaled 1
    setprop log.tag.NxpGralloc W
    setprop log.tag.WindowManager W
    setprop log.tag.WindowManagerShell W
    setprop log.tag.ShellDesktopMode W

on early-boot
    write /sys/bus/platform/drivers/galcore/gpu3DClockScale 64
    write /sys/bus/platform/drivers/galcore/gpu3DMinClock 64
    start boardfarm_perf_early

on property:sys.boot_completed=1
    start boardfarm_perf_boot

service boardfarm_perf_early /system/bin/sh /vendor/bin/boardfarm-perf-boot.sh early
    class core
    user root
    group root system
    disabled
    oneshot
    seclabel u:r:su:s0

service boardfarm_perf_boot /system/bin/sh /vendor/bin/boardfarm-perf-boot.sh boot_completed
    class late_start
    user root
    group root system wifi
    disabled
    oneshot
    seclabel u:r:su:s0
EOF

chmod 644 "$DST_RC"
chown root:root "$DST_RC"
chcon u:object_r:vendor_configs_file:s0 "$DST_RC" 2>/dev/null || true
sync
echo "Installed $DST_RC and $DST_SH"
