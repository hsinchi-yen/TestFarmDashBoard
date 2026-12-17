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
| USB microphone capture | **PASS** — `UsbMicBridge` own `AudioRecord` + `setPreferredDevice(TYPE_USB_DEVICE)`; WebView will not route a UAC gadget to `getUserMedia` on its own |
| Chinese transcription (TEA ASR) | **PASS** — domain vocabulary prompt; `stt.mode: relay` |
| Voice -> transcript -> submit -> Agent executes | **PASS** — verified end to end on the current build; Agent answered and in an earlier round ran Jenkins queries and wrote `status-snapshot.md` |
| Loopback proxy connection reuse | **PASS** — 1650+ requests, 0 failures, 0 `conn error`, 0 premature EOF; pool steady at 5-7 upstream sockets |
| 10-minute soak under proxy load | **PASS** — 1000/1000 burst requests, PIDs stable, no FATAL, no bootanimation, memory flat |
| Clean-checkout build (both APKs) | **PASS** — verified in a detached worktree |
| BindException fail-open | **Fixed** — refuse foreign `:9120` listener |
| Pass file / JS password inject / su-cat | **Fixed** — filesDir only; API cookie login; no `evaluateJavascript` password |
| Ungated DOM/console logcat | **Fixed** — gated on `FLAG_DEBUGGABLE` |
| Boot hang (BootAnimation loop) | **Fixed** — see `boot-hang-handover.md`; `vendor.cec-default` and `com.android.sdksandbox` must stay alive |
| statsd stopped | **Reverted** — `gpuservice` retried the missing `stats` AIDL service ~1/s forever, costing servicemanager 5.42% CPU continuously |
| Standalone browser lock-task allowlist | **Reverted** (`5e7d930`) — the USB mic works through WebView, so the browser fallback is dead config |

### UI

Chrome tabs are **BoardFarm View** and **AI TEST Agent**. The Config tab is gone;
the dashboard's own settings gear reaches `/config.html`, and nothing intercepts
in-WebView navigation. At 1920x1080 landscape the tabs sit at roughly
`[119,38]` and `[326,38]`.

### Known gaps

- **Wi-Fi loses ~16% of packets** on this link. A loopback->LAN `/api/health`
  that should cost single-digit ms measures p90 250ms-1.1s. Slow Hermes replies
  and the occasional dropped transcription are most likely this, not the WebView
  or the proxy. Owned by the board operator; every latency number here is
  unreliable until it is fixed.
- UI-thread jank remains ~23% of frames (95th 85ms) during grid-density and view
  switches. GPU is not the bottleneck: GPU percentiles sit at 13-16ms. Note that
  an idle `dumpsys gfxinfo` prints `4950ms` for every percentile -- that is the
  placeholder for `Total frames rendered: 0`, not a stall.
- The standalone `hermes-agent` APK has the same pooled proxy and builds, but it
  is not the shell in use and was never load-tested.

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
# AI TEST Agent tab ~ [326,38]
& $adb -s 041c30009a203fa1 logcat -d -s BoardfarmKiosk:I BoardfarmLoopback:I BoardfarmMic:I HermesAutoLogin:I *:S
```

Confirm: loopback listen + login HTTP 2xx + mic `grant AUDIO_CAPTURE` (probe `ok` on release). No password in JS/logcat. No load if bind fails.
