# Corporate Actions Agent — Planning Pack

Planning documents for the **BTG Pactual Asset Servicing — AI Dev case**: a code-first agent that identifies, classifies, extracts, validates, and reports on corporate-action notices (*avisos aos acionistas*). It produces one auditable JSON per document plus a short exceptions report, and routes uncertainty to a human.

## Documents

| # | Document | What it covers |
|---|----------|----------------|
| 1 | [Implementation plan](./01-implementation-plan.md) | Phases 0 → 10, tasks, deliverables, acceptance criteria, critical path to the case deadline |
| 2 | [Domain & output specification](./02-domain-and-output-spec.md) | Event taxonomy, fields per type, coherence rules, confidence model, routing policy, output JSON schema, expected result per sample document |
| 3 | [Local architecture](./03-local-architecture.md) | Three services + Aspire; start options (environment, models, data, switches) and teardown; Development vs Production-style resources; auth; APIs; data model; worker internals; UI |
| 4 | [Workflow (BPMN)](./04-workflow-bpmn.md) | BPMN diagrams (environment start/teardown, run, per-document with both pipeline modes) + every case scenario (happy path, conflicts, OCR, missing data, failures, cancel, human review, pipeline modes and environment profiles) |
| 5 | [AWS architecture](./05-aws-architecture.md) | How to run everything natively on AWS with **Amazon Bedrock as the only AI provider**, both pipeline modes included, and how each local option maps to AWS (CDK, CodePipeline, e2e) |
| 6 | [Telemetry page](./06-telemetry.md) | Metrics page (documents, data quality, Copilot token/AI-credit cost, cost per document, time to done): definitions + implementation phases. **Implemented** (§5) |
| 7 | [Laya as the classifier](./07-laya-pipeline.md) | Laya becomes the classifier (Llama keeps extraction); probe results that ruled out Laya for field extraction |
| 8 | [Pipeline modes and model selection](./08-pipeline-modes.md) | Hybrid (Laya + Ollama + Copilot) vs Copilot-only mode, a model chooser per LLM step, diagrams and evaluation |
| 9 | [Code guide](./09-code-guide.md) | The codebase at a macro level, per service (frontend, backend, AI worker): folder-structure diagrams with design decisions, every file and key symbol as a clickable link, flowcharts of the main workflows, and "where do I change…?" |
| 10 | [Security hardening](./10-security.md) | **Implemented** (S0–S3): encryption at rest (documents, golden records, output JSONs), per-user access tokens (later removed in favour of OAuth, 12 U6) and the MCP server hosting, document size limit; current findings, phases and decisions |
| 11 | [MCP interface](./11-mcp-interface.md) | **Implemented** (M0–M4, most of M5, M6 harness). Run the whole workflow from any MCP client (`execute-workflow` at `/mcp`), storing everything like a normal run; AI steps are handed to the client's own provider as delegated tasks (results + instructions + schema), page images, local outputs, telemetry tool (MCP-local executions reported as client-side); sign-in with Mantis OAuth only (12); §17 lists the deviations |
| 12 | [Accounts, per-user data and OAuth](./12-accounts-oauth.md) | **U1 + U3 implemented** (accounts, Mantis OAuth device flow, the new `mantis -auth` / `-logout`); **U2 per-user data implemented with 13**; **U4 MCP authorization implemented** (OAuth sign-in for MCP clients, VS Code without a token); **U6 implemented** (personal tokens removed: OAuth only; the `mantis-mcp` code sign-in for MCP clients without a browser). A Mantis account per user (email + password, open sign-up, password recovery through Gmail; GitHub only linked for Copilot), every user sees only their own data, Mantis as an OAuth server: device code (URL + code) for the `mantis` CLI and for MCP clients without a browser, the browser flow and an *Install in VS Code* button for MCP; standalone `mantis -simple`; phases U0–U6 |
| 13 | [Runs and executions](./13-runs-and-executions.md) | **Implemented** (R0–R4; §16 lists the deviations). A run is a container that owns its documents and is executed many times (history of executions); golden records are the account's library, picked per run; every account sees only its own data (12 U2); MCP tools to create runs, send documents and golden records, execute remotely or read everything and execute locally (results verified and stored); `mantis -runs`, `-r -in <run>` |

Diagrams (open with [draw.io](https://app.diagrams.net) or the VS Code *Draw.io Integration* extension):

- [diagrams/local-architecture.drawio](../docs/diagrams/local-architecture.drawio): page 1 Development (models and data profiles), page 2 Production-style (containers)
- [diagrams/workflow-environment-bpmn.drawio](../docs/diagrams/workflow-environment-bpmn.drawio): start script with every option → AppHost (page 1) and teardown (page 2)
- [diagrams/workflow-run-bpmn.drawio](../docs/diagrams/workflow-run-bpmn.drawio): run-level orchestration (operator → frontend → backend → worker → human), with Run settings, cancel and the review assistant
- [diagrams/workflow-document-bpmn.drawio](../docs/diagrams/workflow-document-bpmn.drawio): per-document subprocess (parse → classify → extract → validate → Copilot double-check → route), Hybrid vs Copilot-only branches
- [diagrams/document-journey.drawio](../docs/diagrams/document-journey.drawio): **document journey**, the path of one notice from upload to decision across frontend, backend, worker, models and storage, with the technology used at each step
- [diagrams/aws-architecture.drawio](../docs/diagrams/aws-architecture.drawio): page 1 runtime, page 2 delivery and local options → AWS

## Stack at a glance

| Concern | Choice |
|---|---|
| Orchestration (local) | **.NET Aspire** AppHost, started by `scripts/start.*`: environment **Development** or **Production-style**, models **Local + Copilot** or **Copilot only**, data **No data** or **Initial data** |
| Frontend | **React + TypeScript** (Vite), VS Code-like 3-column workspace, blue internal-tool theme |
| Backend | **ASP.NET Core (.NET 10)** Minimal APIs + SignalR + **EF Core** (migrations tracked in git) |
| Database | **SQLite** (Development) / **PostgreSQL** container (Production-style) |
| AI worker | **Python 3.12**, FastAPI, **LangGraph**, **GitHub Copilot SDK** (`github-copilot-sdk`) |
| Pipeline modes | **Hybrid**: **Laya** (open-source decision model, calibrated, non-generative) classifies, **Llama via Ollama** extracts with **token logprobs** → per-field confidence, Copilot double-checks uncertain documents · **Copilot only**: Copilot classifies and extracts (no local models) |
| Investigator / chat / review assistant | **GitHub Copilot** (via Copilot SDK), model per step; custom validation tools only, Copilot built-in shell/file tools disabled |
| Document parsing | Format registry with magic-byte detection: pypdfium2, Office / e-mail / HTML / text parsers, ZIP expansion, **RapidOCR** for scans |
| Auth | **Mantis accounts** (email + password, ASP.NET Core Identity); **Mantis OAuth** (OpenIddict) only: device flow for the `mantis` CLI and for MCP clients without a browser (`mantis-mcp`), authorization code + PKCE for VS Code; GitHub (Device Flow or fine-grained PAT) only **linked** for Copilot |
| Cloud target | AWS: CloudFront/S3, Cognito, ALB, ECS Fargate, SQS, Aurora PostgreSQL, S3, **Bedrock** (Llama via Custom Model Import for Hybrid logprobs + Converse models per step for the Bedrock-only mode, investigator, chat and review assistant), CDK + CodePipeline with the e2e suite |

## Guiding principles

1. **Never invent a value.** Every extracted value must be grounded in a source span (page, bbox, text offsets). If there's no evidence, the value is `null` with an explicit status.
2. **Deterministic rules beat the LLM.** An LLM (Llama or Copilot) can *raise* confidence only by citing evidence. It can **never clear** a failed deterministic rule (for example, payment before the record date).
3. **Every number is explainable.** Confidence is decomposed into its components (logprob, evidence match, OCR quality, validation, investigation) so an operator can audit it without reopening the PDF.
4. **Lightweight and portable.** Runs on a laptop (SQLite + Ollama) and maps 1:1 to containers and then to AWS through ports/adapters.
5. **Case deliverable first.** The CLI pipeline that produces `output/*.json` + `exceptions_report.md` is the critical path. The UI/backend platform is built on top of it.
