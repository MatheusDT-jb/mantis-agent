# 12 — User accounts, per-user data and OAuth (plan)

**Status: U1 (accounts), U3 (OAuth device flow + CLI), U4 (MCP authorization) and U6 (personal tokens removed: OAuth only) implemented; U2 (per-user data) moves into [13 — Runs and executions](./13-runs-and-executions.md) §4, which reshapes the same tables; U5 (docs and e2e) follows each phase. Decisions answered on 2026-11-05 (§9); what the implementation settled is in §10.** Three steps, each one built on the previous:

1. **Accounts.** Every user has a Mantis account (name, email and password), created in a few seconds by anyone. A Mantis account and a GitHub account are separate things: GitHub is only *linked* to an account to give it Copilot (and the profile photo).
2. **Per-user data.** Every user sees only their own documents, golden records, runs, reviews, outputs, telemetry and settings. There is no sharing between users.
3. **OAuth.** Mantis becomes its own OAuth authorization server. The `mantis` CLI (normal mode) and MCP clients sign in with it: a GitHub-style **device code** (URL + code) for the CLI and for MCP clients without a browser, and the browser flow MCP clients already implement. The personal access tokens of [10 §2.2](./10-security.md) were only a **temporary bridge** until OAuth shipped, and were removed in phase U6 (§5). `mantis -simple` stays standalone: no Mantis sign-in at all, only GitHub for the models (§7).

It builds on [10 — Security hardening](./10-security.md) (authentication on every `/api` endpoint, scopes, encryption) and changes how [11 — MCP interface](./11-mcp-interface.md) authenticates (§6).

---

## 0. Where we are today (before U1)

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
    mcpd[MCP clients without a browser<br/>device code: mantis-mcp]
    bridge[mantis mcp<br/>stdio bridge]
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
  mcpd -- "/oauth/device → code → /oauth/token" --> as
  mcpd -- Bearer (aud=/mcp) --> mcpe
  api --> own
  mcpe --> own
  acct -. linked account .-> gh
```

| Part | Choice | Why |
|---|---|---|
| Accounts | **ASP.NET Core Identity** on the existing `User` (becomes `IdentityUser<Guid>`), EF Core on SQLite/PostgreSQL | Password hashing (PBKDF2), lockout and reset tokens out of the box; same database and migrations as today |
| Authorization server | **OpenIddict** (server + validation stacks, EF Core stores) hosted in the backend | Standard OAuth 2.0/2.1: device authorization grant (RFC 8628), authorization code + PKCE, refresh tokens, revocation, server metadata (RFC 8414). Leaves user authentication to Identity. Open source (Apache-2.0); no extra container |
| Web UI | Keeps the **cookie session** (now for a Mantis account) | No tokens in the browser; the CSRF header check stays |
| GitHub | Only a **linked account** on the Mantis account: Copilot access and the profile photo. Never a way to sign in | A Mantis account and a GitHub account are different things; Copilot still needs the user's GitHub token |
| Email | **Gmail** over SMTP with **MailKit** (MIT), for password recovery only (§2.2) | Real email without a mail server of our own |

Alternative considered: an external identity server container (e.g. Keycloak) with device flow built in. It's heavier (a JVM container in both environments) and adds a second user database; the decision is to keep everything in the backend (D12).

---

## 2. Accounts

### 2.1 Creating an account and signing in

| Screen | Content |
|---|---|
| **Sign up** | Name, email, password (minimum 12 characters, checked against a common-password list). One step, **open to anyone** (D3), no confirmation email (D2); the user is signed in right after. Rate limited per IP |
| **Sign in** | Email + password. Lockout after 5 failed attempts for 5 minutes |
| **Forgot password** | Email (sent through Gmail, §2.2) with a one-time reset link |
| **Account** | Profile; **GitHub / Copilot** (link, re-check, unlink: replaces today's *Sign in to Copilot* panel); **Connected devices** (§4.6); **Use in VS Code** (§6.1) and the code sign-in for MCP clients without a browser (§6.2); change password; delete account. The temporary **Access tokens** were removed in U6 (§5) |

- **GitHub is linked, not used to sign in** (D1). Linking uses the GitHub Device Flow that already works (`/api/auth/device/*`), now from the Account page of a signed-in account. It stores the GitHub token for Copilot and the GitHub profile (login, avatar).
- **Header, top right:** the linked GitHub **avatar** next to the account name; without a linked GitHub account, the account's initials.
- One GitHub account can be linked to only one Mantis account at a time, so Copilot usage and the photo can't be borrowed by another account.

### 2.2 Password recovery through Gmail (D2)

| Topic | Design |
|---|---|
| Transport | SMTP `smtp.gmail.com:587` with STARTTLS, via **MailKit** behind an `IEmailSender`, so another provider (Amazon SES on AWS, [05](./05-aws-architecture.md)) can replace it later |
| Authentication | **App Password** for a personal Gmail account with 2-Step Verification (simplest). For a **Google Workspace** mailbox, Google requires **OAuth 2.0 (XOAUTH2)** since May 2025: a Google Cloud OAuth client plus a refresh token for the sender mailbox, both supported by MailKit |
| Secrets | Aspire secret parameters (`gmail-address`, and `gmail-app-password` or the OAuth client id/secret/refresh token), kept in the AppHost user secrets like the PostgreSQL password; never in the repo. Asked by `scripts/start.*` the first time |
| Without configuration | Development: the reset link is written to the backend log with a warning, so local work isn't blocked. Production-style and AWS: refuses to start without an email sender |
| Limits | Gmail SMTP sends up to about 2,000 messages a day, far more than password recovery needs |
| Reset rules | The same answer whether or not the email exists (no account discovery); the link is single-use and valid for 1 hour; rate limited per email and per IP; a successful reset signs out every session and revokes every OAuth grant, and a *your password was changed* email follows |

### 2.3 Copilot without the sign-in

Copilot features read the token from the **linked GitHub account**, as they read today's `Credential` row. An account without a linked GitHub account can run the Hybrid pipeline (local models) and sees *Link GitHub to use Copilot* where Copilot is needed. This separates "who you are" from "which AI you can use".

### 2.4 Existing data and users

- Existing `User` rows are GitHub identities without an email or password, so they can't sign in anymore. Their owners **create an account** and **link the same GitHub account**; at that moment, the rows tagged with that GitHub login (documents, golden sets, runs) move to the new account, with an audit event.
- Rows from `seed`, `demo` and `anonymous` are assigned to the **first account created after the upgrade**, once, with an audit event (D4).

---

## 3. Per-user data

### 3.1 What a user owns

Strictly per user: there is no sharing between users, and no team or shared golden sets (D6).

| Data | Today | Owned through |
|---|---|---|
| Documents (+ blobs) | global | `Document.OwnerId` |
| Golden sets (+ records) | global, one active set | `GoldenSet.OwnerId`; **active set per owner** |
| Runs (+ steps, documents, records, reviews, corrections, chat, artifacts) | global | `Run.OwnerId` (children follow their run) |
| AI usage (telemetry) | per run | `AiUsage.OwnerId` (also covers usage without a run) |
| Run settings, linked GitHub, OAuth grants | per GitHub user | `UserId` (already, or new tables) |
| Audit events | free-text actor | `ActorUserId` added; the text actor stays for history |

### 3.2 Enforcement

1. **Owner columns plus migrations** for both providers, through `scripts/add-migration.ps1` (`AddOwnership`). The migration assigns the `seed` / `demo` / `anonymous` rows (§2.4) and keeps GitHub-login rows unassigned until that GitHub account is linked; `OwnerId` is required for every new row.
2. **EF Core global query filters** on the owned roots (`Document`, `GoldenSet`, `Run`, `AiUsage`): `OwnerId == currentUser`, with the current user resolved per request. Child tables are reached through their run, and the filters are added there too, as a second layer.
3. **Writes:** a `SaveChanges` interceptor sets `OwnerId` on new rows and refuses to save a row owned by someone else.
4. **Someone else's id returns `404`**, never `403`, so ids can't be probed.
5. **Explicit bypass only:** worker callbacks (`/internal/*`), the seeder, the telemetry backfill and migrations use `IgnoreQueryFilters()` with a comment. A test fails if any other code does.
6. **Live updates:** `RunHub` requires an authenticated user, and `Watch(runId)` checks ownership before joining the group.
7. **Per-owner uniqueness:** document de-duplication becomes `(OwnerId, Sha256)`; golden set name/version and the active set become per owner; `Run.ShortId` stays globally unique.
8. **Blob keys get an owner prefix:** `users/{ownerId}/documents/…` and `users/{ownerId}/runs/…`. This enables per-user S3 policies on AWS and per-user keys in the encryption plan ([10 §1](./10-security.md)).
9. **Telemetry** is computed over the owner's rows only, so the `mine=true` filter of the CLI's `-tel` becomes the default behaviour.
10. **Sample data** (Initial profile): seeded **per account** when it's created: rows owned by the account, pointing at shared read-only sample blobs (D5).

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
  AS-->>C: access_token (1 day) + refresh_token (rotating)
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
- Client registration (D9): users **register in the normal interface** (their Mantis account) and then connect MCP clients to it. The clients themselves don't sign up: VS Code uses the pre-registered `mantis-vscode` client that the *Use in VS Code* button puts in its configuration (§6.1), and other clients use **Client ID Metadata Documents** (the spec's recommended option). Dynamic Client Registration (optional in the spec) is not offered.

### 4.4 Clients and scopes

| Client | Type | Grants |
|---|---|---|
| `mantis-cli` | public, pre-registered | device code, refresh token |
| `mantis-mcp-bridge` | public, pre-registered | device code, refresh token (the `mantis mcp` stdio bridge, §6) |
| `mantis-mcp` | public, pre-registered, shown as *MCP client (code sign-in)* (U6, §6.2) | device code, refresh token; tokens bound to the MCP resource, so they work on `/mcp` only |
| `mantis-vscode` | public, pre-registered (set by the *Use in VS Code* button, §6.1) | authorization code + PKCE with loopback redirects, refresh token |
| Other MCP clients (Copilot CLI, Claude, …) | public, Client ID Metadata Document | authorization code + PKCE, refresh token |

The **scopes are the ones from [10 §2.2](./10-security.md)** (`documents:read|write`, `golden:read|write`, `runs:read|write`, `reviews:write`, `chat`, `telemetry:read`) plus `offline_access` for refresh tokens. A cookie or an OAuth token gives the **same claims** (user id plus scopes), so the authorization policies don't care how the user signed in.

### 4.5 Tokens

| Token | Format / lifetime | Notes |
|---|---|---|
| Access token | **Reference token** (opaque, stored hashed by OpenIddict), valid for **1 day** (D7, D8) | Revocation still takes effect immediately, because the server looks the token up on each request; the long lifetime only means fewer refreshes |
| Refresh token | 30 days, sliding, **rotated on every use**, with reuse detection | The CLI asks to sign in again only after 30 days without use. Reusing an old refresh token revokes the whole grant (theft signal) |
| Device code | 10 minutes, single-use | |
| Signing / encryption keys | Development: OpenIddict development certificates; Production-style: keys kept outside `data/` (same approach as the master key in [10 §1.2](./10-security.md)); AWS: Secrets Manager / KMS | |

Changing or resetting the password, or deleting the account, revokes every grant. Signing out of the web session doesn't affect devices.

### 4.6 Connected devices

The Account page lists every grant: client, when it was approved, last use, approximate location (IP) and scopes. **Revoke** ends it on the next request. This replaced the personal tokens (§5).

---

## 5. Personal access tokens: removed (U6)

The direction is **OAuth on the platform, not tokens** (D7, D11). The personal tokens of [10 §2.2–2.5](./10-security.md) (`cae_pat_…`, built in 10 S3) were only a bridge for the time before OAuth shipped: same scopes, expiry required, accepted by REST and, behind `Cae:Mcp:AllowPersonalTokens`, by `/mcp`.

**Removed in U6** (OAuth only), once the CLI (U3) and MCP (U4) used OAuth:

- **UI:** the key icon in the header and its *Access tokens* window, and the *Use an access token instead* fallback of the *VS Code (MCP)* card.
- **API:** `GET`/`POST /api/me/tokens` and `DELETE /api/me/tokens/{id}` (now `404`); `cae_pat_` bearer authentication on `/api` and `/mcp` (a `cae_pat_…` token now gets `401 invalid_token`); the `Cae:Mcp:AllowPersonalTokens` setting.
- **Data:** the `AccessTokens` table, dropped by the migration `RemovePersonalTokens` (SQLite and PostgreSQL). Existing personal tokens stop working.
- **Code:** `AccessTokens.cs` and `TokenEndpoints.cs` are gone; what stays (scopes, the scope policies, the `Mantis` policy scheme that sends a Bearer header to OpenIddict validation and everything else to the cookie, the `401`/MCP challenge) lives in [Authentication.cs](../backend/Cae.Backend/Infrastructure/Security/Authentication.cs).

Automation uses OAuth too: the CLI's device flow for `/api`, and for MCP clients without a browser the `mantis-mcp` code sign-in (§6.2).

---

## 6. MCP authentication (changes to [11 §8](./11-mcp-interface.md))

| Topic | With this plan |
|---|---|
| Discovery | `/mcp` answers unauthenticated requests with `401` and `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/mcp", scope="runs:read runs:write"` |
| Protected Resource Metadata | `resource` = the canonical MCP URL, `authorization_servers` = this backend, `scopes_supported` (no `offline_access`, as the spec asks) |
| Audience | Tokens issued for `resource=…/mcp` are accepted **only** by `/mcp`, and `/api` tokens only by `/api`. A token for one is rejected by the other (RFC 8707 audience binding) |
| Insufficient scope | `403` with `WWW-Authenticate: Bearer error="insufficient_scope", scope="…"`, so the client can ask for more |
| stdio clients | The spec says stdio servers take credentials from the environment. `mantis mcp` (the stdio bridge in [11 M5](./11-mcp-interface.md)) uses the **CLI's device-flow tokens** (its own `mantis-mcp-bridge` grant), so stdio clients also get the URL + code sign-in |
| Clients without a browser | The `mantis-mcp` client: device flow (URL + code), tokens bound to the MCP resource (§6.2) |
| Personal tokens | None: removed in U6 (§5); a `cae_pat_…` token gets `401 invalid_token` |
| Owner | Every MCP tool runs as the token's user, so per-user isolation (§3) applies unchanged |

### 6.1 *Use in VS Code* (D9)

The user registers in the normal interface, then installs Mantis in VS Code from the Account page:

| Option | What it does |
|---|---|
| **Install in VS Code** button | Opens `vscode:mcp/install?{config}` (and a `vscode-insiders:` variant), where `{config}` is the URL-encoded server entry: `{"name": "mantis", "type": "http", "url": "<app>/mcp", "oauth": {"clientId": "mantis-vscode"}}` |
| **Download `mcp.json`** | The same entry in VS Code's `mcp.json` format, for a workspace (`.vscode/mcp.json`) |
| **Copy command** | `code --add-mcp '{…same entry…}'`, for a terminal |

The configuration holds **no secret**: on the first connection VS Code sees the `401`, reads the protected resource metadata, opens the browser on the Mantis approval page, and keeps the tokens in its own secret storage. The URL must be stable, so this relies on the fixed MCP port and nginx route of [11 M0](./11-mcp-interface.md) (the Development backend port changes at every start).

**As built (U4):** *Account → Connected devices → VS Code (MCP)* has the three options above ([AccountModal.tsx](../frontend/src/account/AccountModal.tsx) `VsCodeMcp`, [mcpConfig.ts](../frontend/src/mcpConfig.ts)). The entry is only `{"name": "mantis", "type": "http", "url": "<mcp url>"}`: VS Code identifies itself with its own Client ID Metadata Document (`https://vscode.dev/oauth/client-metadata.json`), so no `oauth.clientId` and no `mantis-vscode` client are needed (§10.1). Since U6 the card is **OAuth only**: the install links, `mcp.json` and `code --add-mcp` hold just the URL, and a collapsible *Clients without a browser* section explains the code sign-in of §6.2.

### 6.2 MCP clients without a browser (U6)

Terminal agents, remote machines and other MCP clients that can't open a browser sign in with a code, like the CLI, through the pre-registered public client **`mantis-mcp`** ([OAuthServer.cs](../backend/Cae.Backend/Infrastructure/Security/OAuthServer.cs) `MantisOAuth.McpDeviceClientId`):

1. `POST /oauth/device` with `client_id=mantis-mcp` returns a link and a code.
2. The user opens `<app>/device`, signs in if needed and approves the code; the page says *This sign-in only works on the Mantis MCP server*.
3. The client polls `POST /oauth/token` with `grant_type=urn:ietf:params:oauth:grant-type:device_code`, then keeps the session alive with the refresh token.

| Topic | As built |
|---|---|
| Audience | Approving binds the tokens to the MCP resource (RFC 8707): they work on `/mcp` only and `/api` refuses them |
| Scopes | The requested resource scopes, or the MCP workflow set when none, plus `offline_access` |
| Lifetimes | Access token 1 day; refresh token 30 days, rotating (§4.5) |
| Grant | Listed as *MCP client (code sign-in)* in *Account → Connected devices*, where it can be revoked |
| Other clients | VS Code keeps authorization code + PKCE (§6.1); the CLI (`mantis-cli`, device flow, `/api` only) is unchanged |
| Harness | `e2e/mcp-client.mjs` without `--token` signs in this way (it prints a link and a code); e2e `6-mcp.mjs` approves the code through `POST /api/oauth/verify` with the account's session |

---

## 7. CLI changes (follow-up to PR #10)

| Command | Today (PR #10) | With this plan |
|---|---|---|
| `mantis -auth` | GitHub Device Flow; signs in to the app with the GitHub token | **Mantis device flow** (`mantis-cli`): prints the URL and code, waits for approval, stores the refresh token in the OS credential store. Shows the account and whether GitHub/Copilot is linked |
| `mantis -simple -auth` | — | **GitHub Device Flow only**, for the models of `-simple` (D10) |
| `mantis -r`, `-tel` | App session cookie | `Authorization: Bearer` with automatic refresh. Without a valid sign-in: starts the device flow right away ("you'll be asked to sign in") |
| `mantis -simple -r` | GitHub token; reads the Run settings cached from the app | **Standalone** (D10): no Mantis account, no app, no backend or worker needed. Only the agent (pipeline, prompts and instructions, rules, policy), the context given on the command line (documents, golden records, options) and Copilot through the GitHub sign-in. Runs even when the application is not running. Prompts `mantis -simple -auth` on first use |
| `mantis -logout` | — | Revokes the grant (`/oauth/revoke`) and deletes the local tokens (`mantis -simple -logout` for the GitHub token) |
| `mantis -set-url` | — | Saves the app address (`$MANTIS_HOME/config.json`): a production URL or a local port; `auto` goes back to discovery. **Sign-ins are kept per app address** (`mantis-oauth:<address>`), so switching keeps both and a token is only ever sent to the app that issued it |

- Copilot for app runs comes from the account's linked GitHub (§2.3), so `-r` no longer needs a GitHub token on the machine.
- `-simple` takes its options from flags with defaults instead of the app's cached Run settings, so nothing about it depends on the app having run before.

---

## 8. Phases

| Phase | Scope | Depends on | Done when |
|---|---|---|---|
| **U0 — Spike** | OpenIddict + Identity on .NET 10 with SQLite and PostgreSQL migrations; check the issuer and redirect URIs with the Development random ports; a Gmail send with an App Password and with XOAUTH2 | — | A device-flow token is issued and validated, and a reset email arrives in a Gmail inbox |
| **U1 — Accounts** | Identity on `User`, sign-up / sign-in / password recovery through Gmail (§2.2), GitHub linking (Copilot + avatar in the header), Account page, claiming existing rows when a GitHub account is linked; authentication on every `/api` endpoint ([10 S0](./10-security.md)) | U0 | A new user creates an account in under a minute; a forgotten password is reset from a real email; anonymous calls get `401` |
| **U2 — Per-user data** | §3: owner columns, query filters, interceptor, hub check, per-owner uniqueness and active set, blob prefixes, per-account samples, per-user telemetry, account deletion | U1 | The **isolation test matrix** passes: two users, every endpoint called with the other user's ids returns `404`, and lists never mix users; hub `Watch` is refused for other users' runs |
| **U3 — OAuth server + CLI** | §4 (device flow, `/device` page, 1-day access tokens, refresh rotation, revocation, connected devices, metadata) and §7 (`mantis -auth`, `-simple -auth`, standalone `-simple`, `-logout`) | U1 (U2 for meaningful scopes) | `mantis -auth` → approve in the browser → `mantis -r` and `-tel` work with OAuth tokens; revoking the device stops the CLI on its next call; `mantis -simple -r` runs with the app stopped |
| **U4 — MCP authorization** | §6: protected resource metadata, audience binding, authorization code + PKCE, `mantis-vscode` and Client ID Metadata Documents, scope challenges, *Use in VS Code* (§6.1), `mantis mcp` bridge tokens; replaces the personal-token prerequisite of [11 M0](./11-mcp-interface.md) | U3, 11 M0 | *Install in VS Code* → VS Code connects, opens the browser, the user approves, and tools run as that user; a `/api` token is rejected by `/mcp` |
| **U5 — Docs and e2e** | README, planning 03/09/10/11, diagrams; e2e: sign-up, password reset (log sender), device approval driven by Playwright, the isolation matrix, MCP discovery | U3, U4 | The e2e report covers accounts, isolation, the device flow and MCP sign-in |
| **U6 — Remove personal tokens** | §5: delete the table, handler, `Mcp:AllowPersonalTokens` and the UI; the `mantis-mcp` code sign-in for MCP clients without a browser (§6.2) | U3, U4 | **Done:** no code path accepts `cae_pat_…` anymore |

U1 and U2 are what turn "accounts" into "your own data". U3 and U4 can follow in either order once U1 is done.

---

## 9. Decisions (answered 2026-11-05)

| # | Decision | Answer |
|---|---|---|
| D1 | Ways to create an account | **Email + password only.** A Mantis account and a GitHub account are different things; GitHub is only linked (Copilot), and its photo is shown at the top right (§2.1) |
| D2 | Email | **No email confirmation; password recovery only, through a real Gmail integration** (§2.2) |
| D3 | Who can sign up | **Anyone** |
| D4 | Existing rows without a matching account (`seed`, `demo`, `anonymous`) | **The first account created after the upgrade**, once, audited |
| D5 | Sample data in the Initial profile | **Per account on creation** |
| D6 | Sharing data between users | **Not available**, and not planned |
| D7 | Access token format | **Reference tokens.** Personal tokens were only temporary (removed in U6): the goal is OAuth on the platform (§5) |
| D8 | Lifetimes | **Access token 1 day**; refresh token 30 days sliding and rotating; device code 10 minutes |
| D9 | MCP clients | **Users register in the normal interface**, then connect MCP clients to their account; an **Install in VS Code** button (plus `mcp.json` download and `code --add-mcp`) sets everything up (§6.1). Pre-registered `mantis-vscode` and Client ID Metadata Documents; no Dynamic Client Registration |
| D10 | `-simple` | **Standalone**: no Mantis sign-in, only GitHub for the models (`mantis -simple -auth`); runs without the application (§7) |
| D11 | Personal tokens on `/mcp` | **Behind `Mcp:AllowPersonalTokens` only until OAuth ships (U4)**, then removed (U6, done: §5) |
| D12 | Where accounts and OAuth live | **In the backend** (Identity + OpenIddict). The AWS mapping (Cognito federated to the corporate IdP, [05](./05-aws-architecture.md)) is revisited in U5 |

---

## 10. Implementation notes (U1 + U3)

| Topic | As built |
|---|---|
| Accounts | `User : IdentityUser<Guid>` in `CaeDbContext : IdentityUserContext` (no roles); the user name is the email. Identity does password hashing, lockout (5 failures → 5 minutes, `429 locked_out`) and reset tokens (1 hour, single use through the security stamp). The session is our own cookie (`cae.session`, 7 days) carrying the security stamp, checked on every request (cached 30 s): changing or resetting the password signs out every other session. Cookies from before accounts are refused |
| Passwords | At least 12 characters; refused when common (a short list), too repetitive or sequential, or containing the email's local part |
| Rate limits | Sign-up, sign-in and the password endpoints: 20 per minute per client IP (`Cae:AuthRequestsPerMinute`); code look-ups on /device: 10 per minute per user. Behind a proxy every client shares the proxy's IP until forwarded headers are configured (AWS) |
| Email | Sent in the background (`EmailOutbox`), so *forgot password* takes the same time whether or not the email has an account; at most 3 reset emails per account per hour. Gmail through AppHost parameters; without them the link goes to the backend log in Development and, a deviation from §2.2, in **local Production-style** too (`Email:AllowLogFallback`, set by the AppHost) so the environment starts before Gmail is set up. Cloud environments must configure a sender |
| Pre-account users (§2.4) | Linking a GitHub account that belongs to a user row from before accounts takes the row over: its Run settings move to the account and the old row is removed. D4 (seed/demo rows to the first account) comes with U2, when rows get owners |
| OAuth server | OpenIddict 7, EF Core stores in the same database; device flow and refresh tokens; **reference** access tokens (1 day) and refresh tokens (30 days, sliding, rotating, with OpenIddict's 30-second reuse leeway); authorization entry validation, so revoking a device stops its access token on the next request |
| Issuer | Development: the fixed `https://mantis.localhost/` (`Cae:OAuthIssuer` overrides it), so CLI sign-ins survive the random ports of every start; elsewhere the public URL. The endpoint URLs in the metadata come from the request host. U4 needs the stable MCP URL anyway |
| Keys | An RSA signing key and an AES encryption key, generated once and stored in `data/oauth/keys.bin`, protected by Data Protection (whose key ring is encrypted with the master key). If they can't be read anymore (new master key), new keys are created and devices sign in again |
| User codes | RFC 8628 §6.1: 8 consonants from `BCDFGHJKLMNPQRSTVWXZ`, shown as `WDJB-MJHT` (OpenIddict's default is 12 digits). `verification_uri` is `{PublicUrl}/device`; that page talks to OpenIddict's end-user verification endpoint at `/api/oauth/verify` (GET to look the code up, form POST to approve or deny) |
| Grant ownership | OpenIddict creates an ad-hoc authorization without a subject when the device asks for a code; approving gives it the user as subject and makes it permanent, so *Connected devices* lists it and revoking it ends every token of the device |
| Replay | Entering an already used code again is treated by OpenIddict as a leak and revokes that device's grant; the /device page removes the code from the address after a decision, so a reload can't do it by accident |
| Logout | `mantis -logout` revokes the refresh token (RFC 7009); a custom handler then revokes the whole grant, access token included |
| CLI scopes | `offline_access`, every resource scope the CLI uses, and `copilot`: Copilot-only runs use the linked GitHub account server-side, which tokens may only do with that scope ([10 D11](./10-security.md)) |
| Not yet | Per-user data (U2: until then documents, golden records and runs are shared by all accounts); authorization code + PKCE, Client ID Metadata Documents, audience binding and *Use in VS Code* (U4: built, §10.1); the `mantis-mcp-bridge` client; a real Gmail send (tested with a local SMTP server and the log sender) |

### 10.1 Implementation notes (U4: MCP OAuth)

| Topic | As built |
|---|---|
| Flow | OpenIddict authorization endpoint at `/oauth/authorize` (+ `/api/oauth/authorize` for the consent page), authorization code + **PKCE S256 only** (`plain` removed), refresh tokens. `GET /oauth/authorize` is validated by OpenIddict (client, redirect URI, PKCE, resource) and redirects to the web UI's `/authorize` page with the same parameters; that page shows the sign-in first when needed, then the consent ([AuthorizeConsent.tsx](../frontend/src/account/AuthorizeConsent.tsx)) |
| Consent | `GET /api/oauth/authorize?…` describes the request (client name, metadata-document host, return address, scopes); `POST` approves or denies (session cookie + `X-CAE-Client`, like every UI call). Because `fetch` can't follow a redirect to the client's loopback address, OpenIddict's authorization response on that path is returned as JSON `{redirect}` ([`AuthorizeApiResponseAsJson`](../backend/Cae.Backend/Infrastructure/Security/OAuthServer.cs)) and the page navigates. Deny → `error=access_denied` to the client. Server-side Copilot (`copilot` scope) is an opt-in checkbox |
| Grants | Approving creates (or updates) **one permanent authorization per account and client**, so *Connected devices* lists it and Revoke ends its tokens. Granted: the requested resource scopes (the MCP workflow scopes when none), `offline_access`, and the MCP resource |
| Issuer | `Cae:OAuthIssuer`, else the origin of `Cae:Mcp:Url` (Dev `http://localhost:8765/`, Production-style `http://localhost:8088/`), so the authorization server metadata is served next to `/mcp` at a stable address. CLI sign-ins made with the old Development issuer (`https://mantis.localhost/`) must sign in again once |
| Discovery | `/mcp` answers 401 with `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp", scope="<MCP workflow scopes>"` (also for a CLI token, the browser session, a revoked or wrong-audience token: always 401 there, never 403). The metadata's `resource` is `Cae:Mcp:Url` exactly: VS Code requires it to match the URL it connects to, so clients must use that URL (the one the card shows), not a proxied one. RFC 8414 metadata adds `client_id_metadata_document_supported: true`; no `registration_endpoint` |
| Clients | VS Code and VS Code Insiders are pre-registered from copies of their metadata documents (client id = the document URL, redirects `http://127.0.0.1:33418/` and `https://[insiders.]vscode.dev/redirect`), so they sign in without the server fetching anything. Any other `https` client id is registered from its document on first use and refreshed after a day ([ClientMetadataDocuments.cs](../backend/Cae.Backend/Infrastructure/Security/ClientMetadataDocuments.cs)): the document must name the same `client_id`, be a public client with the code grant, and list 1–10 `https` or loopback redirect URIs. The fetch is guarded (https only, public addresses checked on the connected socket, no redirects, no proxy, 5 s, 64 KB). `Cae:Mcp:AllowClientMetadataDocuments=false` turns it off. `mantis-vscode` (§4.4) was not needed |
| Audience | MCP tokens carry the MCP resource (RFC 8707, `RegisterResources`). `/mcp` accepts only those; a middleware drops an MCP token's identity everywhere else, so `/api` answers 401 |
| Scopes | Checked per tool: a missing scope is a tool error `insufficient_scope` naming the scopes, not an HTTP 403 step-up challenge (the MCP transport is stateless, one endpoint for every tool) |
| Personal tokens | Removed in U6 (§5): `/mcp` is OAuth only ([McpAuthorization.cs](../backend/Cae.Backend/Mcp/McpAuthorization.cs)). A Bearer token that authenticates nobody gets `401 invalid_token` on `/api` and the MCP challenge (with `resource_metadata`) on `/mcp` ([Authentication.cs](../backend/Cae.Backend/Infrastructure/Security/Authentication.cs) `ApiAuthorizationResultHandler`). Clients without a browser use `mantis-mcp` (§6.2) |
| Rate limit | Per account + client of the OAuth grant, else per address |
| Tests | [McpOAuthTests.cs](../backend/Cae.Backend.Tests/McpOAuthTests.cs) (discovery, the full VS Code flow, PKCE, deny, audience both ways, revocation, metadata documents, the address filter, the `mantis-mcp` code sign-in, former personal tokens refused); e2e `6-mcp.mjs` *Sign-in with OAuth* signs in through the real consent page with VS Code's client id and a listener on 127.0.0.1:33418, then runs the whole MCP suite on that token; its other MCP clients sign in with the `mantis-mcp` device flow |
