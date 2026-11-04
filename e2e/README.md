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

# 3. Report
node report.mjs
```

| File | Purpose |
|---|---|
| `app.mjs` | Sign-in wait, shell/API, empty states, golden records, uploads (every format, duplicate, unsupported), preview + PDF reader, run settings, full Copilot run (dashboard, step details, record viewer, downloads), human review (assistant, correction, rejection), chat, telemetry, cancel, pipeline variants, sign out |
| `env.mjs` | Start-script switches: Initial data, persistence across restarts, No data wipe, Copilot-only models (needs `COPILOT_GITHUB_TOKEN` for the PAT sign-in), back to local models, Production-style (Docker), back to Development |
| `recheck.mjs`, `recheck-cancel.mjs` | Re-runs of steps whose first attempt failed because of test-script defects, and of the cancel bug after its fix |
| `lib.mjs`, `report.mjs` | Harness (steps, screenshots, results JSON) and the HTML report builder; `results/findings.json` feeds the report's Findings box |
| `find-frontend.ps1`, `wait-env.ps1` | Locate the frontend (Aspire assigns ports) and wait for an environment profile to be ready |
