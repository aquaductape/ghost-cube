import type { Plugin } from 'vite';

export interface RemoteBrowserVitePluginOptions {
  readonly enableRemoteBrowser?: boolean;
}

export function remoteBrowserVitePlugin(options?: RemoteBrowserVitePluginOptions): Plugin;
