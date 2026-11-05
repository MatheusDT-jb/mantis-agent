# End-to-end test (Playwright)

Drives the whole application in Microsoft Edge and writes a self-contained HTML report with a screenshot per step:
[report/e2e-report.html](./report/e2e-report.html).

```powershell
cd e2e
npm install                                   # playwright (uses the installed Edge; no browser download)
..\ai-worker\.venv\Scripts\python make_fixtures.py   # one sample per supported format + invalid inputs

# 1. Application test: start a fresh "No data" environment, then sign in to Copilot in the Edge window that opens
..\scripts\start.ps1 -Mode Dev -Data Clean -Models Local -Yes -SkipUpdates   # (another terminal)
$env:BASE_URL = (.\find-frontend.ps1); node app.mjs

# 2. Environment up/down (run after each switch with the start script)
$env:START_LOG = "<log of start.ps1>"; node env.mjs initial | initial-restart | copilot-models | local-models | clean-again | prod | back-to-dev

# 3. New features: welcome tour, English/Portuguese, review status, job rows (any Development profile with
#    local models; no Copilot sign-in needed — the tour replays a recorded demo run)
$env:BASE_URL = (.\find-frontend.ps1); node features.mjs

# 4. Report
node report.mjs

# 5. MCP: the whole workflow from an MCP client (any Development profile; token from the key icon, preset mcp-workflow)
npm run mcp -- --token cae_pat_... --expect   # writes ./mcp-output, checks the manifest and the decisions
```

The app opens the welcome tour on a first visit and follows the browser language, so `app.mjs`, `env.mjs` and the
re-check scripts start in English with the tour dismissed (`englishNoTour` in `lib.mjs`). `features.mjs` instead uses a
fresh **pt-BR** browser to test exactly that first-visit behaviour.

| File | Purpose |
|---|---|
| `app.mjs` | Sign-in wait, shell/API, empty states, golden records, uploads (every format, duplicate, unsupported), preview + PDF reader, run settings, full Copilot run (dashboard, step details, record viewer via "Open result", downloads), human review (assistant, correction, rejection), chat, telemetry, cancel, pipeline variants, sign out |
| `env.mjs` | Start-script switches: Initial data, persistence across restarts, No data wipe, Copilot-only models (needs `COPILOT_GITHUB_TOKEN` for the PAT sign-in), back to local models, Production-style (Docker), back to Development |
| `features.mjs` | First visit on a pt-BR browser (Portuguese UI + welcome card, skip is remembered); EN/PT switch kept across reloads, tour texts translated; welcome tour: demo run of 3 fictional notices (auto-approved, approved with notes, human review) with no model usage in telemetry, all 15 steps with their spotlight target, "Do it for me" correction of the Gama payment date (task resolved, record approved by a human), previous golden records restored at the end; review status: "Human review · approved / rejected" in the Result column with the Route cell following it (also in Portuguese), no status in the Documents panel, row click → Route details, phase cell → that phase, "Open result" → full result |
| `recheck.mjs`, `recheck-cancel.mjs` | Re-runs of steps whose first attempt failed because of test-script defects, and of the cancel bug after its fix |
| `lib.mjs`, `report.mjs` | Harness (steps, screenshots, results JSON, `englishNoTour`) and the HTML report builder; `results/findings.json` feeds the report's Findings box |
| `find-frontend.ps1`, `wait-env.ps1` | Locate the frontend (Aspire assigns ports) and wait for an environment profile to be ready |
| `mcp-client.mjs` | MCP harness (official TypeScript MCP SDK, planning/11 M6): sends the 8 samples (base64) + the golden CSV with `execute-workflow`, answers the delegated tasks deterministically (confirms a flagged value only if `search-document` finds it verbatim; keyword vote for classify tasks; skips extract tasks), fetches a page image of the scan, writes the outputs to `mcp-output/`, checks them against `run_manifest.json` and, with `--expect`, compares the decisions with the reference |

`features.mjs` leaves two demo runs (`demo-…`) and the "Demo golden records (welcome tour)" set in the environment; they
are separate from the user's runs and golden records and are not counted in AI usage.
