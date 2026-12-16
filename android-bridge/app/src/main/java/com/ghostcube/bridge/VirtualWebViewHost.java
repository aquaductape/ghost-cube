package com.ghostcube.bridge;

import android.app.Activity;
import android.app.Presentation;
import android.content.Context;
import android.content.MutableContextWrapper;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.text.InputType;
import android.util.Log;
import android.view.Display;
import android.view.Gravity;
import android.view.Surface;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Hosts a hardware-accelerated Chromium WebView inside a private VirtualDisplay
 * + Presentation backed by a modular {@link FrameTransport}.
 *
 * Keeps GPU layers, CSS animations, WebGL maps, scrolling, and video rendering
 * smoothly while Mobile Chrome remains in the foreground (zero root, zero
 * Accessibility service, zero SYSTEM_ALERT_WINDOW overlay permission).
 *
 * Also supports seamlessly reparenting the exact same live WebView into
 * {@link MainActivity} for interactive full-screen sign-in with persistent cookies.
 */
public final class VirtualWebViewHost {
    private static final String TAG = "GhostCubeVirtualHost";

    public interface StateCallback {
        void onMetadataChanged(String url, String title, int width, int height, boolean squareViewport, int squareSize);
        void onError(String message);
        void onInputFocusChanged(
                boolean editable,
                String inputType,
                String inputMode,
                String enterKeyHint,
                boolean multiline,
                int seq,
                JSONObject rect
        );
        void onEditableRectsChanged(JSONArray rects);
    }

    private final Context serviceContext;
    private final FrameTransport frameTransport;
    private final StateCallback stateCallback;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final InputInjector inputInjector = new InputInjector();

    private DisplayManager displayManager;
    private VirtualDisplay virtualDisplay;
    private Context presentationContext;
    private VirtualWebPresentation presentation;
    private FrameLayout presentationRoot;
    private MutableContextWrapper webViewContext;
    private VirtualWebView webView;

    private boolean initialized = false;
    private boolean released = false;
    private boolean streaming = false;
    private boolean attachedToActivity = false;
    private FrameLayout activityHostContainer = null;

    private static final String DESKTOP_USER_AGENT =
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

    private boolean squareViewport = BridgeState.get().squareViewport;
    private int squareSize = BridgeState.get().squareSize;
    private int vpWidth = squareViewport ? squareSize : BridgeState.WIDE_WIDTH;
    private int vpHeight = squareViewport ? squareSize : BridgeState.WIDE_HEIGHT;
    private boolean desktopUa = false;
    private String mobileUserAgent = "";
    private String currentUrl = "";
    private String currentTitle = "Android WebView";

    private boolean editableFocused = false;
    private String editableInputType = "";
    private String editableInputMode = "";
    private String editableEnterKeyHint = "";
    private boolean editableMultiline = false;
    private int editableFocusSeq = 0;
    private int focusProbeToken = 0;
    private int editableRectsToken = 0;
    private String lastEditableRectsJson = "";
    private JSONArray lastEditableRects = new JSONArray();

    private static final String INSPECT_EDITABLE_EXPR =
            "(() => {"
            + "try {"
            + "let el = document.activeElement;"
            + "let offX = 0, offY = 0;"
            + "for (let depth = 0; depth < 8 && el; depth++) {"
            + "  if (el.shadowRoot && el.shadowRoot.activeElement) { el = el.shadowRoot.activeElement; continue; }"
            + "  if (el.tagName === 'IFRAME') {"
            + "    try {"
            + "      const inner = el.contentDocument && el.contentDocument.activeElement;"
            + "      if (inner && inner !== el) {"
            + "        const fr = el.getBoundingClientRect();"
            + "        offX += fr.left; offY += fr.top; el = inner; continue;"
            + "      }"
            + "    } catch (_) {}"
            + "  }"
            + "  break;"
            + "}"
            + "if (!el) return { editable: false };"
            + "const tag = (el.tagName || '').toLowerCase();"
            + "const ce = Boolean(el.isContentEditable);"
            + "const role = ((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();"
            + "const skip = { button:1, submit:1, reset:1, checkbox:1, radio:1, range:1, color:1, file:1, image:1, hidden:1 };"
            + "const type = tag === 'input' ? String(el.type || 'text').toLowerCase() : '';"
            + "const editable = ce || tag === 'textarea' || (tag === 'input' && !skip[type] && !el.disabled && !el.readOnly)"
            + "  || (role === 'textbox' && !el.hasAttribute('aria-readonly') && !el.hasAttribute('aria-disabled'));"
            + "if (!editable) return { editable: false };"
            + "let rect = null;"
            + "try {"
            + "  const vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);"
            + "  const vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);"
            + "  const r = el.getBoundingClientRect();"
            + "  const left = r.left + offX, top = r.top + offY, right = r.right + offX, bottom = r.bottom + offY;"
            + "  if (r.width >= 4 && r.height >= 4 && right > 0 && bottom > 0 && left < vw && top < vh) {"
            + "    rect = {"
            + "      u0: Math.round(Math.max(0, Math.min(1, left / vw)) * 1000) / 1000,"
            + "      v0: Math.round(Math.max(0, Math.min(1, top / vh)) * 1000) / 1000,"
            + "      u1: Math.round(Math.max(0, Math.min(1, right / vw)) * 1000) / 1000,"
            + "      v1: Math.round(Math.max(0, Math.min(1, bottom / vh)) * 1000) / 1000"
            + "    };"
            + "  }"
            + "} catch (_) {}"
            + "return {"
            + "  editable: true,"
            + "  inputType: type || (tag === 'textarea' ? 'textarea' : 'text'),"
            + "  inputMode: (el.getAttribute && el.getAttribute('inputmode')) || '',"
            + "  enterKeyHint: (el.getAttribute && el.getAttribute('enterkeyhint')) || '',"
            + "  multiline: tag === 'textarea' || ce,"
            + "  rect"
            + "};"
            + "} catch (e) { return { editable: false }; }"
            + "})()";

    private static final String INSPECT_EDITABLE_RECTS_JSON_JS =
            "(() => {"
            + "try {"
            + "const vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);"
            + "const vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);"
            + "const skip = { button:1, submit:1, reset:1, checkbox:1, radio:1, range:1, color:1, file:1, image:1, hidden:1 };"
            + "const out = [];"
            + "const seen = new Set();"
            + "let visited = 0;"
            + "const checkEl = (el, offX, offY) => {"
            + "  if (!el || seen.has(el) || out.length >= 48) return;"
            + "  const tag = (el.tagName || '').toLowerCase();"
            + "  const ce = Boolean(el.isContentEditable);"
            + "  const role = ((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();"
            + "  const type = tag === 'input' ? String(el.type || 'text').toLowerCase() : '';"
            + "  const editable = ce || tag === 'textarea' || (tag === 'input' && !skip[type] && !el.disabled && !el.readOnly)"
            + "    || (role === 'textbox' && !el.hasAttribute('aria-readonly') && !el.hasAttribute('aria-disabled'));"
            + "  if (!editable) return;"
            + "  seen.add(el);"
            + "  const r = el.getBoundingClientRect();"
            + "  if (r.width < 4 || r.height < 4) return;"
            + "  const left = r.left + offX, top = r.top + offY, right = r.right + offX, bottom = r.bottom + offY;"
            + "  if (right <= 0 || bottom <= 0 || left >= vw || top >= vh) return;"
            + "  const cs = getComputedStyle(el);"
            + "  if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0.01) return;"
            + "  const u0 = Math.max(0, Math.min(1, left / vw)), v0 = Math.max(0, Math.min(1, top / vh));"
            + "  const u1 = Math.max(0, Math.min(1, right / vw)), v1 = Math.max(0, Math.min(1, bottom / vh));"
            + "  if (u1 - u0 < 0.004 || v1 - v0 < 0.004) return;"
            + "  out.push({"
            + "    u0: Math.round(u0 * 1000) / 1000, v0: Math.round(v0 * 1000) / 1000,"
            + "    u1: Math.round(u1 * 1000) / 1000, v1: Math.round(v1 * 1000) / 1000,"
            + "    inputType: type || (tag === 'textarea' ? 'textarea' : 'text'),"
            + "    inputMode: (el.getAttribute && el.getAttribute('inputmode')) || '',"
            + "    enterKeyHint: (el.getAttribute && el.getAttribute('enterkeyhint')) || '',"
            + "    multiline: tag === 'textarea' || ce"
            + "  });"
            + "};"
            + "const scanRoot = (root, offX, offY, depth) => {"
            + "  if (!root || depth > 5 || out.length >= 48 || visited >= 6000) return;"
            + "  try {"
            + "    const direct = root.querySelectorAll('input, textarea, [contenteditable], [role=\"textbox\"]');"
            + "    for (let i = 0; i < direct.length && out.length < 48; i++) checkEl(direct[i], offX, offY);"
            + "  } catch (_) {}"
            + "  try {"
            + "    const all = root.querySelectorAll('*');"
            + "    for (let i = 0; i < all.length && visited < 6000 && out.length < 48; i++) {"
            + "      visited++;"
            + "      const node = all[i];"
            + "      if (node.shadowRoot) scanRoot(node.shadowRoot, offX, offY, depth + 1);"
            + "      else if (node.tagName === 'IFRAME') {"
            + "        try {"
            + "          const doc = node.contentDocument;"
            + "          if (doc) {"
            + "            const fr = node.getBoundingClientRect();"
            + "            if (fr.width >= 4 && fr.height >= 4) scanRoot(doc, offX + fr.left, offY + fr.top, depth + 1);"
            + "          }"
            + "        } catch (_) {}"
            + "      }"
            + "    }"
            + "  } catch (_) {}"
            + "};"
            + "scanRoot(document, 0, 0, 0);"
            + "return JSON.stringify(out);"
            + "} catch (_) { return '[]'; }"
            + "})()";

    private static final String INSTALL_FOCUS_OBSERVER_JS =
            "(() => {"
            + "if (window.__gcFocusInstalled) return;"
            + "window.__gcFocusInstalled = true;"
            + "let blurTimer = 0;"
            + "const report = () => {"
            + "  const b = window.__ghostCubeBridge;"
            + "  if (!b || typeof b.onFocusChanged !== 'function') return;"
            + "  const info = " + INSPECT_EDITABLE_EXPR + ";"
            + "  if (info && info.editable) {"
            + "    b.onFocusChanged(true, info.inputType || 'text', info.inputMode || '', info.enterKeyHint || '', Boolean(info.multiline), info.rect ? JSON.stringify(info.rect) : '');"
            + "  } else {"
            + "    b.onFocusChanged(false, '', '', '', false, '');"
            + "  }"
            + "};"
            + "document.addEventListener('focusin', () => { clearTimeout(blurTimer); report(); }, true);"
            + "document.addEventListener('focusout', () => { clearTimeout(blurTimer); blurTimer = setTimeout(report, 35); }, true);"
            + "})();";

    private static final String PROBE_EDITABLE_JSON_JS =
            "JSON.stringify(" + INSPECT_EDITABLE_EXPR + ")";

    // Gentle repaint nudge right after navigation/resize so static pages always emit a fresh frame.
    private final Runnable repaintNudge = () -> {
        if (!released && webView != null && !attachedToActivity) {
            webView.postInvalidateOnAnimation();
        }
    };

    public VirtualWebViewHost(
            Context serviceContext,
            FrameTransport frameTransport,
            StateCallback stateCallback
    ) {
        this.serviceContext = serviceContext.getApplicationContext();
        this.frameTransport = frameTransport;
        this.stateCallback = stateCallback;
    }

    public FrameTransport getFrameTransport() {
        return frameTransport;
    }

    public int getWidth() {
        return vpWidth;
    }

    public int getHeight() {
        return vpHeight;
    }

    public boolean isSquareViewport() {
        return squareViewport;
    }

    public int getSquareSize() {
        return squareSize;
    }

    public String getCurrentUrl() {
        return currentUrl.isEmpty() ? BridgeState.DEFAULT_URL : currentUrl;
    }

    public String getCurrentTitle() {
        return currentTitle;
    }

    public boolean isStreaming() {
        return streaming;
    }

    public boolean isAttachedToActivity() {
        return attachedToActivity;
    }

    public JSONArray getLastEditableRects() {
        return lastEditableRects;
    }

    public Context getPresentationContext() {
        return presentationContext != null ? presentationContext : serviceContext;
    }

    /**
     * Mounts an auxiliary headless WebView (such as the WebRTC Cast host) at index 0
     * behind the opaque primary WebView inside the VirtualDisplay Presentation so
     * Android keeps its timers, WebRTC peer connection, and canvas.captureStream alive
     * even while MainActivity is backgrounded.
     */
    public void attachBackgroundWebView(WebView auxWebView) {
        mainHandler.post(() -> {
            if (released || auxWebView == null) return;
            ensureInitialized();
            if (!initialized || presentationRoot == null) return;
            if (auxWebView.getParent() instanceof ViewGroup) {
                ((ViewGroup) auxWebView.getParent()).removeView(auxWebView);
            }
            presentationRoot.addView(auxWebView, 0, new FrameLayout.LayoutParams(1, 1));
        });
    }

    public void detachBackgroundWebView(WebView auxWebView) {
        mainHandler.post(() -> {
            if (auxWebView == null) return;
            if (auxWebView.getParent() instanceof ViewGroup) {
                ((ViewGroup) auxWebView.getParent()).removeView(auxWebView);
            }
        });
    }

    /** Ensure VirtualDisplay, Presentation, and WebView are initialized on the main thread. */
    public void ensureInitialized() {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            mainHandler.post(this::ensureInitialized);
            return;
        }
        if (initialized || released) {
            return;
        }
        try {
            displayManager = (DisplayManager) serviceContext.getSystemService(Context.DISPLAY_SERVICE);
            if (displayManager == null) {
                emitError("DisplayManager unavailable.");
                return;
            }

            vpWidth = squareViewport ? squareSize : BridgeState.WIDE_WIDTH;
            vpHeight = squareViewport ? squareSize : BridgeState.WIDE_HEIGHT;

            Surface surface = frameTransport.configureSurface(vpWidth, vpHeight);
            if (surface == null) {
                emitError("Failed to allocate VirtualDisplay capture surface.");
                return;
            }

            int flags = DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY
                    | DisplayManager.VIRTUAL_DISPLAY_FLAG_PRESENTATION;
            virtualDisplay = displayManager.createVirtualDisplay(
                    "GhostCubeLiveWebView",
                    vpWidth,
                    vpHeight,
                    BridgeState.VIRTUAL_DENSITY_DPI,
                    surface,
                    flags
            );
            if (virtualDisplay == null || virtualDisplay.getDisplay() == null) {
                emitError("Failed to create VirtualDisplay.");
                return;
            }

            Display display = virtualDisplay.getDisplay();
            Context displayContext = serviceContext.createDisplayContext(display);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                presentationContext = displayContext.createWindowContext(
                        WindowManager.LayoutParams.TYPE_PRIVATE_PRESENTATION,
                        null
                );
            } else {
                presentationContext = displayContext;
            }

            webViewContext = new MutableContextWrapper(presentationContext);
            webView = createConfiguredWebView(webViewContext);
            webView.setVirtualPresentationMode(true);

            presentationRoot = new FrameLayout(presentationContext);
            presentationRoot.setBackgroundColor(Color.WHITE);
            presentationRoot.addView(webView, new FrameLayout.LayoutParams(vpWidth, vpHeight));

            presentation = new VirtualWebPresentation(presentationContext, display, presentationRoot, vpWidth, vpHeight);
            presentation.show();

            webView.onResume();
            webView.resumeTimers();
            webView.forceVirtualFocus();

            initialized = true;
            Log.i(TAG, "VirtualDisplay + Presentation initialized (" + vpWidth + "x" + vpHeight
                    + " @ " + BridgeState.VIRTUAL_DENSITY_DPI + "dpi)");
            notifyMetadata();
        } catch (Throwable t) {
            Log.e(TAG, "Failed to initialize VirtualWebViewHost", t);
            emitError("VirtualDisplay init failed: " + t.getMessage());
        }
    }

    private VirtualWebView createConfiguredWebView(Context ctx) {
        VirtualWebView wv = new VirtualWebView(ctx);
        wv.setBackgroundColor(Color.WHITE);
        wv.setFocusable(true);
        wv.setFocusableInTouchMode(true);
        wv.setVerticalScrollBarEnabled(false);
        wv.setHorizontalScrollBarEnabled(false);

        WebSettings settings = wv.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setSupportZoom(false);
        settings.setSupportMultipleWindows(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);

        // Strip "; wv" marker from WebView UA so Google/OAuth sign-in flows don't block login.
        String ua = settings.getUserAgentString();
        if (ua != null && ua.contains("; wv)")) {
            ua = ua.replace("; wv)", ")");
        }
        mobileUserAgent = ua != null ? ua : "";
        desktopUa = BridgeState.get().desktopUa;
        settings.setUserAgentString(desktopUa ? DESKTOP_USER_AGENT : mobileUserAgent);

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(wv, true);

        wv.addJavascriptInterface(new FocusBridge(), "__ghostCubeBridge");

        wv.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request != null ? request.getUrl() : null;
                if (uri == null) return false;
                String scheme = uri.getScheme();
                if ("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)) {
                    return false; // Keep navigation inside this WebView.
                }
                // Block external intent:// / market:// jumps from stealing Mobile Chrome focus.
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                focusProbeToken++;
                emitInputFocus(false, "", "", "", false, false, null);
                if (isHttpUrl(url)) {
                    currentUrl = url;
                    String host = extractHost(url);
                    if (currentTitle.isEmpty() || "Android WebView".equals(currentTitle)) {
                        currentTitle = host;
                    }
                    notifyMetadata();
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (isHttpUrl(url)) {
                    currentUrl = url;
                }
                String title = view.getTitle();
                if (title != null && !title.trim().isEmpty()) {
                    currentTitle = title.trim();
                } else if (isHttpUrl(currentUrl)) {
                    currentTitle = extractHost(currentUrl);
                }
                installFocusObserver(view);
                notifyMetadata();
                scheduleRepaintNudges();
                scheduleEditableRectsScan(180L, true);
                CookieManager.getInstance().flush();
            }

            @Override
            public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
                if (isHttpUrl(url) && !url.equals(currentUrl)) {
                    currentUrl = url;
                    String title = view.getTitle();
                    if (title != null && !title.trim().isEmpty()) {
                        currentTitle = title.trim();
                    }
                    notifyMetadata();
                    scheduleEditableRectsScan(220L, true);
                }
            }
        });

        wv.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                if (resultMsg == null) return false;
                try {
                    // Capture target="_blank" / window.open() URLs and load them into the primary WebView
                    // so links on Google Search, GitHub, Reddit, etc. never silently dead-end.
                    WebView transportWv = new WebView(view.getContext());
                    final boolean[] handled = new boolean[]{false};
                    Runnable cleanupTransport = () -> {
                        if (handled[0]) return;
                        handled[0] = true;
                        try {
                            transportWv.stopLoading();
                            transportWv.destroy();
                        } catch (Throwable ignored) {
                        }
                    };
                    mainHandler.postDelayed(cleanupTransport, 5000L);
                    transportWv.setWebViewClient(new WebViewClient() {
                        private void routeUrl(String target) {
                            if (handled[0]) return;
                            handled[0] = true;
                            mainHandler.removeCallbacks(cleanupTransport);
                            String norm = normalizeHttpUrl(target);
                            if (norm != null && webView != null && !released) {
                                currentUrl = norm;
                                currentTitle = extractHost(norm);
                                webView.loadUrl(norm);
                                notifyMetadata();
                            }
                            try {
                                transportWv.stopLoading();
                                transportWv.destroy();
                            } catch (Throwable ignored) {
                            }
                        }

                        @Override
                        public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                            Uri u = req != null ? req.getUrl() : null;
                            routeUrl(u != null ? u.toString() : null);
                            return true;
                        }

                        @Override
                        public void onPageStarted(WebView v, String url, android.graphics.Bitmap favicon) {
                            routeUrl(url);
                        }
                    });
                    WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                    transport.setWebView(transportWv);
                    resultMsg.sendToTarget();
                    return true;
                } catch (Throwable ignored) {
                    return false;
                }
            }

            @Override
            public void onReceivedTitle(WebView view, String title) {
                if (title != null && !title.trim().isEmpty()) {
                    currentTitle = title.trim();
                    notifyMetadata();
                }
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                if (!attachedToActivity) {
                    result.confirm();
                    return true;
                }
                return super.onJsAlert(view, url, message, result);
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                if (!attachedToActivity) {
                    result.cancel();
                    return true;
                }
                return super.onJsConfirm(view, url, message, result);
            }

            @Override
            public boolean onJsPrompt(
                    WebView view,
                    String url,
                    String message,
                    String defaultValue,
                    JsPromptResult result
            ) {
                if (!attachedToActivity) {
                    result.cancel();
                    return true;
                }
                return super.onJsPrompt(view, url, message, defaultValue, result);
            }
        });

        return wv;
    }

    public void startSession(String rawUrl, Boolean square, Integer size) {
        mainHandler.post(() -> {
            if (released) return;
            ensureInitialized();
            if (!initialized || webView == null) return;

            boolean vpChanged = updateViewportFields(square, size);
            if (vpChanged) {
                applyViewportResizeLocked();
            }

            streaming = true;
            if (!attachedToActivity) {
                frameTransport.setActive(true);
            }
            webView.onResume();
            webView.resumeTimers();

            String normalized = normalizeHttpUrl(rawUrl);
            if (normalized != null) {
                String loadedUrl = webView.getUrl();
                boolean sameUrl = normalized.equals(currentUrl) && loadedUrl != null && !"about:blank".equals(loadedUrl);
                if (!sameUrl) {
                    currentUrl = normalized;
                    currentTitle = extractHost(normalized);
                    webView.loadUrl(normalized);
                }
            } else if (currentUrl.isEmpty()) {
                currentUrl = BridgeState.DEFAULT_URL;
                currentTitle = extractHost(currentUrl);
                webView.loadUrl(currentUrl);
            }

            notifyMetadata();
            scheduleRepaintNudges();
        });
    }

    public void setStreaming(boolean active) {
        mainHandler.post(() -> {
            if (released) return;
            streaming = active;
            if (!initialized || webView == null) return;
            frameTransport.setActive(active && !attachedToActivity);
            if (active) {
                webView.onResume();
                webView.resumeTimers();
                scheduleRepaintNudges();
            }
            notifyMetadata();
        });
    }

    public void navigate(String action, String rawUrl) {
        mainHandler.post(() -> {
            if (released) return;
            ensureInitialized();
            if (!initialized || webView == null) return;
            if ("goto".equals(action)) {
                String normalized = normalizeHttpUrl(rawUrl);
                if (normalized != null) {
                    currentUrl = normalized;
                    currentTitle = extractHost(normalized);
                    webView.loadUrl(normalized);
                    notifyMetadata();
                }
            } else if ("reload".equals(action)) {
                webView.reload();
            } else if ("back".equals(action)) {
                if (webView.canGoBack()) {
                    webView.goBack();
                }
            } else if ("forward".equals(action)) {
                if (webView.canGoForward()) {
                    webView.goForward();
                }
            }
            scheduleRepaintNudges();
        });
    }

    public void setViewport(Boolean square, Integer size) {
        setViewport(square, size, false);
    }

    public void setViewport(Boolean square, Integer size, boolean forceResync) {
        mainHandler.post(() -> {
            if (released) return;
            boolean changed = updateViewportFields(square, size);
            if (initialized && (changed || forceResync)) {
                applyViewportResizeLocked();
            }
            notifyMetadata();
            scheduleRepaintNudges();
            scheduleEditableRectsScan(220L, true);
        });
    }

    public boolean isDesktopUa() {
        return desktopUa;
    }

    public void setDesktopUa(boolean enabled) {
        mainHandler.post(() -> {
            if (released) return;
            boolean changed = desktopUa != enabled;
            desktopUa = enabled;
            BridgeState.setDesktopUa(enabled);
            if (webView != null) {
                WebSettings s = webView.getSettings();
                s.setUserAgentString(enabled ? DESKTOP_USER_AGENT : mobileUserAgent);
                if (changed && isHttpUrl(currentUrl)) {
                    webView.loadUrl(currentUrl);
                }
            }
            notifyMetadata();
            scheduleRepaintNudges();
        });
    }

    public void dispatchInput(JSONObject msg) {
        mainHandler.post(() -> {
            if (released || !initialized || webView == null || attachedToActivity) return;
            String kind = msg != null ? msg.optString("kind", "") : "";
            if ("blur".equals(kind)) {
                focusProbeToken++;
                try {
                    webView.evaluateJavascript(
                            "(() => { try { let e = document.activeElement; while (e && e.shadowRoot && e.shadowRoot.activeElement) e = e.shadowRoot.activeElement; if (e && typeof e.blur === 'function') e.blur(); } catch (_) {} })()",
                            null
                    );
                } catch (Throwable ignored) {
                }
                emitInputFocus(false, "", "", "", false, false, null);
                return;
            }
            inputInjector.dispatch(webView, msg, vpWidth, vpHeight);
            if ("up".equals(kind)) {
                scheduleTapFocusProbe();
                scheduleEditableRectsScan(220L, false);
            } else if ("wheel".equals(kind)) {
                scheduleEditableRectsScan(240L, false);
            } else if ("keydown".equals(kind)) {
                String key = msg != null ? msg.optString("key", "") : "";
                if ("Enter".equals(key) || "Escape".equals(key)) {
                    scheduleKeyFocusProbe();
                    scheduleEditableRectsScan(260L, false);
                }
            }
        });
    }

    public void scheduleEditableRectsScan(long delayMs, boolean force) {
        final int token = ++editableRectsToken;
        mainHandler.postDelayed(() -> {
            if (released || attachedToActivity || webView == null || token != editableRectsToken) return;
            try {
                webView.evaluateJavascript(INSPECT_EDITABLE_RECTS_JSON_JS, raw -> {
                    if (released || attachedToActivity || webView == null || token != editableRectsToken) return;
                    if (raw == null || "null".equals(raw)) return;
                    try {
                        String jsonStr = raw;
                        if (jsonStr.length() >= 2 && jsonStr.charAt(0) == '"' && jsonStr.charAt(jsonStr.length() - 1) == '"') {
                            jsonStr = new JSONObject("{\"v\":" + jsonStr + "}").optString("v", "[]");
                        }
                        if (!force && jsonStr.equals(lastEditableRectsJson)) return;
                        JSONArray arr = new JSONArray(jsonStr);
                        lastEditableRectsJson = jsonStr;
                        lastEditableRects = arr;
                        if (stateCallback != null) {
                            stateCallback.onEditableRectsChanged(arr);
                        }
                    } catch (Throwable ignored) {
                    }
                });
            } catch (Throwable ignored) {
            }
        }, Math.max(0L, delayMs));
    }

    private void installFocusObserver(WebView view) {
        if (released || view == null) return;
        try {
            view.evaluateJavascript(INSTALL_FOCUS_OBSERVER_JS, null);
        } catch (Throwable ignored) {
        }
    }

    private void scheduleTapFocusProbe() {
        final int token = ++focusProbeToken;
        mainHandler.postDelayed(() -> {
            if (released || attachedToActivity || webView == null || token != focusProbeToken) return;
            probeActiveEditable(token, true, true);
        }, 55L);
    }

    private void scheduleKeyFocusProbe() {
        final int token = ++focusProbeToken;
        mainHandler.postDelayed(() -> {
            if (released || attachedToActivity || webView == null || token != focusProbeToken) return;
            probeActiveEditable(token, false, false);
        }, 85L);
    }

    private void probeActiveEditable(int token, boolean fromTap, boolean allowFollowUp) {
        if (released || attachedToActivity || webView == null || token != focusProbeToken) return;

        // Native Chromium IME probe works even when the focused <input> is inside a cross-origin <iframe>.
        boolean nativeEditable = false;
        String nativeType = "text";
        boolean nativeMultiline = false;
        try {
            EditorInfo ei = new EditorInfo();
            InputConnection ic = webView.onCreateInputConnection(ei);
            int cls = ei.inputType & InputType.TYPE_MASK_CLASS;
            int var = ei.inputType & InputType.TYPE_MASK_VARIATION;
            if (ic != null && cls != InputType.TYPE_NULL) {
                nativeEditable = true;
                if (cls == InputType.TYPE_CLASS_NUMBER) {
                    nativeType = "number";
                } else if (cls == InputType.TYPE_CLASS_PHONE) {
                    nativeType = "tel";
                } else if (var == InputType.TYPE_TEXT_VARIATION_PASSWORD
                        || var == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD
                        || var == InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD) {
                    nativeType = "password";
                } else if (var == InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS
                        || var == InputType.TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS) {
                    nativeType = "email";
                } else if (var == InputType.TYPE_TEXT_VARIATION_URI) {
                    nativeType = "url";
                }
                nativeMultiline = (ei.inputType & InputType.TYPE_TEXT_FLAG_MULTI_LINE) != 0;
            }
        } catch (Throwable ignored) {
        }

        final boolean fNativeEditable = nativeEditable;
        final String fNativeType = nativeType;
        final boolean fNativeMultiline = nativeMultiline;

        try {
            webView.evaluateJavascript(PROBE_EDITABLE_JSON_JS, raw -> {
                if (released || attachedToActivity || webView == null || token != focusProbeToken) return;
                boolean jsEditable = false;
                String jsType = "";
                String jsMode = "";
                String jsHint = "";
                boolean jsMulti = false;
                JSONObject jsRect = null;
                if (raw != null && !"null".equals(raw)) {
                    try {
                        // evaluateJavascript wraps string return values in JSON quotes.
                        String jsonStr = raw;
                        if (jsonStr.length() >= 2 && jsonStr.charAt(0) == '"' && jsonStr.charAt(jsonStr.length() - 1) == '"') {
                            jsonStr = new JSONObject("{\"v\":" + jsonStr + "}").optString("v", "");
                        }
                        if (!jsonStr.isEmpty()) {
                            JSONObject info = new JSONObject(jsonStr);
                            jsEditable = info.optBoolean("editable", false);
                            jsType = info.optString("inputType", "");
                            jsMode = info.optString("inputMode", "");
                            jsHint = info.optString("enterKeyHint", "");
                            jsMulti = info.optBoolean("multiline", false);
                            jsRect = info.optJSONObject("rect");
                        }
                    } catch (Throwable ignored) {
                    }
                }

                if (jsEditable) {
                    emitInputFocus(true, jsType.isEmpty() ? "text" : jsType, jsMode, jsHint, jsMulti, fromTap, jsRect);
                } else if (fNativeEditable) {
                    emitInputFocus(true, fNativeType, "", "", fNativeMultiline, fromTap, null);
                } else {
                    emitInputFocus(false, "", "", "", false, false, null);
                    if (allowFollowUp) {
                        // Some sites (YouTube/Wikipedia/storefronts) open & focus a search input on click asynchronously.
                        mainHandler.postDelayed(() -> {
                            if (released || attachedToActivity || webView == null || token != focusProbeToken) return;
                            probeActiveEditable(token, true, false);
                        }, 130L);
                    }
                }
            });
        } catch (Throwable ignored) {
            if (fNativeEditable) {
                emitInputFocus(true, fNativeType, "", "", fNativeMultiline, fromTap, null);
            }
        }
    }

    private void emitInputFocus(
            boolean editable,
            String inputType,
            String inputMode,
            String enterKeyHint,
            boolean multiline,
            boolean forceBump,
            JSONObject rect
    ) {
        String normType = editable ? (inputType != null ? inputType : "text") : "";
        String normMode = editable ? (inputMode != null ? inputMode : "") : "";
        String normHint = editable ? (enterKeyHint != null ? enterKeyHint : "") : "";
        boolean normMulti = editable && multiline;

        boolean changed = (editable != editableFocused)
                || !normType.equals(editableInputType)
                || !normMode.equals(editableInputMode)
                || !normHint.equals(editableEnterKeyHint)
                || (normMulti != editableMultiline);

        if (!changed && !(editable && forceBump)) {
            return;
        }

        editableFocused = editable;
        editableInputType = normType;
        editableInputMode = normMode;
        editableEnterKeyHint = normHint;
        editableMultiline = normMulti;
        editableFocusSeq++;

        if (stateCallback != null) {
            stateCallback.onInputFocusChanged(
                    editableFocused,
                    editableInputType,
                    editableInputMode,
                    editableEnterKeyHint,
                    editableMultiline,
                    editableFocusSeq,
                    editable ? rect : null
            );
        }
    }

    private final class FocusBridge {
        @JavascriptInterface
        public void onFocusChanged(
                boolean editable,
                String inputType,
                String inputMode,
                String enterKeyHint,
                boolean multiline,
                String rectJson
        ) {
            mainHandler.post(() -> {
                if (released || attachedToActivity) return;
                JSONObject rect = null;
                if (rectJson != null && !rectJson.isEmpty()) {
                    try {
                        rect = new JSONObject(rectJson);
                    } catch (Throwable ignored) {
                    }
                }
                emitInputFocus(editable, inputType, inputMode, enterKeyHint, multiline, false, rect);
            });
        }
    }

    /**
     * Temporarily reparents the live WebView into MainActivity for interactive sign-in
     * (preserving cookies, login sessions, and page state).
     */
    public void attachToActivity(Activity activity, FrameLayout hostContainer) {
        mainHandler.post(() -> {
            if (released || activity == null || hostContainer == null) return;
            ensureInitialized();
            if (!initialized || webView == null) return;

            if (currentUrl.isEmpty()) {
                currentUrl = BridgeState.DEFAULT_URL;
                currentTitle = extractHost(currentUrl);
                webView.loadUrl(currentUrl);
            }

            if (attachedToActivity && activityHostContainer == hostContainer) {
                return;
            }
            detachWebViewFromParent();
            frameTransport.setActive(false);
            inputInjector.reset();
            focusProbeToken++;
            emitInputFocus(false, "", "", "", false, false, null);

            webViewContext.setBaseContext(activity);
            webView.setVirtualPresentationMode(false);
            webView.setVerticalScrollBarEnabled(true);
            webView.setHorizontalScrollBarEnabled(true);
            hostContainer.addView(
                    webView,
                    new FrameLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.MATCH_PARENT
                    )
            );
            attachedToActivity = true;
            activityHostContainer = hostContainer;
            webView.onResume();
            webView.resumeTimers();
            webView.requestFocus();

            BridgeState.update(
                    null, null, null, null, true,
                    getCurrentUrl(), currentTitle, vpWidth, vpHeight,
                    squareViewport, squareSize, null, null, false
            );
        });
    }

    /** Returns the live WebView from MainActivity back to the VirtualDisplay Presentation. */
    public void detachFromActivity(FrameLayout hostContainer) {
        mainHandler.post(() -> {
            if (released || !initialized || webView == null) return;
            if (!attachedToActivity) return;
            if (hostContainer != null && activityHostContainer != hostContainer) return;

            CookieManager.getInstance().flush();
            detachWebViewFromParent();
            attachedToActivity = false;
            activityHostContainer = null;

            webViewContext.setBaseContext(presentationContext);
            webView.setVirtualPresentationMode(true);
            webView.setVerticalScrollBarEnabled(false);
            webView.setHorizontalScrollBarEnabled(false);
            presentationRoot.addView(webView, new FrameLayout.LayoutParams(vpWidth, vpHeight));
            webView.onResume();
            webView.resumeTimers();
            webView.forceVirtualFocus();

            frameTransport.setActive(streaming);
            scheduleRepaintNudges();
            scheduleEditableRectsScan(200L, true);

            BridgeState.update(
                    null, null, null, null, false,
                    getCurrentUrl(), currentTitle, vpWidth, vpHeight,
                    squareViewport, squareSize, null, null, false
            );
            notifyMetadata();
        });
    }

    private void detachWebViewFromParent() {
        if (webView == null) return;
        if (webView.getParent() instanceof ViewGroup) {
            ((ViewGroup) webView.getParent()).removeView(webView);
        }
    }

    private boolean updateViewportFields(Boolean square, Integer size) {
        boolean nextSquare = square != null ? square : squareViewport;
        int nextSquareSize = squareSize;
        if (size != null && size > 0) {
            nextSquareSize = Math.max(BridgeState.VIEWPORT_MIN, Math.min(BridgeState.VIEWPORT_MAX, size));
        }
        int nextW = nextSquare ? nextSquareSize : BridgeState.WIDE_WIDTH;
        int nextH = nextSquare ? nextSquareSize : BridgeState.WIDE_HEIGHT;
        boolean changed = (nextSquare != squareViewport)
                || (nextSquareSize != squareSize)
                || (nextW != vpWidth)
                || (nextH != vpHeight);
        squareViewport = nextSquare;
        squareSize = nextSquareSize;
        vpWidth = nextW;
        vpHeight = nextH;
        return changed;
    }

    private void applyViewportResizeLocked() {
        if (virtualDisplay == null || presentation == null || presentationRoot == null) {
            return;
        }
        try {
            Surface nextSurface = frameTransport.configureSurface(vpWidth, vpHeight);
            if (nextSurface == null) {
                return;
            }
            virtualDisplay.resize(vpWidth, vpHeight, BridgeState.VIRTUAL_DENSITY_DPI);
            virtualDisplay.setSurface(nextSurface);
            presentation.resizeWindow(vpWidth, vpHeight);
            ViewGroup.LayoutParams rootLp = presentationRoot.getLayoutParams();
            if (rootLp != null) {
                rootLp.width = vpWidth;
                rootLp.height = vpHeight;
                presentationRoot.setLayoutParams(rootLp);
            }
            presentationRoot.requestLayout();
            if (!attachedToActivity && webView != null) {
                ViewGroup.LayoutParams lp = webView.getLayoutParams();
                if (lp == null) {
                    webView.setLayoutParams(new FrameLayout.LayoutParams(vpWidth, vpHeight));
                } else {
                    lp.width = vpWidth;
                    lp.height = vpHeight;
                    webView.setLayoutParams(lp);
                }
                webView.requestLayout();
                webView.invalidate();
            }
            Log.i(TAG, "Resized VirtualDisplay to " + vpWidth + "x" + vpHeight);
        } catch (Throwable t) {
            Log.e(TAG, "Failed to resize VirtualDisplay", t);
            emitError("Resize failed: " + t.getMessage());
        }
    }

    private void scheduleRepaintNudges() {
        mainHandler.removeCallbacks(repaintNudge);
        mainHandler.postDelayed(repaintNudge, 80L);
        mainHandler.postDelayed(repaintNudge, 320L);
    }

    private void notifyMetadata() {
        BridgeState.update(
                null, null, null, streaming, attachedToActivity,
                getCurrentUrl(), currentTitle, vpWidth, vpHeight,
                squareViewport, squareSize, null, null, false
        );
        if (stateCallback != null) {
            stateCallback.onMetadataChanged(
                    getCurrentUrl(),
                    currentTitle,
                    vpWidth,
                    vpHeight,
                    squareViewport,
                    squareSize
            );
        }
    }

    private void emitError(String message) {
        BridgeState.update(
                null, null, null, null, null,
                null, null, null, null, null, null, null,
                message, false
        );
        if (stateCallback != null) {
            stateCallback.onError(message);
        }
    }

    public void release() {
        mainHandler.post(() -> {
            if (released) return;
            released = true;
            streaming = false;
            mainHandler.removeCallbacks(repaintNudge);
            inputInjector.reset();
            frameTransport.setActive(false);

            try {
                CookieManager.getInstance().flush();
            } catch (Throwable ignored) {
            }

            if (webView != null) {
                try {
                    detachWebViewFromParent();
                    webView.stopLoading();
                    webView.loadUrl("about:blank");
                    webView.onPause();
                    webView.destroy();
                } catch (Throwable ignored) {
                }
                webView = null;
            }
            attachedToActivity = false;
            activityHostContainer = null;

            if (presentation != null) {
                try {
                    presentation.dismiss();
                } catch (Throwable ignored) {
                }
                presentation = null;
            }
            presentationRoot = null;

            if (virtualDisplay != null) {
                try {
                    virtualDisplay.release();
                } catch (Throwable ignored) {
                }
                virtualDisplay = null;
            }

            frameTransport.release();
            initialized = false;
        });
    }

    public static String normalizeHttpUrl(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) return null;
        String candidate = (trimmed.startsWith("http://") || trimmed.startsWith("https://"))
                ? trimmed
                : ("https://" + trimmed);
        try {
            Uri uri = Uri.parse(candidate);
            String scheme = uri.getScheme();
            String host = uri.getHost();
            if ((!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme))
                    || host == null || host.isEmpty()) {
                return null;
            }
            return uri.toString();
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static boolean isHttpUrl(String url) {
        return url != null && (url.startsWith("http://") || url.startsWith("https://"));
    }

    private static String extractHost(String url) {
        try {
            String host = Uri.parse(url).getHost();
            return (host != null && !host.isEmpty()) ? host : "Android WebView";
        } catch (Throwable ignored) {
            return "Android WebView";
        }
    }

    /**
     * WebView subclass that keeps Chromium window focus & visibility active while
     * hosted inside a background VirtualDisplay Presentation (when Mobile Chrome
     * holds display-0 focus), and restores normal focus behavior when reparented
     * into MainActivity for interactive sign-in.
     */
    private static final class VirtualWebView extends WebView {
        private boolean virtualMode = true;

        VirtualWebView(Context context) {
            super(context);
        }

        void setVirtualPresentationMode(boolean enabled) {
            this.virtualMode = enabled;
        }

        void forceVirtualFocus() {
            if (!virtualMode) return;
            super.onWindowVisibilityChanged(VISIBLE);
            super.onWindowFocusChanged(true);
            requestFocus();
        }

        @Override
        public boolean hasWindowFocus() {
            return virtualMode || super.hasWindowFocus();
        }

        @Override
        public void onWindowFocusChanged(boolean hasWindowFocus) {
            super.onWindowFocusChanged(virtualMode || hasWindowFocus);
        }

        @Override
        protected void onWindowVisibilityChanged(int visibility) {
            super.onWindowVisibilityChanged(virtualMode ? VISIBLE : visibility);
        }
    }

    private static final class VirtualWebPresentation extends Presentation {
        private final FrameLayout root;
        private int width;
        private int height;

        VirtualWebPresentation(Context outerContext, Display display, FrameLayout root, int width, int height) {
            super(outerContext, display, R.style.Theme_GhostCubeBridge_VirtualPresentation);
            this.root = root;
            this.width = width;
            this.height = height;
        }

        @Override
        protected void onCreate(android.os.Bundle savedInstanceState) {
            super.onCreate(savedInstanceState);
            Window window = getWindow();
            if (window != null) {
                window.requestFeature(Window.FEATURE_NO_TITLE);
                window.setType(WindowManager.LayoutParams.TYPE_PRIVATE_PRESENTATION);
                window.setBackgroundDrawable(new ColorDrawable(Color.WHITE));
                window.addFlags(
                        WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED
                                | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                                | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
                );
                window.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
            }
            setContentView(root, new ViewGroup.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT
            ));
            resizeWindow(width, height);
        }

        void resizeWindow(int nextW, int nextH) {
            this.width = nextW;
            this.height = nextH;
            Window window = getWindow();
            if (window != null) {
                window.setLayout(nextW, nextH);
                WindowManager.LayoutParams lp = window.getAttributes();
                lp.width = nextW;
                lp.height = nextH;
                lp.x = 0;
                lp.y = 0;
                lp.gravity = Gravity.TOP | Gravity.LEFT;
                window.setAttributes(lp);
            }
            ViewGroup.LayoutParams rlp = root.getLayoutParams();
            if (rlp != null) {
                rlp.width = nextW;
                rlp.height = nextH;
                root.setLayoutParams(rlp);
            }
            root.requestLayout();
        }
    }
}
