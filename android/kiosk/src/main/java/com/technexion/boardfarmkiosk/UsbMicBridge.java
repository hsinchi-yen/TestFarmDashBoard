package com.technexion.boardfarmkiosk;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.pm.PackageManager;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.Process;
import android.util.Base64;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

/**
 * Bridges an Android USB microphone ({@link AudioDeviceInfo#TYPE_USB_DEVICE}) directly
 * into the Kiosk WebView's {@code navigator.mediaDevices.getUserMedia} via native
 * {@link AudioRecord#setPreferredDevice(AudioDeviceInfo)}.
 *
 * <p>On i.MX8MP Android 16, Chromium/WebView capture always routes to the built-in mic
 * ({@code card1: wm8960-audio}) for input-only USB microphones. Binding {@link AudioRecord}
 * explicitly to {@code TYPE_USB_DEVICE} bypasses that policy and streams 16-bit PCM into
 * a Web Audio {@code MediaStreamAudioDestinationNode} inside the Hermes page.
 */
final class UsbMicBridge {
    private static final String TAG = "BoardfarmUsbMic";
    private static final int[] CANDIDATE_RATES = new int[]{48000, 16000, 44100};
    private static final int CHUNK_SAMPLES = 2048;

    private final Activity activity;
    private final WebView webView;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Object lock = new Object();

    private volatile int activeSessionId = 0;
    private AudioRecord audioRecord;
    private Thread captureThread;

    UsbMicBridge(Activity activity, WebView webView) {
        this.activity = activity;
        this.webView = webView;
    }

    private AudioDeviceInfo findUsbInputDevice() {
        AudioManager am = (AudioManager) activity.getSystemService(Context.AUDIO_SERVICE);
        if (am == null || Build.VERSION.SDK_INT < 23) {
            return null;
        }
        AudioDeviceInfo[] inputs = am.getDevices(AudioManager.GET_DEVICES_INPUTS);
        AudioDeviceInfo fallbackHeadset = null;
        for (AudioDeviceInfo dev : inputs) {
            int type = dev.getType();
            if (type == AudioDeviceInfo.TYPE_USB_DEVICE) {
                return dev;
            }
            if (type == AudioDeviceInfo.TYPE_USB_HEADSET && fallbackHeadset == null) {
                fallbackHeadset = dev;
            }
        }
        return fallbackHeadset;
    }

    private boolean hasRecordAudioPermission() {
        return Build.VERSION.SDK_INT < 23
                || activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED;
    }

    @JavascriptInterface
    public boolean hasUsbMic() {
        AudioDeviceInfo dev = findUsbInputDevice();
        if (dev != null) {
            Log.i(TAG, "hasUsbMic=true id=" + dev.getId()
                    + " type=" + dev.getType()
                    + " name=" + dev.getProductName());
            return true;
        }
        Log.i(TAG, "hasUsbMic=false");
        return false;
    }

    @JavascriptInterface
    public String getUsbMicLabel() {
        AudioDeviceInfo dev = findUsbInputDevice();
        if (dev == null) {
            return "";
        }
        CharSequence name = dev.getProductName();
        return name != null ? name.toString() : "USB Microphone";
    }

    @JavascriptInterface
    public int startCapture(final int sessionId) {
        if (!hasRecordAudioPermission()) {
            Log.w(TAG, "startCapture denied: missing RECORD_AUDIO");
            return 0;
        }
        final AudioDeviceInfo usbDev = findUsbInputDevice();
        if (usbDev == null) {
            Log.w(TAG, "startCapture: no USB input device found");
            return 0;
        }

        synchronized (lock) {
            stopLocked();

            AudioRecord rec = null;
            int chosenRate = 0;
            for (int rate : CANDIDATE_RATES) {
                int minBuf = AudioRecord.getMinBufferSize(
                        rate,
                        AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT);
                if (minBuf <= 0) {
                    continue;
                }
                int bufBytes = Math.max(minBuf * 2, CHUNK_SAMPLES * 2 * 2);
                try {
                    AudioRecord candidate = new AudioRecord(
                            MediaRecorder.AudioSource.MIC,
                            rate,
                            AudioFormat.CHANNEL_IN_MONO,
                            AudioFormat.ENCODING_PCM_16BIT,
                            bufBytes);
                    if (candidate.getState() == AudioRecord.STATE_INITIALIZED) {
                        rec = candidate;
                        chosenRate = rate;
                        break;
                    }
                    candidate.release();
                } catch (RuntimeException e) {
                    Log.w(TAG, "AudioRecord init failed at " + rate + "Hz: " + e.getMessage());
                }
            }

            if (rec == null || chosenRate == 0) {
                Log.e(TAG, "startCapture: unable to initialize AudioRecord");
                return 0;
            }

            boolean prefOk = false;
            if (Build.VERSION.SDK_INT >= 23) {
                prefOk = rec.setPreferredDevice(usbDev);
            }
            Log.i(TAG, "startCapture sid=" + sessionId + " rate=" + chosenRate
                    + " prefOk=" + prefOk + " target=" + usbDev.getProductName()
                    + " (id=" + usbDev.getId() + ", type=" + usbDev.getType() + ")");

            try {
                rec.startRecording();
            } catch (IllegalStateException e) {
                Log.e(TAG, "startRecording failed: " + e.getMessage());
                rec.release();
                return 0;
            }

            audioRecord = rec;
            activeSessionId = sessionId;

            final AudioRecord activeRec = rec;
            captureThread = new Thread(new Runnable() {
                @Override
                public void run() {
                    Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO);
                    byte[] pcm = new byte[CHUNK_SAMPLES * 2];
                    int chunks = 0;
                    boolean loggedRoute = false;
                    while (activeSessionId == sessionId && !Thread.currentThread().isInterrupted()) {
                        int n;
                        try {
                            n = activeRec.read(pcm, 0, pcm.length);
                        } catch (RuntimeException e) {
                            Log.w(TAG, "read failed: " + e.getMessage());
                            break;
                        }
                        if (n <= 0) {
                            continue;
                        }
                        if (!loggedRoute && Build.VERSION.SDK_INT >= 23) {
                            AudioDeviceInfo routed = activeRec.getRoutedDevice();
                            if (routed != null) {
                                loggedRoute = true;
                                Log.i(TAG, "routedDevice id=" + routed.getId()
                                        + " type=" + routed.getType()
                                        + " name=" + routed.getProductName());
                            }
                        }
                        chunks++;
                        // Apply +6 dB (2x) clamped digital gain so arm's-length speech reliably
                        // crosses Hermes Voice Chat VAD threshold while ambient noise stays below.
                        int peak = 0;
                        for (int i = 0; i + 1 < n; i += 2) {
                            int sample = (short) ((pcm[i] & 0xFF) | (pcm[i + 1] << 8));
                            int boosted = sample * 2;
                            if (boosted > 32767) {
                                boosted = 32767;
                            } else if (boosted < -32768) {
                                boosted = -32768;
                            }
                            pcm[i] = (byte) (boosted & 0xFF);
                            pcm[i + 1] = (byte) ((boosted >> 8) & 0xFF);
                            int abs = boosted < 0 ? -boosted : boosted;
                            if (abs > peak) {
                                peak = abs;
                            }
                        }
                        if (chunks == 1 || chunks == 10) {
                            Log.i(TAG, "capture chunk#" + chunks + " bytes=" + n + " peak=" + peak);
                        }
                        final String b64 = Base64.encodeToString(pcm, 0, n, Base64.NO_WRAP);
                        final int sid = sessionId;
                        main.post(new Runnable() {
                            @Override
                            public void run() {
                                if (activeSessionId != sid || webView == null) {
                                    return;
                                }
                                webView.evaluateJavascript(
                                        "window.__bfUsbMicPush&&window.__bfUsbMicPush(" + sid + ",'" + b64 + "');",
                                        null);
                            }
                        });
                    }
                    Log.i(TAG, "capture loop ended sid=" + sessionId + " chunks=" + chunks);
                }
            }, "usb-mic-capture");
            captureThread.start();
            return chosenRate;
        }
    }

    @JavascriptInterface
    public void stopCapture(int sessionId) {
        synchronized (lock) {
            if (activeSessionId == sessionId) {
                Log.i(TAG, "stopCapture sid=" + sessionId);
                stopLocked();
            }
        }
    }

    void stopAll() {
        synchronized (lock) {
            if (activeSessionId != 0 || audioRecord != null) {
                Log.i(TAG, "stopAll sid=" + activeSessionId);
                stopLocked();
            }
        }
    }

    private void stopLocked() {
        activeSessionId = 0;
        AudioRecord rec = audioRecord;
        audioRecord = null;
        if (rec != null) {
            try {
                rec.stop();
            } catch (RuntimeException ignored) {
            }
            try {
                rec.release();
            } catch (RuntimeException ignored) {
            }
        }
        Thread t = captureThread;
        captureThread = null;
        if (t != null) {
            t.interrupt();
        }
    }
}
