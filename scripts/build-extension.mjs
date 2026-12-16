#!/usr/bin/env node
// Builds the Ghost Cube Live Tab Bridge Chrome MV3 extension from `src/extension/`
// (copying static manifest/HTML/icons and compiling all 6 IIFE bundles) into the
// gitignored `extension/` directory, and syncs `cast-bundle.js` to Android Bridge.

import { copyFileSync, cpSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import solid from '@solidjs/vite-plugin';
import { build } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcExtDir = resolve(root, 'src/extension');
const outDir = resolve(root, 'extension');

mkdirSync(outDir, { recursive: true });

// Copy static MV3 assets (manifest, HTML shells, icons) into `extension/`.
for (const staticFile of ['manifest.json', 'popup.html', 'offscreen.html']) {
  copyFileSync(resolve(srcExtDir, staticFile), resolve(outDir, staticFile));
}
cpSync(resolve(srcExtDir, 'icons'), resolve(outDir, 'icons'), { recursive: true, force: true });
console.log('copied static extension assets (manifest.json, popup.html, offscreen.html, icons/)');

const targets = [
  {
    entry: 'src/cast/extension-entry.ts',
    fileName: 'cast-bundle.js',
    name: 'GhostCast',
    useSolid: false,
  },
  {
    entry: 'src/extension/background.ts',
    fileName: 'background.js',
    name: 'GhostExtensionBackground',
    useSolid: false,
  },
  {
    entry: 'src/extension/bridge-content.ts',
    fileName: 'bridge-content.js',
    name: 'GhostExtensionBridgeContent',
    useSolid: false,
  },
  {
    entry: 'src/extension/target-dom-agent.ts',
    fileName: 'target-dom-agent.js',
    name: 'GhostExtensionDomAgent',
    useSolid: false,
  },
  {
    entry: 'src/extension/offscreen.ts',
    fileName: 'offscreen.js',
    name: 'GhostExtensionOffscreen',
    useSolid: false,
  },
  {
    entry: 'src/extension/popup.tsx',
    fileName: 'popup.js',
    name: 'GhostExtensionPopup',
    useSolid: true,
  },
];

for (const target of targets) {
  await build({
    root,
    configFile: false,
    logLevel: 'warn',
    plugins: target.useSolid ? [solid()] : [],
    define: {
      'process.env.NODE_ENV': '"production"',
    },
    build: {
      outDir,
      emptyOutDir: false,
      minify: true,
      sourcemap: false,
      lib: {
        entry: resolve(root, target.entry),
        name: target.name,
        formats: ['iife'],
        fileName: () => target.fileName,
      },
    },
  });
  console.log(`built extension/${target.fileName}`);
}

// Keep the Android Bridge companion app synced with the exact same Cast WebRTC/QR bundle.
const androidAssetsDir = resolve(root, 'android-bridge/app/src/main/assets');
mkdirSync(androidAssetsDir, { recursive: true });
copyFileSync(
  resolve(outDir, 'cast-bundle.js'),
  resolve(androidAssetsDir, 'cast-bundle.js'),
);
console.log('synced android-bridge/app/src/main/assets/cast-bundle.js');
