# Architecture

A short guide to what each part of the **Corporate Actions Agent** does, locally and on AWS. Detailed planning lives in [planning/](./planning/README.md).

## What the system does

It reads corporate-action notices (PDF, scans, Office files, e-mails, …) and, for each document:

1. **Parses** it into text with positions (OCR when there is no text layer).
2. **Classifies** the event type (dividend, JCP, bonus, reverse split, …) with **Laya**, an open-source *decision model* that returns calibrated probabilities instead of text, guarded by a deterministic keyword classifier (legal/tax markers). No generative model is involved.
3. **Extracts** the fields (issuer, ISIN, ticker, dates, amounts, ratio, currency) with Llama, keeping a **per-token confidence** (logprobs).
4. **Grounds** each value in the source text, so nothing invented survives.
5. **Validates** against `golden_records.csv` and coherence rules (dates, gross × IRRF = net, ratios).
6. **Investigates** low-confidence or failing fields with an LLM agent that calls the same validation tools.
7. **Routes**: `AUTO_APPROVED`, `APPROVED_WITH_NOTES`, `HUMAN_REVIEW` (with justification), or `REJECTED`.
8. **Emits** one JSON per document + `exceptions_report.md/.csv` + `run_manifest.json`.

Diagram of this path, with the technology at each step: [planning/diagrams/document-journey.drawio](./planning/diagrams/document-journey.drawio).

## Local version

```
Browser ──► Frontend (React) ──REST/SignalR──► Backend (.NET) ──HTTP──► AI Worker (Python) ──► Ollama (Llama)
                                                  │    ▲ callbacks          ├──► Laya (in-process, CPU)
                                                  ▼    │                    └──► GitHub Copilot (Copilot SDK)
                                           SQLite / PostgreSQL + blob store
                         all started by the Aspire AppHost (Dev or Production-style mode)
```

| Component | Folder | Function |
|---|---|---|
| **Aspire AppHost** | `aspire/AppHost` | One command to start everything. Asks for **Dev** (SQLite, native processes) or **Production-style** (all containers, PostgreSQL). Wires connection strings, health checks, and the dashboard |
| **Aspire ServiceDefaults** | `aspire/ServiceDefaults` | OpenTelemetry, health endpoints, and resilience defaults for .NET services |
| **Frontend** | `frontend/` | React + TypeScript, VS Code-like 3 columns: **Documents** (upload any format; the eye button previews a document in place of the list, including the text the agent extracts), **Golden Records** (default or custom CSV), **Copilot** panel (sign-in → Actions-style dashboard ⇄ chat; clicking a job cell shows a plain-language summary of what passed, failed or was uncertain, with the raw log one click away). Completion pop-up with downloads, a **human review modal** (*Resolve*: problems in plain language + a mini chat where the analyst types the fix and Copilot prepares a proposal to apply; *Details*: every flagged field with evidence and manual corrections), and a **Telemetry** page (header button): documents, confident vs. uncertain data, AI credits/tokens/est. USD, cost per document, processing time and time to done |
| **Backend** | `backend/` | ASP.NET Core (.NET 10). GitHub Device Flow / PAT sign-in (token encrypted), uploads, golden-record sets, runs, review tasks, artifacts, chat proxy, SignalR live events. **EF Core** with tracked migrations for SQLite and PostgreSQL |
| **AI Worker** | `ai-worker/` | Python 3.12 + FastAPI. The agent pipeline (LangGraph), parsers/OCR, Llama client, rules engine, Copilot investigator and chat agent, report writers. Also a **CLI** (`cae run`) that works without the UI |
| **Ollama** | host or container | Runs the open-source **Llama** model locally. JSON-schema-constrained output with token logprobs |
| **Laya** | inside the AI worker | Open-source decision model ([convaiinnovations/laya](https://huggingface.co/convaiinnovations/laya), Apache-2.0, multilingual checkpoint). **The event-type classifier**: scores the type in one forward pass (~1 s on CPU) and returns a probability per option. It never generates text, so it cannot invent values. Temperature-calibrated on labeled documents |
| **GitHub Copilot** | external | Investigator + chat via the **Copilot SDK**, with the user's token. Only our custom tools are allowed; built-in shell/file tools are denied |
| **Database** | `data/app.db` (Dev, initial data) · `data/clean/<timestamp>/app.db` (Dev, no data, recreated each start) / Postgres | Users, credentials, golden sets, documents, runs, steps, records, field results, validations, annotations, review tasks, corrections, chat, audit, **AI usage** (one row per LLM call: tokens, AI credits, model, purpose; feeds `/api/telemetry/*`) |
| **Blob store** | `data/blobs` / SeaweedFS (S3) | Uploaded documents and generated artifacts |

### Inside the AI worker

| Module | Function |
|---|---|
| `core/parsing` | Detects the real file type and converts any format into `ParsedDocument` (pages, lines, bbox, OCR confidence) |
| `core/llm` | Ollama client (structured JSON + logprobs, maps tokens to each JSON value to compute confidence) and the Laya client (lazy load, temperature calibration from `config/laya_calibration.json`) |
| `core/classify`, `core/extract` | Event-type classification (Laya decides; keyword legal/tax markers cross-check it; title/body conflict) and per-type field extraction (Llama) |
| `core/grounding` | Finds each value's evidence span in the source. No evidence = not `EXTRACTED` |
| `core/rules` | Deterministic validation rules (`GR-*`, `ID-*`, `DT-*`, `AM-*`, `RT-*`, `CL-*`), also exposed as agent tools |
| `core/confidence`, `core/routing` | Combine confidence components; apply `config/policy.yaml` thresholds (0.90) and produce justified decisions |
| `agents/` | Copilot investigator and chat agent, plus shared tool definitions |
| `core/report` | Writes record JSONs, the exceptions report, and the manifest |

### Why Laya classifies and Llama extracts

Laya cannot extract free values like dates, amounts or ISINs. Its question types are only `choice`, `score` and `noul` (yes/no). In our tests, three candidate-selection framings for dates (choice over all dates, yes/no per date, role classification per date) reached at most 63% accuracy, versus 100% for Llama. So **Laya classifies** and **Llama extracts** ([planning/07](./planning/07-laya-pipeline.md)):

- The label comes from Laya; its temperature-calibrated probability is the classification confidence.
- The keyword classifier (legal/tax markers) cross-checks it. Any disagreement multiplies the confidence by 0.7, so the document goes to Copilot investigation, then to a human if still uncertain.
- When Laya is not confident (< 0.90) and strong body markers point elsewhere, the markers set the label (e.g. a JCP legal basis beats a "Dividendos" title, doc 03), still with a low confidence.
- Raw Laya is over-confident (doc 03: DIVIDENDO at 0.99 when it is JCP). `tests/eval/calibrate_laya.py` fits a temperature on the labeled documents plus label-preserving variants. Refit it after changing the question or the checkpoint.
- If Laya is unavailable (or `CAE_LAYA=0`), the keyword markers decide with a capped confidence (0.6), so every document is investigated.

### Pipeline modes

That is the default **Hybrid** mode. A **Copilot-only** mode replaces Laya and Ollama with Copilot for classification and extraction (`agents/copilot_pipeline.py`; RapidOCR still reads scans). The same keyword guard, grounding, rules and routing apply; because Copilot exposes no token probabilities, its self-reported confidence is capped at 0.90 unless corroborated. The mode and the model of every LLM step (classify, extract, investigate, chat, review assistant) are chosen in *Run settings* and stored with each run and record ([planning/08](./planning/08-pipeline-modes.md)).

## AWS version

```
Users ─► CloudFront + WAF ─► S3 (SPA)
                         └─► internal ALB ─► ECS Fargate: Backend ─► Aurora PostgreSQL
                                                     │  ▲               ElastiCache (SignalR)
                                              SQS jobs  SQS events
                                                     ▼  │
                                             ECS Fargate: AI Worker ─► Amazon Bedrock (Llama CMI + investigator)
                                              (Laya in-process)     └► S3 documents / artifacts
          VPC with private subnets only; every AWS API reached through VPC endpoints (no internet egress)
```

| Local piece | AWS replacement | Why |
|---|---|---|
| Vite / nginx | **S3 + CloudFront + WAF** | Static hosting at the edge, protected |
| GitHub sign-in | **Cognito** (federated to corporate IdP) | No external identity provider |
| Backend process/container | **ECS Fargate** behind **internal ALB** (CloudFront VPC origin) + **ElastiCache** backplane | Managed containers, WebSockets, horizontal scale |
| HTTP job dispatch / callbacks | **SQS** `runs-jobs` / `runs-events` (+ DLQs) | Durable, retryable, autoscaling signal |
| SQLite / Postgres | **Aurora PostgreSQL Serverless v2** | Same EF Core migrations |
| Blob folder / SeaweedFS S3 | **S3** (KMS, versioning, Object Lock) | Durable, auditable artifacts |
| Ollama + Llama | **Bedrock Custom Model Import** (Llama, `return_logprobs`) | Keeps logprob-based confidence |
| Laya (in the worker) | **Same, in-process in the worker task** (weights baked into the ECR image) | A ~650 MB encoder running on CPU. It is not an external provider, and no internet egress is needed |
| GitHub Copilot | **Bedrock Converse** tool-use model (+ Guardrails) | Bedrock is the only AI provider |
| Aspire dashboard | **CloudWatch + X-Ray** (ADOT) | Same OpenTelemetry signals |
| Secrets | **Secrets Manager + KMS** | Managed secrets/encryption |

The code is the same in both environments. Only **adapters** change, selected by configuration: `ExtractorLLM` (Ollama ↔ Bedrock), `Investigator` (Copilot ↔ Bedrock), `BlobStore` (filesystem/SeaweedFS ↔ S3), `JobSource`/`EventSink` (HTTP ↔ SQS).
