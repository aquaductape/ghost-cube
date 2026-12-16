/// <reference types="chrome" />
// Shared constants and strongly typed message protocol for the Ghost Cube Live Tab Bridge
// Chrome MV3 extension (`src/extension/` -> built into `extension/`).
// Reuses the exact input/focus/cast types from `src/live-tab/` and `src/cast/` so
// web app, popup, offscreen document, content scripts, and service worker stay in sync.

import type { CastRoomCreds } from '../cast/cast-crypto';
import type { CastConnectionState, CastHostMeta } from '../cast/webrtc-cast';
import type {
  LiveTabCandidate,
  LiveTabEditableFocus,
  LiveTabEditableRect,
  LiveTabInputEvent,
  LiveTabInputMode,
  OpenAndCaptureResult,
} from '../live-tab/live-tab-bridge';

export const EXTENSION_VERSION = '0.4.8';
export const BRIDGE_CHANNEL = 'ghost-cube-live-bridge';
export const LIVE_APP_URL = 'https://aquaductape.github.io/ghost-cube/';
export const LOCAL_APP_URL = 'http://localhost:5173/';
export const DEFAULT_LAN_APP_URL = 'http://192.168.1.195:5173/';

export const PORT_PAGE = 'ghost-cube-page';
export const PORT_POPUP = 'ghost-cube-popup';
export const PORT_OFFSCREEN = 'ghost-cube-offscreen';

export type NavigateAction = 'back' | 'forward' | 'reload' | 'goto';

export interface ExtensionCastState {
  readonly active: boolean;
  readonly tabId: number | null;
  readonly appUrl: string;
  readonly state: CastConnectionState;
  readonly creds: CastRoomCreds | null;
  readonly url: string | null;
  readonly relays: number;
  readonly error: string | null;
  readonly errorDetails: string | null;
}

export interface ExtensionStatePayload {
  readonly type: 'state';
  readonly version: string;
  readonly inputMode: LiveTabInputMode;
  readonly cdpAttached: boolean;
  readonly squareViewport: boolean;
  readonly squareViewportApplied: boolean;
  readonly squareViewportSize: number;
  readonly desktopCapture: boolean;
  readonly streamingActive: boolean;
  readonly boundTab: LiveTabCandidate | null;
  readonly tabs: readonly LiveTabCandidate[];
  readonly lastError: string | null;
  readonly cast: ExtensionCastState;
}

export interface StreamIdDiag {
  version: string;
  tabId: number | null;
  cdpAttached: boolean;
  squareViewport: boolean;
  inputMode: LiveTabInputMode;
  capturedTabs: readonly chrome.tabCapture.CaptureInfo[];
  tabUrl?: string;
  tabStatus?: string;
  tabActive?: boolean;
  tabIncognito?: boolean;
  streamIdSource?: 'background' | 'popup';
}

export interface ManualOfferResult {
  readonly offer: string | null;
  readonly error?: string;
  readonly details?: string;
}

export type InputCommandMessage = LiveTabInputEvent & {
  readonly type: 'input';
};

// Messages accepted by background.ts handleCommand (from ghost-cube-page or ghost-cube-popup).
export type ClientToBgMessage =
  | { readonly type: 'get-state' }
  | { readonly type: 'refresh-tabs' }
  | { readonly type: 'set-mode'; readonly mode: LiveTabInputMode }
  | {
      readonly type: 'set-viewport';
      readonly square: boolean;
      readonly size?: number;
      readonly forceResync?: boolean;
      readonly fromCastRemote?: boolean;
    }
  | { readonly type: 'resync-viewport' }
  | { readonly type: 'capture-picking'; readonly active: boolean }
  | {
      readonly type: 'capture-started';
      readonly label?: string;
      readonly displaySurface?: string;
      readonly boundTabId?: number;
    }
  | { readonly type: 'set-streaming'; readonly active: boolean }
  | { readonly type: 'bind-tab'; readonly tabId: number | null }
  | { readonly type: 'unbind-tab' }
  | { readonly type: 'open-and-capture'; readonly requestId: number; readonly url: string }
  | { readonly type: 'open-url'; readonly url: string; readonly reuseBound?: boolean }
  | { readonly type: 'navigate'; readonly action: NavigateAction; readonly url?: string }
  | InputCommandMessage
  | { readonly type: 'cast-set-app-url'; readonly appUrl: string }
  | { readonly type: 'cast-start'; readonly tabId: number; readonly appUrl?: string }
  | { readonly type: 'cast-stop' }
  | {
      readonly type: 'cast-popup-stream-id-result';
      readonly reqId: number;
      readonly streamId: string | null;
      readonly error: string | null;
    }
  | { readonly type: 'cast-manual-offer' }
  | { readonly type: 'cast-manual-answer'; readonly answer: string };

// Messages sent from background.ts to ghost-cube-page (forwarded by bridge-content.ts).
export type BgToPageMessage =
  | ExtensionStatePayload
  | ({ readonly type: 'open-and-capture-result'; readonly requestId: number } & OpenAndCaptureResult)
  | { readonly type: 'input-focus'; readonly focus: LiveTabEditableFocus }
  | { readonly type: 'editable-rects'; readonly rects: readonly LiveTabEditableRect[] };

// Messages sent from background.ts to ghost-cube-popup.
export type BgToPopupMessage =
  | ExtensionStatePayload
  | { readonly type: 'cast-request-popup-stream-id'; readonly reqId: number; readonly tabId: number | null }
  | ({ readonly type: 'cast-manual-offer-result' } & ManualOfferResult)
  | { readonly type: 'cast-manual-answer-result'; readonly ok: boolean };

// Messages sent from background.ts to ghost-cube-offscreen.
export type BgToOffscreenMessage =
  | { readonly type: 'cast-start'; readonly tabId: number; readonly appUrl: string; readonly meta: CastHostMeta }
  | {
      readonly type: 'cast-stream-id';
      readonly reqId: number;
      readonly streamId: string | null;
      readonly error?: string;
      readonly details?: string;
      readonly diag?: StreamIdDiag;
    }
  | { readonly type: 'cast-meta'; readonly meta: CastHostMeta }
  | { readonly type: 'cast-input-focus'; readonly focus: LiveTabEditableFocus }
  | { readonly type: 'cast-editable-rects'; readonly rects: readonly LiveTabEditableRect[] }
  | { readonly type: 'cast-stop' }
  | { readonly type: 'cast-manual-offer' }
  | { readonly type: 'cast-manual-answer'; readonly answer: string };

// Messages sent from ghost-cube-offscreen to background.ts.
export type OffscreenToBgMessage =
  | { readonly type: 'cast-request-stream-id'; readonly reqId: number; readonly tabId: number | null }
  | { readonly type: 'cast-stream-live' }
  | { readonly type: 'cast-dc-open' }
  | {
      readonly type: 'cast-status';
      readonly state: CastConnectionState;
      readonly url: string;
      readonly creds: CastRoomCreds;
      readonly relays: number;
      readonly error: string | null;
      readonly errorDetails: string | null;
    }
  | { readonly type: 'cast-error'; readonly error: string; readonly details?: string }
  | { readonly type: 'cast-stopped' }
  | { readonly type: 'cast-input'; readonly event: LiveTabInputEvent }
  | { readonly type: 'cast-navigate'; readonly action: NavigateAction; readonly url?: string }
  | { readonly type: 'cast-square'; readonly enabled: boolean; readonly size?: number; readonly forceResync?: boolean }
  | ({ readonly type: 'cast-manual-offer-result' } & ManualOfferResult)
  | { readonly type: 'cast-manual-answer-result'; readonly ok: boolean };

export interface DomInputEnvelope {
  readonly __ghostDomInput: true;
  readonly payload: LiveTabInputEvent;
}
