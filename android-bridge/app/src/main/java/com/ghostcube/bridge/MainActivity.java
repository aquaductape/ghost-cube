package com.ghostcube.bridge;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * Minimal control Activity for Ghost Cube Bridge:
 * - Start / Stop the background Foreground Service
 * - Inspect local loopback endpoint (`ws://127.0.0.1:17420/__remote-browser`), status, viewport, FPS
 * - Toggle full-screen interactive WebView to sign into sites (with persistent cookies)
 */
public final class MainActivity extends Activity {
    public static final String EXTRA_OPEN_SIGNIN = "open_signin";
    private static final int REQ_POST_NOTIFICATIONS = 1001;

    private LinearLayout controlView;
    private LinearLayout signinView;
    private FrameLayout signinWebContainer;

    private TextView statusBadge;
    private TextView endpointText;
    private TextView detailText;
    private TextView errorText;
    private Button toggleBtn;
    private Button signinBtn;
    private EditText urlInput;

    private boolean signinVisible = false;
    private boolean pendingOpenSignin = false;
    private String pendingSigninUrl = null;

    private final BridgeState.Listener stateListener = this::renderState;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        buildUi();
        requestNotificationPermissionIfNeeded();
        handleIntentExtras(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntentExtras(intent);
    }

    @Override
    protected void onStart() {
        super.onStart();
        BridgeState.addListener(stateListener);
        if (pendingOpenSignin) {
            openSigninMode(pendingSigninUrl);
        }
    }

    @Override
    protected void onStop() {
        BridgeState.removeListener(stateListener);
        if (signinVisible) {
            closeSigninMode();
        }
        super.onStop();
    }

    @Override
    public void onBackPressed() {
        if (signinVisible) {
            closeSigninMode();
            return;
        }
        super.onBackPressed();
    }

    private void handleIntentExtras(Intent intent) {
        if (intent == null) return;
        if (intent.getBooleanExtra(EXTRA_OPEN_SIGNIN, false)) {
            pendingOpenSignin = true;
            pendingSigninUrl = intent.getStringExtra(BridgeService.EXTRA_URL);
            intent.removeExtra(EXTRA_OPEN_SIGNIN);
            if (!BridgeState.get().running) {
                BridgeService.startBridge(this, BridgeState.DEFAULT_PORT, pendingSigninUrl);
            }
            openSigninMode(pendingSigninUrl);
        }
    }

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= 33) {
            if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_POST_NOTIFICATIONS);
            }
        }
    }

    private void buildUi() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#10131A"));

        // ---- Control Panel View ----
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);

        controlView = new LinearLayout(this);
        controlView.setOrientation(LinearLayout.VERTICAL);
        controlView.setPadding(dp(20), dp(42), dp(20), dp(24));

        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);

        LinearLayout titleCol = new LinearLayout(this);
        titleCol.setOrientation(LinearLayout.VERTICAL);

        TextView title = new TextView(this);
        title.setText("Ghost Cube Bridge");
        title.setTextColor(Color.parseColor("#F3F6FC"));
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        titleCol.addView(title);

        TextView versionText = new TextView(this);
        versionText.setText(resolveVersionLabel());
        versionText.setTextColor(Color.parseColor("#64748B"));
        versionText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        versionText.setTypeface(Typeface.MONOSPACE);
        versionText.setPadding(0, dp(2), 0, 0);
        titleCol.addView(versionText);

        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        header.addView(titleCol, titleLp);

        statusBadge = new TextView(this);
        statusBadge.setText("STOPPED");
        statusBadge.setTextColor(Color.parseColor("#94A3B8"));
        statusBadge.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        statusBadge.setTypeface(Typeface.DEFAULT_BOLD);
        statusBadge.setPadding(dp(10), dp(4), dp(10), dp(4));
        statusBadge.setBackground(makeRoundedBg("#1E2433", "#334155", 99));
        header.addView(statusBadge);
        controlView.addView(header);

        TextView subtitle = new TextView(this);
        subtitle.setText("Streams live websites from an on-device Android WebView to Mobile Chrome over loopback.");
        subtitle.setTextColor(Color.parseColor("#94A3B8"));
        subtitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        subtitle.setPadding(0, dp(8), 0, dp(18));
        controlView.addView(subtitle);

        // Status Card
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(16), dp(14), dp(16), dp(14));
        card.setBackground(makeRoundedBg("#171C27", "#263042", 14));

        endpointText = new TextView(this);
        endpointText.setText("ws://127.0.0.1:" + BridgeState.DEFAULT_PORT + "/__remote-browser");
        endpointText.setTextColor(Color.parseColor("#E2E8F0"));
        endpointText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        endpointText.setTypeface(Typeface.MONOSPACE);
        card.addView(endpointText);

        detailText = new TextView(this);
        detailText.setText("Idle • Start the bridge, then switch back to Mobile Chrome.");
        detailText.setTextColor(Color.parseColor("#94A3B8"));
        detailText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        detailText.setPadding(0, dp(8), 0, 0);
        card.addView(detailText);

        errorText = new TextView(this);
        errorText.setTextColor(Color.parseColor("#F87171"));
        errorText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        errorText.setPadding(0, dp(8), 0, 0);
        errorText.setVisibility(View.GONE);
        card.addView(errorText);

        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        cardLp.bottomMargin = dp(16);
        controlView.addView(card, cardLp);

        // Primary Start/Stop button
        toggleBtn = new Button(this);
        toggleBtn.setAllCaps(false);
        toggleBtn.setText("Start Bridge");
        toggleBtn.setTextColor(Color.parseColor("#06231B"));
        toggleBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        toggleBtn.setTypeface(Typeface.DEFAULT_BOLD);
        toggleBtn.setBackground(makeRoundedBg("#34D399", "#10B981", 12));
        toggleBtn.setOnClickListener(v -> {
            if (BridgeState.get().running) {
                BridgeService.stopBridge(this);
            } else {
                BridgeService.startBridge(this, BridgeState.DEFAULT_PORT, null);
            }
        });
        LinearLayout.LayoutParams btnLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(48)
        );
        btnLp.bottomMargin = dp(10);
        controlView.addView(toggleBtn, btnLp);

        // Full-screen WebView Sign-in button
        signinBtn = new Button(this);
        signinBtn.setAllCaps(false);
        signinBtn.setText("Open WebView (Sign in / Cookies)");
        signinBtn.setTextColor(Color.parseColor("#E2E8F0"));
        signinBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        signinBtn.setBackground(makeRoundedBg("#1D2433", "#334155", 12));
        signinBtn.setOnClickListener(v -> {
            if (!BridgeState.get().running) {
                BridgeService.startBridge(this, BridgeState.DEFAULT_PORT, null);
            }
            openSigninMode(null);
        });
        LinearLayout.LayoutParams signinLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(46)
        );
        signinLp.bottomMargin = dp(20);
        controlView.addView(signinBtn, signinLp);

        // Quick usage notes
        TextView notes = new TextView(this);
        notes.setText(
                "How to use:\n"
                        + "1. Tap Start Bridge (or add the \"Ghost Bridge\" Quick Settings tile).\n"
                        + "2. Return to Mobile Chrome on Ghost Cube (GitHub Pages or localhost:5173).\n"
                        + "3. Open Stickers → Live tab (or paste any URL) — Ghost Cube auto-connects to 127.0.0.1:"
                        + BridgeState.DEFAULT_PORT + ".\n"
                        + "4. Use \"Open WebView\" above anytime to sign into sites; cookies persist across sessions."
        );
        notes.setTextColor(Color.parseColor("#8B98AE"));
        notes.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        notes.setLineSpacing(dp(3), 1f);
        controlView.addView(notes);

        scroll.addView(controlView);
        root.addView(scroll, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
        ));

        // ---- Full-screen Sign-in WebView Overlay ----
        signinView = new LinearLayout(this);
        signinView.setOrientation(LinearLayout.VERTICAL);
        signinView.setBackgroundColor(Color.parseColor("#10131A"));
        signinView.setVisibility(View.GONE);

        LinearLayout toolbar = new LinearLayout(this);
        toolbar.setOrientation(LinearLayout.HORIZONTAL);
        toolbar.setGravity(Gravity.CENTER_VERTICAL);
        toolbar.setPadding(dp(8), dp(34), dp(8), dp(8));
        toolbar.setBackgroundColor(Color.parseColor("#171C27"));

        Button backBtn = makeToolbarButton("←", v -> {
            BridgeService srv = BridgeService.getActiveInstance();
            if (srv != null) srv.navigateFromActivity("back", null);
        });
        toolbar.addView(backBtn, new LinearLayout.LayoutParams(dp(36), dp(36)));

        Button reloadBtn = makeToolbarButton("↻", v -> {
            BridgeService srv = BridgeService.getActiveInstance();
            if (srv != null) srv.navigateFromActivity("reload", null);
        });
        LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(dp(36), dp(36));
        rLp.leftMargin = dp(4);
        toolbar.addView(reloadBtn, rLp);

        urlInput = new EditText(this);
        urlInput.setSingleLine(true);
        urlInput.setHint("https://...");
        urlInput.setHintTextColor(Color.parseColor("#64748B"));
        urlInput.setTextColor(Color.parseColor("#F1F5F9"));
        urlInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        urlInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        urlInput.setImeOptions(EditorInfo.IME_ACTION_GO);
        urlInput.setPadding(dp(10), dp(6), dp(10), dp(6));
        urlInput.setBackground(makeRoundedBg("#10131A", "#334155", 8));
        urlInput.setOnEditorActionListener((tv, actionId, event) -> {
            if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE) {
                BridgeService srv = BridgeService.getActiveInstance();
                if (srv != null) {
                    srv.navigateFromActivity("goto", tv.getText().toString());
                }
                return true;
            }
            return false;
        });
        LinearLayout.LayoutParams urlLp = new LinearLayout.LayoutParams(0, dp(36), 1f);
        urlLp.leftMargin = dp(6);
        urlLp.rightMargin = dp(6);
        toolbar.addView(urlInput, urlLp);

        Button doneBtn = new Button(this);
        doneBtn.setAllCaps(false);
        doneBtn.setText("Done");
        doneBtn.setTextColor(Color.parseColor("#06231B"));
        doneBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        doneBtn.setTypeface(Typeface.DEFAULT_BOLD);
        doneBtn.setPadding(dp(12), 0, dp(12), 0);
        doneBtn.setBackground(makeRoundedBg("#34D399", "#10B981", 8));
        doneBtn.setOnClickListener(v -> closeSigninMode());
        toolbar.addView(doneBtn, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(36)));

        signinView.addView(toolbar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        signinWebContainer = new FrameLayout(this);
        signinWebContainer.setBackgroundColor(Color.WHITE);
        signinView.addView(signinWebContainer, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f
        ));

        root.addView(signinView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
        ));

        setContentView(root);
    }

    private Button makeToolbarButton(String label, View.OnClickListener onClick) {
        Button b = new Button(this);
        b.setAllCaps(false);
        b.setText(label);
        b.setTextColor(Color.parseColor("#E2E8F0"));
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        b.setPadding(0, 0, 0, 0);
        b.setBackground(makeRoundedBg("#1D2433", "#334155", 8));
        b.setOnClickListener(onClick);
        return b;
    }

    private void openSigninMode(String initialUrl) {
        BridgeService srv = BridgeService.getActiveInstance();
        if (srv == null) {
            pendingOpenSignin = true;
            pendingSigninUrl = initialUrl;
            // Wait briefly for Foreground Service onCreate to publish activeInstance.
            signinWebContainer.postDelayed(() -> {
                if (pendingOpenSignin && !isFinishing() && !isDestroyed()) {
                    openSigninMode(pendingSigninUrl);
                }
            }, 120L);
            return;
        }
        pendingOpenSignin = false;
        signinVisible = true;
        signinView.setVisibility(View.VISIBLE);
        if (initialUrl != null && !initialUrl.isEmpty()) {
            srv.navigateFromActivity("goto", initialUrl);
        }
        srv.attachWebViewToActivity(this, signinWebContainer);
        if (!urlInput.hasFocus()) {
            urlInput.setText(BridgeState.get().url);
        }
    }

    private void closeSigninMode() {
        pendingOpenSignin = false;
        signinVisible = false;
        signinView.setVisibility(View.GONE);
        BridgeService srv = BridgeService.getActiveInstance();
        if (srv != null) {
            srv.detachWebViewFromActivity(signinWebContainer);
        }
    }

    private void renderState(BridgeState.Snapshot snap) {
        endpointText.setText("ws://127.0.0.1:" + snap.port + "/__remote-browser");

        if (snap.running) {
            if (snap.streaming && snap.clientCount > 0) {
                statusBadge.setText("STREAMING");
                statusBadge.setTextColor(Color.parseColor("#34D399"));
                statusBadge.setBackground(makeRoundedBg("#0C2B22", "#10B981", 99));
            } else {
                statusBadge.setText("READY");
                statusBadge.setTextColor(Color.parseColor("#38BDF8"));
                statusBadge.setBackground(makeRoundedBg("#0D2333", "#0284C7", 99));
            }
            toggleBtn.setText("Stop Bridge");
            toggleBtn.setTextColor(Color.parseColor("#FCA5A5"));
            toggleBtn.setBackground(makeRoundedBg("#2A161A", "#7F1D1D", 12));

            StringBuilder details = new StringBuilder();
            details.append("Clients: ").append(snap.clientCount)
                    .append(" • Viewport: ").append(snap.width).append("×").append(snap.height)
                    .append(" (240dpi)");
            if (snap.fps > 0) {
                details.append(" • ").append(snap.fps).append(" fps");
            }
            if (!TextUtils.isEmpty(snap.title)) {
                details.append("\nPage: ").append(snap.title);
            }
            if (!TextUtils.isEmpty(snap.url)) {
                details.append("\n").append(snap.url);
            }
            detailText.setText(details.toString());
        } else {
            statusBadge.setText("STOPPED");
            statusBadge.setTextColor(Color.parseColor("#94A3B8"));
            statusBadge.setBackground(makeRoundedBg("#1E2433", "#334155", 99));
            toggleBtn.setText("Start Bridge");
            toggleBtn.setTextColor(Color.parseColor("#06231B"));
            toggleBtn.setBackground(makeRoundedBg("#34D399", "#10B981", 12));
            detailText.setText("Stopped • Tap Start Bridge or toggle the Quick Settings tile.");
            if (signinVisible) {
                closeSigninMode();
            }
        }

        if (!TextUtils.isEmpty(snap.error)) {
            errorText.setText(snap.error);
            errorText.setVisibility(View.VISIBLE);
        } else {
            errorText.setVisibility(View.GONE);
        }

        if (signinVisible && !urlInput.hasFocus() && !TextUtils.isEmpty(snap.url)) {
            if (!snap.url.equals(urlInput.getText().toString())) {
                urlInput.setText(snap.url);
            }
        }
    }

    private String resolveVersionLabel() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            if (info != null && !TextUtils.isEmpty(info.versionName)) {
                return "v" + info.versionName;
            }
        } catch (Throwable ignored) {
        }
        return "v" + BridgeState.VERSION;
    }

    private GradientDrawable makeRoundedBg(String fillHex, String strokeHex, int radiusDp) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.RECTANGLE);
        d.setColor(Color.parseColor(fillHex));
        d.setStroke(dp(1), Color.parseColor(strokeHex));
        d.setCornerRadius(dp(radiusDp));
        return d;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
