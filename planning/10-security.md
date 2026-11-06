# 10 — Security hardening plan

**Status: implemented (phases S0–S3; S4, the MCP server, is built with [11](./11-mcp-interface.md)).** See §7 for what was built and where it differs from this plan. The per-user access tokens of S3 (§2.2–2.5) were later **removed** in favour of OAuth ([12](./12-accounts-oauth.md) phase U6). Three workstreams were requested:

- **A. Encryption at rest** for the crucial data: the **documents**, the **golden records** and the **output JSONs**.
- **B. Per-user application tokens**: each user gets their own token to use the application through **MCP**, which means the whole pipeline and the telemetry. The MCP workflow itself is planned in [11](./11-mcp-interface.md); this plan provides the tokens, the authentication and the MCP hosting and controls it builds on.
- **C. A document size limit**: anything larger is rejected.

Reviewing the code for these turned up a few prerequisites and gaps (§0). They're folded into the phases (§5). Choices that need an answer are collected in §6, each with a recommendation.

---

## 0. Where we are today

| # | Finding | Where | Impact |
|---|---|---|---|
| F1 | **No endpoint requires authentication.** The `/api` groups are mapped without `RequireAuthorization`; the signed-in user is only used for audit names and for the Copilot token | [Program.cs](../backend/Cae.Backend/Program.cs), [Endpoints/](../backend/Cae.Backend/Endpoints) | Anyone who reaches the backend can read documents, outputs and telemetry. **Per-user tokens are meaningless until this is fixed** |
| F2 | **Documents are stored in plaintext.** `FileSystemBlobStore` writes the raw bytes to `data/blobs/documents/…`; the S3 store sets no server-side encryption | [BlobStore.cs](../backend/Cae.Backend/Infrastructure/BlobStore.cs) | Copying `data/` (or the bucket/volume) exposes every notice |
| F3 | **Golden records are stored in plaintext**: `GoldenSet.CsvContent` plus every `GoldenRecord` column | [Entities.cs](../backend/Cae.Data/Entities.cs) | Readable straight from the SQLite file or PostgreSQL |
| F4 | **Outputs are stored in plaintext**: `Record.PayloadJson` (the output JSON) in the database and the artifacts (`record_*.json`, `exceptions_report.*`, `run_manifest.json`) under `runs/{id}/artifacts/v{n}/`. Derived data holds the same values: `Run.SummaryJson`, `ReviewTask.ReasonsJson`, `Correction.OldValue/NewValue`, `ChatMessage.Content`, `RunStep.Log` | [RunService.cs](../backend/Cae.Backend/Infrastructure/RunService.cs), [Entities.cs](../backend/Cae.Data/Entities.cs) | Same as F2/F3 |
| F5 | **Data Protection keys sit next to the data, unencrypted.** These keys encrypt the users' GitHub tokens, but they're written with `PersistKeysToFileSystem(data/keys)` and no `ProtectKeysWith…` | [Program.cs](../backend/Cae.Backend/Program.cs) | Whoever copies `data/` can decrypt every stored GitHub token |
| F6 | **The worker never deletes a run's temp folder.** `cae_in_<run>_` holds the downloaded documents and the output JSONs and is created with `mkdtemp` but never removed (the preview endpoint *does* clean up) | [ai-worker/app/main.py](../ai-worker/app/main.py) (`start_run`) | Plaintext copies pile up in the OS temp folder, bypassing any encryption |
| F7 | **Backend-to-worker traffic is plain HTTP with a shared key**, and the key falls back to `dev-internal-key` when it isn't configured | [Options.cs](../backend/Cae.Backend/Infrastructure/Options.cs), [WorkerClient.cs](../backend/Cae.Backend/Infrastructure/WorkerClient.cs) | Fine on localhost; weak on a shared container network if the key is ever missing |
| F8 | **The size limit is only partial** (table below) | see §3 | Large files are buffered in memory before being rejected; the UI only learns after the upload; backend and worker limits are separate constants |

Size limits today:

| Layer | Limit | Notes |
|---|---|---|
| Kestrel / multipart | 210 MB per request | `Program.cs` |
| Backend upload | `Cae:MaxUploadBytes` = **50 MB per file** | Checked per file **after** `ReadFormAsync` buffered the whole request; the reply is a per-file `"File too large"` inside a 200 |
| Golden CSV upload | none | Read fully into memory |
| Worker parser | `MAX_BYTES` = 50 MB; ZIP ≤ 200 entries and ≤ 200 MB uncompressed | [registry.py](../ai-worker/core/parsing/registry.py), hard-coded |
| Worker `/v1/preview` | none | Base64 body decoded without a size check |
| Frontend | none | No pre-check; the limit isn't exposed to the UI |
| Seeder | skips files over the limit **silently** | [Services.cs](../backend/Cae.Backend/Infrastructure/Services.cs) |

---

## 1. Encryption at rest (A)

### 1.1 What gets encrypted

| Data | Stored in | Treatment |
|---|---|---|
| **Documents** (original files) | blob `documents/{id}/…` | Envelope-encrypted blob (§1.3) |
| **Golden records** | `GoldenSet.CsvContent`, `GoldenRecord.*` (Emissor, CNPJ, ISIN, Ticker, Classe, Segmento, Status) | Encrypted columns (§1.4) |
| **Output JSONs** | `Record.PayloadJson`; artifact blobs `runs/{id}/artifacts/…` | Encrypted column + envelope-encrypted blobs |
| Derived values (recommended, decision D3) | `Run.SummaryJson`, `ReviewTask.ReasonsJson`, `Correction.OldValue/NewValue/Justification`, `ChatMessage.Content`, `RunStep.Log` | Encrypted columns |
| MCP delegated tasks ([11 §6.4](./11-mcp-interface.md)) | The task packets (document text, results so far) and the client's answers | Encrypted columns |
| Stays in plaintext (by design) | IDs, timestamps, statuses, `Record.EventType/Decision/Priority`, confidence counters, file name, size, content type | Needed for listing, filtering and the telemetry aggregations. This is low-sensitivity metadata |

The application encrypts the data itself, so it's protected even from someone with storage, backup or database access. Disk/volume encryption (BitLocker, LUKS, RDS/S3 SSE-KMS on AWS) stays as an extra layer, not a replacement.

### 1.2 Key hierarchy

```mermaid
flowchart LR
  subgraph KP[Key provider]
    KEK["Master key (KEK)<br/>per environment, with a key id"]
  end
  KEK -- wraps --> DEKb["Per-blob data key<br/>(random AES-256, one per file)"]
  KEK -- wraps --> DEKc["Column data keys<br/>(one per data class: documents, golden, outputs)"]
  DEKb --> BLOB[(Blob: header + chunks)]
  DEKc --> DB[(DB column: enc:v1:…)]
```

- **Algorithm:** AES-256-GCM (`System.Security.Cryptography.AesGcm`, hardware accelerated). It's authenticated, so any tampering fails decryption instead of returning altered data.
- **`IKeyProvider`** (`CurrentKeyId`, `Wrap`, `Unwrap`), with one implementation per environment:

| Environment | Master key source | Recommendation |
|---|---|---|
| Development | Aspire secret parameter `cae-master-key`, generated on first start and kept in the AppHost **user secrets** (the same mechanism that already keeps the PostgreSQL password), injected as `Cae__Encryption__MasterKey` | **Recommended**: the key never lives in `data/`, so copying the data folder isn't enough |
| Production-style (containers) | Same Aspire parameter, passed as an environment variable / Docker secret | Same |
| AWS ([05](./05-aws-architecture.md)) | **KMS** CMK per data class (`GenerateDataKey` / `Decrypt`) | Matches the existing AWS plan (Secrets Manager + KMS) |

### 1.3 Blobs: an encrypting store wrapper

`EncryptingBlobStore` wraps the existing `IBlobStore`, so the FileSystem and S3 stores and all their callers stay unchanged.

```
"CAEENC1" | key id | wrapped data key | base nonce | chunk 0 | chunk 1 | … (64 KiB plaintext per chunk, each AES-GCM)
nonce_i = base nonce XOR i ;  AAD_i = blob key | i | is-last-chunk
```

- **Chunking** keeps memory flat and makes a seekable decrypting stream possible, so the PDF preview's `enableRangeProcessing` keeps working. Each chunk's associated data (AAD) covers the blob key, the chunk index and a final-chunk flag, which detects reordered, truncated or swapped blobs.
- **Reading** auto-detects the `CAEENC1` header. Plaintext blobs written before the migration stay readable until they're migrated (§1.6).
- The internal endpoint `/internal/documents/{id}/content` decrypts before sending, so the worker gets plaintext only in memory or temp storage while it processes (§1.5).

### 1.4 Database columns: EF Core value converters

- An `EncryptedStringConverter` stores `enc:v1:<keyId>:<base64(nonce | ciphertext | tag)>` with a random 96-bit nonce per value. It's applied in `CaeDbContext` to the columns in §1.1 and works the same on SQLite and PostgreSQL, so no provider-specific SQL is needed.
- **Cost: SQL can no longer filter, sort or index these columns.** The code review shows this is manageable:
  - `PayloadJson`, `CsvContent` and `SummaryJson` are always loaded and then parsed in .NET (RunService, RunEndpoints, TelemetryEndpoints), so they work unchanged.
  - `GoldenRecords … OrderBy(r => r.Emissor)` moves to an in-memory sort; a golden set is small.
  - The index `(GoldenSetId, Isin)` is dropped. Nothing queries it in SQL; the worker matches golden records from the CSV.
  - **Duplicate detection** (`Documents.Sha256 == sha`) switches to a keyed **HMAC-SHA256**, which keeps duplicate detection without publishing a plain hash anyone could use to check whether a known document is stored (decision D4). The audit log keeps the HMAC.

### 1.5 Where plaintext still has to exist

| Place | Why | Mitigation |
|---|---|---|
| Backend memory | Serving, preview, building the ZIP, revalidation | Nothing else needed |
| Worker temp files | The parsers and OCR need real files | **Fix F6**: wrap the run in `try/finally: shutil.rmtree(work)`. In Production-style, mount the worker's `/tmp` as **tmpfs** (memory only) |
| Backend ↔ worker on the network | Documents and records travel as HTTP bodies | Localhost in Development; in Production-style use an internal network (already the case) plus a mandatory random internal key (F7). On AWS, TLS everywhere ([05](./05-aws-architecture.md)) |
| Copilot | In Copilot mode and for investigation and chat, the text goes to GitHub Copilot | Already a product decision; document it in the UI and README |
| MCP clients | `get-run-outputs` returns the JSONs decrypted, and delegated tasks carry document text to the client's provider ([11 §10](./11-mcp-interface.md#10-security)) | By design and limited to the `runs:read` scope; every call is audited. Encryption protects the stored copy, not what an authorized client receives |
| CLI `output/` and `documents/` folders in the repo | The case deliverable | Out of scope (sample data); a CLI `--encrypt` flag can come later |

### 1.6 Migrating existing data, rotating keys, deleting data

- **Migration.** On startup a background job encrypts every plaintext blob and column. Encrypted items are recognized by the `CAEENC1` header or the `enc:v1:` prefix, so the job is idempotent, resumable and logs its progress. The Clean data profile starts out encrypted.
- **Key rotation.** Every envelope carries the master key id. Rotating means adding a new master key and re-wrapping the per-blob and column data keys, which is cheap because the content isn't re-encrypted. The old key stays available for reading until the re-wrap completes.
- **Recovery.** Losing the master key means losing the data, so the plan must include backing up the key separately from the data.
- **Destroy = crypto-shredding.** `scripts/destroy.*` also removes the master key from user secrets. Leftover copies of the data (backups, OneDrive history) then can't be read.

### 1.7 Related fix: protect the Data Protection keys (F5)

Encrypt the Data Protection key ring at rest: `ProtectKeysWithDpapi()` on Windows, or a key derived from the master key on Linux and in containers. With that, the GitHub tokens inherit the same protection.

### 1.8 Tests

- Round trip for blobs (empty file, 1 byte, one chunk exactly, the size limit) and for columns.
- Tampering: flipping one byte, swapping chunks or truncating fails with an integrity error, never returns data.
- A wrong or missing master key gives a clear startup error.
- Migration is idempotent (running it twice changes nothing).
- Range requests still work on encrypted PDFs.
- The e2e suite stays green. A test also asserts that a sample notice's text is not found in `data/` after upload.

---

## 2. Per-user access tokens and the MCP server (B)

> **Personal access tokens: removed.** They were built in S3 as designed in §2.2–2.5 (kept below as history) and removed in [12 — Accounts, per-user data and OAuth](./12-accounts-oauth.md) phase U6 (12 §5) in favour of OAuth: the `mantis` CLI signs in with the device flow, VS Code with authorization code + PKCE, and MCP clients without a browser with the `mantis-mcp` device flow (12 §6.2). `/api/me/tokens` now answers `404`, a `cae_pat_…` token gets `401 invalid_token`, and the `AccessTokens` table is dropped (migration `RemovePersonalTokens`). The scopes (§2.2), the scope policies and the cookie-or-bearer policy scheme stay, in [Authentication.cs](../backend/Cae.Backend/Infrastructure/Security/Authentication.cs).

The MCP **workflow** is planned in [11 — MCP interface](./11-mcp-interface.md): `execute-workflow`, AI steps handed to the client's own provider as delegated tasks, outputs, and the telemetry tool. This section provides what it builds on: the tokens, the authentication, and the MCP hosting and controls (see [11 §16](./11-mcp-interface.md) for the split).

### 2.1 Prerequisite: authentication on every `/api` endpoint (F1)

- Set a fallback authorization policy of "authenticated user". The only exceptions are `/api/auth/*`, `/api/status`, the health checks and `/internal` (which keeps its own key).
- **Behavior change:** today Hybrid runs work without signing in. After this, everything requires a user (decision D5).
- Per-scope policies (`scope:runs:write`, …) apply to both the browser cookie and the new bearer tokens.

### 2.2 Token model

```text
cae_pat_<32 random bytes, base62><6-char CRC32 checksum>     e.g. cae_pat_7Hq…Zp3kQ1x
```

- **Shown once** at creation; only a **SHA-256 hash** is stored. The tokens are long random strings, so a plain fast hash is enough, with a constant-time comparison.
- The `cae_pat_` prefix and the checksum let secret scanners (GitHub push protection and similar) spot a leaked token.
- New `AccessToken` entity: `Id`, `UserId`, `Name`, `Prefix` (the first 12 characters, for display), `SecretHash`, `Scopes[]`, `CreatedAt`, `ExpiresAt`, `LastUsedAt`, `RevokedAt`.
- Limits: at most 10 active tokens per user; **expiry required** (default 30 days, maximum 365; decision D6). Deleting a user revokes all their tokens.

| Scope | Grants |
|---|---|
| `documents:read` / `documents:write` | List, download, extracted text / upload, delete |
| `golden:read` / `golden:write` | Sets and records / upload and activate a set |
| `runs:read` / `runs:write` | Runs, steps, records, artifacts / start and cancel runs |
| `reviews:write` | Resolve reviews, review assistant |
| `chat` | Ask Copilot about a run |
| `telemetry:read` | Telemetry summary, documents, runs |

The scopes each MCP workflow tool needs are listed in [11 §8](./11-mcp-interface.md).

### 2.3 Bearer authentication

- A `CaePat` authentication handler reads `Authorization: Bearer cae_pat_…`, looks the token up by prefix, compares the hash, checks expiry and revocation, then issues the cookie session's claims (user id, login) plus `scope` claims and the token id. It updates `LastUsedAt` (throttled). Runs, audit and telemetry are attributed to the token's user.
- **Failures:** `401` with `WWW-Authenticate: Bearer error="invalid_token"`. A `403` names the missing scope (`{ error: "insufficient_scope", required: "runs:write" }` plus `WWW-Authenticate: Bearer error="insufficient_scope", scope="runs:write"`, RFC 6750).
- A policy scheme picks cookie or bearer per request, so the **same REST API** also works from scripts.
- The CSRF header middleware (`X-CAE-Client`) **exempts bearer requests**: they carry no cookies or other automatic credentials, so they can't be forged cross-site.
- **Copilot-powered actions** (Copilot-only runs, investigation, chat, review assistant) use the token owner's stored GitHub credential. If the owner has signed out (credential revoked), the call returns a clear "sign in to Copilot in the app" error. MCP runs default to `investigation: client` ([11 §3](./11-mcp-interface.md)), which makes no server-side Copilot call (decision D11).

### 2.4 MCP server

Hosted **in the backend** at `/mcp` using the official C# SDK (`ModelContextProtocol.AspNetCore`, Streamable HTTP transport) and protected by `RequireAuthorization`. The tools call the **same application services** as the REST endpoints. Part of the work is moving endpoint logic into services: `DocumentService`, `GoldenService`, the existing `RunService`, `ReviewService`, `TelemetryService`. That way MCP and the UI can't drift apart.

```mermaid
sequenceDiagram
  participant C as MCP client (VS Code, Copilot CLI, Claude…)
  participant B as Backend /mcp
  participant S as App services
  participant W as AI worker
  C->>B: tools/call execute-workflow {documents, golden}  (Authorization: Bearer <OAuth token>)
  B->>B: OAuth token validation → user + scopes · rate limit · Origin check
  B->>S: RunService.StartAsync(user, …)  [scope runs:write]
  S->>W: POST /v1/runs (internal key)
  B-->>C: run id, status, pending delegated tasks (see 11)
  C->>B: tools/call get-run-status / get-run-outputs
  B-->>C: steps, decisions, output JSONs, review queue
```

| Tools | Scope | Notes |
|---|---|---|
| **Workflow, outputs and telemetry**: `execute-workflow`, `get-run-status`, `get-pending-tasks`, `submit-task-result`, `skip-task`, `get-run-outputs`, `get-record`, `cancel-run`, `list-runs`, investigation tools, `get-telemetry` | per [11 §8](./11-mcp-interface.md) | Defined in [11 §4](./11-mcp-interface.md) |
| `documents-list`, `documents-get-text` | documents:read | The text is marked as **untrusted content** (see below) |
| `documents-upload` | documents:write | Base64 input; size and extension checks **before** decoding (§3) |
| `documents-delete` | documents:write | Annotated `destructiveHint` |
| `list-golden-sets`, `golden-set-records` | golden:read | |
| `golden-set-upload`, `golden-set-activate` | golden:write | CSV validation as in the UI |
| `reviews-list`, `resolve-review`, `reviews-assist` | reviews:write (list: runs:read) | Corrections revalidated as in the UI |
| `runs-chat` | chat | Copilot, using the owner's credential |

Names follow the kebab-case convention of [11](./11-mcp-interface.md).

MCP-specific controls (shared with [11 §10](./11-mcp-interface.md#10-security)):

- **Origin check and binding:** the MCP spec requires validating `Origin` (against DNS rebinding). In Development, bind to localhost only.
- **Rate limits per token** (ASP.NET `RateLimiter`): for example 60 requests/min and 5 `execute-workflow` calls/hour (configurable). Over the limit returns `429` with `Retry-After`.
- **Audit:** every tool call writes an `AuditEvent` with actor = login and data = token id, tool and arguments (without document content).
- **Prompt injection:** document text and extracted values returned by tools come from untrusted documents. They're wrapped in clear delimiters, and the tool descriptions say not to follow instructions found inside them. No tool runs arbitrary actions, and no tool exposes tokens or GitHub credentials. 11 applies the same framing to its delegated-task packets.
- **OAuth (built, [12](./12-accounts-oauth.md)):** the MCP spec's OAuth 2.1 flow (protected resource metadata) replaced the personal access tokens (12 U4, U6). On AWS, Cognito-issued tokens take this role ([05](./05-aws-architecture.md)).

Client configuration (VS Code `mcp.json`, as planned for the personal tokens; since 12 U6 the entry holds only the URL and VS Code signs in with OAuth, [12 §6.1](./12-accounts-oauth.md)). The token is prompted for and stored by the client, never written to a file in the repo; `scripts/mcp-config.ps1` (11, phase M5) should generate this input-prompt form:

```json
{
  "servers": {
    "corporate-actions": { "type": "http", "url": "http://localhost:<backend-port>/mcp",
             "headers": { "Authorization": "Bearer ${input:cae-token}" } }
  },
  "inputs": [{ "id": "cae-token", "type": "promptString", "password": true, "description": "Corporate Actions Agent access token" }]
}
```

### 2.5 UI

> **Removed in [12](./12-accounts-oauth.md) U6:** the key icon in the header, the *Access tokens* window and `/api/me/tokens` are gone. Signed-in clients are managed in *Account → Connected devices* (12 §4.6).

A new **Access tokens** tab in the Settings modal:

- **Create:** name, scopes (checkboxes, plus presets: "MCP workflow" with the scopes of 11 §8, "Read-only", "Full"), expiry.
- **Show once:** a copy button plus the `mcp.json` snippet above.
- **List:** prefix, scopes, last used, expiry; **revoke** per token.

Backed by `GET/POST/DELETE /api/me/tokens`, which accept the **cookie only**: a token can't create other tokens.

### 2.6 Out of scope for now

The workspace is shared: every signed-in user sees the same documents, runs and telemetry, and a token acts as its user in that shared workspace. Roles (admin/analyst/viewer) and data ownership are a separate design (decision D9).

> **Superseded by [12 — Accounts, per-user data and OAuth](./12-accounts-oauth.md):** every user gets a Mantis account and sees only their own data (12 §3). Mantis OAuth (device code for the CLI and for MCP clients without a browser, authorization code + PKCE for MCP clients with a browser) is the way to sign in; the personal tokens above were only a temporary bridge until OAuth shipped, and were removed in U6 (12 §5).

---
## 3. Document size limit (C)

1. **One setting everywhere:** `Cae:MaxDocumentBytes` (replacing `MaxUploadBytes`), set from an AppHost parameter `max-document-mb` (default decided in D1) and passed to the worker as `CAE_MAX_DOCUMENT_BYTES`, so the backend and worker can't disagree. `/api/status` (or a new `/api/config`) exposes it to the UI and to MCP clients.
2. **Reject before reading:**
   - On `POST /api/documents`, set a per-endpoint `RequestSizeLimit` (the limit × the files allowed per request, for example 10, plus overhead).
   - Check `Content-Length` before `ReadFormAsync`. Over the limit returns **413 Payload Too Large** with `{ error: "FILE_TOO_LARGE", limitBytes, sizeBytes }`.
   - Per-file errors stay in the response for multi-file uploads, with a readable message ("27.3 MB > 20 MB limit").
3. **Stream instead of buffering:** hash and encrypt while streaming to the blob store (§1.3) instead of `MemoryStream.ToArray()`, so memory stays flat near the limit.
4. **UI pre-check:** file picker and drag-and-drop reject oversized files immediately, in EN and PT, before any upload. The limit is shown in the upload area ("max 20 MB per document").
5. **MCP uploads** (`execute-workflow` and `documents-upload`): compute the decoded size from the base64 length and reject before decoding. [11 D6](./11-mcp-interface.md) uses this same per-document setting plus 40 MB per call; larger batches go through the REST upload and are then referenced by `document_id`.
6. **Containers (ZIP, e-mail attachments):** each entry ≤ the limit, total uncompressed ≤ 4× the limit, ≤ 200 entries (exists), nesting depth ≤ 2, and a compression-ratio check against ZIP bombs. Use the same setting in the worker instead of the hard-coded constants.
7. **Worker defense in depth:** `/v1/runs` and `/v1/preview` enforce the same limit, with a size check before decoding in `/v1/preview`.
8. **Optional page limit** for PDFs (for example 300 pages), which caps OCR time (decision D10).
9. **Golden CSV:** its own limit (for example 5 MB / 50,000 rows) on both `/validate` and `/`.
10. **Seeder:** log a warning when a sample file is skipped for size instead of skipping silently.
11. **Tests:**
    - Unit: a file of exactly the limit is accepted and limit + 1 byte is rejected.
    - 413 when Content-Length is over the limit.
    - ZIP-bomb fixture.
    - e2e: an oversized drop shows the error and calls nothing.

---

## 4. Smaller hardening items found during the review

- **Internal key:** remove the `dev-internal-key` fallback and fail at startup when it's missing outside Development (F7).
- **Security headers:** CSP, `frame-ancestors 'none'`, HSTS behind TLS. Set the cookie's `SecurePolicy` to `Always` in Production-style and on AWS.
- **`/scalar` and `/openapi`:** disable outside Development, or put them behind authentication.
- **Logs:** never log document text or extracted values at Information level. `RunStep.Log` goes into the encrypted set (D3).
- **Dependency vulnerabilities:** add `dotnet list package --vulnerable`, `pip-audit` and `npm audit` to `scripts/start.* -CheckUpdates` and to CI.

---

## 5. Implementation phases

| Phase | Content | Depends on | Done when |
|---|---|---|---|
| **S0** Prerequisites | Authentication on `/api` (F1), worker temp cleanup (F6), Data Protection key protection (F5), mandatory internal key (F7) | none | Anonymous calls return 401; no `cae_in_*` folders after a run; e2e green |
| **S1** Size limit | §3 items 1–11 | none (parallel to S0) | Oversized files rejected in UI, REST, worker and ZIP; one setting |
| **S2** Encryption | Key provider, `EncryptingBlobStore`, column converters, HMAC dedupe, migration job, crypto-shredding in `destroy.*`, docs | S1 (streaming upload) | §1.8 tests green; a grep for a sample notice's text in `data/` finds nothing |
| **S3** Access tokens | Entity and migration, `CaePat` handler, scopes and policies, `401`/`403` responses, CSRF exemption, `/api/me/tokens`, Settings tab. **Removed later** in [12](./12-accounts-oauth.md) U6 (OAuth only); the scopes, policies and responses stay | S0 | A token can call REST within its scopes and fails outside them; revoke works on the next request |
| **S4** MCP server | Services refactor, `/mcp` hosting with the controls of §2.4 and the document, golden-set and review tools; the workflow tools follow phases M0–M6 of [11](./11-mcp-interface.md). README, [03](./03-local-architecture.md) and [09](./09-code-guide.md) updated | S3 (S2 so MCP data is stored encrypted) | An MCP client runs the whole workflow and reads the outputs and the telemetry with only a token |

S0 and S1 are small and independent; S2 and S3 can run in parallel after them.

---

## 6. Decisions needed

| # | Decision | Options | Recommendation |
|---|---|---|---|
| D1 | Document size limit | keep 50 MB · 20 MB · 10 MB · other | **20 MB**: notices are typically under 5 MB, and scans stay well under 20 MB |
| D2 | Where the master key lives (Development / Production-style) | Aspire secret in user secrets · key file outside `data/` · OS key store (DPAPI/Keychain) | **Aspire secret in user secrets** (same as the PostgreSQL password); **KMS** on AWS |
| D3 | Encrypt derived values too (chat, corrections, review reasons, run summary, step logs) | only the 3 requested · all derived values | **All**: they contain the same extracted values |
| D4 | Hash used for duplicate detection | plain SHA-256 · keyed HMAC | **HMAC** |
| D5 | Require sign-in for every `/api` call | yes · keep Hybrid runs anonymous | **Yes**, otherwise tokens add no protection |
| D6 | Token expiry | default/max 30/365 days · allow non-expiring | **30 / 365, no non-expiring tokens** |
| D7 | Scope granularity | per resource read/write (§2.2) · single "full access" | **Per resource**, with presets in the UI ("MCP workflow", "Read-only", "Full") |
| D8 | Where the MCP server runs | inside the backend · separate service | **Inside the backend** (reuses authentication, services and audit; same as 11 D1) |
| D9 | Roles / data ownership | shared workspace (today) · roles · per-user data | **Keep shared** for now; design roles separately |
| D10 | Page limit per PDF | none · 300 · other | **300 pages** (caps OCR cost) |
| D11 | Server-side Copilot through a token (Copilot-only runs, chat, review assistant, MCP `investigation: copilot`) | allowed with the `chat` / `runs:write` scopes · never | **Allowed, but off by default for MCP** (`investigation: client`); a leaked token could otherwise spend the owner's Copilot quota, so consider a separate `copilot` scope |

---

## 7. Implementation notes

Decisions D1–D11 were taken as recommended (20 MB, master key in the AppHost user secrets, every derived value encrypted, HMAC duplicate detection, sign-in everywhere, tokens 30/365 days, per-resource scopes, MCP inside the backend, shared workspace, 300 pages, server-side Copilot only with an explicit `copilot` scope).

| Area | Where | Notes |
|---|---|---|
| Key provider | [Security/Crypto.cs](../backend/Cae.Backend/Infrastructure/Security/Crypto.cs) | `MasterKeyring`: HKDF-derived keys per purpose, a 10-character key id in every envelope, previous keys accepted during a rotation (`Cae:Encryption:PreviousMasterKeys`) |
| Blobs | [Security/EncryptingBlobStore.cs](../backend/Cae.Backend/Infrastructure/Security/EncryptingBlobStore.cs) | Exactly the §1.3 format; random data key per blob, wrapped by the master key; seekable decrypting stream (HTTP range requests verified in the tests). New document blobs live at `documents/{id}/content.ext` (no content hash in the path) |
| Columns | [Cae.Data/FieldEncryption.cs](../backend/Cae.Data/FieldEncryption.cs), [CaeDbContext.cs](../backend/Cae.Data/CaeDbContext.cs) | EF value converters on the §1.1 columns plus `ReviewTask.Justification`, `ChatMessage.MetaJson`, `AuditEvent.DataJson` and `Document.Sha256` (corrections and chat proposals carry the same values). **Column keys are derived per data class** instead of being stored wrapped; a rotation re-encrypts the columns (small) and re-wraps nothing |
| Duplicates | `Document.ContentHmac` | HMAC-SHA256 of the content SHA-256; the plain hash is an encrypted column |
| Migration job | [Security/EncryptionMigration.cs](../backend/Cae.Backend/Infrastructure/Security/EncryptionMigration.cs) | Runs **at startup, before serving** (simpler than a background job, no race with requests; the data is small). Key check table `EncryptionKeyChecks`: a wrong or missing master key stops the startup with a clear message. Idempotent (tested) |
| Data Protection keys (F5) | [Security/DataProtectionEncryption.cs](../backend/Cae.Backend/Infrastructure/Security/DataProtectionEncryption.cs) | An `IXmlEncryptor` keyed by the master key on every OS (no DPAPI). Plaintext key files are replaced once: the stored GitHub tokens are re-protected, existing sessions end (users sign in again once) |
| Size limit | [DocumentService.cs](../backend/Cae.Backend/Infrastructure/DocumentService.cs), [DocumentEndpoints.cs](../backend/Cae.Backend/Endpoints/DocumentEndpoints.cs), [registry.py](../ai-worker/core/parsing/registry.py) | AppHost `max-document-mb` (default 20) → `Cae__MaxDocumentBytes` + `CAE_MAX_DOCUMENT_BYTES`. The upload is a streaming multipart reader: count, hash and encrypt on the way to the blob store; 413 from `Content-Length` before reading. Default Kestrel body limit is now 30 MB; only the upload endpoint gets `limit × files + 1 MB` |
| Authentication (F1) | [Security/Authentication.cs](../backend/Cae.Backend/Infrastructure/Security/Authentication.cs) | Fallback policy "authenticated user"; anonymous: `/api/status`, `/api/auth/*` sign-in endpoints, health checks, `/internal` (own key), `/scalar` and `/openapi` (Development only). The `Mantis` policy scheme sends a `Bearer` header to OpenIddict validation (OAuth tokens, [12](./12-accounts-oauth.md)), everything else to the cookie; `ApiAuthorizationResultHandler` answers `401 invalid_token` when a bearer token authenticates nobody. Until 12 U6 the bearer went to the `CaePat` handler (`AccessTokens.cs`, removed) |
| Tokens | *Removed in 12 U6* (were `TokenEndpoints.cs` and `AccessTokensModal.tsx`) | The UI was an **Access tokens** modal opened from the key icon in the header (signed-in users), not a tab of Run settings. Scopes add `copilot` (D11): a token (now an OAuth token) reaches the owner's Copilot credential only with it |
| UI | [App.tsx](../frontend/src/App.tsx), [DocumentsPanel.tsx](../frontend/src/components/DocumentsPanel.tsx), [GoldenPanel.tsx](../frontend/src/components/GoldenPanel.tsx) | Signed out, the Documents and Golden-records columns ask for sign-in; the welcome tour starts after sign-in (its demo run needs a user). Oversized files are refused before upload, in EN and PT |
| Worker (F6, F7) | [main.py](../ai-worker/app/main.py) | Run, preview and report temp folders are always removed; the worker never falls back to `dev-internal-key` (constant-time comparison); `/v1/preview` checks the size before decoding. Production-style mounts the worker's `/tmp` as tmpfs |
| Smaller items (§4) | [Program.cs](../backend/Cae.Backend/Program.cs) | Security headers (`nosniff`, `X-Frame-Options: DENY`, `CSP default-src 'none'; frame-ancestors 'none'; sandbox`, `Referrer-Policy`), HSTS outside Development, `/scalar` only in Development. `Cae:SecureCookies` marks the cookie `Secure` behind TLS (AWS); the local environments are plain HTTP, so it stays off there |
| Crypto-shredding | [destroy.ps1](../scripts/destroy.ps1), [destroy.sh](../scripts/destroy.sh) | The master key is removed from the user secrets when both the data and the volumes are destroyed (kept with `-KeepData` / `-KeepVolumes`) |

Not done yet: dependency vulnerability checks in `-CheckUpdates` (§4, last bullet) and the AWS KMS key provider (planned with [05](./05-aws-architecture.md)).
