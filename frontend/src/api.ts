import type {
  ChatMessage, CopilotStatus, CorporateActionRecord, DocumentItem, DocumentText, GoldenRecord, GoldenSet, Me, ReviewAssistProposal, ReviewTask, RunDetail,
  RunListItem, TelemetryDocument, TelemetryRun, TelemetrySummary, UserSettings,
} from './types'

export class ApiError extends Error {
  status: number
  body: unknown
  constructor(status: number, message: string, body: unknown) {
    super(message)
    this.status = status
    this.body = body
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const isForm = body instanceof FormData
  let res: Response
  try {
    res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: {
        'X-CAE-Client': 'web',
        ...(body !== undefined && !isForm ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    })
  } catch {
    // fetch only rejects on network errors (server down, connection refused), never on HTTP status codes
    throw new ApiError(0, 'Cannot reach the backend. Is the environment running? (scripts\\start.cmd)', undefined)
  }
  const text = await res.text()
  const data = text ? safeJson(text) : undefined
  if (!res.ok) {
    // The session ended (e.g. it expired or the server keys changed): let the app refresh who is signed in.
    if (res.status === 401 && !url.startsWith('/api/auth/')) window.dispatchEvent(new Event('mantis:unauthorized'))
    const msg =
      (res.status === 413 ? (data as { message?: string })?.message : undefined) ??
      (data as { error?: string; detail?: string; title?: string })?.error ??
      (data as { detail?: string })?.detail ??
      (data as { title?: string })?.title ??
      `${res.status} ${res.statusText}`
    throw new ApiError(res.status, msg, data)
  }
  return data as T
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

export interface Limits { maxDocumentBytes: number; maxDocumentsPerUpload: number; maxGoldenBytes: number; maxGoldenRows: number }

export interface AccessTokenItem {
  id: string; name: string; prefix: string; scopes: string[]; createdAt: string; expiresAt: string
  lastUsedAt?: string | null; revokedAt?: string | null; status: 'active' | 'expired' | 'revoked'
}

export const api = {
  status: () => request<{ mode: string; data?: string; models?: string; db: string; blob: string; encryption?: boolean; limits?: Limits; mcp?: { url: string } | null; worker?: WorkerHealth | null }>('GET', '/api/status'),
  // access tokens (scripts / MCP clients)
  tokens: () => request<{ scopes: string[]; presets: Record<string, string[]>; defaultDays: number; maxDays: number; tokens: AccessTokenItem[] }>('GET', '/api/me/tokens'),
  createToken: (name: string, scopes: string[], expiresInDays: number) =>
    request<{ id: string; name: string; prefix: string; scopes: string[]; expiresAt: string; token: string }>('POST', '/api/me/tokens', { name, scopes, expiresInDays }),
  revokeToken: (id: string) => request('DELETE', `/api/me/tokens/${id}`),
  // auth
  authConfig: () => request<{ deviceFlowEnabled: boolean; patEnabled: boolean }>('GET', '/api/auth/config'),
  me: () => request<Me>('GET', '/api/auth/me'),
  deviceStart: () =>
    request<{ flowId: string; userCode: string; verificationUri: string; expiresIn: number; interval: number }>('POST', '/api/auth/device/start'),
  devicePoll: (flowId: string) =>
    request<{ status: string; interval?: number; error?: string; login?: string; copilot?: CopilotStatus }>('POST', '/api/auth/device/poll', { flowId }),
  pat: (token: string) => request<{ status: string; login: string; copilot: CopilotStatus }>('POST', '/api/auth/pat', { token }),
  recheckCopilot: () => request<CopilotStatus>('POST', '/api/auth/copilot/recheck'),
  logout: () => request('POST', '/api/auth/logout'),
  // run settings saved per user (shared with the mantis CLI)
  mySettings: () => request<{ saved: boolean; settings: UserSettings }>('GET', '/api/me/settings'),
  saveMySettings: (settings: UserSettings) => request<{ saved: boolean; settings: UserSettings }>('PUT', '/api/me/settings', settings),
  // documents
  documents: () => request<DocumentItem[]>('GET', '/api/documents'),
  upload: (files: File[]) => {
    const fd = new FormData()
    files.forEach((f) => fd.append('files', f, f.name))
    return request<{ id?: string; fileName: string; error?: string; code?: string; duplicate?: boolean }[]>('POST', '/api/documents', fd)
  },
  deleteDocument: (id: string) => request('DELETE', `/api/documents/${id}`),
  documentText: (id: string) => request<DocumentText>('GET', `/api/documents/${id}/text`),
  // golden records
  goldenSets: () => request<GoldenSet[]>('GET', '/api/golden-sets'),
  goldenRecords: (id: string) => request<GoldenRecord[]>('GET', `/api/golden-sets/${id}/records`),
  validateGolden: (file: File) => {
    const fd = new FormData()
    fd.append('file', file, file.name)
    return request<{ valid: boolean; errors: string[]; rows: number }>('POST', '/api/golden-sets/validate', fd)
  },
  uploadGolden: (file: File, name: string) => {
    const fd = new FormData()
    fd.append('file', file, file.name)
    fd.append('name', name)
    return request<{ id: string; name: string; version: number; rows: number }>('POST', '/api/golden-sets', fd)
  },
  activateGolden: (id: string) => request('POST', `/api/golden-sets/${id}/activate`),
  // runs
  runs: () => request<RunListItem[]>('GET', '/api/runs'),
  createRun: (documentIds: string[], goldenSetId: string | undefined, useCopilot: boolean, policyProfile: string,
    pipelineMode: 'hybrid' | 'copilot' = 'hybrid', models: Record<string, string> = {}) =>
    request<{ id: string; shortId: string; status: string; message?: string; useCopilot: boolean }>('POST', '/api/runs', {
      documentIds, goldenSetId, useCopilot, policyProfile, pipelineMode, models,
    }),
  run: (id: string) => request<RunDetail>('GET', `/api/runs/${id}`),
  cancelRun: (id: string) => request('POST', `/api/runs/${id}/cancel`),
  stepLog: async (id: string, document: string, stage: string) => {
    const res = await fetch(`/api/runs/${id}/steps/log?document=${encodeURIComponent(document)}&stage=${stage}`)
    return res.ok ? res.text() : ''
  },
  record: (runId: string, recordId: string) =>
    request<CorporateActionRecord>('GET', `/api/runs/${runId}/records/${encodeURIComponent(recordId)}`),
  // reviews
  reviews: (runId: string) => request<ReviewTask[]>('GET', `/api/reviews?runId=${runId}`),
  resolveReview: (id: string, action: 'approve' | 'reject' | 'correct', justification: string,
    corrections?: { field: string; value: string | null; justification?: string }[]) =>
    request<{ status: string; decision: string; reviewState: string; reasons?: import('./types').ReviewReason[] }>('POST', `/api/reviews/${id}/resolve`, { action, justification, corrections }),
  reviewAssist: (id: string, message: string, history: { role: string; content: string }[], model?: string) =>
    request<ReviewAssistProposal>('POST', `/api/reviews/${id}/assist`, { message, history, model: model || undefined }),
  // chat
  chatHistory: (runId: string) => request<ChatMessage[]>('GET', `/api/runs/${runId}/chat`),
  // welcome tour
  startDemo: () => request<{ id: string; shortId: string; goldenSetId: string; documentIds: string[] }>('POST', '/api/demo/run'),
  // telemetry
  telemetrySummary: (f: TelemetryFilter) => request<TelemetrySummary>('GET', `/api/telemetry/summary${telemetryQuery(f)}`),
  telemetryDocuments: (f: TelemetryFilter) => request<TelemetryDocument[]>('GET', `/api/telemetry/documents${telemetryQuery(f)}`),
  telemetryRuns: () => request<TelemetryRun[]>('GET', '/api/telemetry/runs'),
}

export interface TelemetryFilter { from?: string; to?: string; runId?: string; source?: string }

export interface WorkerHealth {
  status: string
  ollama: string
  model: string | null
  /** false when the environment was started with `-Models Copilot` (no Ollama / Laya). */
  local_models?: boolean
  ollama_models?: string[]
  copilot_preference?: string[]
  laya?: { enabled: boolean; loaded: boolean; model: string; error?: string | null }
}

/** `from`/`to` are dates (yyyy-mm-dd, inclusive); the API takes an exclusive upper bound. */
function telemetryQuery(f: TelemetryFilter) {
  const p = new URLSearchParams()
  if (f.from) p.set('from', `${f.from}T00:00:00Z`)
  if (f.to) {
    const end = new Date(`${f.to}T00:00:00Z`)
    end.setUTCDate(end.getUTCDate() + 1)
    p.set('to', end.toISOString())
  }
  if (f.runId) p.set('runId', f.runId)
  if (f.source) p.set('source', f.source)
  const s = p.toString()
  return s ? `?${s}` : ''
}

export type ChatStreamEvent =
  | { type: 'delta'; content: string }
  | { type: 'tool'; name: string; args?: unknown }
  | { type: 'proposal'; proposal: import('./types').Proposal }
  | { type: 'message'; content: string; proposals: import('./types').Proposal[] }
  | { type: 'error'; message: string }

/** POST a chat question; the backend proxies the worker's Server-Sent Events stream. */
export async function streamChat(runId: string, question: string, onEvent: (e: ChatStreamEvent) => void, signal?: AbortSignal, model?: string) {
  const res = await fetch(`/api/runs/${runId}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CAE-Client': 'web', Accept: 'text/event-stream' },
    body: JSON.stringify({ question, model: model || undefined }),
    signal,
  })
  if (!res.ok || !res.body) {
    const t = await res.text()
    onEvent({ type: 'error', message: (safeJson(t) as { error?: string })?.error ?? `HTTP ${res.status}` })
    return
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let idx: number
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const chunk = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      const data = chunk.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n')
      if (data) {
        const parsed = safeJson(data)
        if (parsed && typeof parsed === 'object') onEvent(parsed as ChatStreamEvent)
      }
    }
  }
}
