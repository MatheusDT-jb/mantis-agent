# Architecture

A short guide to what each part of **Mantis** does, locally and on AWS.

## What the system does

It reads corporate-action notices (PDF, scans, Office files, e-mails, …) and, for each document:

1. **Parses** it into text with positions (RapidOCR when there is no text layer).
2. **Classifies** the event type (dividend, JCP, bonus, reverse split, …). In the default **Hybrid** mode this is **Laya**, an open-source *decision model* that returns calibrated probabilities instead of text. In **Copilot-only** mode a Copilot model decides. Both are guarded by a deterministic keyword classifier (legal/tax markers).
3. **Extracts** the fields (issuer, ISIN, ticker, dates, amounts, ratio, currency): Llama via Ollama with a **per-token confidence** (logprobs) in Hybrid mode, or a Copilot model (self-reported confidence, capped) in Copilot-only mode.
4. **Grounds** each value in the source text, so nothing invented survives.
5. **Validates** against `golden_records.csv` and coherence rules (dates, gross × IRRF = net, ratios).
6. **Double-checks** low-confidence or failing fields with a Copilot agent that calls the same validation tools (when the account has GitHub linked for Copilot and the double-check is on).
7. **Routes**: `AUTO_APPROVED`, `APPROVED_WITH_NOTES`, `HUMAN_REVIEW` (with justification), or `REJECTED`.
8. **Emits** one JSON per document + `exceptions_report.md/.csv` + `run_manifest.json`.

Diagrams: the path of one document with the technology at each step in [document-journey.drawio](./docs/diagrams/document-journey.drawio); BPMN workflows for the [environment](./docs/diagrams/workflow-environment-bpmn.drawio), the [run](./docs/diagrams/workflow-run-bpmn.drawio) and [each document](./docs/diagrams/workflow-document-bpmn.drawio).

## Local version

Diagram: [local-architecture.drawio](./docs/diagrams/local-architecture.drawio) (page 1 Development, page 2 Production-style).

```
scripts/start ─► Aspire AppHost (--mode Dev|Prod  --data Clean|Initial  --models Local|Copilot)
Browser ──► Frontend (React) ──REST/SignalR/SSE──► Backend (.NET) ──HTTP──► AI Worker (Python) ──► Ollama (Llama, Hybrid)
mantis CLI ──OAuth token──► /api ───────────────────┤ │    ▲ callbacks          ├──► Laya (in-process, Hybrid)
MCP client ──OAuth token──► /mcp ───────────────────┘ │    │                    └──► GitHub Copilot (Copilot SDK)
                                                      ▼    │
                                               SQLite / PostgreSQL + blob store (encrypted at rest)
```

Every screen and every `/api` call needs a **Mantis account** (email + password; the email is confirmed by a link).
The backend is also the **OAuth server** of the `mantis` CLI and of MCP clients. GitHub is not the sign-in: an account
links a GitHub account only to use Copilot.

| Component | Folder | Function |
|---|---|---|
| **Start / stop scripts** | `scripts/` | `start.ps1` / `.sh` / `.cmd`: ask (or take) the **environment** (Development \| Production-style), the **models** (Local models + Copilot \| Copilot only) and the **data** (No data \| Initial data). They check and install prerequisites, offer toolchain updates, **stop the environment already running** for this checkout, set up dependencies and start the AppHost. `destroy.*` tears everything down (`-DryRun`, `-Keep*`) |
| **Aspire AppHost** | `aspire/AppHost` | Builds the resource graph for the chosen profile: **Development** (SQLite, native processes, host Ollama) or **Production-style** (all containers: PostgreSQL, SeaweedFS S3, Ollama, migrator, nginx :8088). Passes the data and models profiles to the services. Dashboard with OpenTelemetry |
| **Aspire ServiceDefaults** | `aspire/ServiceDefaults` | OpenTelemetry, health endpoints, and resilience defaults for .NET services |
| **Frontend** | `frontend/` | React + TypeScript. **Sign-in page** (sign in, create an account and confirm the email, forgot / reset password), the **run bar** (pick, create, rename, archive, restore runs) and the **Your account** window (profile, password, GitHub and Copilot, connected devices with the *VS Code (MCP)* install card, delete the account); the `/device` and `/authorize` pages approve the `mantis` CLI and MCP clients. VS Code-like 3 columns: **Documents** of the selected run (upload any format; the eye button previews a document in place of the list, including the text the agent extracts), **Golden Records** (the account's library; the set the run uses), **Copilot** panel (link GitHub → Actions-style dashboard ⇄ chat; clicking a job cell shows a plain-language summary). **Run settings** (pipeline Hybrid \| Copilot only, model per step, Copilot double-check, rules profile), completion pop-up with downloads, **human review modal** (*Resolve*: plain language + review assistant; *Details*: field by field), a **Telemetry** page (documents, data quality, AI credits/tokens/est. USD, cost per document, time to done; documents executed locally by an MCP client are marked, since the client never sends their cost) and the welcome tour. Model-written text never loads images, and the app sends a Content-Security-Policy |
| **Backend** | `backend/` | ASP.NET Core (.NET 10). **Mantis accounts** (ASP.NET Identity: email + password, email confirmation, breached-password check, PBKDF2-SHA512 hash encrypted at rest, lockout, reset by email) and its own **OAuth server** (OpenIddict: device flow for the `mantis` CLI and for MCP clients without a browser, authorization code + PKCE for VS Code, reference tokens bound to `/api` or `/mcp`, connected devices). GitHub linked per account for Copilot (token encrypted). Runs that own their documents and are executed many times (execution #n, mode checks, cancel), golden-record library per account, per-account data isolation (EF query filters), uploads + preview text, review tasks + assistant, artifacts, chat proxy (SSE), telemetry, SignalR live events, **encryption at rest** (AES-256-GCM, master key outside `data/`), `/api/status` (mode, data, models). **EF Core** with tracked migrations for SQLite and PostgreSQL |
| **MCP server** | `backend/Cae.Backend/Mcp` | `/mcp` (official C# MCP SDK, Streamable HTTP, **Mantis OAuth only**: VS Code signs in with authorization code + PKCE, clients without a browser with the `mantis-mcp` device flow; tokens bound to `/mcp`; fixed port 8765 in Development, `:8088/mcp` in Production-style). Runs are built and executed with tools (`create-run`, `add-documents`, or `add-documents-from-paths` / `upload-golden-records` with `csv_path` to read files of the same machine; `execute-run`; `execute-workflow` as a one-call shortcut) on the same pipeline and storage as the UI, or **executed locally** by the client's own model (`get-local-execution-kit`, `submit-local-results`: verified by the server and stored as an execution); AI steps are handed to the client's own provider as **delegated tasks** (`DelegationService`), answered with `submit-task-result` and applied by the worker with the same checks as a Copilot answer; investigation tools, outputs, records, reviews, telemetry |
| **AI Worker** | `ai-worker/` | Python 3.12 + FastAPI. The agent pipeline (LangGraph), parsers/OCR, Laya and Ollama clients, rules engine, Copilot agents (Copilot-only classifier/extractor, investigator, chat, review assistant), the verification of results executed by an MCP client (`/v1/records/verify`), report writers, AI usage capture, preview. Also the **`mantis` command** (`ai-worker/app/mantis_cli`): runs the workflow through the app (`-r`) or entirely on the machine with Copilot (`-simple -r`), signs in with the device flow (`-auth`, `-logout`), lists runs (`-runs`), shows telemetry (`-tel`) and sets the app address (`-set-url`); and developer tools (`python -m app.devtools run / eval`) |
| **Ollama** | host (Development) / container (Production-style) | Runs the open-source **Llama** model locally for Hybrid extraction. JSON-schema-constrained output with token logprobs. Not used with *Copilot only* |
| **Laya** | inside the AI worker | Open-source decision model ([convaiinnovations/laya](https://huggingface.co/convaiinnovations/laya), Apache-2.0, multilingual checkpoint). **The Hybrid event-type classifier**: scores the type in one forward pass (~1 s on CPU) and returns a probability per option. It never generates text, so it cannot invent values. Temperature-calibrated on labeled documents. Not loaded with *Copilot only* |
| **GitHub Copilot** | external | Via the **Copilot SDK** with the token of the GitHub account linked to the Mantis account, model chosen per step: Copilot-only classification + extraction, the double-check investigator, the chat and the review assistant. Only our custom tools are allowed; built-in shell/file tools are denied |
| **Database** | `data/app.db` (Initial data) · `data/clean/<timestamp>/app.db` (No data, recreated each start) / PostgreSQL | Accounts (Identity) and their OAuth applications, grants and tokens (OpenIddict), linked GitHub credentials, golden sets, documents, runs and executions (+ pipeline mode and models), steps, records, review tasks, corrections, chat, audit, **AI usage** (one row per AI call: tokens, AI credits, model, purpose; feeds `/api/telemetry/*`). Crucial columns (golden records, outputs, password hashes, logs, audit data) are encrypted |
| **Blob store** | `data/blobs` / SeaweedFS (S3) | Uploaded documents and generated artifacts, encrypted per file |
| **Account emails** | Gmail (SMTP) | Email confirmation and password reset. Without Gmail, Development writes them to the backend log and `data/dev-mail/`; Production-style sends nothing (no reset, no confirmation) and never logs a link |
| **End-to-end tests** | `e2e/` (local only, git-ignored) | Playwright (Edge) suites for the application, every start-script switch, the `mantis` CLI and the MCP server; writes `e2e/report/e2e-report.html` |

### Inside the AI worker

| Module | Function |
|---|---|
| `core/parsing` | Detects the real file type and converts any format into `ParsedDocument` (pages, lines, bbox, OCR confidence); expands ZIP files and e-mail attachments |
| `core/llm` | Ollama client (structured JSON + logprobs, maps tokens to each JSON value to compute confidence) and the Laya client (lazy load, temperature calibration from `config/laya_calibration.json`) |
| `core/classify`, `core/extract` | Event-type classification (Laya or Copilot decides; keyword legal/tax markers cross-check it; title/body conflict) and per-type field extraction (Llama or Copilot) |
| `core/grounding` | Finds each value's evidence span in the source. No evidence = not `EXTRACTED` |
| `core/rules` | Deterministic validation rules (`GR-*`, `ID-*`, `DT-*`, `AM-*`, `RT-*`, `CL-*`), also exposed as agent tools |
| `core/confidence`, `core/routing` | Combine confidence components; apply `config/policy.yaml` thresholds (0.90, rules profile *case* \| *production*) and produce justified decisions |
| `core/pipeline`, `core/runner` | LangGraph graph per document (cancel check before every stage), documents of a run one at a time, events / records / artifacts posted to the backend |
| `core/usage` | Captures every AI call (Copilot `assistant.usage`, Ollama, Laya) for the Telemetry page and `audit.llm_usage` |
| `agents/` | Copilot-only classifier/extractor, investigator, chat agent, review assistant, plus shared tool definitions; `agents/client.py` hands the same steps to an MCP client (task packets, answers parsed like Copilot's) |
| `core/snapshot` | JSON snapshot of a document paused on a delegated step, so the stateless worker resumes it from that stage |
| `core/report` | Writes record JSONs, the exceptions report, and the manifest |

### Why Laya classifies and Llama extracts

Laya cannot extract free values like dates, amounts or ISINs. Its question types are only `choice`, `score` and `noul` (yes/no). In our tests, three candidate-selection framings for dates (choice over all dates, yes/no per date, role classification per date) reached at most 63% accuracy, versus 100% for Llama. So **Laya classifies** and **Llama extracts**:

- The label comes from Laya; its temperature-calibrated probability is the classification confidence.
- The keyword classifier (legal/tax markers) cross-checks it. Any disagreement multiplies the confidence by 0.7, so the document goes to Copilot investigation, then to a human if still uncertain.
- When Laya is not confident (< 0.90) and strong body markers point elsewhere, the markers set the label (e.g. a JCP legal basis beats a "Dividendos" title, doc 03), still with a low confidence.
- Raw Laya is over-confident (doc 03: DIVIDENDO at 0.99 when it is JCP). `tests/eval/calibrate_laya.py` fits a temperature on the labeled documents plus label-preserving variants. Refit it after changing the question or the checkpoint.
- If Laya is unavailable (or `CAE_LAYA=0`), the keyword markers decide with a capped confidence (0.6), so every document is investigated.

### Pipeline modes

That is the default **Hybrid** mode. A **Copilot-only** mode replaces Laya and Ollama with Copilot for classification and extraction (`agents/copilot_pipeline.py`; RapidOCR still reads scans). The same keyword guard, grounding, rules and routing apply; because Copilot exposes no token probabilities, its self-reported confidence is capped at 0.90 unless corroborated. The mode and the model of every LLM step (classify, extract, investigate, chat, review assistant) are chosen in *Run settings* and stored with each run and record.

An environment started with **`-Models Copilot`** has no local models at all: the worker skips Ollama and never loads Laya, the UI locks Run settings to Copilot only, and Hybrid runs are rejected.

## AWS version

Diagram: [aws-architecture.drawio](./docs/diagrams/aws-architecture.drawio) (page 1 runtime, page 2 delivery and how each local option maps). Each service and its role: [docs/aws-services.md](./docs/aws-services.md).

```
Users ─► CloudFront + WAF ─► S3 (SPA)                 Cognito (corporate IdP)
                         └─► internal ALB ─► ECS Fargate: Backend ─► Aurora PostgreSQL (+ AI usage, cancel flag)
                                                     │  ▲       │       ElastiCache (SignalR)
                                              SQS jobs  SQS events   Service Connect (chat, assistant, preview)
                                                     ▼  │       ▼
                                             ECS Fargate: AI Worker ─► Bedrock: Llama via Custom Model Import (Hybrid)
                                       (RapidOCR, Laya in-process)  ├► Bedrock Converse (model per step: investigate,
                                                                    │   chat, review assistant; Bedrock-only classify + extract)
                                                                    └► S3 documents / artifacts
          VPC with private subnets only; every AWS API reached through VPC endpoints (no internet egress)
```

| Local piece | AWS replacement | Why |
|---|---|---|
| Vite / nginx | **S3 + CloudFront + WAF** | Static hosting at the edge, protected |
| Mantis accounts + OAuth server (email + password, email confirmation, device flow, PKCE) | **Cognito** (federated to corporate IdP; sign-up, confirmation and reset are the IdP's); Bedrock is called with the worker's IAM role | Corporate identity, no per-user AI token |
| Backend process/container | **ECS Fargate** behind **internal ALB** (CloudFront VPC origin) + **ElastiCache** (SignalR backplane and the state that is in memory locally: rate limits, session-stamp cache) | Managed containers, WebSockets, horizontal scale |
| HTTP job dispatch / callbacks | **SQS** `runs-jobs` / `runs-events` (+ DLQs); sync calls over **ECS Service Connect** | Durable, retryable, autoscaling signal |
| In-memory cancel flag | Cancel flag in **Aurora**, checked before every stage | Works with many worker tasks |
| SQLite / Postgres | **Aurora PostgreSQL Serverless v2** (migrator and seed as one-off ECS tasks) | Same EF Core migrations |
| Blob folder / SeaweedFS S3 | **S3** (KMS, versioning, Object Lock) | Durable, auditable artifacts |
| Ollama + Llama (Hybrid extraction) | **Bedrock Custom Model Import** (Llama, `return_logprobs`) | Keeps logprob-based confidence |
| Laya (Hybrid classifier) | **Same, in-process in the worker task** (weights baked into the ECR image) | A ~650 MB encoder running on CPU. Not an external provider, no internet egress |
| GitHub Copilot (Copilot-only pipeline, investigator, chat, review assistant) | **Bedrock Converse** (tool use, model per step) + **Guardrails** | Bedrock is the only AI provider |
| `-Models Local \| Copilot` | CDK context `models=hybrid \| bedrock` (bedrock: no CMI copy, no Laya, Hybrid rejected) | Same switch, as a deployment choice |
| Telemetry (AI credits) | Bedrock token usage × per-model price table (USD) + CloudWatch | Same Telemetry page |
| start / destroy scripts, `-Data` | **CDK + CodePipeline** (`cdk deploy` / `cdk destroy`, seed task for dev/staging) | Repeatable environments per account |
| `e2e/` Playwright suite | **CodeBuild** stage against staging | Same tests gate production |
| Aspire dashboard | **CloudWatch + X-Ray** (ADOT) | Same OpenTelemetry signals |
| Secrets (AppHost user secrets: master key, internal key, Gmail) | **Secrets Manager + KMS** | Managed secrets/encryption |

The code is the same in both environments. Only **adapters** change, selected by configuration: extractor (Ollama ↔ Bedrock CMI), Copilot agents (Copilot SDK ↔ Bedrock Converse), `BlobStore` (filesystem/SeaweedFS ↔ S3), job source / event sink (HTTP ↔ SQS).
