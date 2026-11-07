/**
 * Account, GitHub link and device-approval API (planning/12-accounts-oauth.md).
 *
 * Contract the backend implements (U1 + U3):
 *   GET    /api/auth/me                      → AccountMe (public; authenticated=false when signed out)
 *   POST   /api/auth/signup  {name,email,password,lang}   → AccountMe (signs in), or {pending,email} when the email
 *                                                          must be confirmed first (same answer for an existing email)
 *   POST   /api/auth/email/confirm {email,token}          → 200, or 400 invalid_confirm_link
 *   POST   /api/auth/login   {email,password,lang}        → AccountMe (signs in; 429 when locked out; 403
 *                                                          email_not_confirmed sends a new confirmation link)
 *   POST   /api/auth/logout
 *   POST   /api/auth/password/forgot {email,lang}         → 200 always (no account discovery)
 *   POST   /api/auth/password/reset  {email,token,password}
 *   POST   /api/auth/password/change {currentPassword,newPassword}
 *   PUT    /api/auth/profile {name}
 *   DELETE /api/auth/account {password}
 *   GET    /api/github/config → {deviceFlowEnabled, patEnabled}
 *   POST   /api/github/device/start · /api/github/device/poll {flowId} · /api/github/pat {token}
 *   POST   /api/github/unlink · /api/github/recheck → CopilotStatus
 *   GET    /api/me/devices → ConnectedDevice[] · DELETE /api/me/devices/{id}
 *   GET    /api/oauth/verify?user_code=… → DeviceRequest
 *   POST   /api/oauth/verify (form: user_code, approve=true|false) → redirect to /api/oauth/verify/done
 *   GET    /api/oauth/authorize?<authorization request> → AuthorizationRequest (MCP sign-in consent)
 *   POST   /api/oauth/authorize (form: the request + approve, copilot) → {redirect} back to the MCP client
 * Mutations send X-CAE-Client: web like the rest of the UI (CSRF guard). Errors carry a `code` (see errorText).
 */
import { t } from '../i18n'
import type { CopilotStatus, Me } from '../types'

export type AccountMe = Me

/** Sign-up answer when the email must be confirmed: nobody is signed in yet. */
export interface SignUpPending { pending: true; email: string }

export interface ConnectedDevice {
  id: string
  client: string
  clientName: string
  scopes: string[]
  approvedAt: string
  lastUsedAt?: string | null
  lastIp?: string | null
}

export interface DeviceRequest {
  userCode: string
  clientName: string
  scopes: string[]
  requestedAt?: string | null
  requestedFromIp?: string | null
  /** The MCP client without a browser (mantis-mcp): its tokens work on MCP only. */
  mcpOnly?: boolean
}

export interface GithubFlow { flowId: string; userCode: string; verificationUri: string; expiresIn: number; interval: number }

export class AccountApiError extends Error {
  status: number
  code?: string
  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  let res: Response
  const form = body instanceof URLSearchParams
  try {
    res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: { 'X-CAE-Client': 'web', ...(body !== undefined && !form ? { 'Content-Type': 'application/json' } : {}) },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
    })
  } catch {
    throw new AccountApiError(0, 'Cannot reach the backend. Is the environment running? (scripts\\start.cmd)')
  }
  const text = await res.text()
  let data: unknown
  try { data = text ? JSON.parse(text) : undefined } catch { data = text }
  if (!res.ok) {
    const d = data as { error?: string; detail?: string; title?: string; code?: string } | undefined
    throw new AccountApiError(res.status, d?.error ?? d?.detail ?? d?.title ?? `${res.status} ${res.statusText}`, d?.code)
  }
  return data as T
}

export const accountApi = {
  me: () => call<AccountMe>('GET', '/api/auth/me'),
  signUp: (name: string, email: string, password: string, lang: string) =>
    call<AccountMe | SignUpPending>('POST', '/api/auth/signup', { name, email, password, lang }),
  confirmEmail: (email: string, token: string) => call<void>('POST', '/api/auth/email/confirm', { email, token }),
  signIn: (email: string, password: string, lang?: string) => call<AccountMe>('POST', '/api/auth/login', { email, password, lang }),
  signOut: () => call<void>('POST', '/api/auth/logout'),
  forgotPassword: (email: string, lang: string) => call<void>('POST', '/api/auth/password/forgot', { email, lang }),
  resetPassword: (email: string, token: string, password: string, lang: string) =>
    call<void>('POST', '/api/auth/password/reset', { email, token, password, lang }),
  changePassword: (currentPassword: string, newPassword: string, lang: string) =>
    call<void>('POST', '/api/auth/password/change', { currentPassword, newPassword, lang }),
  updateProfile: (name: string) => call<AccountMe>('PUT', '/api/auth/profile', { name }),
  deleteAccount: (password: string) => call<void>('DELETE', '/api/auth/account', { password }),
  // GitHub (linked account: Copilot + photo)
  githubConfig: () => call<{ deviceFlowEnabled: boolean; patEnabled: boolean }>('GET', '/api/github/config'),
  githubDeviceStart: () => call<GithubFlow>('POST', '/api/github/device/start'),
  githubDevicePoll: (flowId: string) => call<{ status: string; interval?: number; error?: string }>('POST', '/api/github/device/poll', { flowId }),
  githubLinkPat: (token: string) => call<{ status: string; me: AccountMe }>('POST', '/api/github/pat', { token }),
  githubUnlink: () => call<void>('POST', '/api/github/unlink'),
  githubRecheck: () => call<CopilotStatus>('POST', '/api/github/recheck'),
  // OAuth grants (mantis CLI, MCP clients)
  devices: () => call<ConnectedDevice[]>('GET', '/api/me/devices'),
  revokeDevice: (id: string) => call<void>('DELETE', `/api/me/devices/${encodeURIComponent(id)}`),
  deviceRequest: (userCode: string) => call<DeviceRequest>('GET', `/api/oauth/verify?user_code=${encodeURIComponent(userCode)}`),
  // A form post: it's OpenIddict's end-user verification endpoint.
  decideDevice: (userCode: string, approve: boolean) =>
    call<{ ok: boolean }>('POST', '/api/oauth/verify', new URLSearchParams({ user_code: userCode, approve: String(approve) })),
  // MCP sign-in consent (authorization code + PKCE): `query` is the authorization request the client sent.
  describeAuthorization: (query: string) => call<AuthorizationRequest>('GET', `/api/oauth/authorize${query}`),
  decideAuthorization: (query: string, approve: boolean, copilot: boolean) => {
    const form = new URLSearchParams(query)
    form.set('approve', String(approve))
    form.set('copilot', String(copilot))
    return call<{ redirect: string; error?: string | null }>('POST', '/api/oauth/authorize', form)
  },
}

export interface AuthorizationRequest {
  clientId: string
  clientName: string
  /** The host of a client identified by its metadata document URL (vscode.dev for VS Code). */
  clientHost?: string | null
  redirectUri: string
  scopes: string[]
  copilotOffered: boolean
  resource: string
}

/** Error codes from the backend, shown in the UI language; anything else keeps the server's message. */
const ERROR_KEYS: Record<string, string> = {
  invalid_credentials: 'acct.err.invalidCredentials',
  locked_out: 'acct.lockedOut',
  rate_limited: 'acct.err.rateLimited',
  email_taken: 'acct.err.emailTaken',
  invalid_email: 'acct.err.invalidEmail',
  invalid_name: 'acct.err.invalidName',
  password_too_short: 'acct.passwordTooShort',
  password_too_common: 'acct.err.passwordTooCommon',
  password_has_email: 'acct.err.passwordHasEmail',
  password_has_name: 'acct.err.passwordHasName',
  wrong_password: 'acct.err.wrongPassword',
  invalid_token: 'acct.resetInvalid',
  invalid_confirm_link: 'acct.confirmInvalid',
  email_not_confirmed: 'acct.err.emailNotConfirmed',
  invalid_code: 'device.notFound',
  github_taken: 'acct.githubTakenElsewhere',
  github_rejected: 'acct.err.githubRejected',
  classic_pat: 'acct.err.classicPat',
}

export function errorText(e: unknown): string {
  const err = e as AccountApiError
  const key = err.code ? ERROR_KEYS[err.code] : undefined
  return key ? t(key, { n: MIN_PASSWORD }) : err.message
}

/** Minimum password length, mirrored from the backend (planning/12 §2.1). */
export const MIN_PASSWORD = 12

/** RFC 8628 user codes: 8 letters from BCDFGHJKLMNPQRSTVWXZ, shown as XXXX-XXXX. */
export function normalizeUserCode(raw: string): string {
  const letters = raw.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 8)
  return letters.length > 4 ? `${letters.slice(0, 4)}-${letters.slice(4)}` : letters
}
