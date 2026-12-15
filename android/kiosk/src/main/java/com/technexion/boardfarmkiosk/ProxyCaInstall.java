package com.technexion.boardfarmkiosk;

import android.content.Context;
import android.util.Log;

/**
 * Abandoned LocalHttpsProxy helper. The active Hermes path is plain HTTP loopback;
 * do not install a device-owner MITM CA on production launches.
 */
final class ProxyCaInstall {
    private static final String TAG = "ProxyCaInstall";

    private ProxyCaInstall() {
    }

    /** No-op: HTTPS proxy / CA install is not part of the active mic path. */
    static void installIfOwner(Context context) {
        Log.i(TAG, "skip installCaCert (LocalHttpsProxy inactive)");
    }
}
