# 01 — Implementation Plan

Phases are ordered so the **case deliverable** (agent + outputs + README) is done first and the **platform** (backend, UI, Aspire, AWS) is built on top of the same core. Each phase lists tasks, deliverables, and a *Definition of Done* (DoD).

```mermaid
gantt
  title Delivery phases (critical path = Phases 0–5 + README)
  dateFormat  YYYY-MM-DD
  axisFormat  %a %d
  section Case-critical
  P0 Foundations             :p0, 2026-11-04, 1d
  P1 Domain spec + eval set  :p1, after p0, 1d
  P2 Parsing + Llama extract :p2, after p1, 2d
  P3 Validation tools        :p3, after p1, 1d
  P4 Copilot investigator    :p4, after p2, 1d
  P5 Outputs + README        :p5, after p4, 1d
  section Platform
  P6 Backend (.NET)          :p6, after p3, 2d
  P7 Frontend (React)        :p7, after p6, 2d
  P8 Aspire modes            :p8, after p6, 1d
  P9 Hardening + calibration :p9, after p7, 1d
  P10 AWS readiness          :p10, after p9, 1d
```

> Deadline: the case is due **Monday**. If time gets tight, Phases 0–5 plus a README section *"what I decided not to do"* are the minimum. Phases 6–10 are designed (this pack) and can be shown as roadmap/partial work in the live session.

---

## Phase 0 — Foundations

**Goal:** a repository anyone can clone and run.

- [ ] Install prerequisites: .NET 10 SDK, Aspire CLI, `uv` + Python 3.12, Docker Desktop (WSL2 backend), Node 22 (fix PowerShell execution policy or use `npm.cmd`).
- [ ] `git init`, `.gitignore` (data/, output/ except committed results, `.env*`, `*.db`), `.editorconfig`, `.gitattributes`.
- [ ] Repository layout:
  ```
  /aspire/AppHost  /aspire/ServiceDefaults
  /backend/{Api,Domain,Infrastructure,Migrations.Sqlite,Migrations.Postgres,Tests}
  /ai-worker/{app,core,agents,ports,config,schemas,tests}
  /frontend/
  /documents/  /golden_records/  /enunciado/   (given inputs, unchanged)
  /output/     (committed case results)
  /planning/   (this pack)
  /scripts/start.ps1  /scripts/start.sh
  README.md
  ```
- [ ] Create a GitHub OAuth App with **Device Flow enabled** and record its `client_id` as an Aspire parameter.
- [ ] Pull Ollama models: `llama3.1:8b-instruct-q4_K_M` (default) and `llama3.2:3b` (lite).
- [ ] Pre-commit: `ruff`, `mypy` (worker), `dotnet format`, `eslint` + `prettier`.

**DoD:** `scripts/start.ps1` prints a prerequisite report with ✓/✗ and how to fix each ✗.

## Phase 1 — Domain specification & evaluation set (test-first)

**Goal:** freeze the contract before writing extraction code.

- [ ] Encode [02 — Domain & output spec](./02-domain-and-output-spec.md) as Pydantic models: `CorporateActionRecord`, `FieldResult`, `Evidence`, `ConfidenceBreakdown`, `ValidationResult`, `Routing`.
- [ ] Export the JSON Schema to `ai-worker/schemas/corporate_action_record.schema.json` (v1.0.0).
- [ ] `config/policy.yaml`: thresholds (0.90), rule severities, profiles `case` / `production`, sanity caps.
- [ ] Hand-label the 8 sample documents → `tests/eval/expected/*.json` (fields, type, expected routing; see spec §7).
- [ ] Evaluation harness `uv run cae eval`: field-level exact match, classification accuracy, routing accuracy, and **"no hallucination"** (every non-null value has evidence).
- [ ] Synthetic perturbations for robustness: swap dates, change net by 1e-6, remove the ISIN, rename the title, rotate/blur the scan.

**DoD:** the schema validates the hand-labeled files, and `cae eval` runs (all red, since nothing is implemented yet).

## Phase 2 — Ingestion, parsing & Llama extraction (AI worker core)

**Goal:** from any file to grounded, scored field candidates.

- [ ] **Parser registry** with content sniffing (magic bytes) and handlers for every family in spec §8. Fast path first (pypdfium2, python-docx, openpyxl, stdlib email), heavy path (Docling + RapidOCR) only when needed.
- [ ] Normalized `ParsedDocument`: pages → blocks → lines with `bbox`, `char_span`, `ocr_conf`; tables as cell grids; `source_kind`.
- [ ] Text-layer detection → OCR fallback (sample 07). Deskew + denoise before OCR. Record OCR confidence per word.
- [ ] **Ollama client**: `/api/chat` with `format=<JSON schema>`, `temperature=0`, `logprobs=true`, `top_logprobs=5`, fixed `seed`.
- [ ] **Token ↔ JSON value alignment**: rebuild the generated string from tokens, parse JSON while tracking character offsets of each value, and map tokens to values to compute `c_llm`, `min_token_p`, and the weakest-token alternative.
- [ ] **Classifier**: (a) **Laya** decision model picks the label (calibrated probability) + (b) deterministic keyword classifier (JCP markers, *inplit*, *bonificação*, …) as cross-check; strong markers set the label when Laya is unsure; detect title vs. body conflict; detect multi-event notices. (Superseded the original Llama enum classifier: see [07](./07-laya-pipeline.md).)
- [ ] **Type-specific extraction prompts** (versioned in `prompts/`), few-shot with *non-sample* examples to avoid leakage.
- [ ] **Grounding**: locate every value in the source (exact → normalized → fuzzy), map it to bbox. Without evidence the value can't be `EXTRACTED`.
- [ ] Number/date normalization: pt-BR (`0,4275000000` → `Decimal("0.4275")`; `12 de junho de 2026` → `2026-06-12`). Use `Decimal` everywhere, never `float`.
- [ ] LangGraph `StateGraph`: `parse → classify → extract → ground → validate → score → (investigate?) → route → emit`, with per-node retries and timeouts.

**DoD:** for native PDFs 01–06 and 08, every required field is extracted with evidence. Sample 07 is extracted through OCR. `cae eval` field accuracy ≥ 95 % on the 8 docs.

## Phase 3 — Validation engine & tools

**Goal:** deterministic, testable rules, reusable as LLM tools.

- [ ] Golden-record repository (CSV → in-memory index; exact by ISIN/ticker/CNPJ, fuzzy by normalized name with `rapidfuzz`).
- [ ] Rules `GR-*`, `ID-*` (CNPJ/ISIN check digits), `DT-*` (B3 calendar via `exchange_calendars` XBSP + `holidays` BR), `AM-*` (Decimal arithmetic), `RT-*`, `CY-*`, `CL-*`.
- [ ] Each rule is a pure function `(record, context) -> RuleResult` with an ID, severity from policy, and human-readable details including the numbers.
- [ ] Tool wrappers (Pydantic input/output schemas) for the Copilot SDK and LangChain (the same functions are exposed to both).
- [ ] Unit tests per rule, including the sample traps: 05 (`DT-004`), 08 (`GR-001`), 04 (`DT-005`), ISIN checksum profile behavior.

**DoD:** 100 % of rules unit-tested, and the rule results for the 8 docs match spec §7.

## Phase 4 — Copilot investigator, confidence fusion & routing

**Goal:** resolve uncertainty with evidence, and escalate the rest with justification.

- [ ] Copilot SDK integration (`github-copilot-sdk`): `CopilotClient(github_token=…)` per user, one session per document investigation, system prompt with role, rules, and output contract.
- [ ] **Permission handler denies all built-in tools** (shell, file write, web). Only the custom tools from [03 §7](./03-local-architecture.md#7-ai-worker-internals) are registered.
- [ ] Investigation triggers from the policy (low field confidence, WARN/FAIL, conflict, OCR, golden mismatch).
- [ ] Structured verdicts via `annotate_field`. The worker **re-verifies each cited evidence span** before accepting a confidence change.
- [ ] Confidence fusion (spec §4) and routing (spec §5), producing machine reasons + Copilot's natural-language justification.
- [ ] Resilience: retries with backoff and a circuit breaker. If Copilot is unavailable → `HUMAN_REVIEW / INVESTIGATION_UNAVAILABLE`, and the run never fails because of it.
- [ ] Prompt-injection defenses: document text is wrapped as untrusted data, tool outputs are size-limited, and instructions found inside documents are ignored and logged.
- [ ] Offline/test mode: a `FakeInvestigator` with recorded responses so CI doesn't need Copilot.

**DoD:** sample 03 resolves to JCP with annotations. Samples 04, 05, and 08 route to `HUMAN_REVIEW` with correct priorities and reasons, and routing accuracy is 8/8 against spec §7.

## Phase 5 — Outputs, CLI & case deliverables ✅ *case milestone*

- [ ] Emitters: `output/<doc>.json` (schema-validated), `exceptions_report.md` + `.csv`, `run_manifest.json` (input/output hashes, versions, policy profile).
- [ ] CLI: `uv run cae run --input documents --golden "golden_records/golden records.csv" --out output [--profile case] [--no-copilot]`.
- [ ] Commit the generated outputs for the batch.
- [ ] **README** (repo root): how to run (CLI only, or full stack via Aspire), architecture summary, decisions & **trade-offs / what I decided not to do** (for example: no fine-tuning, no vector DB, no Textract, no auto-correction without a human, ISIN checksum as a warning, single-tenant), assumptions (thresholds, rules), limitations, and next steps.

**DoD:** a fresh clone with `uv` + Ollama reproduces the committed outputs (same decisions). The README answers every point in the brief.

## Phase 6 — Backend (.NET 10)

- [ ] Solution: `Api` (Minimal APIs, SignalR hub), `Domain` (entities, state machines `Run`, `ReviewTask`), `Infrastructure` (EF Core, blob store, GitHub client, worker client).
- [ ] EF Core DbContext + **two migration assemblies** (SQLite, PostgreSQL), `scripts/add-migration.ps1`, CI check for pending model changes, and seed the default golden set from the CSV.
- [ ] Auth: device flow endpoints (start/poll with `slow_down` handling), PAT endpoint, Data Protection-encrypted token storage, HttpOnly session cookie, CSRF protection, sign-out/revoke.
- [ ] Uploads: multipart streaming, size limits, SHA-256 dedupe, content sniffing, blob store abstraction (filesystem / S3-compatible).
- [ ] Golden sets: CSV upload with header mapping + validation report, versioning, activation.
- [ ] Runs: create → dispatch to worker → ingest callback events (idempotent) → persist steps/records → SignalR broadcast → completion → artifact zip.
- [ ] Reviews: task queue, resolve (approve/correct/reject) → worker revalidation → new artifact version → audit events.
- [ ] Chat proxy: forward to worker SSE and stream `ChatDelta` over SignalR. Persist messages.
- [ ] OpenAPI + Scalar UI (Dev), health checks (DB, worker, Ollama), and the OTel ServiceDefaults.

**DoD:** the whole flow works end to end via Scalar/HTTP files without the UI, and migrations apply on both SQLite and PostgreSQL.

## Phase 7 — Frontend (React + TypeScript)

- [ ] Vite + React + TS scaffold, theme tokens (blue palette, light/dark), `react-resizable-panels` 3-column layout, codicons.
- [ ] API client (generated from OpenAPI with `openapi-typescript`), TanStack Query, SignalR connection manager with auto-reconnect.
- [ ] Documents column: dropzone (all formats), list, status badges, previewers (PDF.js, image, text, table, email).
- [ ] Golden-records column: grid (virtualized), CSV upload with mapping + validation errors, version picker, diff view.
- [ ] Copilot column: Device Flow card + PAT form → `[Dashboard | Chat]` switch.
- [ ] Dashboard: Actions-style stage graph + document×stage matrix + streamed logs + durations.
- [ ] Chat: streaming markdown, tool-call chips, citations that jump to the evidence in the previewer, auto-posted completion summary (missing/uncertain data + downloads).
- [ ] Completion modal with downloads, and a review drawer (confidence breakdown, evidence highlight, approve/correct/reject).
- [ ] Accessibility (keyboard, ARIA, contrast), empty/error states, Vitest + one Playwright smoke test.

**DoD:** an operator can sign in, upload, run, watch, chat, review, and download without touching the CLI.

## Phase 8 — Aspire orchestration (Dev vs. Production-style)

- [ ] AppHost reads `--mode`/`APP_MODE`, or prompts interactively, then builds the resource graph per [03 §2](./03-local-architecture.md#2-run-modes-aspire-start-prompt).
- [ ] Dev: SQLite, `AddProject` backend, `AddUvicornApp` worker (uv), `AddViteApp` frontend (`npm start`), Ollama container (or host).
- [ ] Production-style: Dockerfiles for all three services (multi-stage, non-root, healthchecks), `AddPostgres` + data volume, SeaweedFS (S3), migrator one-shot, nginx frontend.
- [ ] `WaitFor` dependencies (DB → migrator → backend → worker → frontend; Ollama model pulled before worker ready).
- [ ] `scripts/start.ps1|.sh`: prerequisite checks (WSL, Docker, ports) + mode prompt + `aspire run`.

**DoD:** both modes start with one command, and the Aspire dashboard shows all resources healthy with linked traces.

## Phase 9 — Hardening, calibration & documentation

- [ ] Confidence calibration on the eval set + perturbations (reliability diagram) → tune thresholds in `policy.yaml`.
- [ ] Security pass: secret redaction, upload limits, zip-bomb guard, PDF JavaScript ignored, dependency audit (`pip-audit`, `dotnet list package --vulnerable`, `npm audit`).
- [ ] Performance: parallel documents (bounded concurrency), Ollama keep-alive, caching parsed docs by SHA-256.
- [ ] Docs: update the README, architecture decision records (ADRs) for the major choices, and a demo script for the live session.

## Phase 10 — AWS readiness

- [ ] Adapters: `BedrockExtractor` (Llama via **Custom Model Import**, `return_logprobs`), `BedrockInvestigator` (Converse API tool use, or Copilot SDK BYOK against Bedrock's OpenAI-compatible endpoint after a spike), `S3BlobStore`, `SqsJobSource`, `SqsEventSink`.
- [ ] IaC with **AWS CDK** per [05 — AWS architecture](./05-aws-architecture.md): VPC endpoints only (no internet egress), ECS Fargate services, Aurora PostgreSQL, S3 + KMS + Object Lock, SQS + DLQ, Cognito, CloudFront + WAF.
- [ ] Spike: verify that the Copilot runtime in BYOK mode works with **zero** GitHub egress. If not, use `BedrockInvestigator` (LangGraph + `ChatBedrockConverse`).

**DoD:** `cdk synth` passes, and a staging deployment processes the 8-document batch with Bedrock only.

---

## Risks & mitigations

| Risk | Mitigation |
|---|---|
| Ollama logprob/format support differs by version | Pin Ollama ≥ 0.12.11. Contract test checks logprobs are returned; fall back to self-consistency (n = 5 samples) |
| Small Llama misreads 10-decimal amounts | Grounding + `AM-001` cross-check + Copilot re-read. Never accept ungrounded values |
| Copilot SDK API churn (fast-moving) | Pin the version and isolate it behind the `Investigator` port, with contract tests on recorded sessions |
| OCR quality on scans | Deskew/denoise, OCR confidence in the formula, page image tool for Copilot, human review below threshold |
| Device Flow requires an OAuth App | PAT fallback. Document the App setup in the README |
| Time to Monday | Case-critical path first. Platform phases are designed here and shown as roadmap |
| Prompt injection inside notices | Untrusted-data framing, deny built-in tools, read-only tools, human confirmation for corrections |
