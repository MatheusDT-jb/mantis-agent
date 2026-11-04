# Corporate Actions Agent — Planning Pack

Planning documents for the **BTG Pactual Asset Servicing — AI Dev case**: a code-first agent that identifies, classifies, extracts, validates, and reports on corporate-action notices (*avisos aos acionistas*). It produces one auditable JSON per document plus a short exceptions report, and routes uncertainty to a human.

## Documents

| # | Document | What it covers |
|---|----------|----------------|
| 1 | [Implementation plan](./01-implementation-plan.md) | Phases 0 → 10, tasks, deliverables, acceptance criteria, critical path to the case deadline |
| 2 | [Domain & output specification](./02-domain-and-output-spec.md) | Event taxonomy, fields per type, coherence rules, confidence model, routing policy, output JSON schema, expected result per sample document |
| 3 | [Local architecture](./03-local-architecture.md) | Three services + Aspire, Dev vs Production-style modes, auth, APIs, data model, UI layout |
| 4 | [Workflow (BPMN)](./04-workflow-bpmn.md) | BPMN-style diagrams + every case scenario (happy path, conflicts, OCR, missing data, failures, human review) |
| 5 | [AWS architecture](./05-aws-architecture.md) | How to run everything natively on AWS with **Amazon Bedrock as the only AI provider** |
| 6 | [Telemetry page](./06-telemetry.md) | Metrics page (documents, data quality, Copilot token/AI-credit cost, cost per document, time to done): definitions + implementation phases. **Implemented** (§5) |
| 7 | [Laya as the classifier](./07-laya-pipeline.md) | Laya becomes the classifier (Llama keeps extraction); probe results that ruled out Laya for field extraction |
| 8 | [Pipeline modes and model selection](./08-pipeline-modes.md) | Hybrid (Laya + Ollama + Copilot) vs Copilot-only mode, a model chooser per LLM step, diagrams and evaluation |

Diagrams (open with [draw.io](https://app.diagrams.net) or the VS Code *Draw.io Integration* extension):

- [diagrams/local-architecture.drawio](./diagrams/local-architecture.drawio)
- [diagrams/workflow-run-bpmn.drawio](./diagrams/workflow-run-bpmn.drawio): run-level orchestration (operator → frontend → backend → worker → human)
- [diagrams/workflow-document-bpmn.drawio](./diagrams/workflow-document-bpmn.drawio): per-document subprocess (parse → Llama → validation → Copilot → routing)
- [diagrams/document-journey.drawio](./diagrams/document-journey.drawio): **document journey**, the path of one notice from upload to decision across frontend, backend, worker, models and storage, with the technology used at each step
- [diagrams/aws-architecture.drawio](./diagrams/aws-architecture.drawio)

## Stack at a glance

| Concern | Choice |
|---|---|
| Orchestration (local) | **.NET Aspire** AppHost. The start script asks **Dev** or **Production-style** mode |
| Frontend | **React + TypeScript** (Vite), VS Code-like 3-column workspace, blue internal-tool theme |
| Backend | **ASP.NET Core (.NET 10)** Minimal APIs + SignalR + **EF Core** (migrations tracked in git) |
| Database | **SQLite** (Dev mode) / **PostgreSQL** container (Production-style mode) |
| AI worker | **Python 3.12**, FastAPI, **LangGraph/LangChain**, **GitHub Copilot SDK** (`github-copilot-sdk`) |
| Local open-source models | **Laya** (open-source decision model, calibrated, non-generative) **classifies** the event type; **Llama via Ollama** **extracts** fields with **token logprobs** → per-field confidence |
| Investigator / chat | **GitHub Copilot** (via Copilot SDK) with custom validation tools; Copilot built-in shell/file tools are disabled |
| Document parsing | Format registry: fast native parsers first, **Docling** (+ RapidOCR) for layout/scans |
| Auth | **GitHub OAuth Device Flow** (primary) + **Personal Access Token** (fallback) |
| Cloud target | AWS: CloudFront/S3, Cognito, ALB, ECS Fargate, SQS, Aurora PostgreSQL, S3, **Bedrock** (Llama via Custom Model Import for logprobs + Converse/tool-use model as investigator) |

## Guiding principles

1. **Never invent a value.** Every extracted value must be grounded in a source span (page, bbox, text offsets). If there's no evidence, the value is `null` with an explicit status.
2. **Deterministic rules beat the LLM.** An LLM (Llama or Copilot) can *raise* confidence only by citing evidence. It can **never clear** a failed deterministic rule (for example, payment before the record date).
3. **Every number is explainable.** Confidence is decomposed into its components (logprob, evidence match, OCR quality, validation, investigation) so an operator can audit it without reopening the PDF.
4. **Lightweight and portable.** Runs on a laptop (SQLite + Ollama) and maps 1:1 to containers and then to AWS through ports/adapters.
5. **Case deliverable first.** The CLI pipeline that produces `output/*.json` + `exceptions_report.md` is the critical path. The UI/backend platform is built on top of it.
