import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// PENFII_DEV_API points the proxy at another core-api, for example one per git worktree.
const API = process.env.PENFII_DEV_API ?? 'http://127.0.0.1:8080'

export default defineConfig({
  plugins: [
    react({
      exclude: /node_modules\/(?!@penfii\/)/,
    }),
  ],
  resolve: {
    dedupe: ['react', 'react-dom'],
  },
  build: {
    // One stylesheet, in the page: the sheets of the lazy chunks (about 12 kB gzip) come with the first load. With a sheet of their own, an
    // import waits for it before it runs, after Vite has already added a modulepreload link for each of its scripts; a sheet that is late
    // under load leaves those links unused, and WebKit then warns "preloaded using link preload but not used within a few seconds" about any
    // of them (which the end-to-end run counts as a problem). Left to the module loader instead, the scripts would be read level by level
    // (measured: a Doc's first open 0.5 s slower at 100 ms latency). In one sheet nothing waits and every script link is used at once.
    cssCodeSplit: false,
  },
  optimizeDeps: {
    exclude: ['@penfii/client', '@penfii/api-client', '@penfii/contracts'],
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/healthz': { target: API, changeOrigin: true },
      '/readyz': { target: API, changeOrigin: true },
      '/v1': {
        target: API,
        changeOrigin: true,
        ws: true,
        // The browser's Origin is the dev server's (:5173), which the API refuses for a WebSocket unless it
        // is listed in PENFII_ALLOWED_ORIGINS (the Compose stack lists only its own public URL). Behind the
        // proxy the socket is the API's own, so it is sent with the API's origin.
        configure: (proxy) => {
          proxy.on('proxyReqWs', (request) => request.setHeader('origin', API))
        },
      },
      // MCP OAuth Authorization Server, discovery documents and the MCP endpoint (one origin).
      '/oauth': { target: API, changeOrigin: true, xfwd: true },
      '/mcp': { target: API, changeOrigin: true, xfwd: true },
      '/.well-known': { target: API, changeOrigin: true, xfwd: true },
    },
  },
})
