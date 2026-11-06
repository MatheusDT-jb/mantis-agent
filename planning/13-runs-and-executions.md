# 13 — Runs own their documents (and the MCP tools to fill and execute them)

**Status: implemented (R0–R4); decisions in §15, implementation notes and deviations in §16.** Before this change a *run* was a single execution: you picked documents from one global list, pressed *Run agent*, and the run stored what happened. This plan turns the **run into a container**:

1. **A run owns its documents.** Each run has its own isolated document set. Switching runs switches the documents you see, and you can add or remove documents in a run at any time.
2. **A run is executed as many times as needed.** Every *Execute* is an **execution** of the run (steps, results, outputs, reviews, chat, AI usage); the run shows the latest one and keeps the history.
3. **Golden records are a library of the account**, shared by all its runs. Each run picks a set from the library (the account's default is preselected).
4. **Everything is per account** (absorbs [12 U2](./12-accounts-oauth.md)): a user only ever sees their own runs, documents, golden records, executions and telemetry.
5. **MCP gets tools for all of this** ([11](./11-mcp-interface.md)): create a run, send documents and golden records, then either **execute the run remotely** with a tool, or **read every document and golden record and execute it locally** with the client's own model; local results are sent back, **verified and stored** by the app like any execution, and returned to the client.

---

## 0. Where we are today

| # | Finding | Where | Impact |
|---|---|---|---|
| R1 | **`Run` is one execution.** It holds status, settings, golden set, steps, records, artifacts, reviews, chat, AI usage and MCP delegations; it is created by `POST /api/runs` with a list of document ids | [Entities.cs](../backend/Cae.Data/Entities.cs) `Run`, [RunService.StartAsync](../backend/Cae.Backend/Infrastructure/RunService.cs) | There is nothing to "go back to" and execute again with more documents |
| R2 | **Documents are one global list.** `Document` has no run and no owner; the UI shows every document, de-duplication is global (HMAC of the SHA-256) | [DocumentEndpoints.cs](../backend/Cae.Backend/Endpoints/DocumentEndpoints.cs), [DocumentService.cs](../backend/Cae.Backend/Infrastructure/DocumentService.cs) | Notices from different batches mix in one column; one user's upload is another user's duplicate |
| R3 | **Golden sets are global with one active set** (`IsActive` for the whole database) | `GoldenSet`, `POST /api/golden-sets/{id}/activate` | Activating a set changes what every user's next run validates against |
| R4 | **No owner on any data** (finding A3 of [12](./12-accounts-oauth.md)): `UploadedBy` / `StartedBy` are text | Entities | Every account sees everything (the README says so since #14) |
| R5 | **MCP has one way in**: `execute-workflow` uploads documents and golden records and starts a run in the same call | [Mcp/WorkflowTools.cs](../backend/Cae.Backend/Mcp/WorkflowTools.cs) | A client can't prepare a run in several calls, add documents later, or read the documents back to process them itself |

---

## 1. Concepts

```mermaid
erDiagram
  USER ||--o{ RUN : owns
  USER ||--o{ GOLDEN_SET : "owns (library)"
  RUN ||--o{ DOCUMENT : contains
  RUN }o--|| GOLDEN_SET : "uses (picked)"
  RUN ||--o{ EXECUTION : "executed as"
  EXECUTION }o--|| GOLDEN_SET : "validated against (snapshot)"
  EXECUTION ||--o{ EXECUTION_DOCUMENT : processed
  DOCUMENT ||--o{ EXECUTION_DOCUMENT : "in"
  EXECUTION ||--o{ RECORD : produces
  EXECUTION ||--o{ STEP : has
  EXECUTION ||--o{ ARTIFACT : outputs
  EXECUTION ||--o{ REVIEW_TASK : raises
  EXECUTION ||--o{ CHAT_MESSAGE : has
  EXECUTION ||--o{ AI_USAGE : consumes
  EXECUTION ||--o{ DELEGATED_TASK : "hands to MCP client"
  GOLDEN_SET ||--o{ GOLDEN_RECORD : contains
```

| Concept | What it is | Lifetime |
|---|---|---|
| **Run** | A named container: its documents, the golden set it uses, its executions. *"Q4 dividend notices"* | Until the user archives it (restorable, E9) |
| **Document** | A file **inside one run** (blob + metadata). De-duplicated **within the run**. The same file added to two runs is two documents sharing one blob | Until removed from the run (kept, hidden, while an execution refers to it) |
| **Golden set** | A versioned golden-records CSV in the **account's library**. One set is the account's **default** (today's *active*), preselected for new runs | Until deleted (refused while a run uses it, archived runs included) |
| **Execution** | One *Execute* of a run: the documents processed, the settings and golden-set version used, steps, records, outputs, reviews, chat, AI usage, MCP tasks. Numbered per run (#1, #2…) | Kept as history; the latest is what the run shows |

**Executing again:** an execution processes **all the run's current documents** by default, or a chosen subset (the UI's checkboxes, `documents` in MCP). Results of a later execution replace the run's *current* view; older executions stay browsable. Open human reviews of an older execution become **superseded** when a newer execution processes the same document.

---

## 2. Data model

### 2.1 Changes

The existing `Run` table *is* an execution, so it becomes one; a new `Run` table is the container. Everything already hanging off a run (steps, records, artifacts, reviews, chat, AI usage, delegations) stays attached to the **execution** unchanged, which keeps the worker, the dashboard, the telemetry maths and MCP delegation working as they are.

| Today | After | Notes |
|---|---|---|
| `Runs` (an execution) | **`Executions`** (renamed table and entity) + `RunId` (FK to the new `Runs`), `Number` (1, 2, … per run), `GoldenSetVersion` | Columns stay: status, settings, source, investigator, summary, timings, `ShortId` |
| — | **`Runs`** (new): `Id`, `OwnerId`, `Name`, `ShortId`, `GoldenSetId` (picked), `CreatedAt`, `UpdatedAt`, `LastExecutionId`, `ArchivedAt` (null = active, E9) | One active execution per run at a time (409 while one is running or awaiting the client) |
| `RunDocuments` | **`ExecutionDocuments`** (`ExecutionId`) | The snapshot of which documents an execution processed |
| `RunSteps`, `Records`, `ReviewTasks`, `ChatMessages`, `Artifacts`, `AiUsages`, `DelegatedTasks` | Column `RunId` → **`ExecutionId`** | Renames only; indexes renamed with them |
| `Documents` | + `RunId` (required), `OwnerId` | De-duplication index becomes `(RunId, ContentHmac)` |
| `GoldenSets` | + `OwnerId`; `IsActive` → **`IsDefault`** per owner | Name/version unique per owner; `Run.GoldenSetId` must belong to the same owner |
| `ReviewTask.Status` | + `superseded` | Set when a newer execution of the same run re-processes the document |
| `AuditEvent` | + `ActorUserId` | The text actor stays for history ([12 §3.1](./12-accounts-oauth.md)) |

Blob keys get the owner prefix ([12 §3.2](./12-accounts-oauth.md) point 8): `users/{ownerId}/runs/{runId}/documents/…` and `users/{ownerId}/executions/{executionId}/artifacts/…`. A blob shared by two documents (the same file in two runs) is deleted only with its last document.

Two migrations for both providers through `scripts/add-migration.ps1`: **`RunsAsContainers`** (schema: renames, new table, new columns, nullable at first) and, after the data migration job (§3), **`RunsAsContainersRequired`** (makes `RunId` / `OwnerId` required and adds the per-owner unique indexes).

### 2.2 Identity of links

Old links and MCP clients use today's run ids (`?run=<id>`, `run_id` in tool results). The migration gives each **migrated run the same id as its execution**, so every old id still opens the right run (and its latest execution). Tools and endpoints that take an execution id also accept a run id and resolve it to the latest execution.

---

## 3. Migrating existing data (decision: migrate)

A startup job like the encryption migration ([10](./10-security.md)): idempotent, transactional per step, audited, logged.

1. **Owners** ([12 §2.4](./12-accounts-oauth.md), D4): rows whose text owner is a known account's email or linked GitHub login get that account; `seed`, `demo`, `anonymous` and unknown owners go to the **first account created** (once; if there is no account yet, the job waits and runs after the first sign-up).
2. **Every existing execution becomes a run with one execution:** a new `Run` with the execution's id, named after it (`Run 9b2e1f0c3a · 2026-11-04 15:20`), owned by the execution's owner, `GoldenSetId` = the set it used, `Number = 1`.
3. **Its documents move into that run.** A document used by several executions is **copied** into each of their runs (new `Document` rows, same blob, same HMAC); the `ExecutionDocuments` rows point at the copy in their run.
4. **Documents no execution used** go to one new run per owner, **"Earlier documents"**, with the owner's default golden set.
5. **Golden sets** get the owner of whoever uploaded them (seed sets → the first account); the global active set becomes that owner's default; every other account gets a copy of the seed set as its default when it is created (§4).
6. The demo run of the welcome tour moves under the account that played it (§4 point 7).

Run with `--dry-run` in the start script's log first: counts of runs, executions, documents copied, owners assigned.

---

## 4. Per-account isolation (12 U2, absorbed)

1. **Owner columns** on the roots (`Run`, `GoldenSet`, `Document`, `AiUsage` for usage without an execution); executions and their children are reached through their run.
2. **EF Core global query filters**: `OwnerId == currentUser` on the roots, and on `Execution` through its run, with the user resolved per request. A second layer on child tables.
3. **Writes:** a `SaveChanges` interceptor fills `OwnerId` and refuses rows owned by someone else (a document added to a run of another account, a run pointing at another account's golden set).
4. **Someone else's id is a `404`**, never `403`.
5. **Explicit bypass only** (`IgnoreQueryFilters()` with a comment): worker callbacks (`/internal/*`), the seeder, the migration job, telemetry backfill. A test fails if any other code bypasses the filters.
6. **Live updates:** `RunHub.Watch(id)` checks that the run (or execution) belongs to the caller.
7. **New accounts start with data** in the Initial profile (D5 of 12): a copy of the default golden set as their default, and an **"Example notices"** run with the 8 samples (documents pointing at shared read-only sample blobs). The **welcome tour** creates its own *"Welcome tour"* run in the account.
8. **Telemetry** is computed over the caller's executions only.
9. **Deleting the account** deletes its runs, documents, golden sets, executions and blobs ([12 §3.3](./12-accounts-oauth.md)).

---

## 5. Executions

| Topic | Design |
|---|---|
| Start | `Execute` takes the run's current documents (or a subset), the run's golden set (its current version, snapshotted on the execution), and the account's Run settings (pipeline mode, models, policy, double-check), like today's `POST /api/runs` |
| One at a time | While an execution is `queued`, `running`, `finalizing` or `awaiting_client`, a new one is refused (`409 execution_in_progress`); cancel it first |
| Documents changing during an execution | Allowed: the execution works on its snapshot (`ExecutionDocuments`); new documents wait for the next execution and show *not executed yet* |
| Removing a document | Hidden from the run at once; deleted for good when no execution refers to it, otherwise kept for that history |
| What the run shows | Per document, the result of the **latest execution that processed it**, so executing only two new documents doesn't hide the results of the others. The executions list shows every execution with its summary |
| Reviews | A review belongs to the execution that raised it. When a later execution processes the same document, its open reviews from older executions become `superseded` (kept, read-only) |
| Golden set changes | Picking another set for the run (or a new version of it) marks documents *validated against an older set*; *Execute* again to re-validate. No silent re-validation |
| Archive a run | **Archives** it after a confirmation (refused while an execution is in progress): hidden from the run list, the MCP tools and telemetry by default, and **restorable** with everything in it. Archived runs are listed under *Archived runs*. Only deleting the account removes them for good |

---

## 6. Web UI

```
┌────────────────────────────────────────────────────────────────────────────────────────────────┐
│ Mantis · Run: [Q4 dividend notices ▾] [+ New run] ✎ 🗄     Execution #3 ● completed   … (AS) ▾ │
├────────────────────────┬──────────────────────────────┬────────────────────────────────────────┤
│ DOCUMENTS · this run   │ GOLDEN RECORDS · library     │ COPILOT        [Dashboard | Chat]      │
│ Drop notices here      │ Used by this run:            │ Executions: [#3 · today 14:02 ▾]       │
│ ☐ 01_energetica.pdf ✓  │  [default (golden…) v1 ▾]    │ job cells of the selected execution    │
│ ☐ 09_new_notice.pdf ○  │ ★ default for new runs       │ ○ = not executed yet ·                 │
│ ⚙ [Execute run · 2 new]│ [Upload CSV]                 │ ⟳ = validated against an older set     │
└────────────────────────┴──────────────────────────────┴────────────────────────────────────────┘
```

- **Run bar** (header): pick a run (search, most recent first), **New run** (name; golden set preselected), rename, **archive** (and *Archived runs* to restore one). The selected run is remembered per browser; `?run=<id>` opens one.
- **Documents column:** the selected run's documents; uploads go into it. Each document shows its state in the run: *not executed yet*, the latest decision, or *validated against an older set*.
- **Execute button:** *Execute run* (all), or *Execute N selected*; a hint shows how many documents are new since the last execution.
- **Golden records column:** the account's library. The top selector is **the set this run uses**; a star marks the **default for new runs**. Uploading a CSV adds a version to the library (and offers to use it in this run).
- **Copilot column:** the dashboard and chat of the **selected execution** (latest by default), with an **Executions** selector for the history.
- **Telemetry:** filters by run and execution; the KPIs stay per execution.
- **CLI and MCP runs** appear in the same run list (badge *CLI* / *MCP*).

---

## 7. REST API

| Area | Endpoints |
|---|---|
| Runs | `GET /api/runs` (the caller's runs, with document count and latest execution; `?archived=true` for archived ones) · `POST /api/runs` {name, goldenSetId?} · `GET /api/runs/{id}` (documents with their latest result, golden set, executions) · `PATCH /api/runs/{id}` {name?, goldenSetId?} · `POST /api/runs/{id}/archive` · `POST /api/runs/{id}/restore` |
| Run documents | `GET /api/runs/{id}/documents` · `POST /api/runs/{id}/documents` (multipart, same limits as today) · `DELETE /api/runs/{id}/documents/{docId}` · `GET /api/runs/{id}/documents/{docId}/content` · `…/text` |
| Executions | `POST /api/runs/{id}/executions` {documentIds?, settings?} → 202 · `GET /api/runs/{id}/executions` · `GET /api/executions/{id}` (today's `GET /api/runs/{id}` payload) · `…/steps/log`, `…/cancel`, `…/records/{recordId}`, `…/artifacts/{name}`, `…/artifacts.zip`, `…/chat` (today's run sub-resources, moved) |
| Golden library | `GET /api/golden-sets` (the caller's) · `POST /api/golden-sets/validate` · `POST /api/golden-sets` · `GET /api/golden-sets/{id}/records` · `POST /api/golden-sets/{id}/default` (was `/activate`) · `DELETE /api/golden-sets/{id}` (409 when a run uses it) |
| Reviews | `GET /api/reviews?runId=&executionId=&status=` · resolve / assist unchanged |
| Worker callbacks | `/internal/executions/{id}/…` (renamed from `/internal/runs/{id}/…`) |

The old `GET /api/documents` (global list) and `POST /api/runs` with `documentIds` are removed; the web UI, the CLI, the MCP tools and the e2e suites move to the new endpoints in the same change.

---

## 8. MCP

### 8.1 Tools

New tools in **bold**; existing ones keep their names and now take a **`run_id`** (and an optional `execution_id`; default = the latest execution).

| Tool | Purpose | Scope |
|---|---|---|
| **`create-run`** | {name, golden_set_id?} → run | `runs:write` |
| `list-runs` | The account's runs with document counts and the latest execution (status, decisions) | `runs:read` |
| **`get-run`** | Documents (id, name, size, type, state, latest decision), the golden set used, executions | `runs:read` |
| **`rename-run`** / **`archive-run`** / **`restore-run`** | Manage runs (archived runs are hidden from `list-runs` unless `include_archived`) | `runs:write` |
| **`add-documents`** | {run_id, documents: [{name, content_base64 \| text}] (1–50)} → stored, duplicates, rejected (same checks as an upload) | `documents:write` |
| **`add-documents-from-paths`** (added after R2) | {run_id, paths: [absolute file or folder paths]} → the server reads the files (no base64); a folder gives the supported files directly inside it. Only when Mantis runs on the client's machine (`Cae:Mcp:LocalFiles:Enabled`, default: Development), inside `Cae:Mcp:LocalFiles:Roots` (default the user profile), no hidden/system entries, links or the data folder ([LocalFiles.cs](../backend/Cae.Backend/Mcp/LocalFiles.cs)). `upload-golden-records` takes `csv_path` the same way | `documents:write` |
| **`remove-document`** | {run_id, document_id} | `documents:write` |
| **`list-documents`** | {run_id} → the run's documents | `documents:read` |
| **`get-document`** | {run_id, document_id, format: `text` \| `pages` \| `base64`} → the text the agent extracts (with page markers, OCR for scans), page by page, or the original bytes (size-limited) | `documents:read` |
| **`upload-golden-records`** | {csv, name?, make_default?} → a validated set in the library (errors listed when invalid) | `golden:write` |
| `list-golden-sets` | The account's library (id, name, version, rows, default, runs using it) | `golden:read` |
| **`get-golden-records`** | {golden_set_id \| run_id, format: `rows` \| `csv`} | `golden:read` |
| **`set-run-golden-set`** | {run_id, golden_set_id} | `runs:write` |
| **`execute-run`** | {run_id, documents?: `all` \| `new` \| [ids], options (policy, investigation, classification, wait_seconds, include_outputs)} → **remote execution**: the same server pipeline as today's `execute-workflow`, with delegated tasks for the client's provider ([11 §3](./11-mcp-interface.md)) | `runs:write` |
| **`get-local-execution-kit`** | {run_id} → what the client needs to execute **locally**: the output **JSON schema** of a record, the extraction and classification instructions and field definitions (the same prompts the pipeline uses), the policy thresholds, a summary of the rules, and the document and golden-set ids to fetch | `runs:read` |
| **`submit-local-results`** | {run_id, results: [{document_id, record}] , client: {model, label}} → **stored as an execution** (`source = mcp-local`) after server verification (§8.3); returns the verified records, decisions and outputs | `runs:write` |
| `get-run-status`, `get-pending-tasks`, `submit-task-result`, `skip-task`, `get-run-outputs`, `get-record`, `cancel-run`, `resolve-review`, `get-telemetry`, investigation tools | Unchanged behaviour, addressed by `run_id` (+ optional `execution_id`) | as today |
| `execute-workflow` | Kept as the one-call shortcut: creates a run (name from `client.label` or the date), adds the documents, picks or uploads the golden records, executes | as today |

### 8.2 Remote execution

```mermaid
sequenceDiagram
  autonumber
  participant C as MCP client (agent)
  participant M as Mantis /mcp
  participant W as AI worker
  C->>M: create-run {name}
  C->>M: upload-golden-records {csv} (or list-golden-sets)
  C->>M: set-run-golden-set
  C->>M: add-documents {run_id, files} (repeat as needed)
  C->>M: execute-run {run_id}
  M->>W: execution #1 (same pipeline)
  W-->>M: delegated tasks (investigation) → returned to the client
  C->>M: submit-task-result … (as in 11)
  M-->>C: completed: decisions + outputs (get-run-outputs)
  C->>M: add-documents {run_id, more files} → execute-run {documents: "new"} → execution #2
```

### 8.3 Local execution

The client's own model does the whole workflow; the app **stores and verifies** the results, and the client gets the verified result back.

```mermaid
sequenceDiagram
  autonumber
  participant C as MCP client (agent + its model)
  participant M as Mantis /mcp
  participant W as AI worker
  C->>M: get-local-execution-kit {run_id}
  M-->>C: record schema, instructions, policy, rules, ids
  C->>M: list-documents / get-document {format: text|pages}
  C->>M: get-golden-records {run_id}
  C->>C: classify, extract with quotes, route (its own model)
  C->>M: submit-local-results {run_id, results}
  M->>W: verify (deterministic, no model)
  W-->>M: verified records: quotes re-found, golden + rules re-run, confidence capped, decision recomputed
  M->>M: store as execution #n (source mcp-local): records, report, manifest, reviews
  M-->>C: verified records + decisions + outputs (+ what changed and why)
```

**Verification** (new worker endpoint `POST /v1/records/verify`, deterministic, reusing today's `revalidate` and grounding code): the document text is re-parsed from the stored file; every value must come with a quote that is **found in the document** (otherwise the field becomes `UNRESOLVED`); normalization, the golden-record match and every rule run as in a normal execution; confidence is capped like client answers in [11](./11-mcp-interface.md) (0.90 unless corroborated); the **decision is recomputed** by the server's router. A client can't approve its own output by claiming it: what it sends is a proposal, the stored decision is the server's. Results that don't match the schema are rejected per document with the reason; missing documents are reported *not executed*.

The verified execution looks like any other in the UI (badge *MCP · local*), with the client's model in the audit trail and its AI usage reported by the client (optional, `usage` per document). Telemetry shows these documents as *executed locally by the MCP client*: the cost is never sent to Mantis, so it's reported apart (`clientSide`) and left out of the cost per document ([11 §9](./11-mcp-interface.md)).

---

## 9. `mantis` CLI

| Command | With this plan |
|---|---|
| `mantis -r -d <docs> [-gr <csv>] [--run <id\|name>]` | Without `--run`: creates a run named after the folder (or file) and the date. With `--run`: adds the documents to that run and executes it (only the new documents with `--new`) |
| `mantis -runs` (new) | Lists the account's runs (documents, latest execution) |
| `mantis -tel [<run>]` | Lists runs; a run shows its executions and the KPIs of the latest (or `--execution <n>`) |
| `mantis -simple …` | Unchanged (standalone) |

---

## 10. Worker

- Callback paths renamed to `/internal/executions/{id}/…`; the payloads don't change (the backend passes the execution id where it passed the run id).
- New `POST /v1/records/verify` (§8.3) and `POST /v1/kit` (the instructions, field definitions and schemas used by `get-local-execution-kit`, built from the same prompt modules as the pipeline so they can't drift).
- Output file names include the run name and the execution number in `run_manifest.json`; the files themselves are unchanged.

---

## 11. Security

| Topic | Design |
|---|---|
| Isolation | §4: filters, interceptor, `404`, hub check, tests across two accounts for every endpoint and tool |
| Limits | `add-documents` and `POST /api/runs/{id}/documents` apply the document limits of [10 §3](./10-security.md); a run holds at most `Cae:MaxDocumentsPerRun` (default 500); `get-document` with `base64` is limited to `Mcp:MaxCallBytes` |
| Local results | Untrusted input: schema-validated, size-limited, quotes re-found, decisions recomputed (§8.3); stored with provenance (`mcp-local`, client model) |
| Prompt injection | `get-document` returns document text marked as untrusted data, like the packets of [11 §5](./11-mcp-interface.md) |
| Audit | Runs created/renamed/archived/restored, documents added/removed, golden set picked, executions started (UI / CLI / MCP remote / MCP local) |

---

## 12. Telemetry

KPIs stay per execution (processing time, decisions, quality, AI usage and cost), now filterable by **run**. A run's summary uses each document's latest result. Local executions count the client's reported usage under provider *client*.

---

## 13. Phases

| Phase | Scope | Done when |
|---|---|---|
| **R0 — Model and migration** | §2 schema (two migrations, both providers), the data migration job (§3) with dry run, owner columns, query filters, interceptor, blob prefixes | An existing Initial-data database migrates: every old run opens by its old id with its documents; unused documents are in *Earlier documents*; the isolation test matrix passes |
| **R1 — REST and web UI** | §5–§7: run bar, run documents, executions history, golden library with per-run choice and default, superseded reviews, per-account samples and tour run | A user creates two runs, uploads different documents to each, executes one twice (adding documents in between), switches runs and sees each run's own documents and results |
| **R2 — MCP: runs, documents, golden records, remote execution** | `create-run`, `get-run`, `add-documents`, `remove-document`, `list-documents`, `get-document`, `upload-golden-records`, `get-golden-records`, `set-run-golden-set`, `execute-run`; existing tools by `run_id`; `execute-workflow` as a shortcut | The MCP harness builds a run in several calls and executes it remotely twice |
| **R3 — MCP local execution** | `get-local-execution-kit`, `submit-local-results`, worker `verify` and `kit` | The harness reads the documents and golden records, produces records with its own model, submits them, and gets back verified results that the UI shows as an execution |
| **R4 — CLI, docs, e2e** | §9, README, planning 03/09/11/12, e2e (UI runs, isolation, MCP remote + local) | The e2e report covers runs, executions, isolation and both MCP paths |

R0 → R1 → R2 → R3; R4 follows each phase for its part.

---

## 14. Testing

- **Backend:** migration of a seeded database (ids preserved, documents copied, owners, *Earlier documents*, golden defaults) and its re-run (idempotent); isolation matrix (two accounts × every endpoint and tool → `404`, lists never mixed); execute again with new documents (latest results per document, superseded reviews, 409 while running); archive and restore a run (hidden from lists and MCP, everything back on restore); golden set in use can't be deleted.
- **Worker:** `verify` with fabricated quotes (fields unresolved), a claimed `AUTO_APPROVED` that fails a blocking rule (recomputed to review), wrong schema (rejected); `kit` matches the prompts the pipeline uses.
- **MCP:** JSON-RPC tests over `/mcp` for every new tool; the remote and local paths end to end with a fake worker.
- **Live:** the e2e MCP harness (`e2e/mcp-client.mjs`) gets a `--local` mode that executes locally and submits.

---

## 15. Decisions

Answered on 2026-11-05:

| # | Decision | Answer |
|---|---|---|
| E1 | Who shares the golden-record library | **The account**: every run of the same account uses the same library |
| E2 | Which set a run uses | **The run picks one** from the library; the account's default is preselected |
| E3 | Executing a run more than once | **Yes**: the run keeps its documents and a history of executions; the latest results are shown |
| E4 | Existing documents | **Migrate**: each past run keeps the documents it used (as a run with one execution); unused documents go to *Earlier documents* |
| E5 | Per-account isolation | **Now**, with this change (12 U2 is absorbed here) |
| E6 | Local execution over MCP | **The results are stored in the app automatically and returned to the client** (after server verification, §8.3) |
| E7 | What *Execute* processes by default | **All the run's documents**; *only new* and *selected* are options (UI hint, `documents: "new"` in MCP, `--new` in the CLI) |
| E8 | The same file in two runs | **Two documents, one shared blob** (isolated in each run, no extra storage) |
| E9 | Deleting a run | **Archive** it: hidden, restorable with everything in it (§5); only deleting the account removes it for good |
| E10 | Open reviews when the document is executed again | **Superseded** (kept, read-only) |
| E11 | Local results the server can't verify | **Stored as `HUMAN_REVIEW`** with the reasons (unverified quotes, failed rules), never dropped, never auto-approved |
| E12 | Naming in the UI | **Run** (the container) and **Execution #n**; the MCP tool names keep `run` |

---

## 16. Implementation notes

What shipped, and where it differs from the plan above.

| Area | As built |
|---|---|
| Schema (R0) | One hand-written migration per provider, `RunsAsContainers`: the old `Runs`/`RunDocuments`/`RunSteps` tables are **renamed** to `Executions`/`ExecutionDocuments`/`ExecutionSteps` (children's `RunId` → `ExecutionId`), a new `Runs` table holds the containers, `Executions` get `RunId` + `Number`, and `OwnerId` is added to runs, executions, documents and golden sets. EF's scaffold read the rename as drop + create (data loss), hence hand-written. `Down` is not supported |
| Data job | [`RunsMigration`](../backend/Cae.Backend/Infrastructure/RunsMigration.cs) runs at every start and after the first sign-up (idempotent, only rows not linked yet): one run per old execution **with the same id** (old links and MCP ids keep working), documents moved or copied (shared blob), *Earlier documents* per owner, owners from the email / GitHub login that wrote the row (others: the first account), golden sets copied into the run owner's library, one default per owner. No dry-run mode |
| Nullable owner columns | `RunId` / `OwnerId` stay nullable in the database (rows wait for an owner while no account exists) instead of a second "required" migration; every write path fills them |
| Isolation | EF global query filters on the owned roots and, for children, through their execution; `SaveChanges` fills `OwnerId` and refuses another owner's rows ([CaeDbContext](../backend/Cae.Data/CaeDbContext.cs), [`HttpOwnerScope`](../backend/Cae.Backend/Infrastructure/OwnerScope.cs)). Bypass only without an HTTP request (startup jobs, background services) and on `/internal` (worker callbacks); sign-up runs the samples with `ActAs`. `Execution` also carries `OwnerId` (denormalized) so filters don't join. `RunHub.Watch` checks ownership explicitly |
| Blob keys | Unchanged scheme (no owner prefix): isolation is by rows; a copied document shares its blob, which is deleted only when no document uses it |
| Worker callbacks | Renamed to `/internal/executions/{executionId}/…` as planned (§10); the payloads didn't change |
| Golden library | The default for new runs keeps the `IsActive` column; `POST /api/golden-sets/{id}/default` is new and `/activate` stays as an alias. Upload takes `makeDefault` (default true, as before) and `runId`. `DELETE` refuses a set used by a run or an execution |
| Documents | Listed, uploaded and removed under `/api/runs/{id}/documents`; content and extracted text stay at `/api/documents/{id}/content` and `/text` (owner-scoped) instead of moving under the run. A run holds at most `Cae:MaxDocumentsPerRun` (500) and **one document per file name** (executions, records and reviews follow documents by name): a different file with a name already in the run is refused (`NAME_EXISTS`); the same content is reused |
| Superseded reviews | Open reviews of older executions are superseded only once the new execution was actually dispatched to the worker (a failed start leaves them open) |
| Samples and tour | A new account gets its own copies (default golden set + *Example notices* run with the 8 samples), not shared read-only blobs. The tour adds an execution to the account's *Welcome tour* run |
| Local execution (R3) | `submit-local-results` creates execution #n (`source = mcp-local`, mode `local`) and calls the worker's **`POST /v1/records/verify`** synchronously ([`verify_records`](../ai-worker/app/main.py), [agents/local.py](../ai-worker/agents/local.py)): the worker downloads the stored documents and runs the normal pipeline with the client's classification and extraction in place of the model calls. Parsing, grounding (every value must be found in the stored document), golden records, rules, confidence caps (0.90 for self-reported values) and routing are exactly the server's; there is no investigation, so whatever the rules can't confirm goes to `HUMAN_REVIEW` (E11). It returns the verified records, step events and output files, which the backend stores as the execution ([`RunService.VerifyLocalAsync`](../backend/Cae.Backend/Infrastructure/RunService.cs)), and per document a `verification` report (each value confirmed with its page and quote, or rejected and why; changes of event type and decision against an optional `proposed_decision`), returned to the client in the same call. The result format is the kit's two answers (`classification`, `extraction`): values are verified by being re-found in the document, there is no separate quote field. The kit comes from the worker's `POST /v1/kit`, built from the same prompt modules |
| MCP | Tools return `run_id` (the container), `execution_id`, `execution_number`, `run_name`. The investigation tools work on the run's latest execution (no `execution_id` parameter). `get-telemetry` view `runs` returns `executions`. `execute-workflow` creates a new run per call (named after `client.label` and the date) |
| CLI (R4) | `--run` was already the long form of `-r`, so a run is given with **`-in <run>`** (number in `mantis -runs`, name or id); `--new` (only with `-in`) executes the documents not executed yet; `-tel [<run>] [--execution <n>]` |
| Telemetry | Filters `runId` (a run's executions; an old run id also matches its execution) and `executionId`; archived runs are left out unless asked for |
| Account deletion | Deletes the account's runs, executions (with records, reviews, chat, usage, tasks), documents, golden sets and their blobs |
| UI wording (PT) | *Run* is **Lote** and *Execution #n* is **Execução nº n** |
| Not done | The e2e MCP harness `--local` mode (§14) and a full live e2e pass on the production-style environment; the Postgres migration was reviewed as a generated SQL script, not run against a server |
