// Consent prompt shown when opening a shared HTML sticker link that includes
// inline or external scripts. Renders static HTML+CSS immediately and only
// executes scripts after explicit user approval.

import { For, Show, createSignal, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { AppContext } from '../state/app-context';
import { CloseIcon } from '../ui/icons';
import { BTN_ICON, BTN_PILL } from '../ui/styles';

export const SharedHtmlPrompt: VoidComponent = () => {
  const { theme } = useContext(AppContext);
  const [inspectOpen, setInspectOpen] = createSignal(false);

  const scriptMeta = (): string => {
    const pending = theme.pendingSharedHtml();
    if (!pending) return '';
    const { externalScripts, inlineScripts, inlineHandlers } = pending.summary;
    const parts: string[] = [];
    if (inlineScripts.length > 0) {
      parts.push(`${inlineScripts.length} inline ${inlineScripts.length === 1 ? 'script' : 'scripts'}`);
    }
    if (externalScripts.length > 0) {
      parts.push(`${externalScripts.length} external`);
    }
    if (inlineHandlers > 0) {
      parts.push(`${inlineHandlers} ${inlineHandlers === 1 ? 'handler' : 'handlers'}`);
    }
    return parts.join(' · ');
  };

  return (
    <Show when={theme.pendingSharedHtml()}>
      {(pending) => (
        <aside
          id="shared-html-prompt"
          role="dialog"
          aria-label="Shared HTML sticker scripts"
          class="fixed z-40 left-1/2 top-[20px] -translate-x-1/2 w-[min(520px,calc(100vw-32px))] max-sm:top-[calc(68px+env(safe-area-inset-top))] rounded-[16px] border border-line bg-surface/95 backdrop-blur-md shadow-[0_12px_36px_rgba(0,0,0,0.22)] px-[14px] py-[10px] text-ink grid gap-[8px]"
        >
          <div class="flex flex-wrap items-center gap-[8px]">
            <div class="min-w-0 flex-1 grid gap-[1px]">
              <span class="text-[0.82rem] font-semibold leading-[1.25]">
                Shared HTML sticker includes scripts
              </span>
              <span class="text-[0.72rem] text-muted leading-[1.25]">
                Paused for safety ({scriptMeta()}). Run only if you trust this link.
              </span>
            </div>
            <div class="flex items-center gap-[6px]">
              <button
                id="shared-html-run"
                type="button"
                class={`${BTN_PILL} !bg-ink !border-ink !text-ink-inverse hover:opacity-90`}
                onClick={() => {
                  setInspectOpen(false);
                  theme.approveSharedHtmlScripts();
                }}
              >
                Run scripts
              </button>
              <button
                id="shared-html-inspect"
                type="button"
                aria-expanded={inspectOpen() ? 'true' : 'false'}
                class={BTN_PILL}
                onClick={() => setInspectOpen((v) => !v)}
              >
                {inspectOpen() ? 'Hide code' : 'Inspect'}
              </button>
              <button
                id="shared-html-dismiss"
                type="button"
                aria-label="Dismiss script prompt"
                title="Keep static preview only"
                class={BTN_ICON}
                onClick={() => {
                  setInspectOpen(false);
                  theme.dismissSharedHtmlPrompt();
                }}
              >
                <CloseIcon />
              </button>
            </div>
          </div>

          <Show when={inspectOpen()}>
            <div
              id="shared-html-code"
              class="grid gap-[6px] pt-[6px] border-t border-line max-h-[220px] overflow-auto text-[0.72rem] font-mono"
            >
              <Show when={pending().summary.externalScripts.length > 0}>
                <div class="grid gap-[2px]">
                  <span class="font-sans text-[0.68rem] font-semibold uppercase tracking-[0.04em] text-muted">
                    External scripts
                  </span>
                  <For each={pending().summary.externalScripts}>
                    {(ext) => (
                      <code class="px-[8px] py-[4px] rounded-[6px] bg-well border border-line break-all">
                        {ext.isModule ? '[module] ' : ''}{ext.src}
                      </code>
                    )}
                  </For>
                </div>
              </Show>
              <Show when={pending().summary.inlineScripts.length > 0}>
                <div class="grid gap-[4px]">
                  <span class="font-sans text-[0.68rem] font-semibold uppercase tracking-[0.04em] text-muted">
                    Inline scripts
                  </span>
                  <For each={pending().summary.inlineScripts}>
                    {(code) => (
                      <pre class="m-0 px-[8px] py-[6px] rounded-[6px] bg-well border border-line whitespace-pre-wrap break-words leading-[1.4]">
                        {code}
                      </pre>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </Show>
        </aside>
      )}
    </Show>
  );
};
