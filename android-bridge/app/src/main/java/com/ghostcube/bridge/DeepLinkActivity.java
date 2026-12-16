package com.ghostcube.bridge;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;

/**
 * Translucent deep-link trampoline for `ghostcube-bridge://` URIs so Mobile Chrome
 * can start/stop the Foreground Service or open the full-screen sign-in WebView
 * with a single tap and bounce straight back to the browser tab.
 *
 * Supported URIs:
 * - ghostcube-bridge://start[?port=17420&url=https://...]
 * - ghostcube-bridge://stop
 * - ghostcube-bridge://signin[?url=https://...]
 * - ghostcube-bridge://cast[?appUrl=https://...&url=https://...]
 * - ghostcube-bridge://open
 */
public final class DeepLinkActivity extends Activity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        Uri data = getIntent() != null ? getIntent().getData() : null;
        String host = data != null && data.getHost() != null ? data.getHost().toLowerCase() : "start";
        String urlParam = data != null ? data.getQueryParameter("url") : null;
        String appUrlParam = data != null ? data.getQueryParameter("appUrl") : null;
        int port = BridgeState.DEFAULT_PORT;
        if (data != null) {
            String portStr = data.getQueryParameter("port");
            if (portStr != null) {
                try {
                    int parsed = Integer.parseInt(portStr);
                    if (parsed >= 1024 && parsed <= 65535) port = parsed;
                } catch (NumberFormatException ignored) {
                }
            }
        }

        if ("stop".equals(host)) {
            BridgeService.stopBridge(this);
        } else if ("cast".equals(host)) {
            BridgeService.startCastService(this, port, appUrlParam, urlParam);
            Intent open = new Intent(this, MainActivity.class);
            open.putExtra(MainActivity.EXTRA_START_CAST, true);
            if (appUrlParam != null && !appUrlParam.isEmpty()) {
                open.putExtra(BridgeService.EXTRA_CAST_APP_URL, appUrlParam);
            }
            if (urlParam != null && !urlParam.isEmpty()) {
                open.putExtra(BridgeService.EXTRA_URL, urlParam);
            }
            open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            startActivity(open);
        } else if ("signin".equals(host) || "open".equals(host)) {
            BridgeService.startBridge(this, port, urlParam);
            Intent open = new Intent(this, MainActivity.class);
            if ("signin".equals(host)) {
                open.putExtra(MainActivity.EXTRA_OPEN_SIGNIN, true);
            }
            if (urlParam != null && !urlParam.isEmpty()) {
                open.putExtra(BridgeService.EXTRA_URL, urlParam);
            }
            open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            startActivity(open);
        } else {
            // Default: start Foreground Service in background and return immediately to Mobile Chrome.
            BridgeService.startBridge(this, port, urlParam);
        }

        finish();
        overridePendingTransition(0, 0);
    }
}
