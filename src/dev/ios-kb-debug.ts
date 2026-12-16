// Dev-only mobile/iOS soft-keyboard telemetry beacon (`POST /__ios-kb-log`).
// Guarded by `import.meta.env.DEV` at both definition and call sites so Vite
// completely dead-code-eliminates this module from production builds (`dist/`).

export function debugIosKb(tag: string, data: Record<string, unknown>): void {
  if (!import.meta.env.DEV) return;
  try {
    const payload = JSON.stringify({ tag, ...data });
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      navigator.sendBeacon('/__ios-kb-log', payload);
    } else {
      void fetch('/__ios-kb-log', { method: 'POST', body: payload, keepalive: true }).catch(() => {});
    }
  } catch { /* ignore */ }
}
