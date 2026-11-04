# 06 — Telemetry page

A **Telemetry** button in the top-right header (next to the theme and Scalar buttons) opens a page with operational metrics:

- documents extracted and processed
- amount of confident vs. uncertain data extracted
- AI cost: token usage and AI-credit usage (Copilot is the only paid provider today), plus the average cost per document
- the average time it takes for a document to reach *done*

> **Important:** nothing captures Copilot usage today. Cost metrics only exist for runs processed **after phase 1 ships**. Document counts, quality, and timing can be backfilled from existing data.

## 1. What the code already gives us

| Metric | Source today | Gap |
|---|---|---|
| Documents processed | `RunDocument` / `Record` in [Entities.cs](../backend/Cae.Data/Entities.cs) | None |
| Confident vs. uncertain data | `fields[*].status` / `needs_review` inside `Record.PayloadJson`; `Correction` rows | Buried in JSON, so it can't be queried |
| Time to done | `RunStep.StartedAt/FinishedAt`, `ReviewTask.ResolvedAt` | `RunDocument` has no timestamps |
| Tokens / AI credits / cost | **Not captured.** The installed Copilot SDK (`github-copilot-sdk 1.0.28`) emits `assistant.usage` events with `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `cost` (premium-request multiplier), `copilot_usage.total_nano_aiu` (AI credits), `model`, and `duration` | Nobody subscribes to those events in [copilot_investigator.py](../ai-worker/agents/copilot_investigator.py) or [chat_agent.py](../ai-worker/agents/chat_agent.py) |

## 2. Metric definitions

### Documents
- **Extracted**: the pipeline finished for the document (`RunDocument.Status = done`).
- **Done**: the document reached its final decision (auto-approved / approved with notes / rejected, or human review resolved).
- Breakdowns by routing decision and by event type.

### Data quality (field level)
| Bucket | Definition |
|---|---|
| Confident | `status` ∈ {`EXTRACTED`, `INFERRED`} and `needs_review = false` |
| Uncertain | `needs_review = true`, or a required field with `status` ∈ {`MISSING`, `ILLEGIBLE`} |
| Human-corrected | a `Correction` row exists for the field |
| Human-confirmed | flagged field whose review was resolved without a correction |

Human corrections are the closest thing to an accuracy signal (precision proxy) we have without ground truth.

### Cost
- Totals: input / output / cached tokens, premium requests, AI credits (`total_nano_aiu / 1e9`).
- **Estimated USD** from configurable rates: `Telemetry:UsdPerAiCredit`, `Telemetry:UsdPerPremiumRequest`. Prices aren't hardcoded, and the SDK marks `cost` and `total_nano_aiu` as **experimental**.
- **Average cost per document**, shown two ways:
  - over **all processed documents** (the real unit cost of the pipeline)
  - over **investigated documents only** (Copilot is called only for low-confidence documents)
- **Chat** usage is reported separately (it isn't attributable to a single document) and is excluded from cost per document.

### Time
- **Processing time**: `RunDocument.StartedAt → FinishedAt` (pipeline). Average, p50, p90, plus the average per stage (`parse`, `classify`, `extract`, `validate`, `investigate`, `route`).
- **Time to done** (headline metric): run start → final state.
  - Auto-routed documents: end of pipeline.
  - Human-review documents: `ReviewTask.ResolvedAt`.
  - The average review wait is shown alongside.

## 3. Implementation phases

### Phase 1 — Capture usage in the AI worker
- Add a small `UsageCollector` that subscribes via `session.on(...)` to `SessionEventType.ASSISTANT_USAGE` and accumulates one entry per LLM call.
- Use it in `CopilotInvestigator._investigate_once` (including the follow-up prompt) and in `ChatAgent.stream`.
- Send a new event through the existing `emit` → `POST /internal/runs/{id}/events` channel ([main.py](../ai-worker/app/main.py)):
  ```json
  {"type": "usage", "document": "07_telecom_norte_jcp_SCAN.pdf", "purpose": "investigate",
   "provider": "copilot", "model": "claude-sonnet-5.5", "input_tokens": 0, "output_tokens": 0,
   "cache_read_tokens": 0, "cache_write_tokens": 0, "premium_requests": 0, "nano_aiu": 0, "duration_ms": 0}
  ```
- Chat sends a `usage` item over its existing SSE stream.
- Optional: add a summary under `audit.llm_usage` in the record JSON for traceability.

### Phase 2 — Data model + migrations
Create migrations for both Postgres and SQLite via [add-migration.ps1](../scripts/add-migration.ps1).
- New `AiUsage` table (one row per LLM call): `Id`, `RunId?`, `DocumentName?`, `Purpose` (`investigate` | `chat`), `Provider`, `Model`, `InputTokens`, `OutputTokens`, `CacheReadTokens`, `CacheWriteTokens`, `PremiumRequests`, `NanoAiu`, `DurationMs`, `User`, `At`.
- `RunDocument`: add `StartedAt`, `FinishedAt`.
- `Record`: add `FieldsTotal`, `FieldsConfident`, `FieldsUncertain` (computed in `RunService.FillSummary`).
- One-off backfill of timing and field counts from existing `RunStep` rows and `PayloadJson`.

### Phase 3 — Backend API
- [RunService.cs](../backend/Cae.Backend/Infrastructure/RunService.cs):
  - `ApplyEventsAsync` handles `type == "usage"` and inserts `AiUsage` rows.
  - `ApplyStep` and the `document` event set the new `RunDocument` timestamps.
- Chat endpoint: save the chat `usage` items as `AiUsage` rows (`Purpose = chat`).
- New `Endpoints/TelemetryEndpoints.cs`:
  - `GET /api/telemetry/summary?from&to&runId` → `documents`, `quality`, `timing`, `usage` (+ `byModel`, `byPurpose`), `costPerDocument`, daily time series.
  - `GET /api/telemetry/documents` → per-document table (tokens, credits, est. USD, processing time, time to done, decision).

### Phase 4 — Frontend
- [App.tsx](../frontend/src/App.tsx): `codicon-graph` **Telemetry** button in the header.
- [store.ts](../frontend/src/store.ts): `telemetryOpen` / `setTelemetryOpen`.
- New `components/TelemetryModal.tsx` (same pattern as `RecordModal` / `ReviewDrawer`):
  - Filters: date range, run.
  - KPI cards: documents, % confident vs. uncertain, AI credits, est. USD, avg cost per document, avg processing time, avg time to done.
  - Breakdowns by model and purpose; per-document table.
  - Charts with CSS bars / inline SVG (no new dependency, since there's no chart library today).
- `api.ts` / `types.ts`: `api.telemetrySummary()`, `api.telemetryDocuments()` and their types.

### Phase 5 — Validation
- Worker unit test for `UsageCollector` with fake `assistant.usage` events.
- Backend test: send `usage` events and check the summary maths.
- One real Copilot run; compare the reported credits against the GitHub billing page to calibrate the USD rate.

## 4. Defaults (change if needed)

- Headline time metric: **time to done** (includes human review), with pipeline processing time next to it.
- Chat cost is shown but excluded from cost per document.
- Telemetry is global (all users); a per-user filter can come later.
- Local Llama/Ollama token counts can be added later as `AiUsage` rows with `provider = ollama` at $0. The table is already designed for it.
