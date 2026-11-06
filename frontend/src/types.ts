export type StepStatus = 'queued' | 'running' | 'success' | 'warning' | 'failed' | 'skipped' | 'needs_human' | 'awaiting_client'

export interface DocumentItem {
  id: string
  fileName: string
  sha256: string
  contentType: string
  sizeBytes: number
  createdAt: string
  uploadedBy?: string
}

export interface GoldenSet {
  id: string
  name: string
  version: number
  sha256: string
  isDefault: boolean
  /** The default golden set for the account's new runs. */
  isActive: boolean
  uploadedBy?: string
  createdAt: string
  rows: number
  /** Runs (not archived) that validate against this set. */
  runs?: number
}

/** A run: a container of documents with a golden set, executed many times (planning/13). */
export interface RunSummary {
  id: string
  shortId: string
  name: string
  createdAt: string
  updatedAt: string
  archivedAt?: string | null
  goldenSetId?: string | null
  documents: number
  lastExecution?: { id: string; shortId: string; number: number; status: string; source?: string; createdAt: string; finishedAt?: string | null; documents: number } | null
}

export interface ExecutionItem {
  id: string
  shortId: string
  number: number
  status: string
  source?: string
  pipelineMode?: string
  startedBy?: string
  createdAt: string
  startedAt?: string | null
  finishedAt?: string | null
  goldenSetId: string
  documents: number
}

/** A document of a run, with the result of the latest execution that processed it. */
export interface RunDocument {
  id: string
  fileName: string
  sha256: string
  contentType: string
  sizeBytes: number
  createdAt: string
  uploadedBy?: string
  latest?: { executionId: string; number: number; executionStatus: string; status: string; decision?: string | null; goldenSetId?: string | null } | null
  /** Validated against another golden set than the one the run uses now. */
  stale: boolean
}

export interface RunContainer {
  id: string
  shortId: string
  name: string
  createdAt: string
  updatedAt: string
  archivedAt?: string | null
  lastExecutionId?: string | null
  golden?: { id: string; name: string; version: number } | null
  documents: RunDocument[]
  executions: ExecutionItem[]
}

export interface GoldenRecord {
  emissor: string
  cnpj: string
  isin: string
  ticker: string
  classe: string
  segmentoListagem?: string
  status: string
}

export interface CopilotStatus {
  ok: boolean
  detail: string
  models: string[]
  checkedAt: string
}

/** `/api/auth/me`: the signed-in Mantis account and its linked GitHub account (planning/12 §2). */
export interface Me {
  authenticated: boolean
  account?: { id: string; name: string; email: string; createdAt?: string }
  github?: { linked: boolean; login?: string | null; avatarUrl?: string | null }
  copilot?: CopilotStatus | null
}

/** Run settings saved per user in the app (shared with the mantis CLI). */
export interface UserSettings {
  pipelineMode: 'hybrid' | 'copilot'
  useCopilot: boolean
  policyProfile: string
  models: Record<string, string>
}

export interface RunStep {
  documentName: string
  stage: string
  status: StepStatus
  message?: string
  durationMs?: number
  startedAt?: string
  finishedAt?: string
}

export interface RecordSummary {
  id: string
  recordId: string
  documentName: string
  eventType?: string
  decision: 'AUTO_APPROVED' | 'APPROVED_WITH_NOTES' | 'HUMAN_REVIEW' | 'REJECTED'
  priority?: 'HIGH' | 'MEDIUM' | 'LOW'
  documentConfidence: number
  /** superseded: a later execution of the run processed the document again (its review is read-only). */
  reviewState: 'none' | 'pending' | 'approved_by_human' | 'rejected_by_human' | 'superseded'
  version: number
}

export interface RunDetail {
  /** The execution's id (`/api/executions/{id}`). */
  id: string
  shortId: string
  /** Execution #n of its run, and the run it belongs to (planning/13). */
  number?: number
  runId?: string | null
  runName?: string | null
  status: 'queued' | 'running' | 'finalizing' | 'completed' | 'failed' | 'cancelled' | 'awaiting_client'
  message?: string
  policyProfile: string
  useCopilot: boolean
  startedBy?: string
  createdAt: string
  startedAt?: string
  finishedAt?: string
  golden?: { id: string; name: string; version: number } | null
  pipelineMode?: 'hybrid' | 'copilot' | 'client' | 'local'
  models?: Record<string, string> | null
  /** Interface that started the execution: ui | mcp | mcp-local | cli. */
  source?: string
  /** Who double-checks uncertain documents: copilot | client (an MCP client's own AI) | none. */
  investigator?: string | null
  client?: { model?: string | null; label?: string | null } | null
  /** Steps handed to the MCP client and not answered yet (planning/11). */
  pendingTasks?: PendingTask[]
  stages: string[]
  documents: { documentId: string; fileName: string; status: string; decision?: string }[]
  steps: RunStep[]
  records: RecordSummary[]
  artifacts: { name: string; kind: string; version: number; sizeBytes: number }[]
}

export interface PendingTask {
  task_id: string
  run_id: string
  kind: 'investigate' | 'classify' | 'extract'
  document: string
  record_id: string
  status: string
  expires_at: string
}

export interface ReviewReason {
  code: string
  field?: string | null
  priority: 'HIGH' | 'MEDIUM' | 'LOW'
  message: string
}

export interface ReviewTask {
  id: string
  /** The execution that raised it, and its run (planning/13). */
  executionId: string
  runId?: string | null
  executionNumber?: number | null
  recordId: string
  documentName: string
  priority: 'HIGH' | 'MEDIUM' | 'LOW'
  /** superseded: a later execution processed the document again (kept, read-only). */
  status: 'open' | 'resolved' | 'superseded'
  resolution?: string
  resolvedBy?: string
  justification?: string
  createdAt: string
  reasons: ReviewReason[]
  corrections: { field: string; oldValue?: string; newValue?: string; justification: string; by: string; at: string }[]
}

export interface Evidence {
  page: number
  quote: string
  match: string
  ocr_confidence?: number | null
  bbox?: number[] | null
}

export interface FieldResult {
  value: unknown
  raw_text?: string | null
  status: string
  unit?: string | null
  derivation?: string | null
  confidence: {
    final: number
    llm?: number | null
    min_token_p?: number | null
    weakest_token_alternative?: string | null
    evidence?: number | null
    ocr?: number | null
    rules?: number | null
    cross: number
    investigation?: number | null
  }
  evidence: Evidence[]
  rules_applied: string[]
  annotations: { author: string; verdict: string; text: string; evidence_verified?: boolean | null }[]
  required: boolean
  needs_review: boolean
  review_reason?: string | null
}

export interface RuleResult {
  rule_id: string
  description: string
  result: 'PASS' | 'WARN' | 'FAIL' | 'SKIPPED'
  severity: 'BLOCKING' | 'MAJOR' | 'MINOR'
  fields: string[]
  details: string
}

export interface CorporateActionRecord {
  record_id: string
  run?: { pipeline_mode?: 'hybrid' | 'copilot'; models?: Record<string, string | null> }
  document: { file_name: string; source_kind: string; parser: string; pages: number; ocr_mean_confidence?: number | null; text_chars?: number }
  classification?: {
    event_type: string
    event_subtype?: string | null
    declared_type_in_title?: string | null
    conflict: boolean
    confidence: number
    classifier?: string | null
    llm_label?: string | null
    llm_probability?: number | null
    keyword_label?: string | null
    laya_label?: string | null
    laya_probability?: number | null
    justification: string
    tax_treatment_note?: string | null
  } | null
  fields: Record<string, FieldResult>
  validation?: { golden_record: { status: string; matched_by?: string; checks: RuleResult[] }; rules: RuleResult[] } | null
  investigation: {
    triggered: boolean
    trigger_reasons: string[]
    agent?: string | null
    model?: string | null
    summary?: string | null
    error?: string | null
    tool_calls: { tool: string }[]
    verdicts?: { field: string; verdict: 'CONFIRMED' | 'CORRECTED' | 'UNRESOLVED'; value?: string | null; confidence_after: number; evidence_verified?: boolean; note?: string }[]
    classification_verdict?: string | null
  }
  routing: { decision: string; priority?: string | null; reasons: ReviewReason[]; notes: string[]; justification: string; document_confidence: number }
  human_review?: { state: string; by: string; at: string; action: string; justification: string }
}

export interface ReviewAssistProposal {
  reply: string
  action: 'correct' | 'approve' | 'reject' | 'none'
  corrections: { field: string; value: string | null }[]
  justification: string
  model?: string | null
}

export interface ChatMessage {
  id?: string
  role: 'user' | 'assistant' | 'system'
  content: string
  author?: string
  at?: string
  meta?: string | null
  proposals?: Proposal[]
  streaming?: boolean
}

export interface Proposal {
  record_id: string
  document: string
  field: string
  old_value: unknown
  new_value: string
  justification: string
}

// ---------------------------------------------------------------- telemetry (planning/06-telemetry.md)
export interface TelemetryStat { count: number; avgMs: number | null; p50Ms: number | null; p90Ms: number | null }

export interface UsageTotals {
  key: string
  provider?: string | null
  calls: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  premiumRequests: number
  aiCredits: number
  estUsd: number
  durationMs: number
}

export interface TelemetrySummary {
  documents: {
    total: number
    processed: number
    done: number
    inReview: number
    investigated: number
    byDecision: Record<string, number>
    byReviewState: Record<string, number>
    byEventType: Record<string, number>
  }
  quality: {
    fieldsTotal: number
    confident: number
    uncertain: number
    humanCorrected: number
    humanConfirmed: number
    confidentPct: number | null
    uncertainPct: number | null
    correctedPct: number | null
  }
  timing: {
    processing: TelemetryStat
    timeToDone: TelemetryStat
    reviewWait: TelemetryStat
    byStage: { stage: string; stat: TelemetryStat }[]
  }
  usage: {
    since: string | null
    total: UsageTotals
    pipeline: UsageTotals
    chat: UsageTotals
    byModel: UsageTotals[]
    byPurpose: UsageTotals[]
    byProvider: UsageTotals[]
  }
  costPerDocument: {
    allDocuments: number | null
    investigatedOnly: number | null
    aiCreditsPerDocument: number | null
    processedDocuments: number
    /** Documents whose AI calls Mantis made itself: the averages are over these. */
    measuredDocuments?: number
    investigatedDocuments: number
  }
  /** Executed locally by an MCP client (MCP · local): its AI ran on the client's provider, which doesn't send cost to Mantis. */
  clientSide?: { executions: number; documents: number; tokensReported: number; notSent: number; inputTokens: number; outputTokens: number }
  daily: { date: string; documents: number; aiCredits: number; estUsd: number; tokens: number }[]
  rates: { usdPerAiCredit: number; usdPerPremiumRequest: number }
}

export interface TelemetryDocument {
  runId: string
  runShortId: string
  runCreatedAt: string
  documentName: string
  status: string
  eventType: string | null
  decision: string | null
  reviewState: string | null
  done: boolean
  fieldsTotal: number
  fieldsConfident: number
  fieldsUncertain: number
  fieldsCorrected: number
  llmCalls: number
  inputTokens: number
  outputTokens: number
  premiumRequests: number
  aiCredits: number
  estUsd: number
  investigated: boolean
  processingMs: number | null
  timeToDoneMs: number | null
  source?: string | null
  /** measured (Mantis's own model calls) | client-reported (MCP · local, tokens only) | client-not-sent (MCP · local, nothing sent) */
  usage?: 'measured' | 'client-reported' | 'client-not-sent'
}

export interface TelemetryRun {
  id: string; shortId: string; createdAt: string; status: string; source?: string; documents: number
  runId?: string | null; number?: number; runName?: string | null
}

/** Text the AI worker extracts from a document (one part per file for zip / e-mail attachments). */
export interface DocumentText {
  parts: {
    file_name: string
    parser?: string
    source_kind?: string
    pages?: number
    ocr_mean?: number | null
    text?: string
    warnings?: string[]
    error?: string
  }[]
}
