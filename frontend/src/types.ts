export type StepStatus = 'queued' | 'running' | 'success' | 'warning' | 'failed' | 'skipped' | 'needs_human'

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
  isActive: boolean
  uploadedBy?: string
  createdAt: string
  rows: number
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

export interface Me {
  authenticated: boolean
  login?: string
  name?: string
  avatarUrl?: string
  copilot?: CopilotStatus | null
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
  reviewState: 'none' | 'pending' | 'approved_by_human' | 'rejected_by_human'
  version: number
}

export interface RunDetail {
  id: string
  shortId: string
  status: 'queued' | 'running' | 'finalizing' | 'completed' | 'failed' | 'cancelled'
  message?: string
  policyProfile: string
  useCopilot: boolean
  startedBy?: string
  createdAt: string
  startedAt?: string
  finishedAt?: string
  golden: { id: string; name: string; version: number }
  stages: string[]
  documents: { documentId: string; fileName: string; status: string; decision?: string }[]
  steps: RunStep[]
  records: RecordSummary[]
  artifacts: { name: string; kind: string; version: number; sizeBytes: number }[]
}

export interface RunListItem {
  id: string
  shortId: string
  status: string
  createdAt: string
  finishedAt?: string
  startedBy?: string
  useCopilot: boolean
  documents: number
}

export interface ReviewReason {
  code: string
  field?: string | null
  priority: 'HIGH' | 'MEDIUM' | 'LOW'
  message: string
}

export interface ReviewTask {
  id: string
  runId: string
  recordId: string
  documentName: string
  priority: 'HIGH' | 'MEDIUM' | 'LOW'
  status: 'open' | 'resolved'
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
  document: { file_name: string; source_kind: string; parser: string; pages: number; ocr_mean_confidence?: number | null }
  classification?: {
    event_type: string
    event_subtype?: string | null
    declared_type_in_title?: string | null
    conflict: boolean
    confidence: number
    /** @deprecated schema 1.1.0: classification no longer uses an LLM; only set on older records */
    llm_label?: string | null
    /** @deprecated schema 1.1.0 */
    llm_probability?: number | null
    keyword_label?: string | null
    laya_label?: string | null
    laya_probability?: number | null
    justification: string
    tax_treatment_note?: string | null
  } | null
  fields: Record<string, FieldResult>
  validation?: { golden_record: { status: string; matched_by?: string; checks: RuleResult[] }; rules: RuleResult[] } | null
  investigation: { triggered: boolean; trigger_reasons: string[]; summary?: string | null; error?: string | null; tool_calls: { tool: string }[] }
  routing: { decision: string; priority?: string | null; reasons: ReviewReason[]; notes: string[]; justification: string; document_confidence: number }
  human_review?: { state: string; by: string; at: string; action: string; justification: string }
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
