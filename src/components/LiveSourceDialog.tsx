// Modal source picker shown on desktop when both Browser tab capture and the
// local Remote Browser bridge are available, letting the user choose between
// banner-free headless Chromium streaming and native Chrome tab capture.

import { Show, createEffect } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { Portal } from '@solidjs/web';
import type { LiveTabTransport } from '../live-tab/live-tab-loader';
import { CloseLargeIcon, ExternalLinkIcon, ScreenShareIcon } from '../ui/icons';
import { BTN_ICON } from '../ui/styles';

export interface LiveSourceDialogRequest {
  readonly site: { readonly url: string; readonly host: string } | null;
}

export interface LiveSourceDialogProps {
  request: LiveSourceDialogRequest | null;
  activeTransport: LiveTabTransport | null;
  onSelect: (source: 'remote' | 'capture', site: { readonly url: string; readonly host: string } | null) => void;
  onClose: () => void;
}

const CHOICE_BTN =
  'w-full text-left flex items-start gap-[12px] px-[14px] py-[12px] border-0 bg-transparent text-ink cursor-pointer transition-colors duration-150 hover:bg-surface/85 focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-[-2px]';

export const LiveSourceDialog: VoidComponent<LiveSourceDialogProps> = (props) => {
  let dialogEl: HTMLDialogElement | undefined;

  createEffect(
    () => Boolean(props.request),
    (isOpen) => {
      const el = dialogEl;
      if (!el) return;
      if (isOpen && !el.open) {
        el.showModal();
      } else if (!isOpen && el.open) {
        el.close();
      }
    },
  );

  const choose = (source: 'remote' | 'capture'): void => {
    const site = props.request?.site ?? null;
    if (dialogEl?.open) dialogEl.close();
    props.onSelect(source, site);
  };

  return (
    <Portal mount={document.body}>
      <dialog
        id="live-source-dialog"
        ref={(el) => { dialogEl = el; }}
        aria-labelledby="live-source-title"
        onClose={() => {
          if (props.request) props.onClose();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
          }
        }}
        onClick={(event) => {
          if (event.target === dialogEl) {
            dialogEl.close();
          }
        }}
        class="m-auto w-[min(28rem,calc(100vw-32px))] p-[22px] border border-line rounded-[16px] bg-raised text-ink shadow-[0_30px_80px_rgb(0_0_0/0.34)]"
      >
        <button
          type="button"
          class={[
            BTN_ICON,
            'close absolute top-[14px] right-[14px] !border-transparent !rounded-full !bg-transparent text-muted [@media(hover:hover)]:hover:!border-transparent [@media(hover:hover)]:hover:!bg-well [@media(hover:hover)]:hover:text-ink',
          ]}
          aria-label="Close"
          title="Close (Esc)"
          onClick={() => dialogEl?.close()}
        >
          <CloseLargeIcon />
        </button>

        <h2 id="live-source-title" class="m-0 mb-[4px] pr-[36px] text-[1.12rem] font-bold">
          <Show when={props.request?.site} fallback="Choose live source">
            {(site) => `Open ${site().host}`}
          </Show>
        </h2>
        <p class="m-0 mb-[14px] text-[0.82rem] text-muted leading-[1.4]">
          Pick how to stream this live surface onto the cube stickers.
        </p>

        <div class="overflow-hidden rounded-[12px] border border-line bg-well/65 divide-y divide-line">
          <button
            type="button"
            id="live-source-remote"
            class={CHOICE_BTN}
            autofocus
            onClick={() => choose('remote')}
          >
            <span class="mt-[2px] grid place-items-center w-[30px] h-[30px] rounded-[8px] border border-line bg-surface text-accent flex-none">
              <ExternalLinkIcon class="w-[15px] h-[15px]" />
            </span>
            <span class="min-w-0 flex-1 grid gap-[3px]">
              <span class="flex flex-wrap items-center gap-[6px]">
                <span class="text-[0.88rem] font-semibold leading-[1.2]">Remote browser</span>
                <span class="px-[6px] py-[1px] rounded-full border border-emerald-400/45 bg-emerald-500/12 text-emerald-500 dark:text-emerald-300 text-[0.68rem] font-semibold leading-[1.3]">
                  No banners
                </span>
                <Show when={props.activeTransport === 'remote'}>
                  <span class="px-[6px] py-[1px] rounded-full border border-line bg-surface text-muted text-[0.68rem] font-semibold leading-[1.3]">
                    Active
                  </span>
                </Show>
              </span>
              <span class="text-[0.76rem] text-muted leading-[1.35]">
                <Show
                  when={props.request?.site}
                  fallback="Stream local headless Chromium directly — no Chrome sharing or debugging banners, with hover, scroll, typing & Square 1:1."
                >
                  {(site) => `Open ${site().host} in local headless Chromium — no Chrome sharing or debugging banners.`}
                </Show>
              </span>
            </span>
          </button>

          <button
            type="button"
            id="live-source-capture"
            class={CHOICE_BTN}
            onClick={() => choose('capture')}
          >
            <span class="mt-[2px] grid place-items-center w-[30px] h-[30px] rounded-[8px] border border-line bg-surface text-muted flex-none">
              <ScreenShareIcon class="w-[15px] h-[15px]" />
            </span>
            <span class="min-w-0 flex-1 grid gap-[3px]">
              <span class="flex flex-wrap items-center gap-[6px]">
                <span class="text-[0.88rem] font-semibold leading-[1.2]">Browser tab</span>
                <Show when={props.activeTransport === 'capture'}>
                  <span class="px-[6px] py-[1px] rounded-full border border-line bg-surface text-muted text-[0.68rem] font-semibold leading-[1.3]">
                    Active
                  </span>
                </Show>
              </span>
              <span class="text-[0.76rem] text-muted leading-[1.35]">
                <Show
                  when={props.request?.site}
                  fallback="Capture an existing Chrome tab, window, or screen (keeps your logins & cookies; shows Chrome's sharing banner)."
                >
                  {(site) => `Open ${site().host} in a Chrome tab, bind input, and capture it (keeps your logins & cookies).`}
                </Show>
              </span>
            </span>
          </button>
        </div>
      </dialog>
    </Portal>
  );
};
