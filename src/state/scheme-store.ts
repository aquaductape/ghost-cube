// Light/dark colour scheme state and pointer/keyboard focus modality tracking.

import { createSignal, onSettled } from 'solid-js';

export type Scheme = 'light' | 'dark';

const SCHEME_KEY = 'ghost-cube-scheme';
const HELD_KEYS = ['Shift', 'Meta', 'Control', 'Alt', 'CapsLock'];

function resolveInitialScheme(media: MediaQueryList): Scheme {
  const { scheme } = document.documentElement.dataset;
  if (scheme === 'light' || scheme === 'dark') return scheme;
  return media.matches ? 'dark' : 'light';
}

export interface SchemeStore {
  readonly scheme: () => Scheme;
  toggleScheme(): void;
}

export function createSchemeStore(): SchemeStore {
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
  const [scheme, setScheme] = createSignal<Scheme>(resolveInitialScheme(systemDark));

  const syncDocument = (next: Scheme, explicit = false): void => {
    if (explicit) document.documentElement.dataset.scheme = next;
    document.documentElement.dataset.resolvedScheme = next;
  };

  onSettled(() => {
    syncDocument(resolveInitialScheme(systemDark));

    const onSystemChange = (): void => {
      const next = resolveInitialScheme(systemDark);
      syncDocument(next);
      setScheme(next);
    };

    const usedBy = (modality: 'keyboard' | 'mouse' | 'touch'): void => {
      document.documentElement.dataset.modality = modality;
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (HELD_KEYS.includes(event.key) || event.metaKey || event.ctrlKey || event.altKey) return;
      usedBy('keyboard');
    };
    const onPointerDown = (event: PointerEvent): void => {
      usedBy(event.pointerType === 'touch' ? 'touch' : 'mouse');
    };
    const onWheel = (): void => usedBy('mouse');

    systemDark.addEventListener('change', onSystemChange);
    document.addEventListener('keydown', onKeyDown, { capture: true });
    document.addEventListener('pointerdown', onPointerDown, { capture: true });
    document.addEventListener('wheel', onWheel, { capture: true, passive: true });

    return () => {
      systemDark.removeEventListener('change', onSystemChange);
      document.removeEventListener('keydown', onKeyDown, { capture: true });
      document.removeEventListener('pointerdown', onPointerDown, { capture: true });
      document.removeEventListener('wheel', onWheel, { capture: true });
    };
  });

  const toggleScheme = (): void => {
    const next: Scheme = resolveInitialScheme(systemDark) === 'dark' ? 'light' : 'dark';
    syncDocument(next, true);
    setScheme(next);
    try { localStorage.setItem(SCHEME_KEY, next); } catch { /* not remembered */ }
  };

  return { scheme, toggleScheme };
}
