# End-to-end tests

Three parts, one self-contained HTML report with screenshots and transcripts:
[report/e2e-report.html](./report/e2e-report.html). It opens with a table of every scenario. Each step then shows:
- **Steps**: what was done, in order.
- **Expected**: the result that should be observed.
- **Actual**: the values read during the run, or the error when the step failed.
- **Result**: whether it matched, and how many checks passed.
- **Evidence**: terminal transcripts, API and tool calls, and the screenshot.

| Part | What is tested | How |
|---|---|---|
| **Application** | The web app in Microsoft Edge: accounts, runs and executions, documents, golden records, the pipeline, human review, chat, telemetry, the welcome tour, environments | Playwright; a screenshot per step |
| **CLI** | The `mantis` command line as a user runs it: help and arguments, Mantis sign-in (device flow approved on the `/device` page), runs through the app, telemetry, sign-out, the standalone `-simple` mode | The CLI in a subprocess; the terminal transcript of every command, plus screenshots of the web app where the command shows up |
| **MCP** | The MCP server at `/mcp` from an MCP client: authentication and scopes, runs, documents, golden records, remote execution with delegated tasks, local execution verified by the server, outputs, telemetry, isolation | The official TypeScript MCP SDK; every tool call and result, plus screenshots of the web app |

```powershell
cd e2e
npm install                                          # playwright (uses the installed Edge) + the MCP SDK
..\ai-worker\.venv\Scripts\python make_fixtures.py   # one sample per supported format + invalid inputs

# An isolated stack (worker, backend, Vite on ports 8391 / 5391 / 5399, own data folder): it never touches an
# environment started with scripts\start.ps1. -Data Clean|Initial, -Models Local|Copilot; .\stack.ps1 -Stop stops it.
.\stack.ps1 -Data Clean -Models Local
$env:BASE_URL = 'http://localhost:5399'; $env:API_URL = 'http://localhost:5391'
$env:COPILOT_GITHUB_TOKEN = '<fine-grained PAT with Copilot Requests>'   # links GitHub for the Copilot runs (app.mjs, -simple)
$env:HEADLESS = '1'                                  # app.mjs opens a visible Edge window otherwise

node app.mjs                     # 1. Application: the whole UI on an empty account. Run it first, or with
                                 #    E2E_EMAIL=<new email> (features.mjs uses the same default account and fills it)
node features.mjs                # 3. Application: first visit in pt-BR, EN/PT, welcome tour, review status, job rows
node 4-accounts-runs.mjs         # 4. Application: sign-up/in/recovery, account window, runs, executions, archive, isolation
node 5-cli.mjs                   # 5. CLI
node 6-mcp.mjs                   # 6. MCP
node report.mjs                  # report/e2e-report.html

# Environment switches (stops and restarts environments with scripts\start.ps1; Production-style needs Docker)
$env:START_LOG = "<log of start.ps1>"; node env.mjs initial | initial-restart | copilot-models | local-models | clean-again | prod | back-to-dev
```

The app opens the welcome tour on a first visit and follows the browser language, so the functional suites start in
English with the tour dismissed (`englishNoTour` in `lib.mjs`); `features.mjs` uses a fresh **pt-BR** browser to test
exactly that first-visit behaviour. Every suite signs in with its own account, so they can run at the same time on one
stack (accounts only see their own data); the AI worker runs one pipeline execution at a time.

| File | Purpose |
|---|---|
| `app.mjs` | Sign-in and GitHub link, shell/API, empty states, golden records, uploads (every format, the 10-files limit, duplicate, unsupported), preview + PDF reader, run settings, full Copilot run (dashboard, step details, record viewer, downloads), human review (assistant, correction, rejection), chat, telemetry, cancel, pipeline variants, unlink |
| `env.mjs` | Start-script switches: Initial data, persistence across restarts, No data wipe, Copilot-only models, back to local models, Production-style (Docker), back to Development |
| `features.mjs` | First visit on a pt-BR browser, EN/PT switch, the welcome tour (a demo execution of the account's *Welcome tour* run, no model usage), "Do it for me" correction, review status in the Result column, job rows |
| `4-accounts-runs.mjs` | Accounts (sign-up rules, sign-in, password recovery, profile, password change, devices, no access tokens (OAuth only), the VS Code card, delete) and runs (create, rename, archive/restore, per-run documents and golden set, executions selector, superseded reviews, isolation between accounts, telemetry filters) |
| `5-cli.mjs` | Every `mantis` command and its errors, with transcripts |
| `6-mcp.mjs` | Every MCP tool, OAuth sign-ins (VS Code's authorization code + PKCE, the code sign-in of clients without a browser), the remote and local execution paths, telemetry of MCP-local executions, isolation, with the calls and results |
| `recheck.mjs`, `recheck-cancel.mjs`, `recheck-record.mjs` | Re-runs of steps whose first attempt failed because of test-script defects; the first attempt is shown as *failed → resolved* |
| `mcp-client.mjs` | Stand-alone MCP harness: the 8 samples through `execute-workflow`, delegated tasks answered deterministically, outputs written to `mcp-output/` and checked against `run_manifest.json` (`npm run mcp -- --expect`: it prints a link and a code to approve in the app, the code sign-in of client `mantis-mcp`; `--token` takes an OAuth access token) |
| `lib.mjs`, `report.mjs` | Harness (suites with an area, steps, screenshots, transcripts with secrets redacted) and the report builder; `results/findings.json` feeds the Findings box. A step is `suite.step(page, name, async (t) => { … }, { steps: [...], expected: '…' })`; inside it `t.actual(text)` records what was observed, `t.check` / `t.warn` verify (counted in the report), and `t.do` / `t.expect` set steps or the expectation at run time |
| `stack.ps1` | The isolated stack used by the suites |
| `find-frontend.ps1`, `wait-env.ps1` | For `env.mjs`: locate the frontend of a `start.ps1` environment and wait for a profile to be ready |
