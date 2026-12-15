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
    private static final long TICK_MS = 3000L;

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
            if (!wifiHasAddress(context)) {
                nudgeWifi(context);
            }
            sleep(TICK_MS);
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
        Thread watchdog = new Thread(() -> {
            try {
                Thread.sleep(2500);
                socket.close();
            } catch (Exception ignored) {
            }
        });
        watchdog.start();
        try {
            socket.connect(new InetSocketAddress(HOST, PORT), 2000);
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

    private static void applyPersistentSettings(Context context) {
        DevicePolicyManager dpm = (DevicePolicyManager) context.getSystemService(Context.DEVICE_POLICY_SERVICE);
        if (dpm == null || !dpm.isDeviceOwnerApp(context.getPackageName())) {
            return;
        }
        ComponentName admin = new ComponentName(context, DeviceAdmin.class);
        try {
            dpm.setGlobalSetting(admin, "captive_portal_mode", "0");
            dpm.setGlobalSetting(admin, "wifi_scan_always_enabled", "1");
            dpm.setGlobalSetting(admin, "wifi_on", "1");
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
            Log.w(TAG, "setGlobalSetting failed", e);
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
            }
        } catch (Exception e) {
            Log.w(TAG, "setWifiEnabled failed", e);
        }
        sleep(1500);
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