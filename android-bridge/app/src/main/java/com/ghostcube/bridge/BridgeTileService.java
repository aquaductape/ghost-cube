package com.ghostcube.bridge;

import android.os.Build;
import android.service.quicksettings.Tile;
import android.service.quicksettings.TileService;

/**
 * Quick Settings tile allowing 1-tap Start/Stop of the Ghost Cube Live Tab Bridge
 * directly from the Android notification shade without leaving Mobile Chrome.
 */
public final class BridgeTileService extends TileService {
    private final BridgeState.Listener stateListener = this::syncTile;

    @Override
    public void onStartListening() {
        super.onStartListening();
        BridgeState.addListener(stateListener);
        syncTile(BridgeState.get());
    }

    @Override
    public void onStopListening() {
        BridgeState.removeListener(stateListener);
        super.onStopListening();
    }

    @Override
    public void onClick() {
        super.onClick();
        BridgeState.Snapshot snap = BridgeState.get();
        if (snap.running) {
            BridgeService.stopBridge(this);
        } else {
            BridgeService.startBridge(this, BridgeState.DEFAULT_PORT, null);
        }
    }

    private void syncTile(BridgeState.Snapshot snap) {
        Tile tile = getQsTile();
        if (tile == null) return;
        tile.setLabel(getString(R.string.tile_label));
        tile.setState(snap.running ? Tile.STATE_ACTIVE : Tile.STATE_INACTIVE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            if (!snap.running) {
                tile.setSubtitle("Off");
            } else if (snap.streaming && snap.clientCount > 0) {
                tile.setSubtitle("Live :" + snap.port);
            } else {
                tile.setSubtitle("Ready :" + snap.port);
            }
        }
        tile.updateTile();
    }
}
