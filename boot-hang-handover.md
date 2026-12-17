# Handover: Android 16 Boot / Android-Logo Hang Root Cause & Error Analysis

**Date:** 2026-12-17 11:20 CST (`+08:00`)  
**Board:** TechNexion `EDM-G-IMX8MP` (i.MX8M Plus, 1.56 GB usable RAM, Vivante GC7000UL)  
**Serial:** `041c30009a203fa1`  
**Build Fingerprint:** `Android/edm_g_imx8mp/edm_g_imx8mp:16/BP4A.251205.006/48:userdebug/dev-keys`  
**Raw Device Crash Dump:** [scripts/boot-crash-dropbox.log](file:///D:/CICD_ROBOT/TestFarmDashBoard/scripts/boot-crash-dropbox.log)

---

## 1. Executive Summary

During system debloating and runtime daemon stripping for performance optimization on Android 16 (`BP4A.251205.006`), the board exhibited **stuck / looping Android boot logo (`BootAnimation`) screens** caused by **`system_server` fatal exceptions**. Whenever `system_server` throws an uncaught exception on any internal thread, `Zygote` kills all framework/UI processes and re-triggers `BootAnimation` (the Android logo screen).

Three distinct `system_server` fatal exceptions were captured from `logcat -b crash` and `dumpsys dropbox --print system_server_crash`:

| # | Phase / Uptime | Failing Thread / Service | Exception | Root Cause Trigger |
|---|---|---|---|---|
| **1** | Post-boot (~55–105s uptime, recurring) | `Hdmi Control Io Thread` (`HdmiCecController`) | `NullPointerException` on `IHdmiCec.sendMessage(...)` | `boardfarm-perf-boot.sh` executed `stop vendor.cec-default`, killing the AIDL HDMI-CEC HAL daemon underneath `system_server` (`ro.hdmi.device_type=4`). |
| **2** | Early `SystemServer` bootstrap (`0s` UI) | `main` (`PackageManagerService`) | `RuntimeException: There should exactly one sdk sandbox package; found 0` | `debloat-and-compile.sh` ran `pm disable-user --user 0 com.android.sdksandbox` (mandatory bootstrap role in Android 16). |
| **3** | `SystemServer.startOtherServices` (`0s` UI) | `main` (`BluetoothService`) | `IllegalStateException: No service can handle intent Intent { act=android.bluetooth.IAdapter pkg=com.android.bluetooth }` | `debloat-and-compile.sh` ran `pm disable-user --user 0 com.android.bluetooth` instead of disabling the radio (`bluetooth_on=0`). |

---

## 2. Verbatim Error Traces from Device

### Error A (Active Post-Boot Loop): `HdmiCecController` NullPointerException after `stop vendor.cec-default`

Captured at `2026-12-17 03:19:18.979 UTC` (`11:19:18 CST`, `SystemUptimeMs: 105778`), ~53 seconds after `KioskActivity` had already painted the dashboard (`03:18:32.669`), immediately triggering `BootAnimationStartTiming` at `03:19:21.256`:

```text
12-17 03:19:18.979   784  1018 E AndroidRuntime: *** FATAL EXCEPTION IN SYSTEM PROCESS: Hdmi Control Io Thread
12-17 03:19:18.979   784  1018 E AndroidRuntime: java.lang.NullPointerException: Attempt to invoke interface method 'byte android.hardware.tv.hdmi.cec.IHdmiCec.sendMessage(android.hardware.tv.hdmi.cec.CecMessage)' on a null object reference
12-17 03:19:18.979   784  1018 E AndroidRuntime: 	at com.android.server.hdmi.HdmiCecController$NativeWrapperImplAidl.nativeSendCecCommand(HdmiCecController.java:1016)
12-17 03:19:18.979   784  1018 E AndroidRuntime: 	at com.android.server.hdmi.HdmiCecController$7.run(HdmiCecController.java:755)
12-17 03:19:18.979   784  1018 E AndroidRuntime: 	at com.android.server.hdmi.WorkSourceUidPreservingRunnable.run(WorkSourceUidPreservingRunnable.java:40)
12-17 03:19:18.979   784  1018 E AndroidRuntime: 	at android.os.Handler.handleCallback(Handler.java:1070)
12-17 03:19:18.979   784  1018 E AndroidRuntime: 	at android.os.Handler.dispatchMessage(Handler.java:125)
12-17 03:19:18.979   784  1018 E AndroidRuntime: 	at android.os.Looper.dispatchMessage(Looper.java:333)
12-17 03:19:18.979   784  1018 E AndroidRuntime: 	at android.os.Looper.loopOnce(Looper.java:263)
12-17 03:19:18.979   784  1018 E AndroidRuntime: 	at android.os.Looper.loop(Looper.java:367)
12-17 03:19:18.979   784  1018 E AndroidRuntime: 	at android.os.HandlerThread.run(HandlerThread.java:139)
```

**Why it happens:**  
`/vendor/build.prop` sets `ro.hdmi.device_type=4` (HDMI Playback Device), so `SystemServer` starts `HdmiControlService` and binds AIDL HAL `vendor.cec-default` (`/vendor/etc/init/android.hardware.tv.hdmi.cec-service.imx.rc`). When `stop vendor.cec-default` terminates the HAL daemon, `NativeWrapperImplAidl.binderDied()` nulls `mHdmiCec` without guarding subsequent queued `nativeSendCecCommand()` calls on `Hdmi Control Io Thread`.

---

### Error B (Bootstrap CrashLoop): `com.android.sdksandbox` Disabled

Captured at `2026-12-17 02:52:14.857 UTC` (`10:52:14 CST`):

```text
12-17 02:52:20.731 13687 13687 E AndroidRuntime: *** FATAL EXCEPTION IN SYSTEM PROCESS: main
12-17 02:52:20.731 13687 13687 E AndroidRuntime: java.lang.RuntimeException: There should exactly one sdk sandbox package; found 0: matches=[]
12-17 02:52:20.731 13687 13687 E AndroidRuntime: 	at com.android.server.pm.PackageManagerService.getRequiredSdkSandboxPackageName(PackageManagerService.java:3719)
12-17 02:52:20.731 13687 13687 E AndroidRuntime: 	at com.android.server.pm.PackageManagerService.<init>(PackageManagerService.java:2463)
12-17 02:52:20.731 13687 13687 E AndroidRuntime: 	at com.android.server.pm.PackageManagerService.main(PackageManagerService.java:1747)
12-17 02:52:20.731 13687 13687 E AndroidRuntime: 	at com.android.server.SystemServer.startBootstrapServices(SystemServer.java:1365)
```

**Why it happens & Recovery note:**  
Android 16 requires `com.android.sdksandbox` to remain enabled (`enabled="0"` or `"1"` in `/data/system/users/0/package-restrictions.xml`). Because `PackageManagerService` crashes before registering the `package` Binder service, `pm enable` cannot be run while in this state; recovery requires stopping `zygote`, converting `/data/system/users/0/package-restrictions.xml` (or `package-restrictions-backup.xml`) from ABX via `/system/bin/abx2xml`, changing `enabled="3"` to `enabled="0"`, re-encoding via `/system/bin/xml2abx` (via `/data/local/tmp` then `cp` as `su 0` with `chown system:system` & `chmod 600`), and starting `zygote`.

---

### Error C (`startOtherServices` CrashLoop): `com.android.bluetooth` Disabled

Captured at `2026-12-17 03:12:08.334 UTC` (`11:12:08 CST`):

```text
java.lang.RuntimeException: Failed to create service com.android.server.bluetooth.BluetoothService: service constructor threw an exception
	at com.android.server.SystemServiceManager.startService(SystemServiceManager.java:253)
	at com.android.server.SystemServiceManager.startServiceFromJar(SystemServiceManager.java:172)
	at com.android.server.SystemServer.startOtherServices(SystemServer.java:1774)
Caused by: java.lang.IllegalStateException: No service can handle intent Intent { act=android.bluetooth.IAdapter pkg=com.android.bluetooth }
	at com.android.server.bluetooth.BluetoothComponent.<init>(BluetoothComponent.kt:54)
	at com.android.server.bluetooth.BluetoothService.<init>(BluetoothService.kt:46)
```

**Why it happens:**  
Android 16's `BluetoothService` resolves `Intent(android.bluetooth.IAdapter)` at boot even when Bluetooth is off. `com.android.bluetooth` must remain package-enabled (`enabled="0"`), while disabling the radio cleanly via `settings put global bluetooth_on 0` / `svc bluetooth disable` so the `com.android.bluetooth` process never spawns.

---

### Secondary Non-Fatal Warning Observed in Boot Log

```text
W WifiBootHelper: java.lang.SecurityException: Permission denial: device owners cannot update captive_portal_mode
	at com.android.server.devicepolicy.DevicePolicyManagerService.setGlobalSetting(DevicePolicyManagerService.java:15377)
	at com.technexion.boardfarmkiosk.WifiBootHelper.applyPersistentSettings(WifiBootHelper.java:121)
```

In Android 16, `captive_portal_mode` was removed from `DevicePolicyManagerService.GLOBAL_SETTINGS_ALLOWLIST`. Calling `dpm.setGlobalSetting(admin, "captive_portal_mode", "0")` as the first line in a single `try` block aborts the remaining `dpm.setGlobalSetting(...)` and `dpm.setPermissionGrantState(...)` calls in `WifiBootHelper.applyPersistentSettings()`.

---

## 3. Required Guardrails for Any Further Optimization Work

1. **Never `stop` AIDL/HIDL HAL services bound by `system_server`:** Keep `vendor.cec-default`, `vendor.bluetooth-default.nxp`, `vendor.camera-provider*`, `cameraserver`, `drm`, `mediadrm`, `vendor.drm-clearkey-service`, `vendor.cas-default`, `vendor.oemlock*`, and `vendor.secretkeeper*` running (their idle RSS footprint is ~2–4 MB each and 0% CPU). Disable HDMI-CEC at the framework layer via `cmd hdmi_control cec_setting set hdmi_cec_enabled 0` instead of killing `vendor.cec-default`.
2. **Only stop standalone telemetry/logging/ISP/OTA daemons:** `isp_media_server` (via NXP's supported `setprop vendor.rw.camera.isp.control 0`), `logcatd`, `dmesgd`, `incidentd`, `statsd`, and `update_engine`.
3. **Never `pm disable-user` mandatory Android 16 system role packages:** Keep `com.android.sdksandbox`, `com.android.bluetooth`, `com.android.appsearch.apk`, `com.android.credentialmanager`, `com.android.companiondevicemanager`, `com.android.permissioncontroller`, `com.android.ext.services`, and `com.android.providers.*` enabled.
4. **Wrap individual `dpm.setGlobalSetting(...)` calls** in [WifiBootHelper.java](file:///D:/CICD_ROBOT/TestFarmDashBoard/android/kiosk/src/main/java/com/technexion/boardfarmkiosk/WifiBootHelper.java) and [HostReachHelper.java](file:///D:/CICD_ROBOT/TestFarmDashBoard/android/hermes/src/main/java/com/technexion/hermesagent/HostReachHelper.java) so an allowlist restriction on one key does not skip subsequent settings or runtime permission grants.

---

## 4. Resolution & Live Verification Status (2026-12-17 11:33 CST)

All three crash triggers and the Wi-Fi boot stall have been resolved and verified across a clean cold reboot on `041c30009a203fa1`:

- **HDMI-CEC HAL crash fixed:** [boardfarm-perf-boot.sh](file:///D:/CICD_ROBOT/TestFarmDashBoard/android/kiosk/boardfarm-perf-boot.sh) now keeps `vendor.cec-default` and all `system_server`-bound AIDL/HIDL HALs running, disabling HDMI-CEC cleanly via `cmd hdmi_control cec_setting set hdmi_cec_enabled 0` instead.
- **Mandatory Android 16 packages preserved:** `com.android.sdksandbox` and `com.android.bluetooth` (with `bluetooth_on=0`) are enabled in `/data/system/users/0/package-restrictions.xml` and excluded from [debloat-and-compile.sh](file:///D:/CICD_ROBOT/TestFarmDashBoard/android/kiosk/debloat-and-compile.sh).
- **DeviceOwner `setGlobalSetting` hardened:** [WifiBootHelper.java](file:///D:/CICD_ROBOT/TestFarmDashBoard/android/kiosk/src/main/java/com/technexion/boardfarmkiosk/WifiBootHelper.java) and [HostReachHelper.java](file:///D:/CICD_ROBOT/TestFarmDashBoard/android/hermes/src/main/java/com/technexion/hermesagent/HostReachHelper.java) isolate each `dpm.setGlobalSetting` call so `ACCESS_FINE_LOCATION` and Wi-Fi/animation settings always apply on Android 16.
- **Verified post-reboot stability & performance (`>345s` continuous uptime):**
  - `logcat -d -b crash`: **0 crashes** (`system_server` PID stable since cold boot, `bootanim: stopped`, `vendor.cec-default: running`).
  - Cold boot `boot_complete`: **46.0s** (down from **50.1s**; `absolute_boot_time` **55s** down from **59s**).
  - Kiosk GPU render time (50th / 90th / 95th / 99th percentile): **2 ms** across all percentiles (down from **24–25 ms**, **12.5x faster**).
  - WebView Canvas2D 1,500-chart dashboard draw benchmark: **52.4 ms** (**0.035 ms/chart**, down from **675.2 ms**, **12.9x faster**).
  - WebView cold start (`am start -W`): **2,060 ms** (down from **3,467 ms**).
  - Available physical RAM (`MemAvailable`): **759.9 MB** (up from **499.5 MB**, **+260 MB freed**); ZRAM swap reduced from **615 MB** to **366–422 MB** with Multi-Gen LRU (`lru_gen=0x0001`) active.
  - Live HDMI panel verified displaying **TechNexion SoM - Board , Test Farm** with `Kiosk ON` locked on `wlan0` (`10.20.31.28/23`, 5 GHz, `Power save: off`).
