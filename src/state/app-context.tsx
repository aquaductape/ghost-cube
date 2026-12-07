// Solid 2.0 AppContext carrying the engine and fine-grained stores.
// Uses Solid 2.0's default-less createContext() so useContext(AppContext) is
// strongly typed without boilerplate wrapper hooks.

import { createContext } from 'solid-js';
import type { CubeStore } from './cube-store';
import type { GhostEngine } from './engine';
import type { SchemeStore } from './scheme-store';
import type { ThemeStore } from './theme-store';

export interface AppState {
  readonly engine: GhostEngine;
  readonly scheme: SchemeStore;
  readonly cube: CubeStore;
  readonly theme: ThemeStore;
}

export const AppContext = createContext<AppState>();
