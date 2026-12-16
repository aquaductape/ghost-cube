package com.ghostcube.bridge;

import android.content.Context;
import android.graphics.Color;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

/**
 * Hosts a tiny hidden Chromium WebView running Ghost Cube's shared WebRTC Cast
 * host (`cast-bundle.js` + `cast-host.html`) on `http://127.0.0.1:<port>/__cast-host`.
 *
 * Mounted at index 0 behind the opaque primary WebView inside the VirtualDisplay
 * Presentation so Android never suspends RTCPeerConnection or canvas.captureStream(60)
 * when MainActivity is backgrounded, enabling smooth P2P WebRTC casting from the
 * Android Bridge to iOS Safari, iPadOS, Desktop, or another phone.
 */
public final class CastHostManager {
    private static final String TAG = "GhostCubeCast";

    public interface StatusListener {
        void onCastStatusChanged(BridgeState.Snapshot snapshot);
    }

    private final VirtualWebViewHost virtualHost;
    private final StatusListener statusListener;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private CastWebView castWebView;
    private boolean pageReady = false;
    private boolean castWanted = false;
    private boolean released = false;
    private int activePort = BridgeState.DEFAULT_PORT;
    private String requestedAppUrl = BridgeState.DEFAULT_CAST_APP_URL;

    private volatile CompletableFuture<String> pendingManualOffer;
    private volatile CompletableFuture<Boolean> pendingManualAnswer;
    private volatile CompletableFuture<BridgeState.Snapshot> pendingStartUrl;

    public CastHostManager(VirtualWebViewHost virtualHost, StatusListener statusListener) {
        this.virtualHost = virtualHost;
        this.statusListener = statusListener;
    }

    /** Starts the P2P WebRTC Cast host and generates a fresh 1-way QR room. */
    public void startCast(int port, String appUrl) {
        mainHandler.post(() -> {
            if (released) return;
            activePort = port;
            String normalized = BridgeState.normalizeCastAppUrl(appUrl);
            if (normalized != null) {
                requestedAppUrl = normalized;
                BridgeState.setCastAppUrl(normalized);
            } else {
                requestedAppUrl = BridgeState.get().castAppUrl;
            }
            castWanted = true;

            BridgeState.Snapshot snap = BridgeState.get();
            if (!"idle".equals(snap.castState) && !"error".equals(snap.castState) && castWebView != null && pageReady) {
                invokeJsSetAppUrl();
                return;
            }

            BridgeState.updateCast("waiting", "", 0, 0, "", null, null);
            ensureCastWebView();
            if (pageReady && castWebView != null) {
                invokeJsStart();
            }
        });
    }

    /** Updates the target Ghost Cube base URL live (rebuilds QR code without restarting relays). */
    public void setAppUrl(String appUrl) {
        String normalized = BridgeState.normalizeCastAppUrl(appUrl);
        if (normalized == null) return;
        mainHandler.post(() -> {
            if (released) return;
            requestedAppUrl = normalized;
            BridgeState.setCastAppUrl(normalized);
            if (castWebView != null && pageReady && castWanted) {
                invokeJsSetAppUrl();
            }
        });
    }

    /** Starts Cast and waits briefly for the share URL to be ready (used by HTTP API). */
    public BridgeState.Snapshot startCastAndAwaitUrl(int port, String appUrl, long timeoutMs) {
        CompletableFuture<BridgeState.Snapshot> future = new CompletableFuture<>();
        pendingStartUrl = future;
        startCast(port, appUrl);
        BridgeState.Snapshot cur = BridgeState.get();
        if (!cur.castUrl.isEmpty() && !"idle".equals(cur.castState)) {
            return cur;
        }
        try {
            return future.get(Math.max(200L, timeoutMs), TimeUnit.MILLISECONDS);
        } catch (Throwable ignored) {
            return BridgeState.get();
        } finally {
            if (pendingStartUrl == future) {
                pendingStartUrl = null;
            }
        }
    }

    public void stopCast() {
        mainHandler.post(() -> {
            castWanted = false;
            completePendingFuturesOnStop();
            if (castWebView != null && pageReady) {
                try {
                    castWebView.evaluateJavascript("window.__gcCastStop && window.__gcCastStop()", null);
                } catch (Throwable ignored) {
                }
            }
            destroyCastWebViewLocked();
            BridgeState.updateCast("idle", "", 0, 0, "", null, null);
            if (statusListener != null) {
                statusListener.onCastStatusChanged(BridgeState.get());
            }
        });
    }

    public String createManualOffer(int port, String appUrl) {
        startCastAndAwaitUrl(port, appUrl, 2500L);
        CompletableFuture<String> future = new CompletableFuture<>();
        pendingManualOffer = future;
        mainHandler.post(() -> {
            if (released || castWebView == null || !pageReady) {
                future.complete("");
                return;
            }
            try {
                castWebView.evaluateJavascript("window.__gcCastManualOffer && window.__gcCastManualOffer()", null);
            } catch (Throwable t) {
                future.complete("");
            }
        });
        try {
            return future.get(6000L, TimeUnit.MILLISECONDS);
        } catch (Throwable ignored) {
            return "";
        } finally {
            if (pendingManualOffer == future) {
                pendingManualOffer = null;
            }
        }
    }

    public boolean acceptManualAnswer(String answerCode) {
        if (answerCode == null || answerCode.trim().isEmpty()) return false;
        CompletableFuture<Boolean> future = new CompletableFuture<>();
        pendingManualAnswer = future;
        final String escaped = JSONObject.quote(answerCode.trim());
        mainHandler.post(() -> {
            if (released || castWebView == null || !pageReady) {
                future.complete(false);
                return;
            }
            try {
                castWebView.evaluateJavascript(
                        "window.__gcCastManualAnswer && window.__gcCastManualAnswer(" + escaped + ")",
                        null
                );
            } catch (Throwable t) {
                future.complete(false);
            }
        });
        try {
            return Boolean.TRUE.equals(future.get(5000L, TimeUnit.MILLISECONDS));
        } catch (Throwable ignored) {
            return false;
        } finally {
            if (pendingManualAnswer == future) {
                pendingManualAnswer = null;
            }
        }
    }

    public void release() {
        mainHandler.post(() -> {
            released = true;
            castWanted = false;
            completePendingFuturesOnStop();
            destroyCastWebViewLocked();
            BridgeState.updateCast("idle", "", 0, 0, "", null, null);
        });
    }

    private void ensureCastWebView() {
        if (castWebView != null) return;
        virtualHost.ensureInitialized();
        Context ctx = virtualHost.getPresentationContext();

        CastWebView wv = new CastWebView(ctx);
        wv.setBackgroundColor(Color.TRANSPARENT);
        WebSettings settings = wv.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);

        wv.addJavascriptInterface(new NativeCastBridge(), "__ghostCastNative");
        wv.setWebViewClient(new WebViewClient());
        wv.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage msg) {
                if (msg != null) {
                    Log.d(TAG, "[cast-host] " + msg.message());
                }
                return true;
            }
        });

        castWebView = wv;
        pageReady = false;
        virtualHost.attachBackgroundWebView(wv);
        wv.onResume();
        wv.resumeTimers();
        wv.loadUrl("http://127.0.0.1:" + activePort + "/__cast-host?port=" + activePort);
    }

    private void destroyCastWebViewLocked() {
        pageReady = false;
        CastWebView wv = castWebView;
        castWebView = null;
        if (wv != null) {
            virtualHost.detachBackgroundWebView(wv);
            try {
                wv.stopLoading();
                wv.loadUrl("about:blank");
                wv.onPause();
                wv.destroy();
            } catch (Throwable ignored) {
            }
        }
    }

    private void invokeJsStart() {
        if (castWebView == null || !pageReady || !castWanted) return;
        String arg = JSONObject.quote(requestedAppUrl);
        try {
            castWebView.evaluateJavascript("window.__gcCastStart && window.__gcCastStart(" + arg + ")", null);
        } catch (Throwable t) {
            Log.e(TAG, "Failed to invoke __gcCastStart", t);
            BridgeState.updateCast("error", "", 0, 0, "", "Failed to start Cast host.", t.getMessage());
        }
    }

    private void invokeJsSetAppUrl() {
        if (castWebView == null || !pageReady || !castWanted) return;
        String arg = JSONObject.quote(requestedAppUrl);
        try {
            castWebView.evaluateJavascript("window.__gcCastSetAppUrl && window.__gcCastSetAppUrl(" + arg + ")", null);
        } catch (Throwable t) {
            Log.w(TAG, "Failed to invoke __gcCastSetAppUrl: " + t.getMessage());
        }
    }

    private void completePendingFuturesOnStop() {
        CompletableFuture<String> offer = pendingManualOffer;
        if (offer != null) offer.complete("");
        CompletableFuture<Boolean> ans = pendingManualAnswer;
        if (ans != null) ans.complete(false);
        CompletableFuture<BridgeState.Snapshot> start = pendingStartUrl;
        if (start != null) start.complete(BridgeState.get());
    }

    private final class NativeCastBridge {
        @JavascriptInterface
        public void onHostReady() {
            mainHandler.post(() -> {
                if (released || castWebView == null) return;
                pageReady = true;
                if (castWanted) {
                    invokeJsStart();
                }
            });
        }

        @JavascriptInterface
        public void onCastStatus(String jsonStr) {
            mainHandler.post(() -> {
                if (released || jsonStr == null) return;
                try {
                    JSONObject obj = new JSONObject(jsonStr);
                    String state = obj.optString("state", "idle");
                    String url = obj.optString("url", "");
                    int relays = obj.optInt("relays", 0);
                    int qrViewSize = obj.optInt("qrViewSize", 0);
                    String qrPath = obj.optString("qrPath", "");
                    String err = obj.optString("error", "");
                    String errDetails = obj.optString("errorDetails", "");

                    if (!castWanted && !"idle".equals(state)) {
                        return;
                    }
                    BridgeState.updateCast(
                            state,
                            url,
                            relays,
                            qrViewSize,
                            qrPath,
                            err.isEmpty() ? null : err,
                            errDetails.isEmpty() ? null : errDetails
                    );
                    BridgeState.Snapshot snap = BridgeState.get();
                    if (!url.isEmpty() || "error".equals(state)) {
                        CompletableFuture<BridgeState.Snapshot> f = pendingStartUrl;
                        if (f != null && !f.isDone()) {
                            f.complete(snap);
                        }
                    }
                    if (statusListener != null) {
                        statusListener.onCastStatusChanged(snap);
                    }
                } catch (Throwable t) {
                    Log.w(TAG, "Bad cast status payload: " + t.getMessage());
                }
            });
        }

        @JavascriptInterface
        public void onManualOffer(String code, String err) {
            CompletableFuture<String> f = pendingManualOffer;
            if (f != null) {
                f.complete(code != null ? code : "");
            }
        }

        @JavascriptInterface
        public void onManualAnswer(boolean ok, String err) {
            CompletableFuture<Boolean> f = pendingManualAnswer;
            if (f != null) {
                f.complete(ok);
            }
        }
    }

    /** Background WebView that stays visible/active on the VirtualDisplay Presentation. */
    private static final class CastWebView extends WebView {
        CastWebView(Context context) {
            super(context);
        }

        @Override
        public boolean hasWindowFocus() {
            return true;
        }

        @Override
        public void onWindowFocusChanged(boolean hasWindowFocus) {
            super.onWindowFocusChanged(true);
        }

        @Override
        protected void onWindowVisibilityChanged(int visibility) {
            super.onWindowVisibilityChanged(VISIBLE);
        }
    }
}
