import type { CorporateActionRecord, FieldResult, ReviewReason, RuleResult } from './types'

export const FIELD_LABEL: Record<string, string> = {
  issuer_name: 'Issuer name',
  issuer_cnpj: 'Issuer CNPJ',
  isin: 'ISIN',
  ticker: 'Ticker',
  share_class: 'Share class',
  approval_body: 'Approving body',
  approval_date: 'Approval date',
  record_date: 'Record date (data com)',
  ex_date: 'Ex-date',
  payment_date: 'Payment date',
  gross_amount_per_share: 'Gross amount per share',
  net_amount_per_share: 'Net amount per share',
  withholding_tax_rate: 'Withholding tax (IRRF)',
  currency: 'Currency',
  ratio: 'Ratio',
  cost_basis_per_share: 'Cost basis per share',
  credit_date: 'Credit date',
  first_trading_date_adjusted: 'First trading day (adjusted)',
  fraction_adjustment_period: 'Fraction adjustment period',
  notice_date: 'Notice date',
  event_type: 'Event type',
  issuer: 'Issuer',
}

export const fieldLabel = (name?: string | null) => (name ? FIELD_LABEL[name] ?? name.replace(/_/g, ' ') : '')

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
    if ('new' in o && 'held' in o) return `${o.new} new per ${o.held} held`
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
  if (f.status === 'DECLARED_PENDING') return f.raw_text ? `“${f.raw_text}”` : 'pending'
  if (AMOUNT_FIELDS.has(name) && f.raw_text) return f.raw_text
  if (name === 'withholding_tax_rate' && f.value != null && !Number.isNaN(Number(f.value))) {
    return `${(Number(f.value) * 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}%`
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
      return { ...base, icon: 'calendar', title: 'Payment date is before the ex-date',
        text: `The notice says payment is on ${val('payment_date')}, but shares only trade "ex" from ${val('ex_date')}. Payment can't happen before the ex-date, so one of these dates in the notice is probably wrong.` }
    case 'DT-001': case 'DT-002': case 'DT-003':
      return { ...base, icon: 'calendar', title: 'Dates are out of order', text: r.message }
    case 'DT-005':
    case 'DECLARED_PENDING':
    case 'PENDING_REQUIRED':
      return { ...base, icon: 'watch', title: `${label || 'Payment date'} not announced yet`,
        text: `The notice doesn't give the ${(label || 'payment date').toLowerCase()} yet${f?.raw_text ? ` (it says "${f.raw_text}")` : ''}. It will be announced in a later notice, so the record can't be completed automatically.` }
    case 'GR-001': {
      const isin = val('isin'), ticker = val('ticker')
      return { ...base, icon: 'database', title: 'Issuer not in your golden records',
        text: `We couldn't find this issuer (ISIN ${isin}, ticker ${ticker}) in the golden records. It may be a new issuer that still needs to be registered, or one of the identifiers is wrong.` }
    }
    case 'GR-002': case 'GR-003': case 'GR-004': case 'GR-005': case 'GR-006':
      return { ...base, icon: 'database', title: `${label || 'Identifier'} doesn't match the golden record`, text: r.message }
    case 'LOW_CONFIDENCE': {
      const shown = r.field ? fieldDisplay(r.field, f) : displayValue(f?.value)
      const raw = f?.raw_text && f.raw_text !== shown ? ` ("${f.raw_text}")` : ''
      return { ...base, icon: 'question', title: `Not sure about the ${label.toLowerCase()}`,
        text: `We read ${shown}${raw} with ${pct(f?.confidence.final)} confidence, below the 90% needed to accept it automatically.${f?.review_reason ? ` ${simplifyReason(f.review_reason)}` : ''}` }
    }
    case 'MISSING':
      return { ...base, icon: 'search', title: `${label} not found`, text: `The ${label.toLowerCase()} is required for this event but wasn't found in the document.` }
    case 'ILLEGIBLE':
      return { ...base, icon: 'eye-closed', title: `${label} couldn't be read`, text: `The ${label.toLowerCase()} is in the document but couldn't be read reliably (scan quality).` }
    case 'CLASSIFICATION_LOW_CONFIDENCE':
      return { ...base, icon: 'tag', title: 'Not sure about the event type',
        text: `It looks like a ${rec?.classification?.event_type ?? '?'} event, but only with ${pct(rec?.classification?.confidence)} confidence. The tax treatment depends on it.` }
    case 'CLASSIFICATION_CONFLICT':
    case 'CL-002':
      return { ...base, icon: 'tag', title: "Title and body don't agree",
        text: `The title suggests ${rec?.classification?.declared_type_in_title ?? 'another type'}, but the body reads like ${rec?.classification?.event_type ?? '?'}.` }
    case 'INVESTIGATION_UNAVAILABLE':
    case 'INVESTIGATION_FAILED':
      return { ...base, icon: 'copilot', title: "Copilot couldn't double-check it", text: r.message }
    case 'MULTI_EVENT_SUSPECTED':
      return { ...base, icon: 'layers', title: 'More than one event in the notice', text: `${r.message} Each event may need its own record.` }
    case 'NOT_A_CORPORATE_ACTION':
      return { ...base, icon: 'circle-slash', title: "Doesn't look like a corporate action", text: r.message }
    default:
      return { ...base, icon: r.field ? 'symbol-field' : 'info', title: r.field ? `${label}: ${r.code}` : r.code, text: r.message }
  }
}

function simplifyReason(s: string) {
  const parts = s.replace(/^Confidence [\d.]+ < [\d.]+:\s*/, '').split(';').map((p) => p.trim()).filter(Boolean).map((p) =>
    p.replace(/^rule issue (.+)$/, 'it is involved in a failed check ($1)')
      .replace(/^LLM certainty ([\d.]+)$/, (_, x) => `the extraction model was only ${Math.round(Number(x) * 100)}% sure`)
      .replace(/^evidence match ([\d.]+)$/, (_, x) => `the value only partly matches the document text (${Math.round(Number(x) * 100)}%)`)
      .replace(/^OCR line confidence ([\d.]+)$/, (_, x) => `the scanned line was hard to read (${Math.round(Number(x) * 100)}%)`))
  return parts.length ? `Why: ${parts.join('; ')}.` : ''
}

/** One-click suggestions shown above the input, based on the reasons. */
export function suggestions(reasons: ReviewReason[]): string[] {
  const out: string[] = []
  const codes = new Set(reasons.map((r) => r.code))
  if (codes.has('DT-005') || codes.has('DECLARED_PENDING') || codes.has('PENDING_REQUIRED')) out.push('Approve it with the payment date pending, it will come in the complementary notice')
  if (codes.has('DT-004')) out.push('Reject it, the dates in the notice are inconsistent', 'The correct payment date is ')
  if (codes.has('GR-001')) out.push('The issuer is valid, approve it (I will add it to the golden records)')
  if (codes.has('LOW_CONFIDENCE') || codes.has('MISSING') || codes.has('ILLEGIBLE')) out.push('The values are correct, approve it')
  if (codes.has('CLASSIFICATION_LOW_CONFIDENCE') || codes.has('CLASSIFICATION_CONFLICT')) out.push('The event type is correct, approve it')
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
export function describeTrigger(t: string): string {
  const [head, rest = ''] = t.split(':', 2)
  const field = rest.split(' ')[0]
  if (head === 'LOW_CONFIDENCE') return `Low confidence on ${fieldLabel(field).toLowerCase()} ${rest.slice(field.length).trim()}`
  if (head === 'MISSING') return `${fieldLabel(field)} missing`
  if (head === 'ILLEGIBLE') return `${fieldLabel(field)} unreadable`
  if (t.startsWith('CLASSIFICATION_LOW_CONFIDENCE')) return `Event type uncertain ${t.slice('CLASSIFICATION_LOW_CONFIDENCE'.length).trim()}`
  if (t.startsWith('CLASSIFICATION_CONFLICT')) return `Title and body disagree ${t.slice('CLASSIFICATION_CONFLICT'.length).trim()}`
  if (head.startsWith('RULE_')) return `Rule ${rest} ${head === 'RULE_FAIL' ? 'failed' : 'warned'}`
  if (t === 'OCR_DOCUMENT') return 'Scanned document (OCR): values double-checked against the page image'
  if (t.startsWith('GOLDEN_')) return `Golden record ${t.slice(7).toLowerCase().replace('_', ' ')}`
  return t
}
