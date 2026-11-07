# Frontend (React + TypeScript, Vite)

VS Code-like 3-column workspace: **Documents** · **Golden records** · **Copilot** (link GitHub → GitHub-Actions-style dashboard ⇄ chat), with the run bar, completion pop-up, human review modal and record viewer. Every screen needs a Mantis account: signed out, the sign-in page is shown.

```powershell
npm.cmd install
npm.cmd start          # dev server; proxies /api, /hubs, /mcp, /oauth and /.well-known to the backend (BACKEND_URL or Aspire service discovery)
npm.cmd run build      # type-check + production build (served by nginx in Production-style mode)
```

The dev server (`vite.config.ts`) and nginx (`nginx.conf.template`) send the same Content-Security-Policy: scripts, images
and connections only from the app's own origin (plus GitHub avatars), no framing.

| Path | Purpose |
|---|---|
| `src/App.tsx`, `src/Root.tsx` | Title bar, resizable 3-column layout, status bar, live run subscription (SignalR); the sign-in page while signed out; re-render on language change |
| `src/account/AuthScreen.tsx` | Sign in · create an account (then confirm the email: `/?confirm=1&…`) · forgot password · reset (`/?reset=1&…`) |
| `src/account/AccountMenu.tsx`, `AccountModal.tsx` | Avatar menu and the *Your account* window: profile, password, GitHub and Copilot, connected devices (with the *VS Code (MCP)* install card and the code sign-in for clients without a browser), delete the account |
| `src/account/DeviceApproval.tsx`, `AuthorizeConsent.tsx` | `/device`: approve the code of the `mantis` CLI or an MCP client · `/authorize`: consent for an MCP client signing in with PKCE (VS Code) |
| `src/account/accountApi.ts`, `strings.ts` | Account API calls and error codes; EN/PT texts of the account screens |
| `src/mcpConfig.ts` | The VS Code install links, `mcp.json` and `code --add-mcp` command (URL only, OAuth) |
| `src/components/RunBar.tsx`, `runs.ts` | Header run bar: pick, create, rename, archive and restore runs; the viewed execution |
| `src/components/DocumentsPanel.tsx` | The selected run's documents: upload (any format), state per document, selection, *Execute run* (all, new or selected) |
| `src/components/GoldenPanel.tsx` | The account's golden-record library: the set the run uses, ★ default for new runs, validate & upload CSV |
| `src/components/CopilotPanel.tsx` | *Link GitHub* card (Copilot comes from the GitHub account linked to the Mantis account) or the Copilot status, Dashboard ⇄ Chat switch |
| `src/components/Dashboard.tsx`, `StepDetails.tsx` | Executions selector, stage graph, document × stage job matrix, plain-language step details (raw log on demand), records |
| `src/components/Chat.tsx` | Streaming Copilot chat with tool chips and correction proposals (model text is Markdown; images are never loaded) |
| `src/components/ReviewModal.tsx`, `RecordModal.tsx`, `CompletionModal.tsx` | Human review (*Resolve*: plain-language problems + Copilot review assistant; *Details*: field-by-field corrections), record inspection, downloads |
| `src/components/SettingsModal.tsx` | Run settings (gear next to *Execute run*): pipeline mode (Hybrid / Copilot only), pipeline diagram with a model picker per LLM step, Copilot double-check, rules profile, chat / review assistant models; each with an explanation tooltip |
| `src/reviewText.ts` | Plain-language texts for review reasons, rules, triggers and field values |
| `src/components/TelemetryModal.tsx` | Telemetry page (header **graph** button): KPIs, quality, decisions, stage timing, daily chart, AI usage by model/purpose, per-document table (`/api/telemetry/*`); documents executed locally by an MCP client are marked, with a note that the client never sends their cost |
| `src/components/Tour.tsx` | Welcome tour: replays a recorded run of three fictional notices (`POST /api/demo/run`) |
| `src/components/DocumentPreview.tsx`, `PdfViewer.tsx` | In-column document preview (eye button; X or Esc closes). PDFs are rendered with pdf.js (lazy-loaded chunk, works without a browser PDF plugin); images inline; Markdown (without its images), CSV/TSV (table), JSON, XML and text rendered client-side; HTML in a sandboxed frame with scripts blocked. Other formats (Office, e-mail, TIFF, ZIP) show the text the AI worker extracts (`/api/documents/{id}/text`, OCR included), also available as an "Extracted text" switch |
