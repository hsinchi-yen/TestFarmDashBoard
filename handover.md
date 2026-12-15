# Handover: Hermes mic / Dictate on Boardfarm WebView kiosk

**Update:** 2026-12-15 (Agentic: drop JS password inject + su-cat; gate DOM/console)  
**Branch:** `cursor/android-webview-perf-0094`  
**Board:** EDM-G-IMX8MP (Android 16), serial `041c30009a203fa1`, IP `10.20.31.28/23`  
**Hermes upstream:** `http://10.20.30.205:9120` (user `admin`)  
**Password provisioning (never commit):** app-private `filesDir/hermes-pass` only (no `su cat` staging).  
**Dashboard:** `http://10.20.30.205:4000`  
**ADB:** `D:\tmp\android-sdk\platform-tools\adb.exe`  
**Root:** `su 0`  
**PR:** https://github.com/hsinchi-yen/TestFarmDashBoard/pull/2  

---

## Status

| Item | Status |
|------|--------|
| Loopback SPA (not about:blank) | **PASS** |
| Mic / Dictate (`secure` + `gUM` + AUDIO_CAPTURE) | **PASS** (API cookie login + loopback) |
| BindException fail-open | **Fixed** — refuse foreign `:9120` listener |
| Pass file / JS password inject / su-cat | **Fixed** — filesDir only; API cookie login; no `evaluateJavascript` password |
| Ungated DOM/console logcat | **Fixed** — gated on `FLAG_DEBUGGABLE` |

---

## Security notes (post-review)

- `LocalLoopbackProxy` fails closed on `EADDRINUSE`. Companion must not expect to “reuse” kiosk’s port; stop kiosk proxy or free `:9120` before companion bind.
- Login is API cookie seed only (no WebView password injection).
- Verbose DOM/console→logcat only when debuggable; keep listen/login/mic-grant smoke tags.

---

## Board re-verify after security fix

```powershell
powershell -ExecutionPolicy Bypass -File android\kiosk\build.ps1
$adb = 'D:\tmp\android-sdk\platform-tools\adb.exe'
& $adb -s 041c30009a203fa1 push android\kiosk\build\boardfarm-kiosk.apk /data/local/tmp/
& $adb -s 041c30009a203fa1 shell su 0 pm install -r -d /data/local/tmp/boardfarm-kiosk.apk
# Seed password into app-private filesDir (do not log value):
# & $adb -s 041c30009a203fa1 shell "run-as com.technexion.boardfarmkiosk sh -c 'echo -n THE_PASSWORD > files/hermes-pass'"
& $adb -s 041c30009a203fa1 shell su 0 kill -9 $( & $adb -s 041c30009a203fa1 shell pidof com.technexion.boardfarmkiosk )
Start-Sleep -Seconds 3
& $adb -s 041c30009a203fa1 shell su 0 am start -n com.technexion.boardfarmkiosk/.KioskActivity
# Hermes tab ~ [365,38]
& $adb -s 041c30009a203fa1 logcat -d -s BoardfarmKiosk:I BoardfarmLoopback:I BoardfarmMic:I HermesAutoLogin:I *:S
```

Confirm: loopback listen + login HTTP 2xx + mic `grant AUDIO_CAPTURE` (probe `ok` on release). No password in JS/logcat. No load if bind fails.
