import { defineConfig } from 'vite';

export default defineConfig({
  base: './',   // relative URLs, so the built site works from any folder
  server: { port: 5173, strictPort: true },
});
