package com.technexion.boardfarmkiosk;

import android.Manifest;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.wifi.WifiManager;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import java.net.InetSocketAddress;
import java.net.Socket;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Brings up Wi-Fi after cold boot on lab boards where the framework may filter
 * TECHNEXION as weak signal or briefly mark it as having no Internet.
 */
public final class WifiBootHelper {
    static final String HOST = "10.20.30.205";
    static final int PORT = 4000;
    private static final String TAG = "WifiBootHelper";
    private static final long FAST_TICK_MS = 250L;
    private static final long TICK_MS = 2000L;

    interface ReadyListener {
        void onDashboardReachable();
    }

    private static final AtomicBoolean running = new AtomicBoolean(false);
    private static final Handler main = new Handler(Looper.getMainLooper());
    private static volatile boolean dashboardReachable;
    private static ReadyListener listener;

    private WifiBootHelper() {
    }

    static void setListener(ReadyListener readyListener) {
        listener = readyListener;
        if (dashboardReachable && readyListener != null) {
            main.post(readyListener::onDashboardReachable);
        }
    }

    static boolean isDashboardReachable() {
        return dashboardReachable;
    }

    static void startAsync(final Context context) {
        if (!running.compareAndSet(false, true)) {
            return;
        }
        dashboardReachable = false;
        new Thread(() -> {
            try {
                run(context.getApplicationContext());
            } finally {
                running.set(false);
            }
        }, "wifi-boot").start();
    }

    private static void run(Context context) {
        applyPersistentSettings(context);
        ensureWifiEnabled(context);
        int pollCount = 0;
        while (!Thread.currentThread().isInterrupted()) {
            if (wifiHasAddress(context) && canReachDashboard()) {
                Log.i(TAG, "Dashboard host is reachable");
                dashboardReachable = true;
                ReadyListener current = listener;
                if (current != null) {
                    main.post(current::onDashboardReachable);
                }
                return;
            }
            if (!wifiHasAddress(context) && pollCount >= 4) {
                nudgeWifi(context);
            }
            pollCount++;
            sleep(pollCount <= 8 ? FAST_TICK_MS : TICK_MS);
        }
    }

    private static boolean wifiHasAddress(Context context) {
        WifiManager wifi = (WifiManager) context.getApplicationContext()
                .getSystemService(Context.WIFI_SERVICE);
        if (wifi == null || !wifi.isWifiEnabled()) {
            return false;
        }
        android.net.wifi.WifiInfo info = wifi.getConnectionInfo();
        return info != null && info.getIpAddress() != 0;
    }

    static boolean canReachDashboard() {
        Socket socket = new Socket();
        try {
            socket.connect(new InetSocketAddress(HOST, PORT), 1000);
            return socket.isConnected();
        } catch (Exception ignored) {
            return false;
        } finally {
            try {
                socket.close();
            } catch (Exception ignored) {
            }
        }
    }

    private static void putGlobalSafe(DevicePolicyManager dpm, ComponentName admin, String key, String value) {
        try {
            dpm.setGlobalSetting(admin, key, value);
        } catch (Exception ignored) {
            // Android 16 restricts keys such as captive_portal_mode from DeviceOwner;
            // isolate each setting so subsequent settings and permission grants still apply.
        }
    }

    private static void applyPersistentSettings(Context context) {
        DevicePolicyManager dpm = (DevicePolicyManager) context.getSystemService(Context.DEVICE_POLICY_SERVICE);
        if (dpm == null || !dpm.isDeviceOwnerApp(context.getPackageName())) {
            return;
        }
        ComponentName admin = new ComponentName(context, DeviceAdmin.class);
        putGlobalSafe(dpm, admin, "wifi_scan_always_enabled", "0");
        putGlobalSafe(dpm, admin, "ble_scan_always_enabled", "0");
        putGlobalSafe(dpm, admin, "wifi_on", "1");
        putGlobalSafe(dpm, admin, "window_animation_scale", "0");
        putGlobalSafe(dpm, admin, "transition_animation_scale", "0");
        putGlobalSafe(dpm, admin, "animator_duration_scale", "0");
        try {
            dpm.setPermissionGrantState(
                    admin,
                    context.getPackageName(),
                    Manifest.permission.ACCESS_FINE_LOCATION,
                    DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED);
            dpm.setPermissionGrantState(
                    admin,
                    context.getPackageName(),
                    Manifest.permission.ACCESS_COARSE_LOCATION,
                    DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED);
        } catch (Exception e) {
            Log.w(TAG, "setPermissionGrantState failed", e);
        }
    }

    private static void ensureWifiEnabled(Context context) {
        WifiManager wifi = (WifiManager) context.getApplicationContext()
                .getSystemService(Context.WIFI_SERVICE);
        if (wifi == null) {
            return;
        }
        try {
            if (!wifi.isWifiEnabled()) {
                wifi.setWifiEnabled(true);
                sleep(800);
            }
        } catch (Exception e) {
            Log.w(TAG, "setWifiEnabled failed", e);
        }
    }

    private static int nudgeCount;

    private static void nudgeWifi(Context context) {
        WifiManager wifi = (WifiManager) context.getApplicationContext()
                .getSystemService(Context.WIFI_SERVICE);
        if (wifi == null) {
            return;
        }
        try {
            wifi.startScan();
        } catch (Exception ignored) {
        }
        try {
            wifi.reconnect();
        } catch (Exception ignored) {
        }
        try {
            int netId = findTechnexionNetworkId(wifi);
            if (netId >= 0) {
                wifi.enableNetwork(netId, true);
            } else {
                wifi.enableNetwork(0, true);
            }
        } catch (Exception ignored) {
            try {
                wifi.enableNetwork(0, true);
            } catch (Exception ignoredAgain) {
            }
        }
        nudgeCount++;
        if (nudgeCount % 4 == 0) {
            toggleWifiRadio(wifi);
        }
    }

    private static void toggleWifiRadio(WifiManager wifi) {
        try {
            wifi.setWifiEnabled(false);
            sleep(1200);
            wifi.setWifiEnabled(true);
            sleep(2500);
            wifi.startScan();
            wifi.reconnect();
        } catch (Exception e) {
            Log.w(TAG, "toggleWifiRadio failed", e);
        }
    }

    private static int findTechnexionNetworkId(WifiManager wifi) {
        for (android.net.wifi.WifiConfiguration config : wifi.getConfiguredNetworks()) {
            if (config == null || config.SSID == null) {
                continue;
            }
            String ssid = config.SSID.replace("\"", "");
            if ("TECHNEXION".equals(ssid)) {
                return config.networkId;
            }
        }
        return -1;
    }

    private static boolean hasValidatedWifi(Context context) {
        ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
        if (cm == null) {
            return false;
        }
        Network network = cm.getActiveNetwork();
        if (network == null) {
            return false;
        }
        NetworkCapabilities caps = cm.getNetworkCapabilities(network);
        return caps != null
                && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
    }
}