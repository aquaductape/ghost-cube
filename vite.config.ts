import { defineConfig } from 'vite';

export default defineConfig({
  base: './',   // relative URLs, so the built site works from any folder
  server: { port: 5173, strictPort: true },
  resolve: {
    alias: {
      react: 'preact/compat',
      'react-dom/test-utils': 'preact/test-utils',
      'react-dom': 'preact/compat',
      'react/jsx-runtime': 'preact/jsx-runtime',
    },
  },
});
