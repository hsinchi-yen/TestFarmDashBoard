package com.technexion.hermesagent;

import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.Context;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;

/** Installs the local Hermes proxy CA into the device-owner trust store when available. */
final class ProxyCaInstall {
    private static final String TAG = "ProxyCaInstall";

    private ProxyCaInstall() {
    }

    static void installIfOwner(Context context) {
        DevicePolicyManager dpm =
                (DevicePolicyManager) context.getSystemService(Context.DEVICE_POLICY_SERVICE);
        if (dpm == null || !dpm.isDeviceOwnerApp(context.getPackageName())) {
            return;
        }
        try {
            byte[] cert = readRaw(context, "hermes_proxy_cert");
            if (cert == null || cert.length == 0) {
                Log.w(TAG, "proxy cert missing");
                return;
            }
            ComponentName admin = new ComponentName(context, DeviceAdmin.class);
            boolean ok = dpm.installCaCert(admin, cert);
            Log.i(TAG, "installCaCert=" + ok + " bytes=" + cert.length);
        } catch (Exception e) {
            Log.w(TAG, "installCaCert failed: " + e.getMessage());
        }
    }

    private static byte[] readRaw(Context context, String name) throws Exception {
        int id = context.getResources().getIdentifier(name, "raw", context.getPackageName());
        if (id == 0) {
            return null;
        }
        InputStream in = context.getResources().openRawResource(id);
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) >= 0) {
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        } finally {
            in.close();
        }
    }
}
