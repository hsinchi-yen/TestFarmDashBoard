# Handover: Hermes mic / Dictate on Boardfarm WebView kiosk

**Stop point:** 2026-12-15 (worker stopped on user request)  
**Branch:** `cursor/android-webview-perf-0094`  
**Board:** EDM-G-IMX8MP (Android 16), serial `041c30009a203fa1`, IP `10.20.31.28/23`  
**Hermes upstream:** `http://10.20.30.205:9120` (user `admin`; password provisioned on-device only — do **not** commit)  
**Dashboard:** `http://10.20.30.205:4000`  
**ADB:** `D:\tmp\android-sdk\platform-tools\adb.exe`  
**Root:** `su 0`  
**PR:** https://github.com/hsinchi-yen/TestFarmDashBoard/pull/1  

---

## Goal (user ask)

Hermes 輸入框右側的 microphone / Dictate / 語音輸入在 kiosk WebView 上目前無法打通。需要在 Boardfarm kiosk（或 companion `hermes-agent` APK）裡讓 Hermes SPA 的 mic 可用。

Constraints from prior work:

- Chinese replies to the human when speaking to them.
- No secrets in git.
- Boardfarm is HOME / lock-task kiosk; Wi‑Fi TECHNEXION; COM6 115200 available but ADB is primary.

---

## What already works

| Item | Status |
|------|--------|
| Dashboard / Config WebView on board | OK |
| Android UI lag fix (`LAYER_TYPE_NONE`) | OK, measured earlier |
| Hermes LAN reachability from board | OK (`ping` / `nc` to `:9120`) |
| `HermesAutoLogin` password login to LAN | OK (`login HTTP 200`, `{"ok":true}`) |
| `LocalLoopbackProxy` bind `127.0.0.1:9120` → `10.20.30.205:9120` | Starts; log: `BoardfarmLoopback: listening...` |
| Raw asset fetch via loopback (`/assets/index-*.js`) | OK from device `nc` (Content-Length ~272820, CORS echoes `Origin: http://127.0.0.1:9120`) |
| `RECORD_AUDIO` + `MicAccess` allowlist includes `http://127.0.0.1:9120` | Wired |
| Chromium flag file for insecure-origin-as-secure | Written under `/data/local/tmp/webview-command-line` (may still be ignored for production WebView) |

---

## Root cause chain (current understanding)

1. **Mic needs a secure context.** Hermes UI shows a “needs secure connection” style failure on plain LAN HTTP (`http://10.20.30.205:9120`). Hermes docs / prior analysis: mic works for `127.0.0.1` (or HTTPS).
2. **Local HTTPS proxy was abandoned.** `LocalHttpsProxy` (TLS, CN=`localhost`) hit `CERTIFICATE_UNKNOWN` / trust issues when loading as `127.0.0.1`. Files still exist but are **not** the active path.
3. **Active path = HTTP loopback proxy.** `LocalLoopbackProxy` fronts Hermes at `http://127.0.0.1:9120` so Chromium can treat it as a privileged/loopback origin for `getUserMedia`.
4. **SPA does not actually render in WebView.** This blocks any mic UI verification.

### Hard evidence of SPA failure

After tap Hermes tab:

```
BoardfarmLoopback: listening on http://127.0.0.1:9120 -> 10.20.30.205:9120
HermesAutoLogin: login HTTP 200
BoardfarmKiosk: load Hermes signedIn=true url=http://127.0.0.1:9120/
BoardfarmKiosk: onPageFinished ... url=http://127.0.0.1:9120/ viewUrl=http://127.0.0.1:9120/
BoardfarmKiosk: dom="about:blank |  | "
```

So:

- WebView claims it finished `http://127.0.0.1:9120/`.
- Immediate `evaluateJavascript` of `location.href` / `document.title` / body text returns **`about:blank`**.
- Screencap: Hermes chrome tab selected, **main content black** (or sometimes a stale-looking dashboard paint in earlier captures — treat DOM log as source of truth).

**Mic / Dictate was never re-tested successfully** because the Hermes chat UI never becomes interactive on device.

---

## Unresolved problems (for next agent)

### P0 — WebView loads loopback Hermes but DOM is `about:blank`

**Symptom:** `onPageFinished(http://127.0.0.1:9120/)` then `dom="about:blank |  | "`; black content under Hermes tab.

**Likely areas to investigate:**

1. **In-process loopback proxy ↔ WebView interaction**  
   Proxy runs inside the same app process that owns the WebView. Suspect races, incomplete responses, or Chromium aborting the document after `onPageFinished`.
2. **HTTP keep-alive / response framing**  
   Earlier hung `Recv-Q` on ESTABLISHED loopback sockets when proxy `pipe()`’d until upstream EOF without `Connection: close`. Mitigations partially applied (rewrite `Connection: close` for non-WS; WS must keep `Connection: Upgrade`). Still not proven end-to-end for the SPA module graph + websocket.
3. **WebSocket upgrade path**  
   Hermes SPA needs realtime transport. Proxy has a WS branch; previously `Connection: close` was incorrectly forced onto Upgrade requests (fixed in source — **not verified** on device after last simplify).
4. **Cookie seeding vs WebView document**  
   `HermesAutoLogin` sets cookies on both LAN host and `http://127.0.0.1:9120/` via `CookieManager`. Login works over `HttpURLConnection` to LAN; unclear whether WebView session is valid when the document collapses to `about:blank`.
5. **Why `onPageFinished` URL ≠ live `location.href`**  
   Need Chromium / WebView error callbacks (`onReceivedError`, `onReceivedHttpError`, console, net::ERR_*) with debugging enabled. Current logs barely show chromium navigation errors.

**Suggested next experiments:**

- Enable `WebView.setWebContentsDebuggingEnabled(true)` and inspect from desktop Chrome.
- Log every `onPageStarted` / `onPageFinished` / `onReceivedError` / HTTP status for main frame + sample subresources.
- Compare loading **LAN Hermes directly** (`http://10.20.30.205:9120/`) in the same WebView (SPA should render; mic should still fail — confirms SPA vs mic split).
- Move proxy out of process (separate service / `socat` / tiny native helper) to rule out same-process deadlock.
- Capture one full HTML+JS load through proxy with cookies and diff vs LAN.

### P0 — Microphone / Dictate not verified

Until the SPA paints and shows the input + mic control:

- Cannot confirm `getUserMedia` / Dictate works on `http://127.0.0.1:9120`.
- Cannot confirm `MicAccess` `onPermissionRequest` grant path.
- Cannot confirm whether `/data/local/tmp/webview-command-line` flags are actually honored by system WebView `134.0.6998.135`.

**Acceptance criteria for “mic unlocked”:**

1. Hermes chat UI visible (not blank).
2. Tap mic / Dictate does **not** show secure-connection toast.
3. Permission prompt or silent grant; recording indicator or transcribed text appears.

### P1 — Network security config duplicate domain crash (fixed locally, watch regressions)

`network_security_config.xml` previously listed `127.0.0.1` in two `<domain-config>` blocks → crash loop:

`XmlConfigSource$ParserException: 127.0.0.1 has already been specified`

Cleared by keeping a **single** cleartext-permitted domain-config (loopback + lab LAN). Do not re-add a second block for the old HTTPS cert trust without merging domains.

### P1 — APK install / process lifecycle on this board

- `adb install -r` sometimes fails with `StorageManagerService.allocateBytes` NPE; workaround: `adb push` + `su 0 pm install -r -d /data/local/tmp/...apk`.
- Boardfarm is HOME: `am force-stop` often immediately relaunches the old process. Prefer `su 0 kill -9 $(pidof com.technexion.boardfarmkiosk)` then wait for `service check activity` before retesting. `kill -9` briefly broke `input`/`activity` once — wait for recovery.
- `pm clear` denied without privileged permission.

### P1 — Local HTTPS path still unresolved (optional alternate)

Files present but inactive:

- `android/*/LocalHttpsProxy.java`
- `android/*/ProxyCaInstall.java`
- `@raw/hermes_proxy_cert` referenced historically

Problems seen: cert CN=`localhost` vs browse as `127.0.0.1` → `CERTIFICATE_UNKNOWN`; DPM `installCaCert` path incomplete / unreliable. Only revisit if loopback HTTP cannot be made to keep a live document.

### P2 — Debug / secret hygiene

- Board builds temporarily used a real Hermes password in `HERMES_PASS` / `LOGIN_PASS`. **Scrub before commit/push** (leave empty string; provision on device).
- Debug logs currently in `KioskActivity` (`BoardfarmKiosk` tag: `onPageStarted`, `onPageFinished`, `dom=...`, `load Hermes...`) — useful for next agent; strip or gate before merge if noisy.
- Do not commit: `app-debug.apk`, device screenshots under `scripts/hermes_mic*.png`, `.cursor/`, local toml/secrets.

### P2 — Companion `hermes-agent` APK

`com.technexion.hermesagent` mirrors the same loopback / MicAccess / NSC changes. Not fully validated as an alternate UI path under lock-task (Boardfarm lock-task allowlist includes hermes package, but launching while pinned needs care). Same `about:blank` risk if it uses the same proxy.

### P2 — Earlier false UI reads

Some screenshots/uiautomator dumps showed Test Farm dashboard while Hermes tab was highlighted. That was **before** DOM logging. Prefer `BoardfarmKiosk` logs + `evaluateJavascript` over screenshot OCR for navigation truth.

---

## Code map (touch points)

| Path | Role |
|------|------|
| `android/kiosk/.../KioskActivity.java` | Hermes tab → `LocalLoopbackProxy.start` → `HermesAutoLogin` → `loadUrl(http://127.0.0.1:9120/)` |
| `android/kiosk/.../LocalLoopbackProxy.java` | Loopback HTTP(+WS) reverse proxy |
| `android/kiosk/.../HermesAutoLogin.java` | LAN login + cookie seed to loopback origin |
| `android/kiosk/.../MicAccess.java` | Flags + `RECORD_AUDIO` + `PermissionRequest` allowlist |
| `android/kiosk/.../res/xml/network_security_config.xml` | Cleartext for `127.0.0.1` + lab hosts |
| `android/hermes/...` | Parallel companion app copies |
| `android/*/LocalHttpsProxy.java` | Abandoned TLS attempt (still in tree) |

Build:

```powershell
powershell -ExecutionPolicy Bypass -File android\kiosk\build.ps1
powershell -ExecutionPolicy Bypass -File android\hermes\build.ps1
```

Install (workaround):

```text
adb -s 041c30009a203fa1 push android\kiosk\build\boardfarm-kiosk.apk /data/local/tmp/
adb -s 041c30009a203fa1 shell su 0 pm install -r -d /data/local/tmp/boardfarm-kiosk.apk
adb -s 041c30009a203fa1 shell su 0 kill -9 $(pidof com.technexion.boardfarmkiosk)
# wait, then:
adb -s 041c30009a203fa1 shell su 0 am start -n com.technexion.boardfarmkiosk/.KioskActivity
# Hermes tab ~ [365,38] on 1920x1080 landscape
```

Useful log filter: `BoardfarmKiosk|BoardfarmLoopback|HermesAutoLogin|ParserException|chromium`

Probe scripts (local, untracked): `scripts/probe_hermes_html.py`, `scripts/probe_asset.sh`, `scripts/probe9120.sh`.

---

## Working tree note

At stop time, loopback/mic-related Android changes were **modified/untracked and not all committed**. Next agent should:

1. Scrub passwords from Java sources.
2. Decide what to commit (`LocalLoopbackProxy`, NSC, MicAccess, activity wiring, this `handover.md`).
3. Leave HTTPS proxy files in or delete intentionally — do not leave half-wired dual paths.
4. Re-run board verify focusing first on fixing `dom=about:blank`, only then mic.

---

## Recommended order for next agent

1. Fix WebView document so Hermes SPA is interactive on `http://127.0.0.1:9120/` (eliminate `about:blank`).
2. Confirm WS / API session on loopback origin.
3. Tap mic / Dictate; fix `MicAccess` / secure-context / flags only if SPA is healthy.
4. Scrub secrets, commit, push, update PR #1.
5. Optional: clean up or remove abandoned `LocalHttpsProxy` / `ProxyCaInstall`.
