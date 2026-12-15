# Handover: Hermes mic / Dictate on Boardfarm WebView kiosk

**Update:** 2026-12-15 (SPA loopback PASS; mic probe/warm push for I20017 re-verify)  
**Branch:** `cursor/android-webview-perf-0094`  
**Board:** EDM-G-IMX8MP (Android 16), serial `041c30009a203fa1`, IP `10.20.31.28/23`  
**Hermes upstream:** `http://10.20.30.205:9120` (user `admin`; password via `/data/local/tmp/hermes-pass` mode **644** — do **not** commit)  
**Dashboard:** `http://10.20.30.205:4000`  
**ADB:** `D:\tmp\android-sdk\platform-tools\adb.exe`  
**Root:** `su 0`  
**PR:** https://github.com/hsinchi-yen/TestFarmDashBoard/pull/2  

---

## Goal

Hermes 輸入框右側的 microphone / Dictate / 語音輸入在 Boardfarm kiosk WebView（loopback `http://127.0.0.1:9120`）上可用。

---

## Status

| Item | Status |
|------|--------|
| Dashboard / Config / UI lag fix | OK |
| Loopback SPA paint (not about:blank) | **PASS** on device (d054da5 + 2353d64) |
| Auto-login via pass file | OK when file mode **644** (600 → unreadable; su-cat fallback added) |
| Mic / Dictate | **Next verify** — UI visible; prior taps missed PermissionRequest. New build auto-probes getUserMedia |
| Companion hermes-agent on :9120 | EADDRINUSE if kiosk holds port — now reuses existing loopback listener |

---

## Mic path (this push)

Hermes requires a secure context (`navigator.mediaDevices`); `http://127.0.0.1` is the intended origin.

Code changes:

1. **`MicAccess`** — log `RECORD_AUDIO` / `onPermissionRequest` grant-deny; UI-thread grant; chmod 644 on WebView flag files; after Hermes DOM ready run `probeAndWarm` JS (`isSecureContext`, `mediaDevices`, auto `getUserMedia` to exercise PermissionRequest without manual tap).
2. **`HermesAutoLogin`** — if pass file is mode 600, fall back to `su 0 cat`.
3. **`LocalLoopbackProxy`** — on `EADDRINUSE`, reuse existing `127.0.0.1:9120` if already accepting (kiosk + companion coexistence).

---

## Board verify — mic focused (I20017)

```powershell
cd <TestFarmDashBoard checkout>
git fetch origin cursor/android-webview-perf-0094
git checkout cursor/android-webview-perf-0094
git pull
powershell -ExecutionPolicy Bypass -File android\kiosk\build.ps1

$adb = 'D:\tmp\android-sdk\platform-tools\adb.exe'
& $adb -s 041c30009a203fa1 push android\kiosk\build\boardfarm-kiosk.apk /data/local/tmp/
& $adb -s 041c30009a203fa1 shell su 0 pm install -r -d /data/local/tmp/boardfarm-kiosk.apk
# password: write then chmod 644 (do not log value)
# echo -n 'THE_PASSWORD' | & $adb -s 041c30009a203fa1 shell su 0 tee /data/local/tmp/hermes-pass > $null
& $adb -s 041c30009a203fa1 shell su 0 chmod 644 /data/local/tmp/hermes-pass
& $adb -s 041c30009a203fa1 shell su 0 kill -9 $( & $adb -s 041c30009a203fa1 shell pidof com.technexion.boardfarmkiosk )
Start-Sleep -Seconds 3
& $adb -s 041c30009a203fa1 shell su 0 am start -n com.technexion.boardfarmkiosk/.KioskActivity
# Hermes tab ~ [365,38]
& $adb -s 041c30009a203fa1 logcat -d -s BoardfarmKiosk:I BoardfarmLoopback:I BoardfarmMic:I BoardfarmConsole:I HermesAutoLogin:I chromium:E *:S
```

**Mic PASS criteria:**

1. `BoardfarmMicProbe` console/log shows `secure:true` and `md:true` on `http://127.0.0.1:9120/`.
2. `BoardfarmMic: onPermissionRequest` + `grant AUDIO_CAPTURE` (from auto warm and/or manual Dictate tap).
3. `BoardfarmMicProbe gUM ok` (or manual Dictate records / no secure-connection toast).
4. Optional: tap Dictate and confirm no “needs secure connection” / “runtime does not support microphone” toast.

---

## Notes

- Do not apply `v2c-config.tn-lan.toml` until mic path is done.
- Abandoned HTTPS proxy files may remain unused.
- Passwords never in git.
