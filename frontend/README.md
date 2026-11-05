# Frontend (React + TypeScript, Vite)

VS Code-like 3-column workspace: **Documents** · **Golden records** · **Copilot** (sign-in → GitHub-Actions-style dashboard ⇄ chat), with completion pop-up, human review modal and record viewer.

```powershell
npm.cmd install
npm.cmd start          # dev server; proxies /api and /hubs to the backend (BACKEND_URL or Aspire service discovery)
npm.cmd run build      # type-check + production build (served by nginx in Production-style mode)
```

| Path | Purpose |
|---|---|
| `src/App.tsx` | Title bar, resizable 3-column layout, status bar, live run subscription (SignalR) |
| `src/components/RunBar.tsx`, `runs.ts` | Header run bar: pick, create, rename, archive and restore runs; the viewed execution |
| `src/components/DocumentsPanel.tsx` | The selected run's documents: upload (any format), state per document, selection, *Execute run* (all, new or selected) |
| `src/components/GoldenPanel.tsx` | The account's golden-record library: the set the run uses, ★ default for new runs, validate & upload CSV |
| `src/components/CopilotPanel.tsx` | Device Flow / PAT sign-in, Dashboard ⇄ Chat switch |
| `src/components/Dashboard.tsx`, `StepDetails.tsx` | Executions selector, stage graph, document × stage job matrix, plain-language step details (raw log on demand), records |
| `src/components/Chat.tsx` | Streaming Copilot chat with tool chips and correction proposals |
| `src/components/ReviewModal.tsx`, `RecordModal.tsx`, `CompletionModal.tsx` | Human review (*Resolve*: plain-language problems + Copilot review assistant; *Details*: field-by-field corrections), record inspection, downloads |
| `src/components/SettingsModal.tsx` | Run settings (gear next to *Execute run*): pipeline mode (Hybrid / Copilot only), pipeline diagram with a model picker per LLM step, Copilot double-check, rules profile, chat / review assistant models; each with an explanation tooltip |
| `src/reviewText.ts` | Plain-language texts for review reasons, rules, triggers and field values |
| `src/components/TelemetryModal.tsx` | Telemetry page (header **graph** button): KPIs, quality, decisions, stage timing, daily chart, AI usage by model/purpose, per-document table (`/api/telemetry/*`) |
| `src/components/DocumentPreview.tsx`, `PdfViewer.tsx` | In-column document preview (eye button; X or Esc closes). PDFs are rendered with pdf.js (lazy-loaded chunk, works without a browser PDF plugin); images inline; Markdown, CSV/TSV (table), JSON, XML and text rendered client-side; HTML in a sandboxed frame with scripts blocked. Other formats (Office, e-mail, TIFF, ZIP) show the text the AI worker extracts (`/api/documents/{id}/text`, OCR included), also available as an "Extracted text" switch |
