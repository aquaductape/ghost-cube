import { defineConfig } from 'vite';
import solid from '@solidjs/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import { remoteBrowserVitePlugin } from './scripts/remote-browser-server.mjs';

export default defineConfig({
  base: './',   // relative URLs, so the built site works from any folder
  plugins: [solid(), tailwindcss(), remoteBrowserVitePlugin()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            // Keep the startup bundle together when async WASM adds a split point.
            { name: 'index', tags: ['$initial'] },
          ],
        },
      },
    },
  },
  server: { port: 5173, strictPort: true },
});
