#!/usr/bin/env node
import { copyFileSync, mkdirSync } from 'node:fs';
import { build } from 'vite';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

await build({
  root,
  configFile: false,
  logLevel: 'info',
  build: {
    outDir: resolve(root, 'extension'),
    emptyOutDir: false,
    minify: true,
    sourcemap: false,
    lib: {
      entry: resolve(root, 'src/cast/extension-entry.ts'),
      name: 'GhostCast',
      formats: ['iife'],
      fileName: () => 'cast-bundle.js',
    },
  },
});

// Keep the Android Bridge companion app synced with the exact same Cast WebRTC/QR bundle.
const androidAssetsDir = resolve(root, 'android-bridge/app/src/main/assets');
mkdirSync(androidAssetsDir, { recursive: true });
copyFileSync(
  resolve(root, 'extension/cast-bundle.js'),
  resolve(androidAssetsDir, 'cast-bundle.js'),
);

