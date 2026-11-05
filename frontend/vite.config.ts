import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Aspire injects the backend URL (WithReference(backend)); fallback for standalone `npm start`.
const backend =
  process.env.services__backend__http__0 ?? process.env.BACKEND_URL ?? 'http://localhost:5207'

export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.PORT) || 5173,
    strictPort: !!process.env.PORT,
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
