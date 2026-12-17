#!/system/bin/sh
# One-shot persistent package debloat, system settings hardening, and ART ARM64 native AOT compilation
# for TechNexion EDM-G-IMX8MP Android 16 Boardfarm Kiosk.
set -u

echo "=== 1. DISABLING UNNECESSARY PACKAGES ==="
PACKAGES="
com.android.phone
com.android.phone.auto_generated_characteristics_rro
com.android.providers.telephony.auto_generated_characteristics_rro
com.android.se
com.android.bluetoothmidiservice
com.android.uwb.resources
com.android.compos.payload
com.android.microdroid.empty_payload
com.android.virtualmachine.res
com.android.captiveportallogin
com.android.hotspot2.osulogin
com.android.cts.ctsshim
com.android.cts.priv.ctsshim
com.android.documentsui
com.android.htmlviewer
com.android.internal.display.cutout.emulation.corner
com.android.internal.display.cutout.emulation.double
com.android.internal.display.cutout.emulation.hole
com.android.internal.display.cutout.emulation.tall
com.android.internal.display.cutout.emulation.waterfall
com.android.localtransport
com.android.mtp
com.android.pacprocessor
com.android.proxyhandler
com.android.providers.downloads
com.android.providers.downloads.ui
com.android.role.notes.enabled
com.android.safetycenter.resources
com.android.storagemanager
com.android.systemui.accessibility.accessibilitymenu
com.android.theme.font.notoserifsource
com.android.vpndialogs
"

DISABLED_COUNT=0
for pkg in $PACKAGES; do
    if pm list packages -e | grep -qx "package:$pkg"; then
        pm disable-user --user 0 "$pkg" >/dev/null 2>&1 && DISABLED_COUNT=$((DISABLED_COUNT + 1))
        am force-stop "$pkg" >/dev/null 2>&1 || true
    fi
done
echo "Disabled $DISABLED_COUNT unnecessary enabled packages."

# Stop idle background apps that stay enabled for admin fallback
for idle_pkg in com.android.settings com.android.keychain com.android.launcher3 android.ext.services; do
    am force-stop "$idle_pkg" >/dev/null 2>&1 || true
done
svc bluetooth disable >/dev/null 2>&1 || true

echo "=== 2. APPLYING PERSISTENT GLOBAL/SECURE SETTINGS & PROPS ==="
setprop persist.logd.logpersistd ""
setprop persist.logd.size 65536
setprop persist.traced.enable 0
setprop persist.traced_perf.enable 0
setprop persist.heapprofd.enable 0
setprop persist.profcollectd.enabled false
setprop persist.device_config.mglru_native.lru_gen_config all
setprop persist.device_config.lmkd_native.swap_util_max 85
setprop persist.wm.extensions.enabled false
setprop persist.sys.lmk.reportkills false
setprop persist.log.tag.NxpGralloc W
setprop persist.log.tag.WindowManager W
setprop persist.log.tag.WindowManagerShell W
setprop persist.log.tag.ShellDesktopMode W

settings put global bluetooth_on 0
settings put global window_animation_scale 0
settings put global transition_animation_scale 0
settings put global animator_duration_scale 0
settings put global disable_window_blurs 1
settings put global wifi_scan_always_enabled 0
settings put global ble_scan_always_enabled 0
settings put global wifi_wakeup_enabled 0
settings put global network_recommendations_enabled 0
settings put global captive_portal_mode 0
settings put global art_verifier_verify_debuggable 0
settings put global verifier_verify_adb_installs 0
settings put global package_verifier_enable 0
settings put global activity_starts_logging_enabled 0
settings put global smart_replies_enabled 0
settings put global smart_illuminate_enabled 0
settings put secure immersive_mode_confirmations confirmed

echo "=== 3. AOT COMPILING CRITICAL PACKAGES TO NATIVE ARM64 (SPEED) ==="
for target in \
    com.android.webview \
    com.technexion.boardfarmkiosk \
    com.technexion.hermesagent \
    app.v2c.ime \
    com.android.systemui \
    com.android.networkstack \
    com.android.providers.settings \
    org.chromium.webview_shell; do
    echo -n "Compiling $target (-m speed -f): "
    cmd package compile -m speed -f "$target" 2>&1 || true
done

echo "=== 4. VERIFYING DEXOPT STATUS ==="
for target in com.android.webview com.technexion.boardfarmkiosk com.technexion.hermesagent com.android.systemui; do
    dumpsys package "$target" | grep -A 3 "  \[$target\]" | head -n 4
done
