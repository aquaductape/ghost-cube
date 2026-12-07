// Status toast pill displayed at top-center (or below top-right tools on narrow viewports).

import { useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { AppContext } from '../state/app-context';

export const Toast: VoidComponent = () => {
  const { cube } = useContext(AppContext);

  return (
    <div
      id="toast"
      role="status"
      class={[
        'fixed z-50 left-1/2 top-[22px] w-max max-w-[calc(100vw-32px)] px-[14px] py-[8px] rounded-full bg-ink text-ink-inverse pointer-events-none transition-[opacity,translate] duration-[250ms]',
        'max-sm:top-[calc(68px+env(safe-area-inset-top))] max-sm:rounded-[16px] max-sm:text-center max-sm:text-balance',
        cube.toastVisible() ? 'opacity-100 -translate-x-1/2 translate-y-0' : 'opacity-0 -translate-x-1/2 -translate-y-[12px]',
      ]}
    >
      {cube.toastText()}
    </div>
  );
};
