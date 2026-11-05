import type {
  ChatMessage, CopilotStatus, CorporateActionRecord, DocumentText, GoldenRecord, GoldenSet, Me, ReviewAssistProposal, ReviewTask, RunContainer, RunDetail,
  RunSummary, TelemetryDocument, TelemetryRun, TelemetrySummary, UserSettings,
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
    // rule refusals answer {error: code, message: text}; other endpoints {error: text}
    const msg =
      (res.status === 413 ? (data as { message?: string })?.message : undefined) ??
      (data as { message?: string })?.message ??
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
  // account (the sign-in, sign-up and GitHub-link screens use account/accountApi.ts)
  me: () => request<Me>('GET', '/api/auth/me'),
  recheckCopilot: () => request<CopilotStatus>('POST', '/api/github/recheck'),
  // run settings saved per user (shared with the mantis CLI)
  mySettings: () => request<{ saved: boolean; settings: UserSettings }>('GET', '/api/me/settings'),
  saveMySettings: (settings: UserSettings) => request<{ saved: boolean; settings: UserSettings }>('PUT', '/api/me/settings', settings),
  // runs: containers of documents with a golden set, executed many times (planning/13)
  runs: (archived = false) => request<RunSummary[]>('GET', `/api/runs${archived ? '?archived=true' : ''}`),
  createRun: (name: string, goldenSetId?: string) => request<RunContainer>('POST', '/api/runs', { name, goldenSetId }),
  runDetail: (id: string) => request<RunContainer>('GET', `/api/runs/${id}`),
  updateRun: (id: string, changes: { name?: string; goldenSetId?: string }) => request<RunContainer>('PATCH', `/api/runs/${id}`, changes),
  archiveRun: (id: string) => request('POST', `/api/runs/${id}/archive`),
  restoreRun: (id: string) => request('POST', `/api/runs/${id}/restore`),
  upload: (runId: string, files: File[]) => {
    const fd = new FormData()
    files.forEach((f) => fd.append('files', f, f.name))
    return request<{ id?: string; fileName: string; error?: string; code?: string; duplicate?: boolean }[]>('POST', `/api/runs/${runId}/documents`, fd)
  },
  deleteDocument: (runId: string, id: string) => request('DELETE', `/api/runs/${runId}/documents/${id}`),
  documentText: (id: string) => request<DocumentText>('GET', `/api/documents/${id}/text`),
  /** Execution #n of a run: all its documents, only the new ones, or the selected ones. */
  execute: (runId: string, body: { documents?: 'all' | 'new' | 'selected'; documentIds?: string[]; useCopilot: boolean; policyProfile: string;
    pipelineMode: 'hybrid' | 'copilot'; models: Record<string, string> }) =>
    request<{ id: string; shortId: string; number: number; runId: string; status: string; message?: string; useCopilot: boolean; documents: number }>(
      'POST', `/api/runs/${runId}/executions`, body),
  // golden records: the account's library
  goldenSets: () => request<GoldenSet[]>('GET', '/api/golden-sets'),
  goldenRecords: (id: string) => request<GoldenRecord[]>('GET', `/api/golden-sets/${id}/records`),
  validateGolden: (file: File) => {
    const fd = new FormData()
    fd.append('file', file, file.name)
    return request<{ valid: boolean; errors: string[]; rows: number }>('POST', '/api/golden-sets/validate', fd)
  },
  uploadGolden: (file: File, name: string, options: { runId?: string; makeDefault: boolean }) => {
    const fd = new FormData()
    fd.append('file', file, file.name)
    fd.append('name', name)
    fd.append('makeDefault', String(options.makeDefault))
    if (options.runId) fd.append('runId', options.runId)
    return request<{ id: string; name: string; version: number; rows: number }>('POST', '/api/golden-sets', fd)
  },
  makeDefaultGolden: (id: string) => request('POST', `/api/golden-sets/${id}/default`),
  // executions
  run: (id: string) => request<RunDetail>('GET', `/api/executions/${id}`),
  cancelRun: (id: string) => request('POST', `/api/executions/${id}/cancel`),
  stepLog: async (id: string, document: string, stage: string) => {
    const res = await fetch(`/api/executions/${id}/steps/log?document=${encodeURIComponent(document)}&stage=${stage}`)
    return res.ok ? res.text() : ''
  },
  record: (runId: string, recordId: string) =>
    request<CorporateActionRecord>('GET', `/api/executions/${runId}/records/${encodeURIComponent(recordId)}`),
  // reviews (of one execution)
  reviews: (executionId: string) => request<ReviewTask[]>('GET', `/api/reviews?executionId=${executionId}`),
  resolveReview: (id: string, action: 'approve' | 'reject' | 'correct', justification: string,
    corrections?: { field: string; value: string | null; justification?: string }[]) =>
    request<{ status: string; decision: string; reviewState: string; reasons?: import('./types').ReviewReason[] }>('POST', `/api/reviews/${id}/resolve`, { action, justification, corrections }),
  reviewAssist: (id: string, message: string, history: { role: string; content: string }[], model?: string) =>
    request<ReviewAssistProposal>('POST', `/api/reviews/${id}/assist`, { message, history, model: model || undefined }),
  // chat
  chatHistory: (runId: string) => request<ChatMessage[]>('GET', `/api/executions/${runId}/chat`),
  // welcome tour: an execution of the account's "Welcome tour" run
  startDemo: () => request<{ id: string; shortId: string; number: number; runId: string; goldenSetId: string; documentIds: string[] }>('POST', '/api/demo/run'),
  // telemetry
  telemetrySummary: (f: TelemetryFilter) => request<TelemetrySummary>('GET', `/api/telemetry/summary${telemetryQuery(f)}`),
  telemetryDocuments: (f: TelemetryFilter) => request<TelemetryDocument[]>('GET', `/api/telemetry/documents${telemetryQuery(f)}`),
  telemetryRuns: () => request<TelemetryRun[]>('GET', '/api/telemetry/runs'),
}

export interface TelemetryFilter { from?: string; to?: string; runId?: string; executionId?: string; source?: string }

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
  if (f.executionId) p.set('executionId', f.executionId)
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
  const res = await fetch(`/api/executions/${runId}/chat`, {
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
