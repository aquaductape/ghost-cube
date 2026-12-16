package com.ghostcube.bridge;

import android.Manifest;
import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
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
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.widget.AdapterView;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.TextView;

/**
 * Minimal control Activity for Ghost Cube Bridge:
 * - Start / Stop the background Foreground Service
 * - Inspect local loopback endpoint (`ws://127.0.0.1:17420/__remote-browser`), status, viewport, FPS
 * - Toggle full-screen interactive WebView to sign into sites (with persistent cookies)
 */
public final class MainActivity extends Activity {
    public static final String EXTRA_OPEN_SIGNIN = "open_signin";
    public static final String EXTRA_START_CAST = "start_cast";
    private static final int REQ_POST_NOTIFICATIONS = 1001;

    private ScrollView controlScroll;
    private LinearLayout controlView;
    private LinearLayout signinView;
    private FrameLayout signinWebContainer;

    private TextView statusBadge;
    private TextView endpointText;
    private TextView detailText;
    private TextView errorText;
    private EditText pageUrlInput;
    private Button squareToggleBtn;
    private Button desktopUaBtn;
    private Button toggleBtn;
    private Button castBtn;
    private Button signinBtn;
    private EditText urlInput;

    // Cross-device Cast QR card views
    private LinearLayout castCard;
    private LinearLayout castActiveBox;
    private View castStatusDot;
    private TextView castStatusText;
    private QrCodeView castQrView;
    private TextView castUrlPreview;
    private LinearLayout castErrorBox;
    private TextView castErrorSummary;
    private LinearLayout castErrorDetailsWrap;
    private TextView castErrorDetailsView;
    private Button castErrorCopyBtn;
    private boolean castErrorExpanded = false;
    private String lastCastErrorDetails = "";
    private Button castCopyBtn;
    private Button castShareBtn;
    private Button castStopBtn;
    private Spinner castPresetSpinner;
    private EditText castAppUrlInput;
    private LinearLayout manualSection;
    private TextView manualToggle;
    private LinearLayout manualBody;
    private Button manualOfferBtn;
    private EditText manualOfferBox;
    private EditText manualAnswerInput;
    private Button manualPairBtn;
    private TextView manualStatusText;
    private boolean manualExpanded = false;
    private boolean manualBusy = false;
    private int lastSpinnerPos = 0;
    private boolean lastCastActive = false;
    private static final String[] CAST_PRESET_LABELS = new String[]{
            "Live (GitHub Pages)",
            "Local (localhost:5173)",
            "LAN (192.168.1.195:5173)",
            "Custom URL"
    };
    private final Runnable resetCopyBtnLabel = () -> {
        if (castCopyBtn != null) castCopyBtn.setText("Copy link");
    };
    private final Runnable resetErrCopyBtnLabel = () -> {
        if (castErrorCopyBtn != null) castErrorCopyBtn.setText("Copy error");
    };
    private final Runnable resetManualOfferBtnLabel = () -> {
        if (manualOfferBtn != null) {
            boolean hasOffer = manualOfferBox != null && manualOfferBox.getVisibility() == View.VISIBLE;
            manualOfferBtn.setText(hasOffer ? "Regenerate & copy offer" : "Generate & copy offer");
        }
    };

    private boolean signinVisible = false;
    private boolean pendingOpenSignin = false;
    private String pendingSigninUrl = null;

    private final BridgeState.Listener stateListener = this::renderState;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        android.content.SharedPreferences prefs = getSharedPreferences(BridgeState.PREFS_NAME, MODE_PRIVATE);
        String savedAppUrl = prefs.getString(BridgeState.PREF_CAST_APP_URL, null);
        if (savedAppUrl != null) {
            BridgeState.setCastAppUrl(savedAppUrl);
        }
        BridgeState.setDesktopUa(prefs.getBoolean(BridgeState.PREF_DESKTOP_UA, false));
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
        if (!BridgeState.get().running && BridgeService.getActiveInstance() == null) {
            BridgeService.cancelNotificationStatic(this);
        }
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
        if (intent.getBooleanExtra(EXTRA_START_CAST, false)) {
            intent.removeExtra(EXTRA_START_CAST);
            String appUrl = intent.getStringExtra(BridgeService.EXTRA_CAST_APP_URL);
            String url = intent.getStringExtra(BridgeService.EXTRA_URL);
            BridgeService.startCastService(this, BridgeState.DEFAULT_PORT, appUrl, url);
        }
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
        controlScroll = new ScrollView(this);
        controlScroll.setFillViewport(true);

        controlView = new LinearLayout(this);
        controlView.setOrientation(LinearLayout.VERTICAL);
        controlView.setPadding(dp(20), dp(42), dp(20), dp(24));
        controlView.setFocusableInTouchMode(true);
        controlView.setDescendantFocusability(ViewGroup.FOCUS_BEFORE_DESCENDANTS);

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
        subtitle.setText("Streams live websites from an on-device Android WebView to Mobile Chrome locally or to iOS Safari / another device via P2P WebRTC QR Cast.");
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

        // Quick hosted-page URL navigation row (←, ↻, URL bar)
        LinearLayout quickNavRow = new LinearLayout(this);
        quickNavRow.setOrientation(LinearLayout.HORIZONTAL);
        quickNavRow.setGravity(Gravity.CENTER_VERTICAL);

        Button quickBackBtn = makeCompactActionBtn("←", v -> {
            BridgeService srv = BridgeService.getActiveInstance();
            if (srv != null) srv.navigateFromActivity("back", null);
        });
        LinearLayout.LayoutParams qBackLp = new LinearLayout.LayoutParams(dp(36), dp(34));
        qBackLp.rightMargin = dp(5);
        quickNavRow.addView(quickBackBtn, qBackLp);

        Button quickReloadBtn = makeCompactActionBtn("↻", v -> {
            BridgeService srv = BridgeService.getActiveInstance();
            if (srv != null) srv.navigateFromActivity("reload", null);
        });
        LinearLayout.LayoutParams qReloadLp = new LinearLayout.LayoutParams(dp(36), dp(34));
        qReloadLp.rightMargin = dp(5);
        quickNavRow.addView(quickReloadBtn, qReloadLp);

        pageUrlInput = new EditText(this);
        pageUrlInput.setSingleLine(true);
        pageUrlInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        pageUrlInput.setImeOptions(EditorInfo.IME_ACTION_GO);
        pageUrlInput.setText(BridgeState.get().url);
        pageUrlInput.setHint("https://...");
        pageUrlInput.setHintTextColor(Color.parseColor("#64748B"));
        pageUrlInput.setTextColor(Color.parseColor("#E2E8F0"));
        pageUrlInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        pageUrlInput.setTypeface(Typeface.MONOSPACE);
        pageUrlInput.setPadding(dp(9), dp(6), dp(9), dp(6));
        pageUrlInput.setBackground(makeRoundedBg("#10131A", "#2D3343", 8));
        pageUrlInput.setOnEditorActionListener((v, actionId, event) -> {
            if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE) {
                String target = v.getText().toString().trim();
                if (!target.isEmpty()) {
                    BridgeService srv = BridgeService.getActiveInstance();
                    if (srv != null) {
                        srv.navigateFromActivity("goto", target);
                    } else {
                        BridgeService.startBridge(this, BridgeState.DEFAULT_PORT, target);
                    }
                }
                v.clearFocus();
                return true;
            }
            return false;
        });
        quickNavRow.addView(pageUrlInput, new LinearLayout.LayoutParams(0, dp(34), 1f));

        LinearLayout.LayoutParams qnrLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        qnrLp.topMargin = dp(10);
        card.addView(quickNavRow, qnrLp);

        // Viewport & User-Agent parity toggles (Square 1:1 + Desktop site)
        LinearLayout modeRow = new LinearLayout(this);
        modeRow.setOrientation(LinearLayout.HORIZONTAL);

        squareToggleBtn = makeCompactActionBtn("Square 1:1", v -> {
            BridgeState.Snapshot cur = BridgeState.get();
            boolean nextSquare = !cur.squareViewport;
            int nextW = nextSquare ? cur.squareSize : BridgeState.WIDE_WIDTH;
            int nextH = nextSquare ? cur.squareSize : BridgeState.WIDE_HEIGHT;
            BridgeState.update(
                    null, null, null, null, null,
                    null, null, nextW, nextH, nextSquare, cur.squareSize, null,
                    null, false
            );
            BridgeService srv = BridgeService.getActiveInstance();
            if (srv != null) {
                srv.setViewportFromActivity(nextSquare, cur.squareSize, false);
            }
        });
        LinearLayout.LayoutParams sqLp = new LinearLayout.LayoutParams(0, dp(34), 1f);
        sqLp.rightMargin = dp(6);
        modeRow.addView(squareToggleBtn, sqLp);

        desktopUaBtn = makeCompactActionBtn("Desktop site", v -> {
            boolean nextDesktop = !BridgeState.get().desktopUa;
            getSharedPreferences(BridgeState.PREFS_NAME, MODE_PRIVATE)
                    .edit()
                    .putBoolean(BridgeState.PREF_DESKTOP_UA, nextDesktop)
                    .apply();
            BridgeState.setDesktopUa(nextDesktop);
            BridgeService srv = BridgeService.getActiveInstance();
            if (srv != null) {
                srv.setDesktopUaFromActivity(nextDesktop);
            }
        });
        modeRow.addView(desktopUaBtn, new LinearLayout.LayoutParams(0, dp(34), 1f));

        LinearLayout.LayoutParams mrLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        mrLp.topMargin = dp(8);
        card.addView(modeRow, mrLp);

        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        cardLp.bottomMargin = dp(12);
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

        // Unified Cast Card (idle button + expandable QR + Target URL dropdown & input)
        castCard = new LinearLayout(this);
        castCard.setOrientation(LinearLayout.VERTICAL);
        castCard.setGravity(Gravity.CENTER_HORIZONTAL);
        castCard.setPadding(dp(14), dp(12), dp(14), dp(14));
        castCard.setBackground(makeRoundedBg("#171C27", "#263042", 14));

        TextView castSectionLabel = new TextView(this);
        castSectionLabel.setText("CAST TO ANOTHER DEVICE (1-WAY QR)");
        castSectionLabel.setTextColor(Color.parseColor("#8B98AE"));
        castSectionLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f);
        castSectionLabel.setTypeface(Typeface.DEFAULT_BOLD);
        castSectionLabel.setLetterSpacing(0.05f);
        LinearLayout.LayoutParams cslLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        cslLp.bottomMargin = dp(8);
        castCard.addView(castSectionLabel, cslLp);

        // Idle Cast button
        castBtn = new Button(this);
        castBtn.setAllCaps(false);
        castBtn.setText("Cast to Another Device (iOS / QR)");
        castBtn.setTextColor(Color.parseColor("#E0F2FE"));
        castBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
        castBtn.setTypeface(Typeface.DEFAULT_BOLD);
        castBtn.setBackground(makeRoundedBg("#12263A", "#0284C7", 10));
        castBtn.setOnClickListener(v -> {
            String targetUrl = resolveCurrentCastAppUrl();
            BridgeService.startCastService(this, BridgeState.DEFAULT_PORT, targetUrl, null);
        });
        LinearLayout.LayoutParams castBtnLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(44)
        );
        castCard.addView(castBtn, castBtnLp);

        // Active Cast section (status + QR + actions)
        castActiveBox = new LinearLayout(this);
        castActiveBox.setOrientation(LinearLayout.VERTICAL);
        castActiveBox.setGravity(Gravity.CENTER_HORIZONTAL);
        castActiveBox.setVisibility(View.GONE);

        LinearLayout castStatusRow = new LinearLayout(this);
        castStatusRow.setOrientation(LinearLayout.HORIZONTAL);
        castStatusRow.setGravity(Gravity.CENTER_VERTICAL);
        castStatusDot = new View(this);
        castStatusDot.setBackground(makeRoundedBg("#F59E0B", "#F59E0B", 99));
        LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(dp(8), dp(8));
        dotLp.rightMargin = dp(8);
        castStatusRow.addView(castStatusDot, dotLp);

        castStatusText = new TextView(this);
        castStatusText.setText("Opening signaling relays…");
        castStatusText.setTextColor(Color.parseColor("#E2E8F0"));
        castStatusText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        castStatusText.setTypeface(Typeface.DEFAULT_BOLD);
        castStatusRow.addView(castStatusText, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        LinearLayout.LayoutParams csrLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        csrLp.bottomMargin = dp(12);
        castActiveBox.addView(castStatusRow, csrLp);

        castQrView = new QrCodeView(this);
        LinearLayout.LayoutParams qrLp = new LinearLayout.LayoutParams(dp(208), dp(208));
        qrLp.bottomMargin = dp(10);
        castActiveBox.addView(castQrView, qrLp);

        TextView castHint = new TextView(this);
        castHint.setText("Scan with iPhone Camera (opens Ghost Cube in iOS Safari) or any browser. Streams live P2P via WebRTC with full touch, scroll & keyboard.");
        castHint.setTextColor(Color.parseColor("#94A3B8"));
        castHint.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        castHint.setGravity(Gravity.CENTER_HORIZONTAL);
        LinearLayout.LayoutParams chLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        chLp.bottomMargin = dp(8);
        castActiveBox.addView(castHint, chLp);

        castUrlPreview = new TextView(this);
        castUrlPreview.setTextColor(Color.parseColor("#64748B"));
        castUrlPreview.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        castUrlPreview.setTypeface(Typeface.MONOSPACE);
        castUrlPreview.setSingleLine(true);
        castUrlPreview.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        castUrlPreview.setGravity(Gravity.CENTER_HORIZONTAL);
        LinearLayout.LayoutParams cupLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        cupLp.bottomMargin = dp(10);
        castActiveBox.addView(castUrlPreview, cupLp);

        LinearLayout castActions = new LinearLayout(this);
        castActions.setOrientation(LinearLayout.HORIZONTAL);

        castCopyBtn = new Button(this);
        castCopyBtn.setAllCaps(false);
        castCopyBtn.setText("Copy link");
        castCopyBtn.setSingleLine(true);
        castCopyBtn.setPadding(dp(8), 0, dp(8), 0);
        castCopyBtn.setMinHeight(0);
        castCopyBtn.setMinimumHeight(0);
        castCopyBtn.setTextColor(Color.parseColor("#E2E8F0"));
        castCopyBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        castCopyBtn.setBackground(makeRoundedBg("#1D2433", "#334155", 10));
        castCopyBtn.setOnClickListener(v -> copyCastLink());
        LinearLayout.LayoutParams ca1 = new LinearLayout.LayoutParams(0, dp(40), 1f);
        ca1.rightMargin = dp(6);
        castActions.addView(castCopyBtn, ca1);

        castShareBtn = new Button(this);
        castShareBtn.setAllCaps(false);
        castShareBtn.setText("Share");
        castShareBtn.setSingleLine(true);
        castShareBtn.setPadding(dp(8), 0, dp(8), 0);
        castShareBtn.setMinHeight(0);
        castShareBtn.setMinimumHeight(0);
        castShareBtn.setTextColor(Color.parseColor("#E2E8F0"));
        castShareBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        castShareBtn.setBackground(makeRoundedBg("#1D2433", "#334155", 10));
        castShareBtn.setOnClickListener(v -> shareCastLink());
        LinearLayout.LayoutParams ca2 = new LinearLayout.LayoutParams(0, dp(40), 1f);
        ca2.rightMargin = dp(6);
        castActions.addView(castShareBtn, ca2);

        castStopBtn = new Button(this);
        castStopBtn.setAllCaps(false);
        castStopBtn.setText("Stop");
        castStopBtn.setSingleLine(true);
        castStopBtn.setPadding(dp(8), 0, dp(8), 0);
        castStopBtn.setMinHeight(0);
        castStopBtn.setMinimumHeight(0);
        castStopBtn.setTextColor(Color.parseColor("#FCA5A5"));
        castStopBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        castStopBtn.setBackground(makeRoundedBg("#2A161A", "#7F1D1D", 10));
        castStopBtn.setOnClickListener(v -> BridgeService.stopCastService(this));
        LinearLayout.LayoutParams ca3 = new LinearLayout.LayoutParams(0, dp(40), 1f);
        castActions.addView(castStopBtn, ca3);

        castActiveBox.addView(castActions, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ));
        castCard.addView(castActiveBox, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        // Target App URL preset dropdown (Live / Local / LAN / Custom URL)
        FrameLayout presetWrap = new FrameLayout(this);
        presetWrap.setBackground(makeRoundedBg("#10131A", "#2D3343", 9));

        castPresetSpinner = new Spinner(this, Spinner.MODE_DROPDOWN);
        castPresetSpinner.setBackgroundColor(Color.TRANSPARENT);
        castPresetSpinner.setPopupBackgroundDrawable(makeRoundedBg("#1B2130", "#334155", 10));
        ArrayAdapter<String> presetAdapter = new ArrayAdapter<String>(
                this, android.R.layout.simple_spinner_item, CAST_PRESET_LABELS
        ) {
            @Override
            public View getView(int position, View convertView, ViewGroup parent) {
                TextView tv = (convertView instanceof TextView) ? (TextView) convertView : new TextView(getContext());
                tv.setText(getItem(position));
                tv.setTextColor(Color.parseColor("#E2E8F0"));
                tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
                tv.setTypeface(Typeface.DEFAULT_BOLD);
                tv.setSingleLine(true);
                tv.setEllipsize(TextUtils.TruncateAt.END);
                tv.setGravity(Gravity.CENTER_VERTICAL);
                tv.setPadding(dp(12), dp(9), dp(30), dp(9));
                return tv;
            }

            @Override
            public View getDropDownView(int position, View convertView, ViewGroup parent) {
                TextView tv = (convertView instanceof TextView) ? (TextView) convertView : new TextView(getContext());
                tv.setText(getItem(position));
                tv.setTextColor(Color.parseColor("#F1F5F9"));
                tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
                tv.setSingleLine(true);
                tv.setEllipsize(TextUtils.TruncateAt.END);
                tv.setGravity(Gravity.CENTER_VERTICAL);
                tv.setPadding(dp(14), dp(12), dp(14), dp(12));
                tv.setBackgroundColor(position == castPresetSpinner.getSelectedItemPosition()
                        ? Color.parseColor("#253047")
                        : Color.parseColor("#1B2130"));
                return tv;
            }
        };
        castPresetSpinner.setAdapter(presetAdapter);
        castPresetSpinner.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
            @Override
            public void onItemSelected(AdapterView<?> parent, View view, int position, long id) {
                if (position == lastSpinnerPos) return;
                lastSpinnerPos = position;
                if (position == 0) {
                    applyCastAppUrl(BridgeState.DEFAULT_CAST_APP_URL);
                } else if (position == 1) {
                    applyCastAppUrl(BridgeState.LOCAL_CAST_APP_URL);
                } else if (position == 2) {
                    applyCastAppUrl(BridgeState.LAN_CAST_APP_URL);
                } else if (position == 3 && castAppUrlInput != null) {
                    castAppUrlInput.requestFocus();
                    castAppUrlInput.selectAll();
                }
            }

            @Override
            public void onNothingSelected(AdapterView<?> parent) {
            }
        });
        presetWrap.addView(castPresetSpinner, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(40)
        ));

        TextView chevron = new TextView(this);
        chevron.setText("▾");
        chevron.setTextColor(Color.parseColor("#94A3B8"));
        chevron.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        chevron.setGravity(Gravity.CENTER);
        FrameLayout.LayoutParams chevLp = new FrameLayout.LayoutParams(
                dp(30), ViewGroup.LayoutParams.MATCH_PARENT, Gravity.END | Gravity.CENTER_VERTICAL
        );
        presetWrap.addView(chevron, chevLp);

        LinearLayout.LayoutParams pwLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(40)
        );
        pwLp.topMargin = dp(10);
        castCard.addView(presetWrap, pwLp);

        // Editable Cast target URL input (mirrors extension popup)
        castAppUrlInput = new EditText(this);
        castAppUrlInput.setSingleLine(true);
        castAppUrlInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        castAppUrlInput.setImeOptions(EditorInfo.IME_ACTION_DONE);
        castAppUrlInput.setText(BridgeState.get().castAppUrl);
        castAppUrlInput.setHint(BridgeState.DEFAULT_CAST_APP_URL);
        castAppUrlInput.setHintTextColor(Color.parseColor("#64748B"));
        castAppUrlInput.setTextColor(Color.parseColor("#E2E8F0"));
        castAppUrlInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        castAppUrlInput.setTypeface(Typeface.MONOSPACE);
        castAppUrlInput.setPadding(dp(10), dp(8), dp(10), dp(8));
        castAppUrlInput.setBackground(makeRoundedBg("#10131A", "#2D3343", 9));
        castAppUrlInput.setOnEditorActionListener((v, actionId, event) -> {
            if (actionId == EditorInfo.IME_ACTION_DONE || actionId == EditorInfo.IME_ACTION_GO) {
                applyCastAppUrl(v.getText().toString());
                v.clearFocus();
                return true;
            }
            return false;
        });
        castAppUrlInput.setOnFocusChangeListener((v, hasFocus) -> {
            if (!hasFocus && castAppUrlInput != null) {
                applyCastAppUrl(castAppUrlInput.getText().toString());
            }
        });
        LinearLayout.LayoutParams cauLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(38)
        );
        cauLp.topMargin = dp(7);
        castCard.addView(castAppUrlInput, cauLp);
        syncCastPresetControls(BridgeState.get().castAppUrl);

        // Collapsible Cast Error Details dropdown (mirrors extension popup)
        castErrorBox = new LinearLayout(this);
        castErrorBox.setOrientation(LinearLayout.VERTICAL);
        castErrorBox.setPadding(dp(10), dp(8), dp(10), dp(8));
        castErrorBox.setBackground(makeRoundedBg("#241418", "#7F1D1D", 9));
        castErrorBox.setVisibility(View.GONE);

        castErrorSummary = new TextView(this);
        castErrorSummary.setTextColor(Color.parseColor("#FCA5A5"));
        castErrorSummary.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        castErrorSummary.setTypeface(Typeface.DEFAULT_BOLD);
        castErrorSummary.setSingleLine(true);
        castErrorSummary.setEllipsize(TextUtils.TruncateAt.END);
        castErrorSummary.setOnClickListener(v -> {
            castErrorExpanded = !castErrorExpanded;
            syncCastErrorDropdown(BridgeState.get());
        });
        castErrorBox.addView(castErrorSummary, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        castErrorDetailsWrap = new LinearLayout(this);
        castErrorDetailsWrap.setOrientation(LinearLayout.VERTICAL);
        castErrorDetailsWrap.setVisibility(View.GONE);

        castErrorDetailsView = new TextView(this);
        castErrorDetailsView.setTextColor(Color.parseColor("#FECACA"));
        castErrorDetailsView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        castErrorDetailsView.setTypeface(Typeface.MONOSPACE);
        castErrorDetailsView.setTextIsSelectable(true);
        castErrorDetailsView.setPadding(dp(8), dp(7), dp(8), dp(7));
        castErrorDetailsView.setBackground(makeRoundedBg("#10131A", "#4C1D24", 7));
        LinearLayout.LayoutParams edvLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        edvLp.topMargin = dp(6);
        castErrorDetailsWrap.addView(castErrorDetailsView, edvLp);

        LinearLayout errActions = new LinearLayout(this);
        errActions.setOrientation(LinearLayout.HORIZONTAL);
        castErrorCopyBtn = makeCompactActionBtn("Copy error", v -> copyCastError());
        LinearLayout.LayoutParams ecLp = new LinearLayout.LayoutParams(0, dp(32), 1f);
        ecLp.rightMargin = dp(6);
        errActions.addView(castErrorCopyBtn, ecLp);

        Button castRetryBtn = makeCompactActionBtn("Retry", v -> {
            BridgeService.stopCastService(this);
            castCard.postDelayed(() -> BridgeService.startCastService(
                    this, BridgeState.DEFAULT_PORT, resolveCurrentCastAppUrl(), null
            ), 250L);
        });
        castRetryBtn.setTextColor(Color.parseColor("#E0F2FE"));
        castRetryBtn.setBackground(makeRoundedBg("#12263A", "#0284C7", 8));
        errActions.addView(castRetryBtn, new LinearLayout.LayoutParams(0, dp(32), 1f));

        LinearLayout.LayoutParams eaLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        eaLp.topMargin = dp(6);
        castErrorDetailsWrap.addView(errActions, eaLp);
        castErrorBox.addView(castErrorDetailsWrap, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        LinearLayout.LayoutParams cebLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        cebLp.topMargin = dp(8);
        castCard.addView(castErrorBox, cebLp);

        // Collapsible Offline Manual Pairing section (mirrors extension popup)
        manualSection = new LinearLayout(this);
        manualSection.setOrientation(LinearLayout.VERTICAL);
        manualSection.setVisibility(View.GONE);

        View divider = new View(this);
        divider.setBackgroundColor(Color.parseColor("#263042"));
        LinearLayout.LayoutParams divLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(1)
        );
        divLp.topMargin = dp(10);
        divLp.bottomMargin = dp(8);
        manualSection.addView(divider, divLp);

        manualToggle = new TextView(this);
        manualToggle.setText("▸ Offline manual pairing");
        manualToggle.setTextColor(Color.parseColor("#94A3B8"));
        manualToggle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        manualToggle.setTypeface(Typeface.DEFAULT_BOLD);
        manualToggle.setPadding(0, dp(2), 0, dp(2));
        manualToggle.setOnClickListener(v -> {
            manualExpanded = !manualExpanded;
            manualToggle.setText(manualExpanded ? "▾ Offline manual pairing" : "▸ Offline manual pairing");
            manualBody.setVisibility(manualExpanded ? View.VISIBLE : View.GONE);
        });
        manualSection.addView(manualToggle, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        manualBody = new LinearLayout(this);
        manualBody.setOrientation(LinearLayout.VERTICAL);
        manualBody.setVisibility(View.GONE);

        manualOfferBtn = makeCompactActionBtn("Generate & copy offer", v -> generateManualOffer());
        LinearLayout.LayoutParams mobLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(36)
        );
        mobLp.topMargin = dp(8);
        manualBody.addView(manualOfferBtn, mobLp);

        manualOfferBox = new EditText(this);
        manualOfferBox.setKeyListener(null);
        manualOfferBox.setMaxLines(2);
        manualOfferBox.setTextColor(Color.parseColor("#CBD5E1"));
        manualOfferBox.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f);
        manualOfferBox.setTypeface(Typeface.MONOSPACE);
        manualOfferBox.setPadding(dp(8), dp(6), dp(8), dp(6));
        manualOfferBox.setBackground(makeRoundedBg("#10131A", "#2D3343", 8));
        manualOfferBox.setVisibility(View.GONE);
        LinearLayout.LayoutParams moxLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        moxLp.topMargin = dp(6);
        manualBody.addView(manualOfferBox, moxLp);

        LinearLayout answerRow = new LinearLayout(this);
        answerRow.setOrientation(LinearLayout.HORIZONTAL);
        answerRow.setGravity(Gravity.CENTER_VERTICAL);

        manualAnswerInput = new EditText(this);
        manualAnswerInput.setSingleLine(true);
        manualAnswerInput.setHint("Paste receiver answer code…");
        manualAnswerInput.setHintTextColor(Color.parseColor("#64748B"));
        manualAnswerInput.setTextColor(Color.parseColor("#E2E8F0"));
        manualAnswerInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        manualAnswerInput.setTypeface(Typeface.MONOSPACE);
        manualAnswerInput.setPadding(dp(8), dp(6), dp(8), dp(6));
        manualAnswerInput.setBackground(makeRoundedBg("#10131A", "#2D3343", 8));
        LinearLayout.LayoutParams maiLp = new LinearLayout.LayoutParams(0, dp(36), 1f);
        maiLp.rightMargin = dp(6);
        answerRow.addView(manualAnswerInput, maiLp);

        manualPairBtn = makeCompactActionBtn("Pair", v -> submitManualAnswer());
        answerRow.addView(manualPairBtn, new LinearLayout.LayoutParams(dp(64), dp(36)));

        LinearLayout.LayoutParams arLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        arLp.topMargin = dp(6);
        manualBody.addView(answerRow, arLp);

        manualStatusText = new TextView(this);
        manualStatusText.setTextColor(Color.parseColor("#94A3B8"));
        manualStatusText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        manualStatusText.setVisibility(View.GONE);
        LinearLayout.LayoutParams mstLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        mstLp.topMargin = dp(5);
        manualBody.addView(manualStatusText, mstLp);

        manualSection.addView(manualBody, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ));
        castCard.addView(manualSection, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        LinearLayout.LayoutParams castCardLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        castCardLp.bottomMargin = dp(12);
        controlView.addView(castCard, castCardLp);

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
                        + "• Same phone (Mobile Chrome): Tap Start Bridge (or use the \"Ghost Bridge\" Quick Settings tile), then open Stickers → Live tab in Mobile Chrome.\n"
                        + "• Another device (iOS Safari / iPad / Desktop): Tap \"Cast to Another Device\", scan the QR code with the other device's camera, and interact directly on the 3D cube.\n"
                        + "• Sign in: Tap \"Open WebView\" anytime to log into sites; cookies persist across sessions."
        );
        notes.setTextColor(Color.parseColor("#8B98AE"));
        notes.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        notes.setLineSpacing(dp(3), 1f);
        controlView.addView(notes);

        controlScroll.addView(controlView);
        root.addView(controlScroll, new FrameLayout.LayoutParams(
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
        if (pageUrlInput != null && !pageUrlInput.hasFocus() && !TextUtils.isEmpty(snap.url)) {
            if (!snap.url.equals(pageUrlInput.getText().toString())) {
                pageUrlInput.setText(snap.url);
            }
        }
        styleToggleBtn(squareToggleBtn, snap.squareViewport, snap.squareViewport ? "Square 1:1 ●" : "Wide 16:9");
        styleToggleBtn(desktopUaBtn, snap.desktopUa, snap.desktopUa ? "Desktop UA ●" : "Mobile UA");

        renderCastCard(snap);
    }

    private String resolveCurrentCastAppUrl() {
        String raw = castAppUrlInput != null ? castAppUrlInput.getText().toString() : "";
        String norm = BridgeState.normalizeCastAppUrl(raw);
        if (norm != null) {
            return norm;
        }
        return BridgeState.get().castAppUrl;
    }

    private void syncCastPresetControls(String appUrl) {
        String norm = BridgeState.normalizeCastAppUrl(appUrl);
        if (norm == null) norm = BridgeState.DEFAULT_CAST_APP_URL;

        if (castAppUrlInput != null && !castAppUrlInput.hasFocus()) {
            if (!norm.equals(castAppUrlInput.getText().toString())) {
                castAppUrlInput.setText(norm);
            }
        }
        if (castPresetSpinner != null) {
            int idx;
            if (BridgeState.DEFAULT_CAST_APP_URL.equals(norm)) {
                idx = 0;
            } else if (BridgeState.LOCAL_CAST_APP_URL.equals(norm)) {
                idx = 1;
            } else if (BridgeState.LAN_CAST_APP_URL.equals(norm)) {
                idx = 2;
            } else {
                idx = 3;
            }
            lastSpinnerPos = idx;
            if (castPresetSpinner.getSelectedItemPosition() != idx) {
                castPresetSpinner.setSelection(idx, false);
            }
        }
    }

    private void applyCastAppUrl(String rawUrl) {
        String norm = BridgeState.normalizeCastAppUrl(rawUrl);
        if (norm == null) {
            syncCastPresetControls(BridgeState.get().castAppUrl);
            return;
        }
        getSharedPreferences(BridgeState.PREFS_NAME, MODE_PRIVATE)
                .edit()
                .putString(BridgeState.PREF_CAST_APP_URL, norm)
                .apply();
        BridgeState.setCastAppUrl(norm);
        BridgeService srv = BridgeService.getActiveInstance();
        if (srv != null) {
            srv.setCastAppUrl(norm);
        }
        syncCastPresetControls(norm);
    }

    private void renderCastCard(BridgeState.Snapshot snap) {
        syncCastPresetControls(snap.castAppUrl);
        syncCastErrorDropdown(snap);
        boolean castActive = !"idle".equals(snap.castState);
        if (!castActive) {
            lastCastActive = false;
            castActiveBox.setVisibility(View.GONE);
            manualSection.setVisibility(View.GONE);
            castBtn.setVisibility(View.VISIBLE);
            castBtn.setText("Cast to Another Device (iOS / QR)");
            castBtn.setTextColor(Color.parseColor("#E0F2FE"));
            castBtn.setBackground(makeRoundedBg("#12263A", "#0284C7", 10));
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            return;
        }

        boolean justOpened = !lastCastActive;
        lastCastActive = true;
        castActiveBox.setVisibility(View.VISIBLE);
        manualSection.setVisibility(View.VISIBLE);
        castBtn.setVisibility(View.GONE);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (justOpened && controlScroll != null) {
            controlScroll.post(() -> {
                if (castActiveBox.getVisibility() == View.VISIBLE) {
                    controlScroll.smoothScrollTo(0, Math.max(0, castCard.getTop() - dp(16)));
                }
            });
        }

        if ("connected".equals(snap.castState)) {
            castStatusDot.setBackground(makeRoundedBg("#34D399", "#34D399", 99));
            castStatusText.setText("Device connected • P2P WebRTC");
        } else if ("connecting".equals(snap.castState)) {
            castStatusDot.setBackground(makeRoundedBg("#38BDF8", "#38BDF8", 99));
            castStatusText.setText("Connecting to device…");
        } else if ("error".equals(snap.castState)) {
            castStatusDot.setBackground(makeRoundedBg("#F87171", "#F87171", 99));
            castStatusText.setText("Cast failed — expand error below");
        } else if (snap.castRelays > 0) {
            castStatusDot.setBackground(makeRoundedBg("#F59E0B", "#F59E0B", 99));
            castStatusText.setText("Waiting for scan • " + snap.castRelays + (snap.castRelays == 1 ? " relay" : " relays"));
        } else {
            castStatusDot.setBackground(makeRoundedBg("#F59E0B", "#F59E0B", 99));
            castStatusText.setText("Opening signaling relays…");
        }

        if (snap.castQrViewSize > 0 && !TextUtils.isEmpty(snap.castQrPath)) {
            castQrView.setVisibility(View.VISIBLE);
            castQrView.setQrData(snap.castQrViewSize, snap.castQrPath);
        } else {
            castQrView.setVisibility(View.INVISIBLE);
        }

        boolean hasUrl = !TextUtils.isEmpty(snap.castUrl);
        castUrlPreview.setText(hasUrl ? snap.castUrl : "Generating encrypted room…");
        castCopyBtn.setEnabled(hasUrl);
        castShareBtn.setEnabled(hasUrl);
    }

    private void syncCastErrorDropdown(BridgeState.Snapshot snap) {
        if (castErrorBox == null) return;
        if (TextUtils.isEmpty(snap.castError)) {
            castErrorBox.setVisibility(View.GONE);
            castErrorExpanded = false;
            lastCastErrorDetails = "";
            return;
        }
        String details = !TextUtils.isEmpty(snap.castErrorDetails) ? snap.castErrorDetails : snap.castError;
        lastCastErrorDetails = details;
        castErrorBox.setVisibility(View.VISIBLE);
        castErrorSummary.setText((castErrorExpanded ? "▾ " : "▸ ") + "Error: " + snap.castError);
        castErrorDetailsView.setText(details);
        castErrorDetailsWrap.setVisibility(castErrorExpanded ? View.VISIBLE : View.GONE);
    }

    private void copyCastError() {
        if (TextUtils.isEmpty(lastCastErrorDetails)) return;
        ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm != null) {
            cm.setPrimaryClip(ClipData.newPlainText("Ghost Cube Cast Error", lastCastErrorDetails));
            castErrorCopyBtn.setText("Copied!");
            castErrorCopyBtn.removeCallbacks(resetErrCopyBtnLabel);
            castErrorCopyBtn.postDelayed(resetErrCopyBtnLabel, 1500L);
        }
    }

    private void generateManualOffer() {
        if (manualBusy) return;
        BridgeService srv = BridgeService.getActiveInstance();
        if (srv == null) return;
        manualBusy = true;
        manualOfferBtn.setEnabled(false);
        manualOfferBtn.setText("Generating…");
        manualStatusText.setVisibility(View.GONE);
        String appUrl = resolveCurrentCastAppUrl();
        new Thread(() -> {
            String offer = srv.createManualOfferBlocking(appUrl);
            runOnUiThread(() -> {
                manualBusy = false;
                if (isFinishing() || isDestroyed()) return;
                manualOfferBtn.setEnabled(true);
                if (TextUtils.isEmpty(offer)) {
                    manualOfferBtn.setText("Generate & copy offer");
                    manualStatusText.setTextColor(Color.parseColor("#F87171"));
                    manualStatusText.setText("Unable to generate offline offer.");
                    manualStatusText.setVisibility(View.VISIBLE);
                } else {
                    manualOfferBox.setText(offer);
                    manualOfferBox.setVisibility(View.VISIBLE);
                    ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                    if (cm != null) {
                        cm.setPrimaryClip(ClipData.newPlainText("Ghost Cube Manual Offer", offer));
                    }
                    manualOfferBtn.setText("Offer copied!");
                    manualOfferBtn.removeCallbacks(resetManualOfferBtnLabel);
                    manualOfferBtn.postDelayed(resetManualOfferBtnLabel, 1600L);
                }
            });
        }, "ManualOfferGen").start();
    }

    private void submitManualAnswer() {
        if (manualBusy) return;
        String answer = manualAnswerInput != null ? manualAnswerInput.getText().toString().trim() : "";
        if (answer.isEmpty()) return;
        BridgeService srv = BridgeService.getActiveInstance();
        if (srv == null) return;
        manualBusy = true;
        manualPairBtn.setEnabled(false);
        manualStatusText.setVisibility(View.GONE);
        new Thread(() -> {
            boolean ok = srv.acceptManualAnswerBlocking(answer);
            runOnUiThread(() -> {
                manualBusy = false;
                if (isFinishing() || isDestroyed()) return;
                manualPairBtn.setEnabled(true);
                if (ok) {
                    manualAnswerInput.setText("");
                    manualStatusText.setTextColor(Color.parseColor("#34D399"));
                    manualStatusText.setText("Answer accepted — connecting P2P…");
                    manualStatusText.setVisibility(View.VISIBLE);
                } else {
                    manualStatusText.setTextColor(Color.parseColor("#F87171"));
                    manualStatusText.setText("Invalid answer code.");
                    manualStatusText.setVisibility(View.VISIBLE);
                }
            });
        }, "ManualAnswerApply").start();
    }

    private Button makeCompactActionBtn(String label, View.OnClickListener onClick) {
        Button b = new Button(this);
        b.setAllCaps(false);
        b.setText(label);
        b.setSingleLine(true);
        b.setPadding(dp(8), 0, dp(8), 0);
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setTextColor(Color.parseColor("#E2E8F0"));
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        b.setBackground(makeRoundedBg("#1D2433", "#334155", 8));
        b.setOnClickListener(onClick);
        return b;
    }

    private void styleToggleBtn(Button b, boolean active, String label) {
        if (b == null) return;
        b.setText(label);
        if (active) {
            b.setTextColor(Color.parseColor("#11131A"));
            b.setTypeface(Typeface.DEFAULT_BOLD);
            b.setBackground(makeRoundedBg("#E2E8F0", "#F8FAFC", 8));
        } else {
            b.setTextColor(Color.parseColor("#CBD5E1"));
            b.setTypeface(Typeface.DEFAULT);
            b.setBackground(makeRoundedBg("#1D2433", "#334155", 8));
        }
    }

    private void copyCastLink() {
        String url = BridgeState.get().castUrl;
        if (TextUtils.isEmpty(url)) return;
        ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm != null) {
            cm.setPrimaryClip(ClipData.newPlainText("Ghost Cube Cast Link", url));
            castCopyBtn.setText("Copied!");
            castCopyBtn.removeCallbacks(resetCopyBtnLabel);
            castCopyBtn.postDelayed(resetCopyBtnLabel, 1600L);
        }
    }

    private void shareCastLink() {
        String url = BridgeState.get().castUrl;
        if (TextUtils.isEmpty(url)) return;
        Intent share = new Intent(Intent.ACTION_SEND);
        share.setType("text/plain");
        share.putExtra(Intent.EXTRA_SUBJECT, "Ghost Cube Live Cast");
        share.putExtra(Intent.EXTRA_TEXT, url);
        startActivity(Intent.createChooser(share, "Share Ghost Cube Cast Link"));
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
