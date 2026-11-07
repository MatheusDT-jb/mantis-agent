import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Aspire injects the backend URL (WithReference(backend)); fallback for standalone `npm start`.
const backend =
  process.env.services__backend__http__0 ?? process.env.BACKEND_URL ?? 'http://localhost:5207'

// Content-Security-Policy of the web app (nginx.conf.template sends the same in Production-style): images only from
// this origin (and GitHub avatars), so text written by a model or found in a document can't send data elsewhere.
// The dev server also needs inline scripts (React fast refresh).
const csp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://avatars.githubusercontent.com",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "frame-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ')

export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.PORT) || 5173,
    strictPort: !!process.env.PORT,
    headers: { 'Content-Security-Policy': csp },
    proxy: {
      '/api': { target: backend, changeOrigin: true },
      '/hubs': { target: backend, changeOrigin: true, ws: true },
      '/scalar': { target: backend, changeOrigin: true },
      '/openapi': { target: backend, changeOrigin: true },
      // MCP (planning/11): the UI origin serves it too; clients usually use the fixed port printed by the start script.
      '/mcp': { target: backend, changeOrigin: true },
      '/oauth': { target: backend, changeOrigin: true },
      '/.well-known': { target: backend, changeOrigin: true },
    },
  },
})
