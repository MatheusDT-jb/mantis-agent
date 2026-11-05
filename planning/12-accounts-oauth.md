# 12 — User accounts, per-user data and OAuth (plan)

**Status: planned, not implemented.** Three steps, each one built on the previous:

1. **Accounts.** Every user has a Mantis account, created in a few seconds (email and password, or *Continue with GitHub*).
2. **Per-user data.** Every user sees only their own documents, golden records, runs, reviews, outputs, telemetry and settings.
3. **OAuth.** Mantis becomes its own OAuth authorization server. The `mantis` CLI (normal mode, not `-simple`) and MCP clients sign in with it, using a GitHub-style **device code** (URL + code) where that fits. The personal access tokens of [10 §2.2](./10-security.md) remain only as a **fallback** for automation and can be removed later.

It builds on [10 — Security hardening](./10-security.md) (authentication on every `/api` endpoint, scopes, encryption) and changes how [11 — MCP interface](./11-mcp-interface.md) authenticates (§6). The decisions that need an answer are in §9, each with a recommendation.

---

## 0. Where we are today

| # | Finding | Where | Impact |
|---|---|---|---|
| A1 | **The only identity is GitHub.** A `User` row is created on the first GitHub sign-in (Device Flow or PAT) and is keyed by `GitHubId`; there is no Mantis account, password or email | [AuthEndpoints.cs](../backend/Cae.Backend/Endpoints/AuthEndpoints.cs), [Entities.cs](../backend/Cae.Data/Entities.cs) | Signing in and "having Copilot" are the same thing; a user without Copilot can't have an identity |
| A2 | **No endpoint requires a user** (finding F1 of [10](./10-security.md)) | [Program.cs](../backend/Cae.Backend/Program.cs) | Anonymous callers can use everything |
| A3 | **Data has no owner.** `Document.UploadedBy`, `GoldenSet.UploadedBy`, `Run.StartedBy`, `ChatMessage.Author` and `AuditEvent.Actor` are free-text login strings (`"seed"`, `"demo"`, `"anonymous"`, a GitHub login). Lists return every row | [Entities.cs](../backend/Cae.Data/Entities.cs), [Endpoints/](../backend/Cae.Backend/Endpoints) | Everyone sees everyone's data |
| A4 | **Global state that should be per user:** the *active* golden set (`IsActive`, one for the whole database), document de-duplication by SHA-256 across all users, the sample seeding | [DocumentEndpoints.cs](../backend/Cae.Backend/Endpoints/DocumentEndpoints.cs), [Services.cs](../backend/Cae.Backend/Infrastructure/Services.cs) | One user's upload or activation changes what another user gets |
| A5 | **Live updates aren't checked.** `RunHub.Watch(runId)` adds any connection to any run's group | [Services.cs](../backend/Cae.Backend/Infrastructure/Services.cs) | Anyone who knows a run id receives its events |
| A6 | **The CLI signs in to the app with the user's GitHub token** (`POST /api/auth/pat`) and keeps the cookie (PR #10) | [app_client.py](../ai-worker/app/mantis_cli/app_client.py) (PR #10) | The app session depends on a GitHub token stored on the machine |

---

## 1. Target architecture

```mermaid
flowchart LR
  subgraph clients[Clients]
    web[Web UI<br/>cookie session]
    cli[mantis CLI<br/>device code]
    mcp[MCP clients<br/>auth code + PKCE]
    bridge[mantis mcp<br/>stdio bridge]
    ci[Scripts / CI<br/>personal token: fallback]
  end
  subgraph backend[Mantis backend]
    acct[Accounts<br/>ASP.NET Core Identity]
    as[Authorization server<br/>OpenIddict]
    api[REST /api]
    mcpe[MCP /mcp]
    own[(Data owned by<br/>OwnerId)]
  end
  gh[GitHub<br/>link for Copilot]
  web --> acct
  cli -- "/oauth/device → code → /oauth/token" --> as
  mcp -- "/oauth/authorize + PKCE" --> as
  bridge -. uses the CLI's tokens .-> mcpe
  as --> acct
  cli -- Bearer --> api
  mcp -- Bearer (aud=/mcp) --> mcpe
  ci -- Bearer cae_pat_ --> api
  api --> own
  mcpe --> own
  acct -. linked account .-> gh
```

| Part | Choice | Why |
|---|---|---|
| Accounts | **ASP.NET Core Identity** on the existing `User` (becomes `IdentityUser<Guid>`), EF Core on SQLite/PostgreSQL | Password hashing (PBKDF2), lockout, email confirmation, reset tokens and external logins out of the box; same database and migrations as today |
| Authorization server | **OpenIddict** (server + validation stacks, EF Core stores) hosted in the backend | Standard OAuth 2.0/2.1: device authorization grant (RFC 8628), authorization code + PKCE, refresh tokens, revocation, server metadata (RFC 8414). Leaves user authentication to Identity. Open source (Apache-2.0); no extra container |
| Web UI | Keeps the **cookie session** (now for a Mantis account) | No tokens in the browser; the CSRF header check stays |
| GitHub | Becomes a **linked account** on the Mantis account (for Copilot), and optionally a way to sign in | Copilot still needs the user's GitHub token, but identity no longer depends on it |

Alternative considered: an external identity server container (e.g. Keycloak) with device flow built in. It's heavier (a JVM container in both environments) and adds a second user database, so it's not recommended for this size (decision D12).

---

## 2. Accounts

### 2.1 Creating an account and signing in

| Screen | Content |
|---|---|
| **Sign up** | Name, email, password (minimum 12 characters, checked against a common-password list), or **Continue with GitHub**. One step; the user is signed in right after |
| **Sign in** | Email + password, or Continue with GitHub. Lockout after 5 failed attempts for 5 minutes |
| **Forgot password** | Email with a one-time reset link (Identity tokens, 1 hour) |
| **Account** | Profile; **GitHub / Copilot** (link, re-check, unlink: replaces today's *Sign in to Copilot* panel); **Connected devices** (§4.6); **Access tokens** (fallback, §5); change password; delete account |

- **Continue with GitHub** uses the GitHub Device Flow that already works (`/api/auth/device/*`). It creates the account from the GitHub profile when there's none for that GitHub id (or for a verified email that matches), and links the token for Copilot in the same step. No callback URL is needed, so it works with the random Development ports.
- Email confirmation: required before sign-in when email sending is configured (decision D2). In Development, Aspire adds a **Mailpit** container, so the emails can be opened locally.
- Who can sign up: open in Development; `Accounts:AllowedEmailDomains` (or invites) for deployments (decision D3).

### 2.2 Copilot without the sign-in

Copilot features read the token from the **linked GitHub account**, as they read today's `Credential` row. An account without a linked GitHub account can run the Hybrid pipeline (local models) and sees *Link GitHub to use Copilot* where Copilot is needed. This separates "who you are" from "which AI you can use".

### 2.3 Existing data and users

- Every existing `User` (GitHub identity) becomes an account with GitHub linked and no password. They keep signing in with *Continue with GitHub* and can add a password later.
- Rows whose login string matches an account are assigned to it (§3.2).
- Rows from `seed`, `demo`, `anonymous` or unknown logins are assigned to the **first account created or signed in after the upgrade**, once, with an audit event (decision D4).

---

## 3. Per-user data

### 3.1 What a user owns

| Data | Today | Owned through |
|---|---|---|
| Documents (+ blobs) | global | `Document.OwnerId` |
| Golden sets (+ records) | global, one active set | `GoldenSet.OwnerId`; **active set per owner** |
| Runs (+ steps, documents, records, reviews, corrections, chat, artifacts) | global | `Run.OwnerId` (children follow their run) |
| AI usage (telemetry) | per run | `AiUsage.OwnerId` (also covers usage without a run) |
| Run settings, linked GitHub, access tokens, OAuth grants | per GitHub user | `UserId` (already, or new tables) |
| Audit events | free-text actor | `ActorUserId` added; the text actor stays for history |

### 3.2 Enforcement

1. **Owner columns plus migrations** for both providers, through `scripts/add-migration.ps1` (`AddOwnership`). A backfill in the migration maps the login strings to user ids (§2.3) and then makes `OwnerId` required.
2. **EF Core global query filters** on the owned roots (`Document`, `GoldenSet`, `Run`, `AiUsage`): `OwnerId == currentUser`, with the current user resolved per request. Child tables are reached through their run, and the filters are added there too, as a second layer.
3. **Writes:** a `SaveChanges` interceptor sets `OwnerId` on new rows and refuses to save a row owned by someone else.
4. **Someone else's id returns `404`**, never `403`, so ids can't be probed.
5. **Explicit bypass only:** worker callbacks (`/internal/*`), the seeder, the telemetry backfill and migrations use `IgnoreQueryFilters()` with a comment. A test fails if any other code does.
6. **Live updates:** `RunHub` requires an authenticated user, and `Watch(runId)` checks ownership before joining the group.
7. **Per-owner uniqueness:** document de-duplication becomes `(OwnerId, Sha256)`; golden set name/version and the active set become per owner; `Run.ShortId` stays globally unique.
8. **Blob keys get an owner prefix:** `users/{ownerId}/documents/…` and `users/{ownerId}/runs/…`. This enables per-user S3 policies on AWS and per-user keys in the encryption plan ([10 §1](./10-security.md)).
9. **Telemetry** is computed over the owner's rows only, so the `mine=true` filter of the CLI's `-tel` becomes the default behaviour.
10. **Sample data** (Initial profile): seeded **per account** when it's created: rows owned by the account, pointing at shared read-only sample blobs (decision D5).

### 3.3 Deleting an account

All owned rows and blobs are deleted, OAuth grants and tokens are revoked, and the linked GitHub credential is removed. With the per-user data key from [10 §1](./10-security.md), the account's key is destroyed too, which makes copies in backups unreadable (crypto-shredding).

---

## 4. Mantis OAuth

### 4.1 Endpoints

| Endpoint | Purpose |
|---|---|
| `/.well-known/oauth-authorization-server`, `/.well-known/openid-configuration` | Server metadata (RFC 8414): endpoints, grant types, scopes, PKCE methods |
| `/oauth/device` | Device authorization (RFC 8628): returns `device_code`, `user_code`, `verification_uri`, `verification_uri_complete`, `expires_in`, `interval` |
| `/device` (web UI page) | Where the user enters the code (prefilled from `verification_uri_complete`) and approves |
| `/oauth/authorize` | Authorization code + PKCE (S256 only): sign-in and consent page in the web UI |
| `/oauth/token` | `device_code`, `authorization_code` and `refresh_token` grants |
| `/oauth/revoke` | Token revocation (RFC 7009), used by `mantis -logout` |
| `/.well-known/oauth-protected-resource/mcp` | Protected Resource Metadata (RFC 9728) for the MCP endpoint (§6) |

### 4.2 Device flow (the CLI, and anything without a browser)

```mermaid
sequenceDiagram
  participant C as mantis CLI
  participant AS as Mantis /oauth
  participant U as User (browser, signed in)
  C->>AS: POST /oauth/device (client_id=mantis-cli, scope, resource=/api)
  AS-->>C: device_code, user_code WDJB-MJHT, verification_uri, interval 5 s
  C->>C: print "Open http://…/device and enter WDJB-MJHT" (and the full link)
  loop every interval
    C->>AS: POST /oauth/token (grant_type=device_code)
    AS-->>C: authorization_pending / slow_down
  end
  U->>AS: /device → sign in if needed → enter code
  AS-->>U: "Mantis CLI on DESKTOP-K4BVACF wants to: run workflows, read telemetry" [Approve] [Deny]
  U->>AS: Approve
  C->>AS: POST /oauth/token (grant_type=device_code)
  AS-->>C: access_token (15 min) + refresh_token (rotating)
```

Rules (RFC 8628 §5 and the usual hardening):

- **User code:** 8 characters from `BCDFGHJKLMNPQRSTVWXZ`, shown as `XXXX-XXXX`, case-insensitive, valid for 10 minutes and single-use.
- **Code entry:** rate limited per session and per IP, with a lockout after repeated misses, so codes can't be guessed.
- **The approval page says what is being granted:** client name, the scopes in plain language, when and from which IP the request was made, and a warning to approve only codes you started yourself (against phishing).
- **Deny ends the flow** (`access_denied`); expiry ends it with `expired_token`. Polling faster than `interval` returns `slow_down`.
- Every approve and deny writes an audit event.

### 4.3 Authorization code + PKCE (MCP clients with a browser)

Following the MCP authorization spec (revision 2026-07-28):

- PKCE with S256 is required.
- Loopback redirect URIs are allowed for native clients (`http://127.0.0.1:{any port}/…`).
- The `iss` value is returned in the authorization response (RFC 9207), and clients validate it.
- The client sends the **`resource` parameter** (RFC 8707); the token's audience is bound to it (§6).
- Client registration: **Client ID Metadata Documents** (the spec's recommended option) plus the pre-registered clients below. Dynamic Client Registration (optional in the spec) only if a client we target needs it (decision D9).

### 4.4 Clients and scopes

| Client | Type | Grants |
|---|---|---|
| `mantis-cli` | public, pre-registered | device code, refresh token |
| `mantis-mcp-bridge` | public, pre-registered | device code, refresh token (the `mantis mcp` stdio bridge, §6) |
| MCP clients (VS Code, Copilot CLI, Claude, …) | public, Client ID Metadata Document | authorization code + PKCE, refresh token |

The **scopes are the ones from [10 §2.2](./10-security.md)** (`documents:read|write`, `golden:read|write`, `runs:read|write`, `reviews:write`, `chat`, `telemetry:read`) plus `offline_access` for refresh tokens. A cookie, an OAuth token or a personal token gives the **same claims** (user id plus scopes), so the authorization policies don't care how the user signed in.

### 4.5 Tokens

| Token | Format / lifetime | Notes |
|---|---|---|
| Access token | **Reference token** (opaque, stored hashed by OpenIddict), 15 minutes (decision D7/D8) | Revocation takes effect immediately; the server looks it up on each request |
| Refresh token | 30 days, sliding, **rotated on every use**, with reuse detection | Reusing an old refresh token revokes the whole grant (theft signal) |
| Device code | 10 minutes, single-use | |
| Signing / encryption keys | Development: OpenIddict development certificates; Production-style: keys kept outside `data/` (same approach as the master key in [10 §1.2](./10-security.md)); AWS: Secrets Manager / KMS | |

Changing the password or deleting the account revokes every grant. Signing out of the web session doesn't affect devices.

### 4.6 Connected devices

The Account page lists every grant: client, when it was approved, last use, approximate location (IP) and scopes. **Revoke** ends it on the next request. This replaces most uses of personal tokens.

---

## 5. Personal access tokens as a fallback

[10 §2.2–2.5](./10-security.md) is kept but reduced: `cae_pat_…` tokens for **automation without a person** (CI, scheduled scripts). Same scopes; expiry required; created from the Account page; shown as *Fallback: prefer signing in with `mantis -auth`*. They're accepted by REST and, when enabled, by `/mcp` (`Mcp:AllowPersonalTokens`, off by default once OAuth is in place). They can be removed once nothing uses them: the Account page shows the last use of each token.

---

## 6. MCP authentication (changes to [11 §8](./11-mcp-interface.md))

| Topic | With this plan |
|---|---|
| Discovery | `/mcp` answers unauthenticated requests with `401` and `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/mcp", scope="runs:read runs:write"` |
| Protected Resource Metadata | `resource` = the canonical MCP URL, `authorization_servers` = this backend, `scopes_supported` (no `offline_access`, as the spec asks) |
| Audience | Tokens issued for `resource=…/mcp` are accepted **only** by `/mcp`, and `/api` tokens only by `/api`. A token for one is rejected by the other (RFC 8707 audience binding) |
| Insufficient scope | `403` with `WWW-Authenticate: Bearer error="insufficient_scope", scope="…"`, so the client can ask for more |
| stdio clients | The spec says stdio servers take credentials from the environment. `mantis mcp` (the stdio bridge in [11 M5](./11-mcp-interface.md)) uses the **CLI's device-flow tokens** (its own `mantis-mcp-bridge` grant), so stdio clients also get the URL + code sign-in |
| Fallback | Personal tokens on `/mcp` only when `Mcp:AllowPersonalTokens=true` |
| Owner | Every MCP tool runs as the token's user, so per-user isolation (§3) applies unchanged |

---

## 7. CLI changes (follow-up to PR #10)

| Command | Today (PR #10) | With this plan |
|---|---|---|
| `mantis -auth` | GitHub Device Flow; signs in to the app with the GitHub token | **Mantis device flow** (`mantis-cli`): prints the URL and code, waits for approval, stores the refresh token in the OS credential store. Shows the account and whether GitHub/Copilot is linked |
| `mantis -auth -github` | — | GitHub Device Flow for `-simple` (the user's own Copilot, used locally) |
| `mantis -r`, `-tel` | App session cookie | `Authorization: Bearer` with automatic refresh. Without a valid sign-in: starts the device flow right away ("you'll be asked to sign in") |
| `mantis -simple -r` | GitHub token | Unchanged: the user's own Copilot, no app. Prompts `mantis -auth -github` on first use |
| `mantis -logout` | — | Revokes the grant (`/oauth/revoke`) and deletes the local tokens |
| CI | — | `MANTIS_TOKEN=cae_pat_…` (fallback) instead of the device flow |

Copilot for app runs comes from the account's linked GitHub (§2.2), so `-r` no longer needs a GitHub token on the machine.

---

## 8. Phases

| Phase | Scope | Depends on | Done when |
|---|---|---|---|
| **U0 — Decisions & spike** | §9; OpenIddict + Identity spike on .NET 10 with SQLite and PostgreSQL migrations; check that the Development random ports work with the issuer and redirect URIs | — | A device-flow token is issued and validated in the spike |
| **U1 — Accounts** | Identity on `User`, sign-up / sign-in / reset, *Continue with GitHub*, linked GitHub for Copilot, Account page, Mailpit in Development, migration of existing users; authentication on every `/api` endpoint ([10 S0](./10-security.md)) | U0 | A new user creates an account in under a minute; existing GitHub users sign in as before; anonymous calls get `401` |
| **U2 — Per-user data** | §3: owner columns plus backfill, query filters, interceptor, hub check, per-owner uniqueness and active set, blob prefixes, per-account samples, per-user telemetry, account deletion | U1 | The **isolation test matrix** passes: two users, every endpoint called with the other user's ids returns `404`, and lists never mix users; hub `Watch` is refused for other users' runs |
| **U3 — OAuth server + CLI** | §4 (device flow, `/device` page, refresh rotation, revocation, connected devices, metadata) and §7 (CLI) | U1 (U2 for meaningful scopes) | `mantis -auth` → approve in the browser → `mantis -r` and `-tel` work with bearer tokens; revoking the device stops the CLI on its next call |
| **U4 — MCP authorization** | §6: protected resource metadata, audience binding, authorization code + PKCE, Client ID Metadata Documents, scope challenges; `mantis mcp` bridge tokens; replaces the PAT prerequisite of [11 M0](./11-mcp-interface.md) | U3, 11 M0 | VS Code connects to `/mcp`, opens the browser, the user approves, and tools run as that user; a `/api` token is rejected by `/mcp` |
| **U5 — Fallback tokens, docs, e2e** | §5; README, planning 03/09/10/11, diagrams; e2e: sign-up, device approval driven by Playwright, the isolation matrix, MCP discovery | U3, U4 | The e2e report covers accounts, isolation, the device flow and MCP sign-in |

U1 and U2 are what turn "accounts" into "your own data". U3 and U4 can follow in either order once U1 is done.

---

## 9. Decisions needed

| # | Decision | Options | Recommendation |
|---|---|---|---|
| D1 | Ways to create an account | email + password · GitHub only · both | **Both**: email + password, or *Continue with GitHub* (existing Device Flow), which also links Copilot |
| D2 | Email confirmation and reset in Development | off · Mailpit container | **Mailpit** (Aspire); confirmation required only where email sending is configured |
| D3 | Who can sign up | anyone · allowed email domains · invites | **Anyone in Development**; allowed domains (`Accounts:AllowedEmailDomains`) for deployments |
| D4 | Existing rows without a matching account (`seed`, `demo`, `anonymous`) | first account after the upgrade · delete · leave hidden | **First account after the upgrade**, once, audited |
| D5 | Sample data in the Initial profile | per account · none | **Per account on creation** (own rows, shared read-only blobs) |
| D6 | Shared data between users (e.g. one golden set for the team) | none now · shared library with roles | **None now**: strictly per user, as asked; sharing and roles later |
| D7 | Access token format | reference (opaque, revocable) · JWT | **Reference**: immediate revocation; the database lookup is cheap at this scale |
| D8 | Lifetimes | access 15 min · refresh 30 days sliding, rotating · device code 10 min | **As listed** |
| D9 | MCP client registration | Client ID Metadata Documents · Dynamic Client Registration · both | **CIMD + pre-registered clients**; DCR only if a target client needs it |
| D10 | GitHub sign-in for `-simple` | `mantis -auth -github` · prompt on first `-simple` | **Both**: the flag, and an automatic prompt when it's missing |
| D11 | Personal tokens on `/mcp` | never · behind a setting · always | **Behind `Mcp:AllowPersonalTokens`**, off by default once U4 ships |
| D12 | Where accounts and OAuth live | in the backend (Identity + OpenIddict) · external identity server (e.g. Keycloak) | **In the backend**: one database, no extra container; the AWS mapping (Cognito federated to the corporate IdP, [05](./05-aws-architecture.md)) to be revisited in U5, as OpenIddict can federate to it |
