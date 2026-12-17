package com.technexion.hermesagent;

import android.Manifest;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.Context;
import android.net.wifi.WifiManager;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import java.net.InetSocketAddress;
import java.net.Socket;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Wait until Wi-Fi has an address and the Hermes host accepts TCP.
 * Prefer the LAN alias reachable from the boardfarm WLAN; fall back to the
 * formal 10.88.95.1 address if that path exists.
 */
public final class HostReachHelper {
    /** Formal address from the lab request. */
    static final String FORMAL_HOST = "10.88.95.1";
    /** Same Hermes service, reachable on the board WLAN (/23). */
    static final String LAN_HOST = "10.20.30.205";
    static final int PORT = 9120;

    private static final String TAG = "HermesReach";
    private static final long FAST_TICK_MS = 250L;
    private static final long TICK_MS = 2000L;

    interface ReadyListener {
        void onHostReachable(String host);
    }

    private static final AtomicBoolean running = new AtomicBoolean(false);
    private static final Handler main = new Handler(Looper.getMainLooper());
    private static volatile boolean reachable;
    private static volatile String reachableHost = LAN_HOST;
    private static ReadyListener listener;

    private HostReachHelper() {
    }

    static void setListener(ReadyListener readyListener) {
        listener = readyListener;
        if (reachable && readyListener != null) {
            final String host = reachableHost;
            main.post(new Runnable() {
                @Override
                public void run() {
                    readyListener.onHostReachable(host);
                }
            });
        }
    }

    static boolean isReachable() {
        return reachable;
    }

    static String getReachableHost() {
        return reachableHost;
    }

    static void startAsync(final Context context) {
        if (!running.compareAndSet(false, true)) {
            return;
        }
        reachable = false;
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    HostReachHelper.run(context.getApplicationContext());
                } finally {
                    running.set(false);
                }
            }
        }, "hermes-reach").start();
    }

    private static void run(Context context) {
        applyPersistentSettings(context);
        ensureWifiEnabled(context);
        int pollCount = 0;
        while (!Thread.currentThread().isInterrupted()) {
            if (wifiHasAddress(context)) {
                if (canReach(LAN_HOST)) {
                    notifyReady(LAN_HOST);
                    return;
                }
                if (canReach(FORMAL_HOST)) {
                    notifyReady(FORMAL_HOST);
                    return;
                }
            } else if (pollCount >= 4) {
                nudgeWifi(context);
            }
            pollCount++;
            sleep(pollCount <= 8 ? FAST_TICK_MS : TICK_MS);
        }
    }

    private static void notifyReady(String host) {
        Log.i(TAG, "Hermes host reachable: " + host + ":" + PORT);
        reachableHost = host;
        reachable = true;
        final ReadyListener current = listener;
        if (current != null) {
            main.post(new Runnable() {
                @Override
                public void run() {
                    current.onHostReachable(host);
                }
            });
        }
    }

    private static boolean wifiHasAddress(Context context) {
        WifiManager wifi = (WifiManager) context.getApplicationContext()
                .getSystemService(Context.WIFI_SERVICE);
        if (wifi == null) {
            return false;
        }
        try {
            return wifi.getConnectionInfo() != null && wifi.getConnectionInfo().getIpAddress() != 0;
        } catch (RuntimeException e) {
            return false;
        }
    }

    private static boolean canReach(String host) {
        Socket socket = null;
        try {
            socket = new Socket();
            socket.connect(new InetSocketAddress(host, PORT), 2000);
            return true;
        } catch (Exception e) {
            return false;
        } finally {
            if (socket != null) {
                try {
                    socket.close();
                } catch (Exception ignored) {
                }
            }
        }
    }

    private static void ensureWifiEnabled(Context context) {
        WifiManager wifi = (WifiManager) context.getApplicationContext()
                .getSystemService(Context.WIFI_SERVICE);
        if (wifi != null && !wifi.isWifiEnabled()) {
            try {
                wifi.setWifiEnabled(true);
            } catch (SecurityException ignored) {
            }
        }
    }

    private static void nudgeWifi(Context context) {
        WifiManager wifi = (WifiManager) context.getApplicationContext()
                .getSystemService(Context.WIFI_SERVICE);
        if (wifi == null) {
            return;
        }
        try {
            wifi.startScan();
            wifi.reconnect();
        } catch (SecurityException ignored) {
        }
    }

    private static void putGlobalSafe(DevicePolicyManager dpm, ComponentName admin, String key, String value) {
        try {
            dpm.setGlobalSetting(admin, key, value);
        } catch (RuntimeException ignored) {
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
        try {
            dpm.setPermissionGrantState(admin, context.getPackageName(),
                    Manifest.permission.ACCESS_FINE_LOCATION,
                    DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED);
            dpm.setPermissionGrantState(admin, context.getPackageName(),
                    Manifest.permission.ACCESS_COARSE_LOCATION,
                    DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED);
        } catch (RuntimeException ignored) {
        }
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
