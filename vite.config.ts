import { defineConfig } from 'vite';
import solid from '@solidjs/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import { rapierWasm } from './build/rapier-wasm.ts';

export default defineConfig({
  base: './',   // relative URLs, so the built site works from any folder
  plugins: [solid(), tailwindcss(), rapierWasm()],
  // Let Vite handle Rapier's native WASM import when serving dependencies.
  optimizeDeps: { exclude: ['@dimforge/rapier3d'] },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            // Keep the startup bundle together when async WASM adds a split point.
            { name: 'index', tags: ['$initial'] },
            { name: 'rapier3d', test: /[/]@dimforge[/]rapier3d[/]/ },
          ],
        },
      },
    },
  },
  server: { port: 5173, strictPort: true },
});
