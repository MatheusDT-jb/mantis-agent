import type { CorporateActionRecord, FieldResult, ReviewReason, RuleResult } from './types'
import { locale, t } from './i18n'

/** Field label in the current language (keys `field.<name>`), falling back to the humanized name. */
export const fieldLabel = (name?: string | null) => {
  if (!name) return ''
  const key = `field.${name}`
  const s = t(key)
  return s === key ? name.replace(/_/g, ' ') : s
}

/** API enum value (step/run status, review state) in the current language (keys `<ns>.<camelCase>`), falling back to the raw value. */
export function enumLabel(ns: string, value: string) {
  const key = `${ns}.${value.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())}`
  const s = t(key)
  return s === key ? value.replace(/_/g, ' ') : s
}

const STAGES = ['parse', 'classify', 'extract', 'validate', 'investigate', 'route']
export const stageLabel = (stage: string) => (STAGES.includes(stage) ? t(`stage.${stage}`) : stage)

/** ISO dates → dd/mm/yyyy; objects (ratio/period) → compact text. */
export function displayValue(v: unknown): string {
  if (v == null || v === '') return '—'
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const [y, m, d] = v.split('-')
    return `${d}/${m}/${y}`
  }
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>
    if ('from' in o && 'to' in o) return `${o.from}:${o.to}`
    if ('new' in o && 'held' in o) return t('value.newPerHeld', { new: String(o.new), held: String(o.held) })
    if ('start' in o && 'end' in o) return `${displayValue(o.start)} → ${displayValue(o.end)}`
    return JSON.stringify(v)
  }
  return String(v)
}

const pct = (x?: number | null) => (x == null ? '—' : `${Math.round(x * 100)}%`)

const AMOUNT_FIELDS = new Set(['gross_amount_per_share', 'net_amount_per_share', 'cost_basis_per_share'])

/** A field's value the way an analyst reads it: amounts as written (R$ 0,4275), rates as %, dates dd/mm/yyyy. */
export function fieldDisplay(name: string, f?: FieldResult): string {
  if (!f) return '—'
  if (f.status === 'DECLARED_PENDING') return f.raw_text ? `“${f.raw_text}”` : t('value.pending')
  if (AMOUNT_FIELDS.has(name) && f.raw_text) return f.raw_text
  if (name === 'withholding_tax_rate' && f.value != null && !Number.isNaN(Number(f.value))) {
    return `${(Number(f.value) * 100).toLocaleString(locale(), { maximumFractionDigits: 2 })}%`
  }
  return displayValue(f.value)
}

export interface Problem {
  icon: string
  priority: ReviewReason['priority']
  title: string
  text: string
}

/** Plain-language explanation of one review reason, using the record for concrete values. */
export function describeReason(r: ReviewReason, rec?: CorporateActionRecord): Problem {
  const f: FieldResult | undefined = r.field ? rec?.fields[r.field] : undefined
  const val = (name: string) => displayValue(rec?.fields[name]?.value)
  const label = fieldLabel(r.field)
  const base = { priority: r.priority }
  switch (r.code) {
    case 'DT-004':
      return { ...base, icon: 'calendar', title: t('reason.dt004Title'),
        text: t('reason.dt004Text', { payment: val('payment_date'), ex: val('ex_date') }) }
    case 'DT-001': case 'DT-002': case 'DT-003':
      return { ...base, icon: 'calendar', title: t('reason.datesOrderTitle'), text: r.message }
    case 'DT-005':
    case 'DECLARED_PENDING':
    case 'PENDING_REQUIRED': {
      const pl = label || fieldLabel('payment_date')
      return { ...base, icon: 'watch', title: t('reason.pendingTitle', { label: pl }),
        text: t('reason.pendingText', { label: pl, labelLower: pl.toLowerCase(), says: f?.raw_text ? t('reason.pendingSays', { raw: f.raw_text }) : '' }) }
    }
    case 'GR-001': {
      const isin = val('isin'), ticker = val('ticker')
      return { ...base, icon: 'database', title: t('reason.gr001Title'),
        text: t('reason.gr001Text', { isin, ticker }) }
    }
    case 'GR-002': case 'GR-003': case 'GR-004': case 'GR-005': case 'GR-006':
      return { ...base, icon: 'database', title: t('reason.grMismatchTitle', { label: label || t('reason.identifier') }), text: r.message }
    case 'LOW_CONFIDENCE': {
      const shown = r.field ? fieldDisplay(r.field, f) : displayValue(f?.value)
      const raw = f?.raw_text && f.raw_text !== shown ? ` ("${f.raw_text}")` : ''
      return { ...base, icon: 'question', title: t('reason.lowConfTitle', { label, labelLower: label.toLowerCase() }),
        text: t('reason.lowConfText', { value: shown, raw, conf: pct(f?.confidence.final), why: f?.review_reason ? ` ${simplifyReason(f.review_reason)}` : '' }) }
    }
    case 'MISSING':
      return { ...base, icon: 'search', title: t('reason.missingTitle', { label }), text: t('reason.missingText', { label, labelLower: label.toLowerCase() }) }
    case 'ILLEGIBLE':
      return { ...base, icon: 'eye-closed', title: t('reason.illegibleTitle', { label }), text: t('reason.illegibleText', { label, labelLower: label.toLowerCase() }) }
    case 'CLASSIFICATION_LOW_CONFIDENCE':
      return { ...base, icon: 'tag', title: t('reason.classLowTitle'),
        text: t('reason.classLowText', { type: rec?.classification?.event_type ?? '?', conf: pct(rec?.classification?.confidence) }) }
    case 'CLASSIFICATION_CONFLICT':
    case 'CL-002':
      return { ...base, icon: 'tag', title: t('reason.classConflictTitle'),
        text: t('reason.classConflictText', { declared: rec?.classification?.declared_type_in_title ?? t('reason.anotherType'), type: rec?.classification?.event_type ?? '?' }) }
    case 'INVESTIGATION_UNAVAILABLE':
    case 'INVESTIGATION_FAILED':
      return { ...base, icon: 'copilot', title: t('reason.investigationTitle'), text: r.message }
    case 'MULTI_EVENT_SUSPECTED':
      return { ...base, icon: 'layers', title: t('reason.multiEventTitle'), text: t('reason.multiEventText', { message: r.message }) }
    case 'NOT_A_CORPORATE_ACTION':
      return { ...base, icon: 'circle-slash', title: t('reason.notCaTitle'), text: r.message }
    default:
      return { ...base, icon: r.field ? 'symbol-field' : 'info', title: r.field ? `${label}: ${r.code}` : r.code, text: r.message }
  }
}

function simplifyReason(s: string) {
  const parts = s.replace(/^Confidence [\d.]+ < [\d.]+:\s*/, '').split(';').map((p) => p.trim()).filter(Boolean).map((p) =>
    p.replace(/^rule issue (.+)$/, (_, x) => t('reason.whyRule', { rule: x }))
      .replace(/^LLM certainty ([\d.]+)$/, (_, x) => t('reason.whyLlm', { pct: Math.round(Number(x) * 100) }))
      .replace(/^evidence match ([\d.]+)$/, (_, x) => t('reason.whyEvidence', { pct: Math.round(Number(x) * 100) }))
      .replace(/^OCR line confidence ([\d.]+)$/, (_, x) => t('reason.whyOcr', { pct: Math.round(Number(x) * 100) })))
  return parts.length ? t('reason.why', { parts: parts.join('; ') }) : ''
}

/** One-click suggestions shown above the input, based on the reasons. */
export function suggestions(reasons: ReviewReason[]): string[] {
  const out: string[] = []
  const codes = new Set(reasons.map((r) => r.code))
  if (codes.has('DT-005') || codes.has('DECLARED_PENDING') || codes.has('PENDING_REQUIRED')) out.push(t('suggest.approvePending'))
  if (codes.has('DT-004')) out.push(t('suggest.rejectDates'), t('suggest.correctPayment'))
  if (codes.has('GR-001')) out.push(t('suggest.issuerValid'))
  if (codes.has('LOW_CONFIDENCE') || codes.has('MISSING') || codes.has('ILLEGIBLE')) out.push(t('suggest.valuesCorrect'))
  if (codes.has('CLASSIFICATION_LOW_CONFIDENCE') || codes.has('CLASSIFICATION_CONFLICT')) out.push(t('suggest.eventTypeCorrect'))
  return Array.from(new Set(out)).slice(0, 4)
}

export interface RuleGroups { failed: RuleResult[]; warnings: RuleResult[]; notes: RuleResult[]; passed: number; skipped: number }

/** Blocking/major failures, warnings, and minor notes (e.g. synthetic check digits) kept apart. */
export function groupRules(rec: CorporateActionRecord): RuleGroups {
  const all = rec.validation ? [...rec.validation.golden_record.checks, ...rec.validation.rules] : []
  return {
    failed: all.filter((r) => r.result === 'FAIL' && r.severity !== 'MINOR'),
    warnings: all.filter((r) => r.result === 'WARN' && r.severity !== 'MINOR'),
    notes: all.filter((r) => (r.result === 'FAIL' || r.result === 'WARN') && r.severity === 'MINOR'),
    passed: all.filter((r) => r.result === 'PASS').length,
    skipped: all.filter((r) => r.result === 'SKIPPED').length,
  }
}

/** Investigation trigger strings ("LOW_CONFIDENCE:ex_date (0.50)") → plain language. */
export function describeTrigger(trigger: string): string {
  const [head, rest = ''] = trigger.split(':', 2)
  const field = rest.split(' ')[0]
  if (head === 'LOW_CONFIDENCE') return t('trigger.lowConfidence', { field: fieldLabel(field).toLowerCase(), detail: rest.slice(field.length).trim() })
  if (head === 'MISSING') return t('trigger.missing', { field: fieldLabel(field) })
  if (head === 'ILLEGIBLE') return t('trigger.illegible', { field: fieldLabel(field) })
  if (trigger.startsWith('CLASSIFICATION_LOW_CONFIDENCE')) return t('trigger.classLow', { detail: trigger.slice('CLASSIFICATION_LOW_CONFIDENCE'.length).trim() })
  if (trigger.startsWith('CLASSIFICATION_CONFLICT')) return t('trigger.classConflict', { detail: trigger.slice('CLASSIFICATION_CONFLICT'.length).trim() })
  if (head.startsWith('RULE_')) return t(head === 'RULE_FAIL' ? 'trigger.ruleFail' : 'trigger.ruleWarn', { rule: rest })
  if (trigger === 'OCR_DOCUMENT') return t('trigger.ocr')
  if (trigger.startsWith('GOLDEN_')) return t('trigger.golden', { what: trigger.slice(7).toLowerCase().replace('_', ' ') })
  return trigger
}
