import react from '@vitejs/plugin-react'
import { createRequire } from 'node:module'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { defineConfig, type Plugin } from 'vite'

// The data PDF.js reads on demand while it draws a file (character maps for CJK fonts, the 14 standard fonts, image decoders and
// colour profiles). It is served from this origin under /pdfjs/ (the page's content security policy allows nothing else) and is
// requested only when a PDF needs it; none of it is part of the first load.
const PDFJS_DATA = ['cmaps', 'standard_fonts', 'wasm', 'iccs']
const DATA_TYPES: Record<string, string> = { '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream', '.ttf': 'font/ttf', '.wasm': 'application/wasm', '.js': 'text/javascript', '.icc': 'application/octet-stream' }

function pdfjsData(): Plugin {
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'))
  const list = (folder: string, prefix = ''): string[] =>
    readdirSync(join(root, folder, prefix)).flatMap((entry) => {
      const relative = prefix ? `${prefix}/${entry}` : entry
      return statSync(join(root, folder, relative)).isDirectory() ? list(folder, relative) : [`${folder}/${relative}`]
    })
  return {
    name: 'penfii-pdfjs-data',
    configureServer(server) {
      server.middlewares.use('/pdfjs/', (request, response, next) => {
        const name = decodeURIComponent((request.url ?? '').split('?')[0] ?? '').replace(/^\/+/, '')
        if (name.includes('..') || !PDFJS_DATA.includes(name.split('/')[0] ?? '')) return next()
        try {
          response.setHeader('Content-Type', DATA_TYPES[extname(name)] ?? 'application/octet-stream')
          response.end(readFileSync(join(root, name)))
        } catch {
          next()
        }
      })
    },
    generateBundle() {
      for (const folder of PDFJS_DATA) {
        for (const file of list(folder)) this.emitFile({ type: 'asset', fileName: `pdfjs/${file}`, source: readFileSync(join(root, file)) })
      }
    },
  }
}

// PENFII_DEV_API points the proxy at another core-api, for example one per git worktree.
const API = process.env.PENFII_DEV_API ?? 'http://127.0.0.1:8080'

export default defineConfig({
  plugins: [
    react({
      exclude: /node_modules\/(?!@penfii\/)/,
    }),
    pdfjsData(),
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
