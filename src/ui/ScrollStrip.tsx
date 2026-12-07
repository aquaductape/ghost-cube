// Horizontal wheel-scrollable strip with automatic left/right edge fade masks.
// Shared by Saved Colors and the Pin Shelf.

import { createEffect, createSignal, onSettled } from 'solid-js';
import type { ParentComponent } from 'solid-js';

type FadeEdge = 'none' | 'left' | 'right' | 'both';

export interface ScrollStripProps {
  id?: string;
  role?: 'group' | 'list';
  ariaLabel?: string;
  class?: string;
  watchKey?: number | string;
}

const FADE_MASKS: Record<FadeEdge, string | undefined> = {
  none: undefined,
  right: 'linear-gradient(to right, #000 calc(100% - 18px), transparent)',
  left: 'linear-gradient(to right, transparent, #000 18px)',
  both: 'linear-gradient(to right, transparent, #000 18px, #000 calc(100% - 18px), transparent)',
};

export const ScrollStrip: ParentComponent<ScrollStripProps> = (props) => {
  let listEl: HTMLDivElement | undefined;
  const [fade, setFade] = createSignal<FadeEdge>('none');

  const syncFade = (): void => {
    const el = listEl;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    if (max <= 2) {
      setFade('none');
      return;
    }
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft < max - 2;
    setFade(left && right ? 'both' : left ? 'left' : right ? 'right' : 'none');
  };

  createEffect(
    () => props.watchKey,
    () => {
      requestAnimationFrame(syncFade);
    },
  );

  onSettled(() => {
    const el = listEl;
    if (!el) return;

    const onWheel = (event: WheelEvent): void => {
      if (el.scrollWidth <= el.clientWidth) return;
      if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
        el.scrollLeft += event.deltaY;
        event.preventDefault();
      }
    };

    const ro = new ResizeObserver(syncFade);
    ro.observe(el);
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('scroll', syncFade, { passive: true });
    requestAnimationFrame(syncFade);

    return () => {
      ro.disconnect();
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('scroll', syncFade);
    };
  });

  return (
    <div
      id={props.id}
      ref={(el) => { listEl = el; }}
      role={props.role}
      aria-label={props.ariaLabel}
      data-fade={fade() === 'none' ? undefined : fade()}
      class={[
        'flex items-center w-0 flex-1 min-w-0 overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:thin] [scrollbar-color:transparent_transparent] hover:[scrollbar-color:var(--line-strong)_transparent]',
        props.class,
      ]}
      style={{
        'mask-image': FADE_MASKS[fade()],
        '-webkit-mask-image': FADE_MASKS[fade()],
      }}
    >
      {props.children}
    </div>
  );
};
