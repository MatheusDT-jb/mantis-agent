# Frontend (React + TypeScript, Vite)

VS Code-like 3-column workspace: **Documents** · **Golden records** · **Copilot** (sign-in → GitHub-Actions-style dashboard ⇄ chat), with completion pop-up, review drawer and record viewer.

```powershell
npm.cmd install
npm.cmd start          # dev server; proxies /api and /hubs to the backend (BACKEND_URL or Aspire service discovery)
npm.cmd run build      # type-check + production build (served by nginx in Production-style mode)
```

| Path | Purpose |
|---|---|
| `src/App.tsx` | Title bar, resizable 3-column layout, status bar, live run subscription (SignalR) |
| `src/components/DocumentsPanel.tsx` | Upload (any format), selection, run button |
| `src/components/GoldenPanel.tsx` | Golden-record sets: browse, validate & upload CSV, activate |
| `src/components/CopilotPanel.tsx` | Device Flow / PAT sign-in, Dashboard ⇄ Chat switch |
| `src/components/Dashboard.tsx` | Stage graph, document × stage job matrix, step logs, records |
| `src/components/Chat.tsx` | Streaming Copilot chat with tool chips and correction proposals |
| `src/components/ReviewDrawer.tsx`, `RecordModal.tsx`, `CompletionModal.tsx` | Human review, record inspection, downloads |
| `src/components/TelemetryModal.tsx` | Telemetry page (header **graph** button): KPIs, quality, decisions, stage timing, daily chart, AI usage by model/purpose, per-document table (`/api/telemetry/*`) |
