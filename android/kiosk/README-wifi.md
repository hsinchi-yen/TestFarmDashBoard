# Android Wi-Fi boot recovery (TECHNEXION)

## Symptoms

After reboot the kiosk may sit on `Waiting for 10.20.30.205:4000` because `wlan0` never joins TECHNEXION even though the SSID is saved.

Common causes on this image:

- Framework **entry RSSI** threshold filters TECHNEXION around `-81` dBm at boot.
- `config_wifi5ghzSupport` is **false** in overlays while the stronger AP is **5 GHz** (`50:e4:e0:be:e2:f2`).
- Captive portal / **network validation** can set `NETWORK_SELECTION_DISABLED_NO_INTERNET_TEMPORARY` for a few minutes.

## Fixes applied

1. **Kiosk APK** (`WifiBootHelper`): on `BOOT_COMPLETED`, device owner sets `captive_portal_mode=0`, grants location for scans, then nudges Wi-Fi (scan, reconnect, `enableNetwork`, radio toggle) until Internet validates. Cold-boot reconnect to TECHNEXION was observed in ~15s on this board.
2. **`setup-wifi-persist.sh`**: optional one-shot via `adb shell su 0` to also lower RSSI entry thresholds and set `config_wifi5ghzSupport=true` (overlays reset every reboot; `/vendor` is read-only so they cannot be baked into `init` without a new OS image).

## Manual apply (adb)

```powershell
adb -s <serial> push android/kiosk/setup-wifi-persist.sh /data/local/tmp/
adb -s <serial> shell su 0 sh /data/local/tmp/setup-wifi-persist.sh
```

## Verify

```bash
cmd wifi status
ip -4 addr show wlan0
settings get global captive_portal_mode
cmd wifi get-overlay-config-values | grep -E 'RssiThreshold5GHz|5ghzSupport'
```

`dumpsys wifi` should not show TECHNEXION stuck in `NETWORK_SELECTION_DISABLED_NO_INTERNET_TEMPORARY` after validation succeeds.