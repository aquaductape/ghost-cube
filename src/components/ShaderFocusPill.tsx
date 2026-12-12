// Compact floating indicator shown only while a user has clicked/focused an
// interactive WebGL2 shader sticker (such as Raymold). Lets users know pointer
// & keyboard events are routed to the shader and provides a one-click exit
// without hijacking Esc (which shaders like Raymold use internally).

import { Show, createSignal, onSettled, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { AppContext } from '../state/app-context';
import { CloseIcon } from '../ui/icons';

export const ShaderFocusPill: VoidComponent = () => {
  const { engine } = useContext(AppContext);
  const [focused, setFocused] = createSignal(engine.shaderHost.isFocused());

  onSettled(() => {
    setFocused(engine.shaderHost.isFocused());
    return engine.shaderHost.onFocusChange((next) => setFocused(next));
  });

  return (
    <Show when={focused()}>
      <div
        id="shader-focus-pill"
        role="status"
        aria-live="polite"
        class="fixed z-40 left-1/2 top-[18px] -translate-x-1/2 max-sm:top-[calc(64px+env(safe-area-inset-top))] inline-flex items-center gap-[8px] pl-[12px] pr-[6px] h-[34px] rounded-full border border-sky-400/50 bg-surface/92 backdrop-blur-md shadow-[0_8px_28px_rgba(0,0,0,0.28)] text-ink text-[0.76rem] font-medium whitespace-nowrap select-none"
      >
        <span class="w-[7px] h-[7px] rounded-full bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.85)]" />
        <span>Shader focused</span>
        <span class="text-muted max-sm:hidden">· Click outside to exit</span>
        <button
          id="shader-focus-exit"
          type="button"
          aria-label="Exit shader focus"
          title="Exit shader focus"
          onClick={() => engine.shaderHost.clearFocus()}
          class="inline-flex items-center justify-center w-[22px] h-[22px] rounded-full border border-line bg-well text-muted hover:text-ink hover:border-line-strong cursor-pointer transition-colors"
        >
          <CloseIcon />
        </button>
      </div>
    </Show>
  );
};
