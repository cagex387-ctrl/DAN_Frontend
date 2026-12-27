import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  server: {
    allowedHosts: true,
    // The backend is proxied rather than called on its own port, so the whole app is ONE origin.
    // That matters most for the auction: the table QR encodes `window.location.origin`, and a
    // guest's phone coming in over a tunnel has no route to localhost:3001. Same origin also means
    // no CORS to configure and no second public URL to keep in step. Set VITE_API_URL to an
    // absolute URL only if you deliberately want to talk to a backend somewhere else.
    proxy: Object.fromEntries(['/api', '/health', '/t'].map((p) => [p, {
      target: 'http://127.0.0.1:3001',
      changeOrigin: false,
      // The auction's live stream is server-sent events; it must not be buffered into silence.
      configure: (proxy) => proxy.on('proxyRes', (res) => { res.headers['x-accel-buffering'] = 'no'; }),
    }])),
  },
  build: {
    sourcemap: false,
    chunkSizeWarningLimit: 600, // the barcode decoder (WASM) is large but lazy-loaded
  },
  plugins: [
    react(),
    VitePWA({
      registerType: 'prompt',   // a new version waits for the person to tap Reload (see UpdateBar): never swaps the app mid-scan
      includeAssets: ['favicon.png', 'apple-touch-icon.png', 'brand-logo.png'],
      workbox: {
        // App shell is cached for fast repeat loads; API calls are never cached or intercepted.
        navigateFallback: '/index.html',
        // /bid/ is the auction's guest page. It is denylisted so a guest's phone always fetches it
        // from the network: the shell is cached with registerType 'prompt', and a passer-by who
        // never taps Reload would otherwise be pinned for months to whatever version they first
        // saw - on the one page in the app that has to be right about a live price.
        navigateFallbackDenylist: [/^\/api\//, /^\/health/, /^\/t\//, /^\/bid\//],
        cleanupOutdatedCaches: true,
        // The barcode decoder (WASM) is large: cache it on first use instead of precaching it on every update.
        runtimeCaching: [{ urlPattern: /\.wasm$/, handler: 'CacheFirst', options: { cacheName: 'wasm', expiration: { maxEntries: 2 } } }],
      },
      manifest: {
        name: 'Day & Night Events — Gate Scanner',
        short_name: 'Day & Night',
        description: 'Event ticket scanning portal',
        theme_color: '#060d14',
        background_color: '#060d14',
        display: 'standalone',
        start_url: '/login',
        id: '/login',
        scope: '/',
        icons: [
          { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/pwa-maskable-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
    }),
  ],
});
