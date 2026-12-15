# Handover: Hermes mic / Dictate on Boardfarm WebView kiosk

**Update:** 2026-12-15 (SPA + mic PASS on e2d6dea; security harden BindException + pass storage)  
**Branch:** `cursor/android-webview-perf-0094`  
**Board:** EDM-G-IMX8MP (Android 16), serial `041c30009a203fa1`, IP `10.20.31.28/23`  
**Hermes upstream:** `http://10.20.30.205:9120` (user `admin`)  
**Password provisioning (pick one; never commit):**  
1. App-private: write `hermes-pass` into the app `filesDir` (owner-only), or  
2. Root-only staging: `/data/local/tmp/hermes-pass` mode **600** + `su 0 cat` (app copies into private storage). **Do not chmod 644.**  
**Dashboard:** `http://10.20.30.205:4000`  
**ADB:** `D:\tmp\android-sdk\platform-tools\adb.exe`  
**Root:** `su 0`  
**PR:** https://github.com/hsinchi-yen/TestFarmDashBoard/pull/2  

---

## Status

| Item | Status |
|------|--------|
| Loopback SPA (not about:blank) | **PASS** |
| Mic / Dictate (`secure` + `gUM` + AUDIO_CAPTURE) | **PASS** on e2d6dea |
| BindException fail-open | **Fixed** — refuse foreign `:9120` listener |
| Pass file world-readable 644 | **Fixed** — app-private + su-cat staging only |

---

## Security notes (post-review)

- `LocalLoopbackProxy` fails closed on `EADDRINUSE`. Companion must not expect to “reuse” kiosk’s port; stop kiosk proxy or free `:9120` before companion bind.
- Never document or chmod staging password to 644.

---

## Board re-verify after security fix

```powershell
powershell -ExecutionPolicy Bypass -File android\kiosk\build.ps1
$adb = 'D:\tmp\android-sdk\platform-tools\adb.exe'
& $adb -s 041c30009a203fa1 push android\kiosk\build\boardfarm-kiosk.apk /data/local/tmp/
& $adb -s 041c30009a203fa1 shell su 0 pm install -r -d /data/local/tmp/boardfarm-kiosk.apk
# Staging password root-only (do not log value; do NOT chmod 644):
# echo -n 'THE_PASSWORD' | & $adb -s 041c30009a203fa1 shell su 0 tee /data/local/tmp/hermes-pass > $null
& $adb -s 041c30009a203fa1 shell su 0 chmod 600 /data/local/tmp/hermes-pass
& $adb -s 041c30009a203fa1 shell su 0 kill -9 $( & $adb -s 041c30009a203fa1 shell pidof com.technexion.boardfarmkiosk )
Start-Sleep -Seconds 3
& $adb -s 041c30009a203fa1 shell su 0 am start -n com.technexion.boardfarmkiosk/.KioskActivity
# Hermes tab ~ [365,38]
& $adb -s 041c30009a203fa1 logcat -d -s BoardfarmKiosk:I BoardfarmLoopback:I BoardfarmMic:I BoardfarmConsole:I HermesAutoLogin:I *:S
```

Confirm: loopback listen + login + `BoardfarmMicProbe` `secure:true`/`md:true`/`gUM ok` + `grant AUDIO_CAPTURE`. No “reusing existing loopback proxy” log. No load if bind fails.
