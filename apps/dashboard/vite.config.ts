import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The dashboard and its API share one origin (D-072): the dev server passes /api and the
// WebSocket on to the api, so the sign-in cookie never crosses sites. In Docker, nginx does
// the same (nginx.conf); in production, the CDN (Phase 7).
const port = Number(process.env.DASHBOARD_PORT ?? 5173);
const api = process.env.API_PROXY_TARGET ?? 'http://127.0.0.1:3000';

export default defineConfig({
  plugins: [react()],
  // The test chat is the developer kit itself (Phase 4 on Phase 3), bundled from its source
  // like the bubble's pages (apps/web-chat), so no separate build step is needed. One React.
  resolve: {
    alias: {
      '@replyo/react': fileURLToPath(new URL('../../packages/react/src/index.ts', import.meta.url)),
      '@replyo/client': fileURLToPath(
        new URL('../../packages/client/src/index.ts', import.meta.url),
      ),
    },
    dedupe: ['react', 'react-dom'],
  },
  // Local only: never expose the dev server to the network.
  server: {
    host: '127.0.0.1',
    port,
    strictPort: true,
    proxy: {
      '/api': { target: api },
      // The chat API, for the builder's test chat (the kit, on this origin).
      '/v1': { target: api },
      '/socket.io': { target: api, ws: true },
    },
  },
  preview: { host: '127.0.0.1', port, strictPort: true },
});
