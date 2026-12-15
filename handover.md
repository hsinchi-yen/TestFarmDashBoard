# Handover: Hermes mic / Dictate on Boardfarm WebView kiosk

**Update:** 2026-12-15 (loopback framing fix pushed; board verify pending on I20017)  
**Branch:** `cursor/android-webview-perf-0094`  
**Board:** EDM-G-IMX8MP (Android 16), serial `041c30009a203fa1`, IP `10.20.31.28/23`  
**Hermes upstream:** `http://10.20.30.205:9120` (user `admin`; password via `/data/local/tmp/hermes-pass` only — do **not** commit)  
**Dashboard:** `http://10.20.30.205:4000`  
**ADB:** `D:\tmp\android-sdk\platform-tools\adb.exe`  
**Root:** `su 0`  
**PR:** https://github.com/hsinchi-yen/TestFarmDashBoard/pull/2  

---

## Goal (user ask)

Hermes 輸入框右側的 microphone / Dictate / 語音輸入在 kiosk WebView 上目前無法打通。需要在 Boardfarm kiosk（或 companion `hermes-agent` APK）裡讓 Hermes SPA 的 mic 可用.

Constraints:

- Chinese replies to the human when speaking to them.
- No secrets in git.
- Boardfarm is HOME / lock-task kiosk; Wi‑Fi TECHNEXION; COM6 115200 available but ADB is primary.

---

## What already works

| Item | Status |
|------|--------|
| Dashboard / Config WebView on board | OK |
| Android UI lag fix (`LAYER_TYPE_NONE`) | OK |
| Hermes LAN reachability from board | OK |
| `HermesAutoLogin` password login to LAN | OK when `/data/local/tmp/hermes-pass` is provisioned |
| `LocalLoopbackProxy` bind `127.0.0.1:9120` → `10.20.30.205:9120` | Starts; now framed response + Location/cookie rewrite |
| `RECORD_AUDIO` + `MicAccess` allowlist includes `http://127.0.0.1:9120` | Wired |
| Chromium flag file for insecure-origin-as-secure | Written under `/data/local/tmp/webview-command-line` |

---

## Code change in this push (P0 attempt)

Target symptom was:

```
onPageFinished ... url=http://127.0.0.1:9120/
dom="about:blank |  | "
```

Changes:

1. **`LocalLoopbackProxy`** — wait-ready latch; framed HTTP response copy (Content-Length / chunked) so keep-alive upstream cannot hang; rewrite `Location` / strip cookie `Domain`; force `Connection: close` on response; request logging.
2. **`KioskActivity`** — await proxy ready; remove `stopLoading()` before Hermes `loadUrl` (suspect about:blank race); third-party cookies; WebView debugging; DOM probe retries before marking pageReady; limited blank reload.
3. **`HermesAutoLogin`** — read password from `/data/local/tmp/hermes-pass` when compile-time pass is empty; always invoke callback if login already in-flight.
4. **`MicAccess`** — console message logging (`BoardfarmConsole`).
5. Mirrored to `android/hermes` companion.

**Still unverified on device** (cloud worker has no LAN/ADB to the board). Board-verify worker on I20017 must build/install and confirm SPA paints, then mic.

---

## Board verify checklist (I20017)

```powershell
cd <TestFarmDashBoard checkout>
git fetch origin cursor/android-webview-perf-0094
git checkout cursor/android-webview-perf-0094
git pull
powershell -ExecutionPolicy Bypass -File android\kiosk\build.ps1

$adb = 'D:\tmp\android-sdk\platform-tools\adb.exe'
& $adb -s 041c30009a203fa1 push android\kiosk\build\boardfarm-kiosk.apk /data/local/tmp/
& $adb -s 041c30009a203fa1 shell su 0 pm install -r -d /data/local/tmp/boardfarm-kiosk.apk
# provision password on device only (do not commit / do not log value):
# echo -n 'THE_PASSWORD' | & $adb -s 041c30009a203fa1 shell su 0 tee /data/local/tmp/hermes-pass > $null
& $adb -s 041c30009a203fa1 shell su 0 kill -9 $( & $adb -s 041c30009a203fa1 shell pidof com.technexion.boardfarmkiosk )
Start-Sleep -Seconds 3
& $adb -s 041c30009a203fa1 shell su 0 am start -n com.technexion.boardfarmkiosk/.KioskActivity
# tap Hermes tab ~ [365,38] on 1920x1080 landscape
& $adb -s 041c30009a203fa1 logcat -d -s BoardfarmKiosk:I BoardfarmLoopback:I HermesAutoLogin:I BoardfarmConsole:I chromium:E *:S
```

Pass criteria:

1. Logs show `http GET / -> 200` (and asset GETs) from `BoardfarmLoopback`.
2. `dom try=...` shows `http://127.0.0.1:9120/` (not `about:blank`) and non-empty body text / Hermes UI.
3. Only then: tap mic / Dictate — no secure-connection failure; permission grant / transcript.

---

## Unresolved if verify fails

- Same-process ServerSocket vs Chromium still aborting document → try out-of-process `socat` / separate service.
- WebSocket upgrade path after SPA paints.
- Optional abandoned HTTPS path (`LocalHttpsProxy`) — only if loopback HTTP cannot keep a live document.
- Do **not** apply `v2c-config.tn-lan.toml` until blank/mic path is done.

---

## Code map

| Path | Role |
|------|------|
| `android/kiosk/.../KioskActivity.java` | Hermes tab → proxy → login → loadUrl + DOM probe |
| `android/kiosk/.../LocalLoopbackProxy.java` | Loopback HTTP(+WS) reverse proxy |
| `android/kiosk/.../HermesAutoLogin.java` | LAN login + cookie seed + pass file |
| `android/kiosk/.../MicAccess.java` | Flags + RECORD_AUDIO + PermissionRequest |
| `android/kiosk/.../res/xml/network_security_config.xml` | Cleartext for 127.0.0.1 + lab hosts |
| `android/hermes/...` | Parallel companion copies |
