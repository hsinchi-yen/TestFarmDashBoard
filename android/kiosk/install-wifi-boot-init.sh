#!/system/bin/sh
# Run once from a PC with adb + root on the board:
#   adb push android/kiosk/setup-wifi-persist.sh /data/local/tmp/
#   adb push android/kiosk/install-wifi-boot-init.sh /data/local/tmp/
#   adb shell su 0 sh /data/local/tmp/install-wifi-boot-init.sh
set -eu

SRC_WIFI=/data/local/tmp/setup-wifi-persist.sh
INIT_RC=/vendor/etc/init/boardfarm-wifi.rc
INIT_SH=/vendor/bin/boardfarm-wifi-boot.sh

if [ ! -f "$SRC_WIFI" ]; then
  echo "missing $SRC_WIFI" >&2
  exit 1
fi

mount -o rw,remount /vendor
cp "$SRC_WIFI" "$INIT_SH"
chmod 755 "$INIT_SH"
cat >"$INIT_RC" <<'EOF'
service boardfarm-wifi-boot /vendor/bin/boardfarm-wifi-boot.sh
    class late_start
    user root
    group root system wifi
    oneshot
    seclabel u:r:shell:s0
EOF
chmod 644 "$INIT_RC"
sync
mount -o ro,remount /vendor
echo "installed $INIT_RC"