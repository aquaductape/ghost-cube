// Slim SolidJS 2.0 imperative adapter wrapping our native ColorPickerBody
// solely for legacy dev-gradients / pattern-editor until Phase 5 migrates it.

import { createSignal } from 'solid-js';
import { render } from '@solidjs/web';
import { ColorPickerBody } from './components/editors/ColorPicker';
import { clamp } from './math';

export interface ColorPickerSession {
  target: string;
  anchor: HTMLElement;
  label: string;
  hex: string;
  alpha?: boolean;
  alphaValue?: number;
  onChange: (hex: string, alpha: number) => void;
  onCommit: (hex: string, alpha: number) => void;
  onClose?: () => void;
}

let hostEl: HTMLDivElement | null = null;
let disposeRender: (() => void) | null = null;
let activeSession: ColorPickerSession | null = null;
let listenersBound = false;

const [sigLabel, setSigLabel] = createSignal('');
const [sigHex, setSigHex] = createSignal('#ffffff');
const [sigAlpha, setSigAlpha] = createSignal(false);
const [sigAlphaValue, setSigAlphaValue] = createSignal(1);

function positionPopover(): void {
  if (!hostEl || !activeSession) return;
  const anchorRect = activeSession.anchor.getBoundingClientRect();
  const navRect = activeSession.anchor.closest('nav')?.getBoundingClientRect();
  const popWidth = hostEl.offsetWidth || (activeSession.alpha ? 344 : 292);
  const popHeight = hostEl.offsetHeight || 240;
  const margin = 12;
  const gap = 10;

  const topEdge = navRect ? Math.min(anchorRect.top, navRect.top) : anchorRect.top;
  let top = topEdge - popHeight - gap;
  if (top < margin) {
    top = Math.min(window.innerHeight - popHeight - margin, (navRect?.bottom ?? anchorRect.bottom) + gap);
  }
  const desiredLeft = anchorRect.left + anchorRect.width / 2 - popWidth / 2;
  const left = clamp(desiredLeft, margin, Math.max(margin, window.innerWidth - popWidth - margin));
  hostEl.style.left = `${Math.round(left)}px`;
  hostEl.style.top = `${Math.round(top)}px`;
}

function onOutsidePointerDown(event: PointerEvent): void {
  if (!hostEl || !activeSession) return;
  const target = event.target as Node | null;
  if (!target) return;
  if (hostEl.contains(target) || activeSession.anchor.contains(target)) return;
  if (target instanceof Element && target.closest('.color-pick, .pe-swatch, .lg-swatch, [data-popover-trigger]')) return;
  closeColorPicker();
}

function onWindowKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !activeSession) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  const anchor = activeSession.anchor;
  closeColorPicker();
  anchor.focus();
}

function bindListeners(): void {
  if (listenersBound) return;
  listenersBound = true;
  document.addEventListener('pointerdown', onOutsidePointerDown, true);
  window.addEventListener('keydown', onWindowKeyDown, true);
  window.addEventListener('resize', positionPopover);
}

function unbindListeners(): void {
  if (!listenersBound) return;
  listenersBound = false;
  document.removeEventListener('pointerdown', onOutsidePointerDown, true);
  window.removeEventListener('keydown', onWindowKeyDown, true);
  window.removeEventListener('resize', positionPopover);
}

export function getActivePickerTarget(): string | null {
  return activeSession?.target ?? null;
}

export function openColorPicker(session: ColorPickerSession): void {
  if (activeSession && activeSession.target !== session.target) {
    activeSession.anchor.setAttribute('aria-expanded', 'false');
    activeSession.onClose?.();
  }
  activeSession = { ...session };
  setSigLabel(session.label);
  setSigHex(session.hex);
  setSigAlpha(Boolean(session.alpha));
  setSigAlphaValue(session.alphaValue ?? 1);

  if (!hostEl) {
    hostEl = document.createElement('div');
    hostEl.className = 'color-popover fixed z-[120] p-[11px] rounded-[14px] border border-line bg-raised text-ink shadow-[0_18px_46px_rgb(0_0_0/0.34),0_2px_10px_rgb(0_0_0/0.14)] select-none';
    hostEl.setAttribute('role', 'dialog');
    document.body.append(hostEl);
    disposeRender = render(
      () => (
        <ColorPickerBody
          label={sigLabel()}
          hex={sigHex()}
          alpha={sigAlpha()}
          alphaValue={sigAlphaValue()}
          onChange={(h, a) => activeSession?.onChange(h, a)}
          onCommit={(h, a) => activeSession?.onCommit(h, a)}
        />
      ),
      hostEl,
    );
  }
  hostEl.style.width = session.alpha ? '344px' : '292px';
  hostEl.setAttribute('aria-label', `${session.label} colour picker`);
  session.anchor.setAttribute('aria-expanded', 'true');
  bindListeners();
  positionPopover();
  requestAnimationFrame(positionPopover);
}

export function syncColorPicker(hex: string, label?: string, alphaValue?: number): void {
  if (!activeSession || !hostEl) return;
  activeSession.hex = hex;
  setSigHex(hex);
  if (label !== undefined) {
    activeSession.label = label;
    setSigLabel(label);
  }
  if (alphaValue !== undefined) {
    activeSession.alphaValue = alphaValue;
    setSigAlphaValue(alphaValue);
  }
  positionPopover();
}

export function closeColorPicker(): void {
  if (!activeSession) return;
  const closing = activeSession;
  activeSession = null;
  closing.anchor.setAttribute('aria-expanded', 'false');
  unbindListeners();
  disposeRender?.();
  disposeRender = null;
  hostEl?.remove();
  hostEl = null;
  closing.onClose?.();
}
