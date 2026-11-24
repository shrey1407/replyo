import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The dashboard and its API share one origin (D-072): the dev server passes /api and the
// WebSocket on to the api, so the sign-in cookie never crosses sites. In Docker, nginx does
// the same (nginx.conf); in production, the CDN (Phase 7).
const port = Number(process.env.DASHBOARD_PORT ?? 5173);
const api = process.env.API_PROXY_TARGET ?? 'http://127.0.0.1:3000';

export default defineConfig({
  plugins: [react()],
  // Local only: never expose the dev server to the network.
  server: {
    host: '127.0.0.1',
    port,
    strictPort: true,
    proxy: {
      '/api': { target: api },
      '/socket.io': { target: api, ws: true },
    },
  },
  preview: { host: '127.0.0.1', port, strictPort: true },
});
