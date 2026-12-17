#!/system/bin/sh
# One-shot (and safe to re-run) Wi-Fi tuning for EDM-G Android kiosk boards.
set -eu

settings put global captive_portal_mode 0
settings put global wifi_scan_always_enabled 0
settings put global ble_scan_always_enabled 0
settings put global wifi_on 1

cmd wifi force-overlay-config-value integer config_wifiFrameworkScoreEntryRssiThreshold24GHz enabled -90
cmd wifi force-overlay-config-value integer config_wifiFrameworkScoreEntryRssiThreshold5GHz enabled -90
cmd wifi force-overlay-config-value bool config_wifi5ghzSupport enabled true

svc wifi enable
sleep 1
cmd wifi start-scan
sleep 3
cmd wifi status