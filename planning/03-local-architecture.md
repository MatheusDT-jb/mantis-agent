# 03 — Local Architecture

> Diagram: [diagrams/local-architecture.drawio](./diagrams/local-architecture.drawio). Mermaid versions below render on GitHub.

## 1. Overview

Three services are orchestrated by **.NET Aspire**, plus Ollama and the database.

```mermaid
flowchart LR
  user([Operator / Reviewer])
  subgraph host["Developer machine (Windows + WSL2 + Docker)"]
    subgraph aspire["Aspire AppHost + Dashboard (OTel)"]
      fe["Frontend<br/>React + TS (Vite)<br/>npm start"]
      be["Backend API<br/>ASP.NET Core .NET 10<br/>Minimal APIs + SignalR + EF Core"]
      wk["AI Worker<br/>Python 3.12 FastAPI<br/>LangGraph + Copilot SDK"]
      ol["Ollama<br/>Llama 3.x (container)"]
      db[("DB<br/>SQLite (Dev) / PostgreSQL (Prod-style)")]
      bs[("Blob store<br/>./data/blobs (Dev) / SeaweedFS S3 (Prod-style)")]
    end
  end
  gh["GitHub<br/>OAuth Device Flow + Copilot API"]

  user -->|HTTPS| fe
  fe -->|REST + SignalR| be
  be -->|EF Core| db
  be -->|files| bs
  be -->|"HTTP jobs + chat (internal key)"| wk
  wk -.->|"progress events / results (callback)"| be
  wk -->|"chat / generate + logprobs"| ol
  wk -->|"Copilot SDK (user token)"| gh
  be -->|device flow, /user| gh
  wk -->|read docs| bs
```

| Service | Folder | Tech | Responsibility |
|---|---|---|---|
| **AppHost** | `aspire/AppHost` | Aspire 13.x | Starts everything; asks for the mode; wires connection strings, env vars, health checks, dashboard |
| **ServiceDefaults** | `aspire/ServiceDefaults` | Aspire | OTel, health endpoints, resilience (Polly) for the .NET side |
| **Frontend** | `frontend/` | React 19, TypeScript, Vite, TanStack Query, Zustand, `@microsoft/signalr`, `react-resizable-panels`, Monaco (JSON viewer), `@vscode/codicons` | 3-column workspace, auth, dashboard, chat, review |
| **Backend** | `backend/` | .NET 10, ASP.NET Core Minimal APIs, SignalR, EF Core 10 (SQLite + Npgsql providers), Data Protection, Scalar (OpenAPI explorer) | Auth (device flow/PAT), uploads, golden-record sets, runs, review tasks, chat proxy, artifacts, audit |
| **AI Worker** | `ai-worker/` | Python 3.12, `uv`, FastAPI, LangGraph, `langchain-ollama`/`ollama`, `laya` (decision model, torch CPU), `github-copilot-sdk`, Docling, RapidOCR, pypdfium2, rapidfuzz, exchange_calendars, pydantic v2 | Parse → classify → extract → validate → investigate → route → report. Also chat agent and **CLI** |
| **Ollama** | container | `ollama/ollama` + `llama3.1:8b-instruct-q4_K_M` (default) or `llama3.2:3b` (lite) | Local open-source LLM with logprobs (Ollama ≥ 0.12.11) |

## 2. Run modes (Aspire start prompt)

`scripts/start.ps1` / `scripts/start.sh` (and the AppHost itself when run interactively) ask:

```
? Which environment do you want to start?
  > Development  (fast: SQLite, services run natively, only Ollama in Docker)
    Production-style (everything in containers, PostgreSQL, SeaweedFS (S3))
```

The choice is passed as `--mode Dev|Prod` (or `APP_MODE`). The AppHost reads it before building the resource graph. If it's absent and stdin is interactive, the AppHost prompts on the console. In CI the default is `Dev`.

For **Development**, a second prompt chooses the data, passed as `--data Clean|Initial` (or `APP_DATA`):

| Data | Backend settings | Effect |
|---|---|---|
| **No data** (`Clean`) | `Cae__DataDirectory=../../data/clean/<timestamp>`, `Cae__SeedGoldenRecords=false`, `Cae__SeedSampleDocuments=false` | Fresh empty SQLite DB + blob folder at every start (older `data/clean/*` folders are pruned) |
| **Initial data** (`Initial`, default) | `Cae__SeedGoldenRecords=true`, `Cae__SeedSampleDocuments=true` | Persistent `./data`. Seeds the default golden set and the sample notices from `./documents` on an empty database |

`/api/status` reports the profile (`data`), shown in the UI status bar.

| Resource | **Development** | **Production-style** |
|---|---|---|
| Database | SQLite file `./data/app.db` | `AddPostgres("pg").WithDataVolume()` + `AddDatabase("appdb")` (+ pgAdmin optional) |
| Blob store | Local folder `./data/blobs` | SeaweedFS container (S3 API, same code path as AWS S3) |
| Backend | `AddProject<Backend>()`: `dotnet run`, hot reload | `AddDockerfile("backend", "../backend")` |
| AI Worker | `AddUvicornApp("worker", "../ai-worker", "app.main:app")` via `uv` | `AddDockerfile("worker", "../ai-worker")` |
| Frontend | `AddViteApp("frontend", "../frontend")` → `npm start` | `AddDockerfile("frontend", "../frontend")`: nginx serving the static build |
| Ollama | Container (`CommunityToolkit.Aspire.Hosting.Ollama`, GPU passthrough when available) **or** host Ollama via connection string | Container with model volume |
| Migrations | Applied at backend startup (`Database.MigrateAsync`) | Separate `migrator` one-shot container runs before backend (`WaitForCompletion`) |
| Secrets | `dotnet user-secrets` / `.env.local` | Aspire parameters (`AddParameter(secret: true)`) |

Docker runs on **WSL2** (Docker Desktop WSL backend or Docker Engine inside WSL). The scripts check `wsl --status`, `docker info`, and `ollama` model presence before starting, and print fixes if something is missing.

### Prerequisites (not present on this machine today)

| Tool | Status | Note |
|---|---|---|
| .NET 10 SDK | ❌ only runtime host found | `winget install Microsoft.DotNet.SDK.10` |
| Aspire CLI | ❌ | `dotnet tool install -g Aspire.Cli` (or the install script) |
| Python 3.12 + uv | ❌ (`python` not on PATH) | `winget install astral-sh.uv` then `uv python install 3.12` |
| Node 22 | ✅ v22 | PowerShell execution policy blocks `npm.ps1`: use `npm.cmd` or `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` |
| Docker + WSL2 | WSL ✅, Docker ❓ | Docker Desktop with the WSL2 backend |
| Ollama | ❓ | Runs as a container through Aspire, so no host install is needed |

## 3. Communication

| From → To | Protocol | Purpose |
|---|---|---|
| Frontend → Backend | REST (JSON), multipart uploads | Commands and queries |
| Backend → Frontend | **SignalR** hub `/hubs/runs` | `StepUpdated`, `LogAppended`, `DocumentCompleted`, `RunCompleted`, `ReviewCreated`, `ChatDelta` |
| Backend → Worker | HTTP `POST /v1/runs` (202 Accepted), `POST /v1/chat` (SSE), `POST /v1/reviews/assist`, `POST /v1/records/{id}/revalidate` | Dispatch jobs. Headers: `X-Internal-Key`, `X-GitHub-Token` (per request, never stored by the worker) |
| Worker → Backend | HTTP callback `POST /internal/runs/{id}/events` (batched, idempotent `event_id`) | Progress + results. The backend persists, then broadcasts |
| Worker → Ollama | HTTP `/api/chat` with `format=<json schema>`, `logprobs=true`, `top_logprobs=5` | Classification + extraction |
| Worker → GitHub Copilot | Copilot SDK (`CopilotClient(github_token=…)`), JSON-RPC to the bundled runtime | Investigation + chat with custom tools |

Dispatch goes through an `IJobDispatcher` abstraction (HTTP today, **SQS** on AWS). The worker's event sink is behind `EventSink` (HTTP callback today, SQS on AWS). The worker is **stateless**: all state lives in the backend DB and the blob store.

## 4. Authentication (Copilot)

### 4.1 GitHub OAuth Device Flow (primary)

```mermaid
sequenceDiagram
  autonumber
  participant U as Operator
  participant FE as Frontend
  participant BE as Backend
  participant GH as GitHub
  participant WK as AI Worker
  U->>FE: Click "Sign in with GitHub"
  FE->>BE: POST /api/auth/device/start
  BE->>GH: POST /login/device/code (client_id, scope=read:user)
  GH-->>BE: device_code, user_code, verification_uri, interval
  BE-->>FE: user_code + verification_uri (device_code kept server-side)
  FE-->>U: Show code + "Open github.com/login/device" (copy button)
  U->>GH: Enter code, authorize the OAuth App
  loop every `interval` seconds
    FE->>BE: POST /api/auth/device/poll
    BE->>GH: POST /login/oauth/access_token (grant_type=device_code)
  end
  GH-->>BE: access_token (gho_…)
  BE->>GH: GET /user (identity)
  BE->>WK: POST /v1/auth/copilot-check (X-GitHub-Token)
  WK->>GH: Copilot SDK: list models (entitlement check)
  WK-->>BE: ok + available models
  BE->>BE: Encrypt token (ASP.NET Data Protection), create session (HttpOnly cookie)
  BE-->>FE: 200 {user, avatar, models}
  FE-->>U: Panel switches to Dashboard / Chat
```

- Needs a **GitHub OAuth App with Device Flow enabled** (client ID only, no secret needed for device flow). The `client_id` is an Aspire parameter.
- Handles `authorization_pending`, `slow_down` (increase interval), `expired_token`, and `access_denied`. Each is shown in the UI.

### 4.2 PAT fallback

The user pastes a **fine-grained PAT** with Copilot access. The backend validates it with `GET /user` plus the worker's Copilot entitlement check, then stores it encrypted like the device-flow token. The UI masks it and offers *Revoke / Sign out*.

**Token hygiene:** tokens are never sent to the browser after login, never logged (Serilog destructuring filter), and never persisted by the worker. They're passed per request over the internal network only, and removed on sign-out.

## 5. Backend API (summary)

| Area | Endpoints |
|---|---|
| Auth | `POST /api/auth/device/start`, `POST /api/auth/device/poll`, `POST /api/auth/pat`, `GET /api/auth/me`, `POST /api/auth/logout` |
| Documents | `POST /api/documents` (multipart, multi-file), `GET /api/documents`, `GET /api/documents/{id}/content`, `DELETE /api/documents/{id}` |
| Golden records | `GET /api/golden-sets`, `POST /api/golden-sets` (CSV upload, schema check), `GET /api/golden-sets/{id}/records`, `POST /api/golden-sets/{id}/activate` |
| Runs | `POST /api/runs` {documentIds, goldenSetId, policyProfile}, `GET /api/runs/{id}`, `GET /api/runs/{id}/steps`, `POST /api/runs/{id}/cancel`, `GET /api/runs/{id}/records/{recordId}`, `GET /api/runs/{id}/exceptions`, `GET /api/runs/{id}/artifacts.zip` |
| Reviews | `GET /api/reviews?status=open`, `POST /api/reviews/{id}/resolve` {action: approve \| correct \| reject, corrections[], justification} |
| Chat | `POST /api/runs/{id}/chat` (streams back through SignalR `ChatDelta`), `GET /api/runs/{id}/chat` |
| Internal (worker only) | `POST /internal/runs/{id}/events`, `GET /internal/blobs/{id}` |
| Ops | `/health`, `/alive`, `/scalar` (OpenAPI explorer, Dev only) |

## 6. Data model (EF Core, migrations tracked in git)

Two migration assemblies keep both providers in sync from **one DbContext**: `Backend.Migrations.Sqlite` and `Backend.Migrations.Postgres`. `scripts/add-migration.ps1 <Name>` generates both. CI fails if the model has pending changes (`dotnet ef migrations has-pending-model-changes`).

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
  RECORD ||--o{ FIELD_RESULT : has
  RECORD ||--o{ VALIDATION_RESULT : has
  RECORD ||--o{ ANNOTATION : has
  RECORD ||--o{ REVIEW_TASK : raises
  REVIEW_TASK ||--o{ CORRECTION : has
  RUN ||--o{ CHAT_MESSAGE : has
  RUN ||--o{ ARTIFACT : outputs
  USER { guid id string github_login string avatar_url }
  CREDENTIAL { guid id string kind "DEVICE|PAT" bytes token_encrypted datetime expires_at }
  GOLDEN_SET { guid id string name int version string sha256 bool is_default bool is_active }
  GOLDEN_RECORD { guid id string emissor string cnpj string isin string ticker string classe string segmento string status }
  DOCUMENT { guid id string file_name string sha256 string mime string blob_key long size }
  RUN { guid id string status string mode string policy_profile datetime started_at datetime finished_at }
  RUN_STEP { guid id string stage string status datetime started datetime finished string log_blob_key }
  RECORD { string id string event_type string decision string priority float doc_confidence json payload }
  FIELD_RESULT { guid id string name string value string status float c_final json components json evidence }
  VALIDATION_RESULT { guid id string rule_id string result string severity string details }
  ANNOTATION { guid id string author string field string text datetime at }
  REVIEW_TASK { guid id string reason_code string priority string status string resolution }
  CORRECTION { guid id string field string old_value string new_value string justification string by }
  CHAT_MESSAGE { guid id string role string content datetime at }
  ARTIFACT { guid id string kind string blob_key string sha256 }
```

An append-only `AUDIT_EVENT` table (not shown) records every state change: who, what, before/after, and trace id.

> **Implementation note:** to keep the schema lean, `FIELD_RESULT`, `VALIDATION_RESULT` and `ANNOTATION` are stored inside `RECORD.PayloadJson` (the full, versioned record JSON). Summary columns (`event_type`, `decision`, `priority`, `document_confidence`, `review_state`) are kept on `RECORD` for querying.

## 7. AI Worker internals

```
ai-worker/
  app/main.py                 FastAPI app (jobs, chat, revalidate, health)
  app/cli.py                  `uv run cae run --input ../documents --golden ../golden_records --out ../output`
  core/pipeline.py            LangGraph StateGraph (one graph per document, fan-out per run)
  core/parsing/               registry + handlers (pdf, ocr, office, email, iso20022, mt564, zip)
  core/llm/ollama_client.py   chat with format=schema + logprobs; token↔span alignment
  core/classify.py            Laya classification + keyword cross-check + conflict detection
  core/llm/laya_client.py     Laya decision model (calibrated event-type probabilities)
  core/extract.py             per-type Pydantic schemas → JSON-schema-constrained extraction
  core/grounding.py           value → source span (exact / normalized / fuzzy), bbox mapping
  core/rules/                 GR-*, ID-*, DT-*, AM-*, RT-*, CL-* (pure functions + tests)
  core/confidence.py          fusion formula (§4 of spec)
  core/routing.py             policy.yaml → decision + machine reasons
  agents/copilot_investigator.py   Copilot SDK session, custom tools, verdict parsing
  agents/chat_agent.py        run-scoped chat (read tools + propose_correction)
  agents/tools.py             tool definitions shared by both agents
  ports/                      ExtractorLLM, Investigator, BlobStore, EventSink (local + AWS adapters)
  config/policy.yaml          thresholds, rule severities, profiles (case | production)
  schemas/                    JSON Schema of the output record
  tests/                      unit (rules), golden eval (8 docs), contract tests
```

**Copilot tools** (custom, typed with Pydantic; Copilot's built-in shell/file/edit tools are **denied** by the permission handler so documents can't trigger side effects through prompt injection):

| Tool | Purpose |
|---|---|
| `search_document(query, top_k)` | Semantic + lexical search over the parsed text, returns spans with page/bbox |
| `get_page_image(page, region?)` | Returns a page/region image for visual re-reading (scans) |
| `lookup_golden_record(isin?, ticker?, cnpj?, name?)` | Exact + fuzzy lookup in the active golden set |
| `check_dates(record)` / `check_amounts(record)` / `check_ratio(record)` | Runs the deterministic rule sets |
| `next_trading_day(date)` / `is_business_day(date)` | B3 calendar |
| `validate_identifier(kind, value)` | ISIN / CNPJ / ticker checks |
| `annotate_field(field, verdict, confidence, evidence_refs, note)` | Writes an annotation. The worker re-verifies cited evidence |
| `route_to_human(field?, reason, justification)` | Explicit escalation |
| *(chat only)* `get_run_summary`, `get_record(record_id)`, `list_exceptions`, `propose_correction(record_id, field, value, justification)` | `propose_correction` creates a **pending** correction the user must confirm in the UI; it's never auto-applied |

## 8. Frontend (UX)

VS Code-like workspace, **blue** internal theme (`#0B3D91` header, `#1F6FEB` accents, `#F3F6FB` panes), resizable 3 columns, keyboard-navigable, dark mode toggle.

```
┌───────────────────────────────────────────────────────────────────────────────────────────┐
│ ◆ Corporate Actions Agent        Run #12 ● running            [mode: Dev]   👤 octocat ▾ │
├──────────────────────┬──────────────────────────┬─────────────────────────────────────────┤
│ DOCUMENTS        ⤒ + │ GOLDEN RECORDS     ⤒ v3▾ │ COPILOT                [Dashboard|Chat] │
│ ┌──────────────────┐ │ Set: default (12 rows)   │ ┌ not signed in ───────────────────────┐ │
│ │ Drop files here  │ │ ┌──────┬──────┬───────┐  │ │  [Sign in with GitHub] (device code) │ │
│ │ pdf docx xlsx csv│ │ │emissor│isin │ticker │  │ │  or paste a PAT ▸                     │ │
│ │ eml msg xml md … │ │ ├──────┼──────┼───────┤  │ └──────────────────────────────────────┘ │
│ └──────────────────┘ │ │ …    │ …    │ …     │  │ ── after sign-in: Dashboard ──────────── │
│ ▸ 01_energetica.pdf ✓│ └──────┴──────┴───────┘  │ ingest ✓ → parse ✓ → classify ● → …     │
│ ▸ 05_aurora.pdf    ⚠ │ [Upload CSV] [Validate]  │ ┌ matrix: doc × stage (Actions style) ┐ │
│ ▸ 07_telecom.pdf   ⟳ │ schema ✓ 0 errors        │ │ 01 ✓✓✓✓✓✓   05 ✓✓✓✓⚠✋   07 ✓⟳·····  │ │
│ [Run ▶]              │                          │ └ click a box → streamed logs ─────────┘ │
└──────────────────────┴──────────────────────────┴─────────────────────────────────────────┘
```

- **Column 1, Documents:** drag & drop of any supported format (§8 of spec), list with type icon, size, hash, per-document status badge, preview (PDF.js / image / text / table), remove.
- **Column 2, Golden Records:** default set preloaded from `golden_records/golden records.csv`. The user can upload their own CSV (column mapping + schema validation + diff vs. the previous version). Versioned; one active set per run.
- **Column 3, Copilot panel** (state machine `signedOut → signingIn → signedIn`):
  - *Signed out:* Device Flow card (code + copy + "open GitHub" + countdown) and a collapsible PAT form.
  - *Dashboard* (GitHub Actions style): run header (status, duration, trigger, golden set version), a **stage graph** (`Ingest → Parse/OCR → Classify → Extract → Validate → Investigate → Route → Report`) where each box shows a status icon (queued ◌, running ⟳, success ✓, warning ⚠, needs-human ✋, failed ✗) and duration. A **matrix** shows documents × stages. Clicking a box opens streamed logs (collapsible groups, like Actions).
  - *Chat:* Copilot chat scoped to the run (markdown, tool-call chips, citations that open the document at the evidence span). On completion the agent posts a summary: counts per decision, **missing data**, **uncertain fields with reasons**, and download links.
  - Switch with a segmented control `[Dashboard | Chat]`, available after sign-in.
- **Completion pop-up:** modal with the decision summary, a *Download all (.zip)* button (JSONs + `exceptions_report.md/.csv` + `run_manifest.json`), per-file downloads, and *Open review queue*.
- **Human review modal:** opened from the review queue or any *Human review* badge.
  - *Resolve* tab: each review reason explained in plain language, suggested replies, and a mini chat. The analyst types the fix; the worker's review assistant (`POST /v1/reviews/assist`, Copilot, no tools) returns a proposal (approve / reject / set field values), which the analyst applies with one click through the normal resolve endpoint (revalidated by the rules, kept in the audit trail).
  - *Details* tab: per flagged field, shows value, confidence breakdown, evidence snippet (with highlight), rule results, and Copilot annotation. Actions: Approve / Correct (with justification) / Reject. Corrections trigger worker revalidation, and the artifacts are regenerated as a new version.

## 9. Observability & quality

- **OpenTelemetry everywhere:** .NET (ServiceDefaults), Python (`opentelemetry-instrumentation-fastapi`, Copilot SDK `[telemetry]` extra), browser (fetch instrumentation). Traces show up in the Aspire dashboard, and a single `trace_id` is stored in each record's `audit`.
- **Structured logs:** Serilog (backend) and structlog (worker), both with secret redaction.
- **Tests:** worker `pytest` (rules unit tests, golden eval on the 8 docs, schema contract tests), backend xUnit for the core flows, frontend Vitest + a Playwright smoke test.
