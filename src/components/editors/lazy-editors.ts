// Shared lazy editor wrappers so PopoverHost can call `.preload()` on all three
// chunks when the user enters the Colors menu — avoiding <Loading> fallback flash.

import { lazy } from 'solid-js';

export const LazyColorPickerBody = lazy(() => import('./ColorPicker'));
export const LazyFaceAlignPopover = lazy(() => import('./FaceAlignPopover'));
export const LazyInsetGradientForm = lazy(() => import('./InsetGradientForm'));
export const LazyCastPopover = lazy(() => import('./CastPopover'));
