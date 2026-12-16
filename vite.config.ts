import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { defineConfig } from 'vite';
import type { Plugin } from 'vite';
import solid from '@solidjs/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import { remoteBrowserVitePlugin } from './scripts/remote-browser-server.mjs';

function iosKbDebugPlugin(): Plugin {
  return {
    name: 'ios-kb-debug-log',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__ios-kb-log', (req, res) => {
        if (req.method === 'OPTIONS') {
          res.statusCode = 204;
          res.end();
          return;
        }
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          const line = `[${new Date().toISOString().slice(11, 23)}] ${body.trim()}`;
          console.log('[ios-kb]', line);
          const logFile = process.env.GHOST_IOS_KB_LOG;
          if (logFile) {
            try {
              mkdirSync(dirname(logFile), { recursive: true });
              appendFileSync(logFile, `${line}\n`);
            } catch { /* ignore */ }
          }
          res.statusCode = 204;
          res.end();
        });
      });
    },
  };
}

const enableRemoteBrowser = process.env.GHOST_REMOTE_BROWSER === '1';

export default defineConfig({
  base: './',   // relative URLs, so the built site works from any folder
  plugins: [
    solid(),
    tailwindcss(),
    remoteBrowserVitePlugin({ enableRemoteBrowser }),
    iosKbDebugPlugin(),
  ],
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
