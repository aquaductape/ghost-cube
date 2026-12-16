// Lazy-loaded 1-way QR Cast popover for Desktop-to-Phone P2P WebRTC live tab
// streaming. Renders a compact, high-contrast QR code encoding `#cast=<room>.<key>`,
// live connection/relay status, Copy Link, Stop Cast, and an optional offline
// manual Offer/Answer fallback.

import { Show, createMemo, createSignal, onSettled, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { encodeQrSvg } from '../../cast/qr-svg';
import { AppContext } from '../../state/app-context';
import { copyText } from '../../state/theme-store';
import { CheckIcon, CloseIcon } from '../../ui/icons';
import { Popover } from '../../ui/Popover';
import { BTN_BASE, BTN_PRESSED } from '../../ui/styles';

export interface CastPopoverProps {
  readonly anchor: HTMLElement;
  readonly onClose: () => void;
}

const BTN_CAST = `${BTN_BASE} ${BTN_PRESSED} inline-flex items-center justify-center gap-[5px] h-[32px] px-[10px] text-[0.78rem] font-[550] whitespace-nowrap`;

export const CastPopover: VoidComponent<CastPopoverProps> = (props) => {
  const { engine, cube } = useContext(AppContext);
  const [liveStatus, setLiveStatus] = createSignal(engine.liveTabHost.getStatus());
  const [useLanUrl, setUseLanUrl] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [errCopied, setErrCopied] = createSignal(false);
  const [manualOffer, setManualOffer] = createSignal<string | null>(null);
  const [manualCopied, setManualCopied] = createSignal(false);
  const [manualAnswer, setManualAnswer] = createSignal('');
  const [manualBusy, setManualBusy] = createSignal(false);
  const [manualErr, setManualErr] = createSignal<string | null>(null);

  let copiedTimer: number | undefined;
  let errCopiedTimer: number | undefined;
  let manualCopiedTimer: number | undefined;

  onSettled(() => {
    setLiveStatus(engine.liveTabHost.getStatus());
    const unsub = engine.liveTabHost.onStatusChange((st) => setLiveStatus(st));
    if (engine.liveTabHost.getStatus().castState === 'idle') {
      void engine.liveTabHost.startCastHost();
    }
    return () => {
      clearTimeout(copiedTimer);
      clearTimeout(errCopiedTimer);
      clearTimeout(manualCopiedTimer);
      unsub();
    };
  });

  const activeCastUrl = createMemo(() => {
    const st = liveStatus();
    if (useLanUrl() && st.castLanUrl) return st.castLanUrl;
    return st.castUrl;
  });

  const qr = createMemo(() => {
    const url = activeCastUrl();
    if (!url) return null;
    try {
      return encodeQrSvg(url);
    } catch {
      return null;
    }
  });

  const statusText = createMemo(() => {
    const st = liveStatus();
    if (st.castState === 'connected') return 'Device connected • P2P WebRTC';
    if (st.castState === 'connecting') return 'Connecting to device…';
    if (st.castState === 'error') return 'Cast failed — expand error below';
    if (st.castRelays > 0) return `Waiting for scan • ${st.castRelays} relay${st.castRelays === 1 ? '' : 's'}`;
    return 'Opening signaling relays…';
  });

  const handleCopyErr = async (): Promise<void> => {
    const text = liveStatus().castErrorDetails || liveStatus().castError;
    if (!text) return;
    if (await copyText(text)) {
      setErrCopied(true);
      clearTimeout(errCopiedTimer);
      errCopiedTimer = window.setTimeout(() => setErrCopied(false), 1500);
    }
  };

  const handleCopy = async (): Promise<void> => {
    const url = activeCastUrl();
    if (!url) return;
    if (await copyText(url)) {
      setCopied(true);
      clearTimeout(copiedTimer);
      copiedTimer = window.setTimeout(() => setCopied(false), 1600);
    }
  };

  const handleGenerateManual = async (): Promise<void> => {
    setManualBusy(true);
    setManualErr(null);
    try {
      const code = await engine.liveTabHost.createCastManualOffer();
      if (!code) {
        setManualErr('Unable to generate offline offer.');
      } else {
        setManualOffer(code);
        if (await copyText(code)) {
          setManualCopied(true);
          clearTimeout(manualCopiedTimer);
          manualCopiedTimer = window.setTimeout(() => setManualCopied(false), 1600);
        }
      }
    } finally {
      setManualBusy(false);
    }
  };

  const handleApplyManualAnswer = async (): Promise<void> => {
    const raw = manualAnswer().trim();
    if (!raw) return;
    setManualBusy(true);
    setManualErr(null);
    try {
      const ok = await engine.liveTabHost.acceptCastManualAnswer(raw);
      if (!ok) setManualErr('Invalid answer code.');
      else setManualAnswer('');
    } finally {
      setManualBusy(false);
    }
  };

  return (
    <Popover
      anchor={props.anchor}
      ariaLabel="Cast live tab to another device"
      mobilePlacement="above"
      onClose={props.onClose}
      class="w-[276px] max-w-[calc(100vw-24px)] p-[12px] flex flex-col gap-[10px]"
    >
      <div class="flex items-center justify-between gap-[8px]">
        <span class="text-[0.84rem] font-[650] text-ink">
          {liveStatus().remoteBackend === 'android-webview' ? 'Cast to iOS / device' : 'Cast to device'}
        </span>
        <button
          type="button"
          aria-label="Close cast dialog"
          class="inline-flex items-center justify-center w-[24px] h-[24px] rounded-[6px] border border-transparent bg-transparent text-muted hover:text-ink hover:bg-well cursor-pointer"
          onClick={props.onClose}
        >
          <CloseIcon class="w-[14px] h-[14px]" />
        </button>
      </div>

      <div class="flex items-center gap-[6px] text-[0.74rem] text-muted">
        <span
          class={[
            'w-[7px] h-[7px] rounded-full flex-none',
            liveStatus().castState === 'connected'
              ? 'bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.85)]'
              : liveStatus().castState === 'error'
                ? 'bg-danger'
                : 'bg-amber-400 animate-pulse',
          ]}
        />
        <span id="cast-popover-status" class="truncate">{statusText()}</span>
      </div>

      <Show
        when={qr()}
        fallback={
          <div class="w-[200px] h-[200px] mx-auto rounded-[10px] bg-well border border-line flex items-center justify-center text-[0.76rem] text-muted">
            Preparing QR…
          </div>
        }
      >
        {(q) => (
          <div class="mx-auto p-[8px] rounded-[12px] bg-white shadow-[0_2px_10px_rgb(0_0_0/0.22)]">
            <svg
              id="cast-qr-svg"
              viewBox={`0 0 ${q().viewSize} ${q().viewSize}`}
              width="196"
              height="196"
              shape-rendering="crispEdges"
              role="img"
              aria-label="QR code to cast live tab to mobile browser"
              class="block w-[196px] h-[196px]"
            >
              <rect width={q().viewSize} height={q().viewSize} fill="#ffffff" />
              <path d={q().path} fill="#000000" />
            </svg>
          </div>
        )}
      </Show>

      <p class="m-0 text-[0.72rem] leading-[1.38] text-muted text-center">
        Scan once with another device’s camera (iOS Safari, Android, or desktop). Streams P2P via WebRTC with end-to-end encrypted pairing.
      </p>

      <Show when={liveStatus().castLanUrl}>
        <div class="flex items-center gap-[4px] p-[3px] rounded-[8px] bg-well border border-line text-[0.71rem]">
          <button
            type="button"
            class={[
              'flex-1 h-[24px] rounded-[6px] border-0 font-medium cursor-pointer transition-colors',
              !useLanUrl() ? 'bg-surface text-ink shadow-xs' : 'bg-transparent text-muted hover:text-ink',
            ]}
            title="Use localhost URL (works with regular npm run dev + chrome://inspect/#devices / adb)"
            onClick={() => setUseLanUrl(false)}
          >
            localhost (adb)
          </button>
          <button
            type="button"
            class={[
              'flex-1 h-[24px] rounded-[6px] border-0 font-medium cursor-pointer transition-colors',
              useLanUrl() ? 'bg-surface text-ink shadow-xs' : 'bg-transparent text-muted hover:text-ink',
            ]}
            title="Use Mac Wi-Fi LAN IP (requires npm run dev:lan)"
            onClick={() => setUseLanUrl(true)}
          >
            Wi-Fi LAN
          </button>
        </div>
      </Show>

      <div class="flex items-center gap-[6px]">
        <button
          type="button"
          id="cast-copy-link"
          disabled={!activeCastUrl()}
          class={[BTN_CAST, 'flex-1', { '!text-good !border-good': copied() }]}
          onClick={() => void handleCopy()}
        >
          <Show when={copied()} fallback={<span>Copy link</span>}>
            <CheckIcon class="w-[13px] h-[13px]" />
            <span>Copied</span>
          </Show>
        </button>
        <button
          type="button"
          id="cast-stop-btn"
          class={[BTN_CAST, 'hover:!text-danger hover:!border-danger-line']}
          onClick={() => {
            engine.liveTabHost.stopCastHost();
            cube.say('Cast stopped.');
            props.onClose();
          }}
        >
          Stop cast
        </button>
      </div>

      <Show when={liveStatus().castError}>
        {(err) => (
          <details
            id="cast-popover-error"
            class="rounded-[8px] border border-danger-line bg-danger/8 px-[8px] py-[6px] text-[0.72rem]"
          >
            <summary class="cursor-pointer select-none font-semibold text-danger truncate">
              Error: {err()}
            </summary>
            <pre class="mt-[6px] mb-0 p-[6px] rounded-[6px] border border-danger-line/60 bg-well text-danger font-mono text-[0.66rem] leading-[1.38] whitespace-pre-wrap break-words max-h-[130px] overflow-auto select-text">
              {liveStatus().castErrorDetails || err()}
            </pre>
            <div class="mt-[6px] flex justify-end">
              <button
                type="button"
                class={[BTN_CAST, '!h-[24px] !px-[8px] !text-[0.68rem]', { '!text-good !border-good': errCopied() }]}
                onClick={() => void handleCopyErr()}
              >
                {errCopied() ? 'Copied' : 'Copy error'}
              </button>
            </div>
          </details>
        )}
      </Show>

      <details class="border-t border-line pt-[8px] text-[0.72rem] text-muted">
        <summary class="cursor-pointer select-none hover:text-ink font-medium">
          Offline manual pairing
        </summary>
        <div class="mt-[8px] flex flex-col gap-[6px]">
          <button
            type="button"
            id="cast-manual-offer-btn"
            disabled={manualBusy()}
            class={[BTN_CAST, 'w-full', { '!text-good !border-good': manualCopied() }]}
            onClick={() => void handleGenerateManual()}
          >
            {manualCopied() ? 'Offer copied!' : manualOffer() ? 'Regenerate & copy offer' : 'Generate offline offer'}
          </button>
          <Show when={manualOffer()}>
            {(offer) => (
              <textarea
                readonly
                rows="2"
                value={offer()}
                class="w-full p-[6px] rounded-[7px] border border-line bg-well text-ink font-mono text-[0.66rem] resize-none"
                onFocus={(e) => e.currentTarget.select()}
              />
            )}
          </Show>
          <div class="flex items-center gap-[5px]">
            <input
              type="text"
              placeholder="Paste receiver answer code…"
              value={manualAnswer()}
              onInput={(e) => setManualAnswer(e.currentTarget.value)}
              class="flex-1 min-w-0 h-[30px] px-[8px] rounded-[7px] border border-line bg-well text-ink font-mono text-[0.7rem] outline-none focus:border-accent"
            />
            <button
              type="button"
              disabled={manualBusy() || !manualAnswer().trim()}
              class={BTN_CAST}
              onClick={() => void handleApplyManualAnswer()}
            >
              Pair
            </button>
          </div>
          <Show when={manualErr()}>
            {(err) => <div class="text-danger text-[0.69rem]">{err()}</div>}
          </Show>
        </div>
      </details>
    </Popover>
  );
};

export default CastPopover;
