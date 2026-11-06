# 03 — Local Architecture

> Diagrams: [diagrams/local-architecture.drawio](../docs/diagrams/local-architecture.drawio) (page 1 *Development*, page 2 *Production-style*) and [diagrams/workflow-environment-bpmn.drawio](../docs/diagrams/workflow-environment-bpmn.drawio) (start / tear down, every option). The Mermaid versions below render on GitHub.

## 1. Overview

Three services (frontend, backend, AI worker) are orchestrated by **.NET Aspire**. Around them sit the local models (Ollama, Laya), the database and the blob store. GitHub Copilot is the only external AI service.

```mermaid
flowchart LR
  user([Operator / Reviewer])
  scripts["scripts/start · destroy<br/>(.ps1 · .sh · .cmd)"]
  subgraph host["Developer machine (Windows · WSL2 · Docker Desktop for Production-style)"]
    subgraph aspire["Aspire AppHost + Dashboard (OTel)"]
      fe["Frontend<br/>React + TS (Vite)"]
      be["Backend API<br/>.NET 10 · Minimal APIs · SignalR · EF Core"]
      subgraph wk["AI Worker — Python 3.12 · FastAPI · LangGraph"]
        laya["Laya decision model<br/>(in-process, Hybrid)"]
        ocr["RapidOCR · parsers"]
        agents["Copilot SDK agents"]
      end
      db[("SQLite (Dev) / PostgreSQL (Prod-style)")]
      bs[("data/blobs (Dev) / SeaweedFS S3 (Prod-style)")]
    end
    ol["Ollama — Llama 3.1 8B<br/>host (Dev) / container (Prod-style)<br/>Hybrid only"]
  end
  gh["GitHub<br/>Device Flow · Copilot API"]

  scripts -->|aspire run --mode --data --models| aspire
  user -->|HTTPS| fe
  fe -->|REST · SignalR · SSE| be
  be -->|EF Core| db
  be -->|files| bs
  be -->|"HTTP + internal key (+ user token per request)"| wk
  wk -.->|"events · records · artifacts · usage (callbacks)"| be
  wk -->|"JSON schema + logprobs"| ol
  agents -->|"Copilot SDK (user token)"| gh
  be -->|"device flow, /user"| gh
```

| Service | Folder | Tech | Responsibility |
|---|---|---|---|
| **AppHost** | `aspire/AppHost` | Aspire 13.x | Reads `--mode`, `--data` and `--models`; builds the Development or Production-style resource graph; wires env vars, health checks and the dashboard |
| **ServiceDefaults** | `aspire/ServiceDefaults` | Aspire | OTel, health endpoints and resilience for the .NET side |
| **Frontend** | `frontend/` | React 19, TypeScript, Vite, TanStack Query, Zustand, `@microsoft/signalr`, `react-resizable-panels`, `pdfjs-dist`, `react-markdown`, `@vscode/codicons` | 3-column workspace, preview, sign-in, Run settings, live dashboard, chat, review, telemetry |
| **Backend** | `backend/` | .NET 10, ASP.NET Core Minimal APIs, SignalR, EF Core 10 (SQLite + Npgsql), Data Protection, Scalar | Auth (Device Flow / PAT), documents + preview text, golden-record sets, runs (+ cancel), reviews + assistant, chat proxy, artifacts, telemetry, audit |
| **AI Worker** | `ai-worker/` | Python 3.12, `uv`, FastAPI, LangGraph, `ollama`, `laya` (torch CPU), `github-copilot-sdk`, RapidOCR (ONNX Runtime), pypdfium2, python-docx, openpyxl, extract-msg, beautifulsoup4, filetype, rapidfuzz, holidays, pydantic v2 | Parse → classify → extract → validate → investigate → route → report, per document. Also the chat agent, the review assistant, the preview endpoint and a **CLI** |
| **Ollama** | host (Dev) / container (Prod-style) | `llama3.1:8b` (default) or `llama3.2:3b` (lite) | Local LLM with token logprobs, used for **Hybrid** extraction only |

## 2. Start options and profiles

`scripts/start.ps1` (Windows), `scripts/start.sh` (Linux/macOS/WSL) and `scripts/start.cmd` (any PowerShell execution policy) are the single entry point. In order, they:

1. ask the options below, unless they are passed as parameters;
2. check the prerequisites and offer to install or start what is missing;
3. check the toolchain for updates and offer to apply them (`-SkipUpdates` skips this);
4. **stop the environment this checkout is already running**: Development processes (AppHost → DCP → leftovers) and Production-style containers labelled `cae.app=corporate-actions-agent`. Data, Docker volumes and models are kept;
5. set up the project: dotnet tools, `uv sync`, `npm install`, and one-time downloads (RapidOCR models, the Laya model with local models, the Copilot runtime);
6. run the AppHost with `--mode`, `--data` and `--models`. `-SetupOnly` stops after step 5 and doesn't stop the running environment.

| Option | Values | Parameter |
|---|---|---|
| **Environment** | Development (SQLite, native processes) · Production-style (all containers) | `-Mode Dev\|Prod` (`APP_MODE`) |
| **Models** (Development) | Local models + Copilot · Copilot only | `-Models Local\|Copilot` (`APP_MODELS`) |
| **Data** (Development) | No data · Initial data | `-Data Clean\|Initial` (`APP_DATA`) |
| **Switches** | `-Yes` (answer yes to every prompt) · `-SkipUpdates` · `-CheckUpdates` (also report outdated project packages, report only) · `-SetupOnly` | |

### 2.1 Models profile (Development)

| Profile | Worker / backend settings | Effect |
|---|---|---|
| **Local models + Copilot** (`Local`, default) | Worker `OLLAMA_HOST=http://localhost:11434`, `CAE_LLM_MODEL` | Ollama on the host (GPU) and Laya in the worker. Both pipeline modes are available |
| **Copilot only** (`Copilot`) | Worker `CAE_LOCAL_MODELS=0`, `CAE_LAYA=0`; backend `Cae__ModelsProfile=Copilot` | For machines that can't run local models. Nothing to install, download or start locally (the start script skips Ollama and the Laya download). The worker's `/health` doesn't check Ollama and Laya is never loaded. `/api/status` reports `models: "Copilot"`, the status bar shows *Copilot only*, Run settings are locked to the Copilot-only pipeline, and a Hybrid run is rejected by the backend (400) and the worker (422) |

Production-style always runs its own Ollama container, so its models profile is always `Local`.

### 2.2 Data profile (Development)

| Profile | Backend settings | Effect |
|---|---|---|
| **No data** (`Clean`) | `Cae__DataDirectory=../../data/clean/<timestamp>`, `Cae__SeedGoldenRecords=false`, `Cae__SeedSampleDocuments=false` | Fresh, empty SQLite DB and blob folder at **every start** (older `data/clean/*` folders are pruned) |
| **Initial data** (`Initial`) | `Cae__SeedGoldenRecords=true`, `Cae__SeedSampleDocuments=true` | Persistent `./data`. On an empty database it seeds the default golden set and the 8 sample notices from `./documents` (once; deleted documents stay deleted) |

`/api/status` reports `mode`, `data`, `models` and the worker health; the UI status bar shows them.

### 2.3 Development vs Production-style resources

| Resource | **Development** | **Production-style** |
|---|---|---|
| Database | SQLite `./data/app.db` (or `data/clean/<timestamp>/app.db`) | `AddPostgres("pg").WithDataVolume("cae-pg-data")` + database `appdb` |
| Blob store | Folder `./data/blobs` | SeaweedFS container (S3 API, same AWS SDK code path as Amazon S3), volume `cae-s3-data` |
| Backend | `AddProject<Cae_Backend>()` (`dotnet run`) | `AddDockerfile("backend")`, volume `cae-backend-data` (Data Protection keys) |
| AI Worker | `AddUvicornApp(...).WithUv()`, hot reload limited to `app`, `core`, `agents`, `ports` | `AddDockerfile("worker")`: Laya weights baked in (Hugging Face offline), volume `cae-copilot-home` |
| Frontend | `AddJavaScriptApp("frontend", ..., "start")` → Vite | `AddDockerfile("frontend")`: nginx on **:8088**, proxies `/api`, `/hubs`, `/scalar` to the backend |
| Ollama | Host install (Ollama for Windows / WSL, GPU), skipped with *Copilot only* | `AddOllama("ollama")` container with GPU (AppHost setting `Gpu=none` → CPU), volume `cae-ollama-models`, model pulled on first start |
| Migrations | Applied at backend startup | One-shot `migrator` container (`--migrate-only`), the backend waits for it to complete |
| Secrets | Aspire parameters (`internal-key` generated, `github-client-id`) | Same, plus a generated PostgreSQL password kept in the AppHost user secrets |

Only one environment of a checkout runs at a time: starting another profile first stops the current one.

### 2.4 Tear down

`scripts/destroy.ps1` / `destroy.sh` / `destroy.cmd` remove what this checkout created. They find its processes, the host Ollama, labelled containers, the AppHost volumes and the images built from the repo's Dockerfiles, show the plan, and ask you to type `destroy` (`-Yes` skips this; `-DryRun` only shows the plan). Then they stop the processes, remove the Docker resources, and delete `data/`, `ai-worker/.venv`, `frontend/node_modules`, `frontend/dist`, `bin`/`obj` and Python caches. Keep parts with `-KeepVolumes`, `-KeepImages`, `-KeepData`, `-KeepDeps`, `-KeepOllama`. Machine-wide caches (NuGet, uv, Hugging Face, Copilot runtime) and installed tools aren't touched; the next start recreates everything.

### 2.5 Prerequisites (checked by the start script)

| Tool | Needed for | Installed / started by the script |
|---|---|---|
| .NET 10 SDK + Aspire CLI | Everything | winget / `dotnet-install.sh`; `dotnet tool install -g Aspire.Cli` |
| uv + Python 3.12 (uv-managed) | Development worker | winget / official installer; `uv python install` |
| Node.js ≥ 22.12 + npm | Development frontend | winget / official Node 22 build |
| Ollama + `llama3.1:8b` | Development with **local models** | winget / package manager; starts it and pulls the model |
| Docker Desktop (WSL2, Linux containers) | Production-style | Offers to start it and switch to Linux containers |

## 3. Communication

| From → To | Protocol | Purpose |
|---|---|---|
| Frontend → Backend | REST (JSON), multipart uploads | Commands and queries |
| Backend → Frontend | **SignalR** hub `/hubs/runs` (group per run) | `runEvent` (step started / log / finished), `recordUpdated` (after a review), `runCompleted` (summary → completion pop-up) |
| Frontend ⇄ Backend (chat) | `POST /api/runs/{id}/chat`, **Server-Sent Events** proxied from the worker | Streaming answers with tool-call chips |
| Backend → Worker | HTTP, header `X-Internal-Key` (+ `X-GitHub-Token` per request, never stored by the worker) | `POST /v1/runs` (202), `/v1/runs/{id}/cancel`, `/v1/chat` (SSE), `/v1/reviews/assist`, `/v1/records/revalidate`, `/v1/reports`, `/v1/preview`, `/v1/auth/copilot-check`, `/health` |
| Worker → Backend | HTTP callbacks `/internal/executions/{id}/events` (batched; step and **usage** events), `/records`, `/artifacts`; `GET /internal/documents/{id}/content` | Progress, AI usage, results and documents. The backend persists, then broadcasts |
| Worker → Ollama | `/api/chat` with `format=<json schema>`, `logprobs` | Hybrid extraction |
| Worker → GitHub Copilot | Copilot SDK (`CopilotClient(github_token=…)`), JSON-RPC to the bundled runtime | Copilot-only classification + extraction, investigation, chat, review assistant |

The worker is **stateless**: all state lives in the backend DB and the blob store. Cancelling a run sets a flag in the worker; the pipeline checks it before every stage and stops with `RunCancelled`, so the run ends *cancelled* (not *failed*), finished documents keep their outputs and the backend marks interrupted steps as skipped.

## 4. Authentication

Every screen and every `/api` call needs a **Mantis account** ([12](./12-accounts-oauth.md)): email + password through ASP.NET Core Identity, open sign-up, password recovery by email (Gmail, or the backend log in Development). The browser keeps an HTTP-only session cookie bound to the account's security stamp, so a password change or reset signs out every other session. GitHub is **not** the sign-in: it is linked to the account for Copilot and the avatar.

Copilot (the Copilot-only pipeline, the double-check, the chat and the review assistant) uses the token of the **linked GitHub account**. Without one, Hybrid runs still work; uncertain documents then go straight to a human (`INVESTIGATION_UNAVAILABLE`).

### 4.1 Linking GitHub: OAuth Device Flow

```mermaid
sequenceDiagram
  autonumber
  participant U as Operator (signed in)
  participant FE as Frontend
  participant BE as Backend
  participant GH as GitHub
  participant WK as AI Worker
  U->>FE: Account → GitHub & Copilot → "Link GitHub"
  FE->>BE: POST /api/github/device/start
  BE->>GH: POST /login/device/code (client_id)
  GH-->>BE: device_code, user_code, verification_uri, interval
  BE-->>FE: user_code + verification_uri (device_code kept server-side)
  FE-->>U: Show the code + "Open github.com/login/device"
  U->>GH: Enter the code, authorize the OAuth App
  loop every `interval` seconds
    FE->>BE: POST /api/github/device/poll
    BE->>GH: POST /login/oauth/access_token (grant_type=device_code)
  end
  GH-->>BE: access_token (gho_…)
  BE->>GH: GET /user (identity, avatar)
  BE->>BE: 409 if this GitHub account is linked to another Mantis account
  BE->>WK: POST /v1/auth/copilot-check (X-GitHub-Token)
  WK->>GH: Copilot SDK: list models (entitlement check)
  WK-->>BE: ok + available models
  BE->>BE: Encrypt the token (ASP.NET Data Protection) on the account
  BE-->>FE: 200 {account, github, copilot}
  FE-->>U: Avatar at the top right, Copilot ready
```

- Needs a **GitHub OAuth App with Device Flow enabled** (client ID only). The `client_id` is the Aspire parameter `github-client-id`; when it's empty, the UI offers the fine-grained token only (`GET /api/github/config`).
- `authorization_pending`, `slow_down`, `expired_token` and `access_denied` are each shown in the UI. `POST /api/github/recheck` re-runs the entitlement check; `POST /api/github/unlink` removes the link and revokes the stored token.
- A user row from before accounts (GitHub only) is taken over when the same GitHub account is linked: its Run settings move to the account.

### 4.2 Fine-grained PAT

The user pastes a **fine-grained PAT** with the *Copilot Requests* permission (classic `ghp_` tokens are rejected by the Copilot API, so the backend refuses them). The backend validates it with `GET /user` and the worker's entitlement check, then stores it encrypted like the device-flow token.

**Token hygiene:** GitHub tokens never go back to the browser, are never logged, and are never persisted by the worker. They travel per request over the internal network only and are revoked on unlink.

### 4.3 The `mantis` CLI: Mantis OAuth device flow

`mantis -auth` signs in to the **Mantis account** (not GitHub) with the OAuth device flow of OpenIddict (RFC 8628): `POST /oauth/device` returns a user code such as `WDJB-MJHT` and `verification_uri` = the web UI's `/device` page; the signed-in user looks the code up and approves it there (`GET`/`POST /api/oauth/verify`), then the CLI's polling of `POST /oauth/token` returns a **reference access token (1 day)** and a **rotating refresh token (30 days, sliding)**. `mantis -logout` revokes it (`POST /oauth/revoke`), which ends the whole device grant. Grants are listed and revoked in *Account → Connected devices* (`/api/me/devices`). Details: [12 §4](./12-accounts-oauth.md).

MCP clients sign in with the same OAuth server, with tokens bound to `/mcp` (they don't work on `/api`): VS Code with authorization code + PKCE (`/oauth/authorize` → the web UI's `/authorize` consent page), and clients without a browser (terminal agents, remote machines) with the device flow of the `mantis-mcp` client, approved on the same `/device` page. There are no personal access tokens (removed in [12](./12-accounts-oauth.md) U6). Details: [12 §6](./12-accounts-oauth.md).

## 5. Backend API (summary)

Interactive reference: `/scalar` (Development and Production-style).

| Area | Endpoints |
|---|---|
| Status | `GET /api/status` → `mode`, `data`, `models`, `db`, `blob`, worker health (`local_models`, Ollama models, Laya, Copilot model preference) |
| Account | `GET /api/auth/me`, `POST /api/auth/signup`, `POST /api/auth/login`, `POST /api/auth/logout`, `POST /api/auth/password/forgot`, `POST /api/auth/password/reset`, `POST /api/auth/password/change`, `PUT /api/auth/profile`, `DELETE /api/auth/account` |
| GitHub link | `GET /api/github/config`, `POST /api/github/device/start`, `POST /api/github/device/poll`, `POST /api/github/pat`, `POST /api/github/unlink`, `POST /api/github/recheck` |
| OAuth (Mantis) | `POST /oauth/device` (clients `mantis-cli` and `mantis-mcp`), `POST /oauth/token`, `POST /oauth/revoke`, `/oauth/authorize` (MCP clients with a browser), `/.well-known/openid-configuration`, `/.well-known/oauth-protected-resource/mcp`; for the web UI: `GET`/`POST /api/oauth/verify` (the /device page), `GET`/`POST /api/oauth/authorize` (the consent page), `GET`/`DELETE /api/me/devices` |
| Documents | `POST /api/documents` (multipart, multi-file, SHA-256 de-duplication), `GET /api/documents`, `GET /api/documents/{id}/content` (`?inline=true` for PDF and images), `GET /api/documents/{id}/text` (preview text through the worker, cached), `DELETE /api/documents/{id}` |
| Golden records | `GET /api/golden-sets`, `POST /api/golden-sets/validate`, `POST /api/golden-sets` (CSV upload), `GET /api/golden-sets/{id}/records`, `POST /api/golden-sets/{id}/activate` |
| Runs | `POST /api/runs` {documentIds, goldenSetId, useCopilot, policyProfile, pipelineMode, models} — **400** when Copilot-only has no sign-in or Hybrid is requested in a Copilot-only environment · `GET /api/runs`, `GET /api/runs/{id}`, `GET /api/runs/{id}/steps/log`, `POST /api/runs/{id}/cancel`, `GET /api/runs/{id}/records/{recordId}`, `GET /api/runs/{id}/artifacts/{name}`, `GET /api/runs/{id}/artifacts.zip` |
| Reviews | `GET /api/reviews?runId=&status=`, `POST /api/reviews/{id}/resolve` {action: approve \| correct \| reject, corrections[], justification}, `POST /api/reviews/{id}/assist` (review assistant proposal) |
| Chat | `GET /api/runs/{id}/chat`, `POST /api/runs/{id}/chat` (SSE stream) |
| Telemetry | `GET /api/telemetry/summary`, `GET /api/telemetry/documents`, `GET /api/telemetry/runs` (filters `from`, `to`, `runId`) |
| Internal (worker only) | `POST /internal/executions/{id}/events`, `POST /internal/executions/{id}/records`, `POST /internal/executions/{id}/artifacts`, `GET /internal/documents/{id}/content` |
| Ops | `/health`, `/alive` |

## 6. Data model (EF Core, migrations tracked in git)

Two migration assemblies keep both providers in sync from **one DbContext** (`backend/Cae.Data`): `Cae.Migrations.Sqlite` and `Cae.Migrations.Postgres`. `scripts/add-migration.ps1 <Name>` generates both. Migrations so far: `Initial`, `AddTelemetry`, `AddPipelineMode`, `AddUserSettings`, `AddSecurity`, `AddAccounts` (Identity columns on `Users`, the `AspNetUser*` tables, and OpenIddict's applications, authorizations, scopes and tokens), `RemovePersonalTokens` (drops the `AccessTokens` table of the removed personal access tokens, [12 §5](./12-accounts-oauth.md)).

```mermaid
erDiagram
  USER ||--o{ CREDENTIAL : has
  USER ||--o{ RUN : starts
  GOLDEN_SET ||--o{ GOLDEN_RECORD : contains
  GOLDEN_SET ||--o{ RUN : "used by"
  DOCUMENT ||--o{ RUN_DOCUMENT : "in"
  RUN ||--o{ RUN_DOCUMENT : has
  RUN ||--o{ RUN_STEP : has
  RUN_DOCUMENT ||--o{ RECORD : produces
  RECORD ||--o{ REVIEW_TASK : raises
  REVIEW_TASK ||--o{ CORRECTION : has
  RUN ||--o{ CHAT_MESSAGE : has
  RUN ||--o{ ARTIFACT : outputs
  RUN ||--o{ AI_USAGE : consumes
  USER { guid id string email string name string password_hash string security_stamp long github_id string github_login string avatar_url json settings }
  CREDENTIAL { guid id string kind "DEVICE|PAT" bytes token_encrypted }
  GOLDEN_SET { guid id string name int version string sha256 bool is_default bool is_active }
  GOLDEN_RECORD { guid id string emissor string cnpj string isin string ticker string classe string status }
  DOCUMENT { guid id string file_name string sha256 string mime string blob_key long size }
  RUN { guid id string status string pipeline_mode json models bool use_copilot string policy_profile datetime started_at datetime finished_at }
  RUN_DOCUMENT { guid id string status datetime started_at datetime finished_at }
  RUN_STEP { guid id string document_name string stage string status long duration_ms datetime started_at datetime finished_at string log }
  RECORD { string record_id string event_type string decision string priority float document_confidence string review_state int fields_total int fields_confident int fields_uncertain json payload int version }
  REVIEW_TASK { guid id string reason_code string priority string status string resolution }
  CORRECTION { guid id string field string old_value string new_value string justification string by }
  CHAT_MESSAGE { guid id string role string content datetime at }
  ARTIFACT { guid id string name string kind int version string blob_key string sha256 }
  AI_USAGE { guid id string document_name string provider string model string purpose long input_tokens long output_tokens long cache_read_tokens double premium_requests long nano_aiu long duration_ms }
```

- `RECORD.payload` holds the full, versioned record JSON (field results, validations, annotations, audit with `llm_usage`). Summary columns are kept for querying and for the Telemetry page.
- `AI_USAGE` has one row per AI call (Copilot `assistant.usage` events; Ollama and Laya calls at $0). Cost is stored in nano AI units and shown as AI credits and estimated USD at a configurable rate (default 1 credit = $0.01).
- An append-only `AUDIT_EVENT` table (not shown) records every state change: who, what, before/after.

## 7. AI Worker internals

```
ai-worker/
  app/main.py                 FastAPI: runs (+cancel), preview, chat, review assist, revalidate, reports, health
  app/mantis_cli/             `mantis` command: -auth · -r (through the app) · -simple -r (local, Copilot) · -tel
  app/devtools.py             `uv run python -m app.devtools run --input ../documents --golden ... --mode hybrid|copilot`
  core/pipeline.py            LangGraph StateGraph per document; RunConfig (mode, models); RunCancelled guard
  core/runner.py              runs the documents of a run one at a time, posts events / records / artifacts
  core/parsing/               registry (magic-byte detection, ZIP / e-mail expansion) + ParsedDocument
  core/llm/ollama_client.py   chat with format=schema + logprobs; token ↔ value alignment
  core/llm/laya_client.py     Laya decision model (lazy load, temperature from config/laya_calibration.json)
  core/classify.py            Laya / Copilot vote + keyword guard + title/body conflict
  core/extract.py, fields.py  per-type field specs, extraction, focused re-ask
  core/normalize.py           pt-BR dates, decimals, ratios
  core/grounding.py           value → evidence span (exact / normalized / typed / fuzzy)
  core/rules/engine.py        GR-*, ID-*, DT-*, AM-*, RT-*, CL-* rules (also exposed as agent tools)
  core/golden.py, calendar_b3.py   golden-record lookup, B3 trading calendar (holidays)
  core/confidence.py, routing.py   fusion and policy → decision + review reasons
  core/report.py, revalidate.py    record JSON, exceptions report, manifest; revalidation after corrections
  core/usage.py               AI usage collector → usage events + audit.llm_usage
  agents/copilot_pipeline.py  Copilot classifier + extractor (Copilot-only mode)
  agents/copilot_investigator.py   double-check session with custom tools and verdict schema
  agents/chat_agent.py, review_agent.py, tools.py, factory.py
  ports/investigator.py       Investigator port (Copilot today, Bedrock on AWS)
  config/policy.yaml          thresholds, severities, profiles (case | production)
  schemas/                    JSON Schema of the output record
  tests/                      pytest (rules, normalization, Laya, Copilot mode, cancel, models profile, usage, review agent) + eval/
```

**Copilot tools** (custom, typed with Pydantic; Copilot's built-in shell/file/edit tools are **denied**, so a document can't trigger side effects through prompt injection):

| Agent | Tools |
|---|---|
| Investigator | `search_document`, `get_page_text`, `lookup_golden_record`, `check_dates`, `check_amounts`, `trading_calendar`, `validate_identifier` · scanned pages attached as images · answers with a verdict schema (`CONFIRMED`, `CHANGED` / `CORRECTED`, `UNRESOLVED`) whose quotes the worker re-finds in the document before applying them |
| Chat | `get_run_summary`, `get_record`, `list_exceptions`, `propose_correction` (creates a **pending** correction the user must confirm; never auto-applied) |
| Review assistant | none: turns the analyst's words about one record into a proposal (approve / reject / set values) applied through the normal resolve endpoint |
| Copilot-only classifier / extractor | none: structured output, self-reported confidence capped at 0.90 unless corroborated |

## 8. Frontend (UX)

VS Code-like workspace, **blue** internal theme, resizable 3 columns, dark mode, keyboard-navigable.

```
┌───────────────────────────────────────────────────────────────────────────────────────────────┐
│ CA Mantis · Asset Servicing                      Run 1a2b ● running   📊 ◐ 🔌 🔑  (AS) Ana ▾ │
├────────────────────────┬──────────────────────────┬───────────────────────────────────────────┤
│ DOCUMENTS              │ GOLDEN RECORDS           │ COPILOT                  [Dashboard|Chat] │
│ Drop notices here      │ default set (v1) ▾       │ no GitHub linked: "Link GitHub" card      │
│ ☐ 01_energetica.pdf 👁 │ emissor │ isin │ ticker  │ Actions-style job cells                   │
│ ☐ 07_telecom_SCAN  👁 │ …                        │ doc × stage, click = plain-language       │
│ ⚙ [Run agent · Hybrid] │ [Upload CSV]             │ summary + raw log · Cancel                │
├────────────────────────┴──────────────────────────┴───────────────────────────────────────────┤
│ Dev mode · initial data │ Sqlite │ FileSystem │ ✓ AI worker ok │ llama3.1:8b | Copilot only │ Copilot ready │
└───────────────────────────────────────────────────────────────────────────────────────────────┘
```

- **Documents:** upload any supported format (PDF, scans/images, Office, e-mail, HTML, Markdown, CSV, JSON, XML, ZIP), duplicates detected by hash. The **eye** button replaces the column with a preview (X / Esc closes): PDFs in a pdf.js reader (zoom, Ctrl+wheel, drag to pan), images inline, Markdown / CSV / JSON / XML / text rendered client-side, HTML in a sandboxed frame, other formats as the text the agent extracts.
- **Golden records:** the default set or the user's own CSV (validated line by line, versioned, one active set).
- **Run settings** (gear next to *Run agent*): pipeline **Hybrid** or **Copilot only** with a pipeline diagram and a model picker per LLM step; Copilot double-check on/off; rules profile *case* / *production*; chat and review-assistant models. Hybrid is disabled in a *Copilot only* environment.
- **Sign-in page** before anything else (sign in, create account, forgot / reset password), the **/device** page that approves a `mantis -auth` code, and the **account menu** at the top right (GitHub avatar or initials): *Your account* (profile, password, GitHub & Copilot, connected devices, delete account) and *Sign out*.
- **Copilot panel:** a *Link GitHub* card until a GitHub account is linked → **Dashboard** (GitHub Actions style: stage graph and a document × stage matrix; a cell opens a plain-language summary of what passed, failed or was uncertain, with the raw log one click away; Cancel) ⇄ **Chat** (streamed answers, tool-call chips, correction proposals).
- **Completion pop-up:** decisions, missing data, uncertain items, *Download all (.zip)* and single files, *Open review queue*.
- **Human review modal:** *Resolve* (each reason in plain language plus a mini chat with the review assistant, whose proposal is applied with one click) and *Details* (every flagged field with value, confidence breakdown, evidence and rule results; approve / correct / reject with justification). Corrections are revalidated and produce a new artifact version.
- **Record viewer** (full JSON with evidence) and **Telemetry** page (header button): documents processed, confident vs uncertain data, AI credits / tokens / estimated USD, cost per document, processing time and time to done, per run or date range.

## 9. Observability & quality

- **OpenTelemetry:** .NET via ServiceDefaults and the Python worker, shown in the Aspire dashboard (resources, logs, traces, metrics, health checks).
- **Telemetry page:** business metrics from the database (`AI_USAGE`, run and document timings, record field counts).
- **Tests:** worker `pytest` (44 tests: rules, normalization, Laya calibration, Copilot mode, cancel, models profile, usage, review agent) plus the evaluation on the 8 sample notices (`tests/eval`); backend xUnit (`backend/Cae.Backend.Tests`, telemetry); frontend `tsc` + `oxlint`; and the **end-to-end suite** in `e2e/` (Playwright with Edge). It covers the whole application and every start-script environment switch, and writes `e2e/report/e2e-report.html` with a screenshot per step.
