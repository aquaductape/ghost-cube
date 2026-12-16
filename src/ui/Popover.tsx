// Shared floating popover shell used by the Color Picker and Face Align popovers.
// Handles viewport clamping above <nav>, resize re-anchoring, single capture-phase
// Escape dismissal (without leaking to nav Back), and outside-pointer dismissal.

import { createEffect, onSettled } from 'solid-js';
import type { ParentComponent } from 'solid-js';
import { Portal } from '@solidjs/web';
import { clamp } from '../math';

export interface PopoverProps {
  anchor: HTMLElement;
  ariaLabel: string;
  role?: 'dialog' | 'menu';
  reframe?: boolean;
  class?: string;
  mobilePlacement?: 'bottom' | 'above';
  onClose: () => void;
}

export const Popover: ParentComponent<PopoverProps> = (props) => {
  let hostEl: HTMLDivElement | undefined;
  let currentAnchor: HTMLElement | undefined;
  let currentMobilePlacement: 'bottom' | 'above' = 'above';

  const position = (): void => {
    const el = hostEl;
    const anchor = currentAnchor;
    if (!el || !anchor) return;
    const isMobile = window.innerWidth < 640;
    const margin = isMobile ? 8 : 12;
    const gap = isMobile ? 8 : 10;

    if (isMobile && currentMobilePlacement === 'bottom') {
      el.style.left = `${margin}px`;
      el.style.top = '';
      el.style.bottom = `calc(${margin}px + var(--kb-inset, 0px))`;
    } else {
      el.style.bottom = '';
      const anchorRect = anchor.getBoundingClientRect();
      const navRect = anchor.closest('nav')?.getBoundingClientRect();
      const popWidth = el.offsetWidth;
      const popHeight = el.offsetHeight;
      const vv = window.visualViewport;
      const notZoomed = !vv || vv.scale <= 1.01;
      const visTop = vv && notZoomed ? Math.max(0, vv.offsetTop) : 0;
      const visBottom = vv && notZoomed ? Math.min(window.innerHeight, vv.offsetTop + vv.height) : window.innerHeight;

      // Sit cleanly above the entire nav bar (never overlapping its upper saved-colors row).
      const topEdge = navRect ? Math.min(anchorRect.top, navRect.top) : anchorRect.top;
      let top = topEdge - popHeight - gap;
      if (top < visTop + margin) {
        top = Math.min(visBottom - popHeight - margin, (navRect?.bottom ?? anchorRect.bottom) + gap);
      }
      const desiredLeft = anchorRect.left + anchorRect.width / 2 - popWidth / 2;
      const left = clamp(desiredLeft, margin, Math.max(margin, window.innerWidth - popWidth - margin));

      el.style.left = `${Math.round(left)}px`;
      el.style.top = `${Math.round(top)}px`;
    }
    window.dispatchEvent(new Event('ghost-overlay-layout'));
  };

  createEffect(
    () => ({ anchor: props.anchor, placement: props.mobilePlacement ?? 'above' }),
    ({ anchor, placement }) => {
      currentAnchor = anchor;
      currentMobilePlacement = placement;
      position();
      const raf = requestAnimationFrame(position);
      return () => cancelAnimationFrame(raf);
    },
  );

  onSettled(() => {
    position();
    const raf = requestAnimationFrame(position);

    const onOutsidePointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (!target || !hostEl) return;
      if (hostEl.contains(target) || currentAnchor?.contains(target)) return;
      // Let clicks on another popover trigger switch cleanly without double-toggling.
      if (target instanceof Element && target.closest('[data-popover-trigger]')) return;
      props.onClose();
    };

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const anchor = currentAnchor;
      props.onClose();
      anchor?.focus();
    };

    const ro = new ResizeObserver(position);
    if (hostEl) ro.observe(hostEl);

    const vv = window.visualViewport;
    document.addEventListener('pointerdown', onOutsidePointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', position);
    vv?.addEventListener('resize', position);
    vv?.addEventListener('scroll', position);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      document.removeEventListener('pointerdown', onOutsidePointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', position);
      vv?.removeEventListener('resize', position);
      vv?.removeEventListener('scroll', position);
      requestAnimationFrame(() => window.dispatchEvent(new Event('ghost-overlay-layout')));
    };
  });

  return (
    <Portal mount={document.body}>
      <div
        ref={(el) => { hostEl = el; }}
        role={props.role ?? 'dialog'}
        aria-label={props.ariaLabel}
        data-no-reframe={props.reframe === false ? 'true' : undefined}
        class={[
          'color-popover fixed z-[60] rounded-[14px] border border-line bg-raised text-ink shadow-[0_18px_46px_rgb(0_0_0/0.34),0_2px_10px_rgb(0_0_0/0.14)] backdrop-blur-[14px] select-none',
          props.class,
        ]}
      >
        {props.children}
      </div>
    </Portal>
  );
};
