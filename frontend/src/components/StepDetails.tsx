import { useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api'
import { formatDuration } from '../hooks'
import { describeReason, describeTrigger, fieldDisplay, fieldLabel, groupRules } from '../reviewText'
import type { CorporateActionRecord, FieldResult, RunStep } from '../types'
import { ConfidenceBar, DecisionBadge, StatusIcon } from './common'

const ACCEPT = 0.9

const STATUS_TEXT: Record<string, string> = {
  success: 'Completed',
  warning: 'Completed — needs a second look',
  failed: 'Failed',
  needs_human: 'Waiting for a person',
  running: 'Running…',
  queued: 'Waiting to start',
  skipped: 'Skipped — not needed',
}

const STAGE_LABEL: Record<string, string> = {
  parse: 'Parse / OCR', classify: 'Classify', extract: 'Extract', validate: 'Validate', investigate: 'Investigate', route: 'Route',
}

/** Human-readable outcome of one document × stage, built from the record (falls back to the step message while running). */
export default function StepDetails({ runId, step, doc, stage, recordId, onClose, onReview }: {
  runId: string; step?: RunStep; doc: string; stage: string; recordId?: string; onClose: () => void; onReview?: () => void
}) {
  const [showLog, setShowLog] = useState(false)
  const record = useQuery({ queryKey: ['record', runId, recordId], queryFn: () => api.record(runId, recordId!), enabled: !!recordId })
  const log = useQuery({
    queryKey: ['log', runId, doc, stage, step?.status],
    queryFn: () => api.stepLog(runId, doc, stage),
    enabled: showLog,
  })
  const status = step?.status ?? 'queued'
  const rec = record.data

  return (
    <div className="step-details">
      <div className="row">
        <StatusIcon status={status} />
        <strong>{STAGE_LABEL[stage] ?? stage}</strong>
        <span className="muted">· {doc}</span>
        <span className="grow" />
        <span className={`badge ${status}`}>{STATUS_TEXT[status] ?? status}</span>
        {step?.durationMs != null && <span className="small muted">{formatDuration(step.durationMs)}</span>}
        <button className="icon-btn" onClick={onClose} aria-label="Close"><i className="codicon codicon-close" /></button>
      </div>
      {rec ? <StageBody stage={stage} rec={rec} status={status} onReview={onReview} /> : (
        <div className="small">{step?.message || 'No output yet.'}</div>
      )}
      <button className="link small" onClick={() => setShowLog(!showLog)}>
        <i className={`codicon codicon-chevron-${showLog ? 'down' : 'right'}`} /> Technical log
      </button>
      {showLog && <div className="logbox" style={{ margin: 0 }}>{log.data || step?.message || 'No output yet.'}</div>}
    </div>
  )
}

function StageBody({ stage, rec, status, onReview }: { stage: string; rec: CorporateActionRecord; status: string; onReview?: () => void }) {
  switch (stage) {
    case 'parse': return <ParseBody rec={rec} />
    case 'classify': return <ClassifyBody rec={rec} status={status} />
    case 'extract': return <ExtractBody rec={rec} />
    case 'validate': return <ValidateBody rec={rec} />
    case 'investigate': return <InvestigateBody rec={rec} status={status} />
    case 'route': return <RouteBody rec={rec} onReview={onReview} />
    default: return null
  }
}

function Line({ kind, children }: { kind: 'ok' | 'warn' | 'fail' | 'info' | 'wait'; children: ReactNode }) {
  const icon = { ok: 'pass-filled', warn: 'warning', fail: 'error', info: 'info', wait: 'watch' }[kind]
  return <div className={`line ${kind}`}><i className={`codicon codicon-${icon}`} /><div>{children}</div></div>
}

function Group({ title, children, count }: { title: string; children: ReactNode; count?: number }) {
  if (count === 0) return null
  return <div className="group"><div className="section-label">{title}{count != null ? ` (${count})` : ''}</div>{children}</div>
}

function ParseBody({ rec }: { rec: CorporateActionRecord }) {
  const d = rec.document
  const scanned = d.ocr_mean_confidence != null
  return (
    <>
      <Line kind="ok">Read {d.pages} page{d.pages === 1 ? '' : 's'}{d.text_chars ? ` (${d.text_chars.toLocaleString()} characters)` : ''} with {d.parser}.</Line>
      {scanned ? (
        <Line kind={d.ocr_mean_confidence! >= ACCEPT ? 'info' : 'warn'}>
          Scanned document: the text was recognised by OCR with an average confidence of <strong>{Math.round(d.ocr_mean_confidence! * 100)}%</strong>.
          Values read from the scan are double-checked against the page image.
        </Line>
      ) : <Line kind="ok">Native PDF: the text layer was read directly (no OCR needed).</Line>}
    </>
  )
}

function ClassifyBody({ rec, status }: { rec: CorporateActionRecord; status: string }) {
  const c = rec.classification
  if (!c) return <Line kind="fail">The document could not be classified.</Line>
  const confirmed = /Copilot confirmed/.test(c.justification)
  const humanSet = /set by human/.test(c.justification)
  const flagged = status === 'warning' || c.conflict || (c.confidence < ACCEPT && !confirmed)
  return (
    <>
      <div className="row"><span>Event type <strong>{c.event_type}</strong>{c.event_subtype ? ` (${c.event_subtype.toLowerCase()})` : ''}</span><span className="grow" /><span className="small muted">final confidence</span><ConfidenceBar value={c.confidence} /></div>
      <Line kind={(c.llm_label ?? c.laya_label) === c.event_type ? 'ok' : 'warn'}>
        {c.classifier?.startsWith('copilot:')
          ? <>Copilot <span className="mono">{c.classifier.slice(8)}</span> says <strong>{c.llm_label ?? 'no answer'}</strong>{c.llm_probability != null ? ` (self-reported ${Math.round(c.llm_probability * 100)}%)` : ''}.</>
          : <>Laya model says <strong>{c.laya_label ?? 'unavailable'}</strong>{c.laya_probability != null ? ` (${Math.round(c.laya_probability * 100)}%)` : ''}.</>}
      </Line>
      <Line kind={!c.keyword_label || c.keyword_label === c.event_type ? 'ok' : 'warn'}>
        Legal/tax keywords in the body point to <strong>{c.keyword_label ?? 'no specific type'}</strong>.
      </Line>
      {c.conflict && <Line kind="warn">The title says <strong>{c.declared_type_in_title}</strong>, but the body reads like {c.event_type}.</Line>}
      {flagged
        ? <Line kind="warn">At this step it was below the {ACCEPT * 100}% threshold{c.conflict ? ' (or title and body disagreed)' : ''}, so Copilot was asked to double-check the type.</Line>
        : <Line kind="ok">Confident enough to accept automatically (≥ {ACCEPT * 100}%).</Line>}
      {confirmed && <Line kind="ok">Copilot confirmed <strong>{c.event_type}</strong> with quotes from the document, which raised the confidence.</Line>}
      {humanSet && <Line kind="ok">The event type was set by a reviewer.</Line>}
      {c.tax_treatment_note && <div className="small muted">Tax: {c.tax_treatment_note}</div>}
    </>
  )
}

function fieldRows(rec: CorporateActionRecord) {
  return Object.entries(rec.fields).filter(([, f]) => f.status !== 'NOT_APPLICABLE')
}

function FieldLine({ name, f, kind }: { name: string; f: FieldResult; kind: 'ok' | 'warn' | 'fail' | 'wait' }) {
  return (
    <Line kind={kind}>
      <span className="row" style={{ gap: 6 }}>
        <span>{fieldLabel(name)}{f.required ? '' : <span className="muted"> (optional)</span>}: <strong className="mono">{fieldDisplay(name, f)}</strong></span>
        <span className="grow" />
        {['EXTRACTED', 'INFERRED'].includes(f.status) && <ConfidenceBar value={f.confidence.final} />}
      </span>
      {f.status === 'INFERRED' && f.derivation && <div className="small muted">Inferred: {f.derivation}</div>}
      {kind !== 'ok' && f.review_reason && <div className="small muted">{f.review_reason}</div>}
    </Line>
  )
}

function ExtractBody({ rec }: { rec: CorporateActionRecord }) {
  const rows = fieldRows(rec)
  const found = rows.filter(([, f]) => ['EXTRACTED', 'INFERRED'].includes(f.status))
  const confident = found.filter(([, f]) => f.confidence.final >= ACCEPT || !f.required)
  const unsure = found.filter(([, f]) => f.confidence.final < ACCEPT && f.required)
  const pending = rows.filter(([, f]) => f.status === 'DECLARED_PENDING')
  const missing = rows.filter(([, f]) => ['MISSING', 'ILLEGIBLE'].includes(f.status) && f.required)
  const absent = rows.filter(([, f]) => ['MISSING', 'ILLEGIBLE'].includes(f.status) && !f.required)
  return (
    <>
      <div className="small">{found.length} of {rows.length} fields found, every value matched to a quote in the document.
        {rec.run?.models?.extractor ? <span className="muted"> Extracted by <span className="mono">{rec.run.models.extractor}</span>.</span> : null}</div>
      <Group title="Not found or unreadable" count={missing.length}>{missing.map(([n, f]) => <FieldLine key={n} name={n} f={f} kind="fail" />)}</Group>
      <Group title="Low confidence" count={unsure.length}>{unsure.map(([n, f]) => <FieldLine key={n} name={n} f={f} kind="warn" />)}</Group>
      <Group title="Announced later" count={pending.length}>{pending.map(([n, f]) => <FieldLine key={n} name={n} f={f} kind="wait" />)}</Group>
      <Group title="Extracted" count={confident.length}>{confident.map(([n, f]) => <FieldLine key={n} name={n} f={f} kind="ok" />)}</Group>
      {absent.length > 0 && <div className="small muted">Not in the notice (optional): {absent.map(([n]) => fieldLabel(n)).join(', ')}</div>}
    </>
  )
}

function ValidateBody({ rec }: { rec: CorporateActionRecord }) {
  const g = groupRules(rec)
  const golden = rec.validation?.golden_record
  return (
    <>
      {golden && (
        <Line kind={golden.status === 'MATCH' ? 'ok' : golden.status === 'PARTIAL' ? 'warn' : 'fail'}>
          {golden.status === 'MATCH' ? `Issuer found in the golden records${golden.matched_by ? ` (matched by ${golden.matched_by})` : ''}.`
            : golden.status === 'PARTIAL' ? 'Issuer only partially matches the golden records.' : 'Issuer not found in the golden records.'}
        </Line>
      )}
      <Group title="Failed checks" count={g.failed.length}>
        {g.failed.map((r) => <Line key={r.rule_id} kind="fail"><strong>Expected: {r.description}</strong> <span className="mono muted">{r.rule_id}</span><div className="small">{r.details}</div></Line>)}
      </Group>
      <Group title="Warnings" count={g.warnings.length}>
        {g.warnings.map((r) => <Line key={r.rule_id} kind="warn"><strong>Expected: {r.description}</strong> <span className="mono muted">{r.rule_id}</span><div className="small">{r.details}</div></Line>)}
      </Group>
      <Line kind="ok">{g.passed} check{g.passed === 1 ? '' : 's'} passed{g.skipped ? `, ${g.skipped} not applicable` : ''}.</Line>
      {g.notes.length > 0 && (
        <Group title="Minor notes (don't affect the decision)">
          {g.notes.map((r) => <Line key={r.rule_id} kind="info">Expected: {r.description} <span className="mono muted">{r.rule_id}</span><div className="small muted">{r.details}</div></Line>)}
        </Group>
      )}
    </>
  )
}

function InvestigateBody({ rec, status }: { rec: CorporateActionRecord; status: string }) {
  const inv = rec.investigation
  if (!inv.triggered || status === 'skipped') return <Line kind="ok">Not needed: everything was confident and the rules passed, so Copilot wasn't called.</Line>
  let cls: { verdict?: string; event_type?: string; note?: string } | null = null
  try { cls = inv.classification_verdict ? JSON.parse(inv.classification_verdict) : null } catch { cls = null }
  return (
    <>
      <Group title="Why Copilot was asked">
        {inv.trigger_reasons.map((t) => <Line key={t} kind="info">{describeTrigger(t)}</Line>)}
      </Group>
      {inv.error && <Line kind="fail">Copilot could not complete the check: {inv.error}</Line>}
      {cls?.verdict && cls.verdict !== 'NOT_REVIEWED' && (
        <Line kind={cls.verdict === 'CONFIRMED' ? 'ok' : cls.verdict === 'CHANGED' ? 'warn' : 'fail'}>
          Event type {cls.verdict === 'CONFIRMED' ? <>confirmed as <strong>{cls.event_type}</strong></> : cls.verdict === 'CHANGED' ? <>Copilot suggests <strong>{cls.event_type}</strong></> : 'left unresolved'}
          {cls.note && <div className="small muted">{cls.note}</div>}
        </Line>
      )}
      {(inv.verdicts ?? []).length > 0 && (
        <Group title="Field checks">
          {inv.verdicts!.map((v) => (
            <Line key={v.field} kind={v.verdict === 'UNRESOLVED' ? 'fail' : v.verdict === 'CORRECTED' ? 'warn' : 'ok'}>
              {fieldLabel(v.field)} {v.verdict === 'CONFIRMED' ? 'confirmed' : v.verdict === 'CORRECTED' ? <>corrected to <strong className="mono">{v.value}</strong></> : 'left unresolved'}
              {v.evidence_verified === false && v.verdict !== 'UNRESOLVED' ? <span className="muted"> (quote not verified)</span> : null}
              {v.note && <div className="small muted">{v.note}</div>}
            </Line>
          ))}
        </Group>
      )}
      {inv.summary && <div className="small muted">{inv.summary}</div>}
      <div className="small muted">{inv.tool_calls.length} tool call{inv.tool_calls.length === 1 ? '' : 's'}{inv.model ? ` · ${inv.model}` : ''}</div>
    </>
  )
}

function RouteBody({ rec, onReview }: { rec: CorporateActionRecord; onReview?: () => void }) {
  const r = rec.routing
  return (
    <>
      <div className="row"><DecisionBadge decision={r.decision} priority={r.priority} /><span className="grow" /><span className="small muted">document confidence</span><ConfidenceBar value={r.document_confidence} /></div>
      <div className="small">{r.justification}</div>
      {r.reasons.length > 0 && (
        <Group title="Needs a person because">
          {r.reasons.map((x, i) => { const p = describeReason(x, rec); return <Line key={i} kind={x.priority === 'HIGH' ? 'fail' : 'warn'}><strong>{p.title}</strong><div className="small">{p.text}</div></Line> })}
        </Group>
      )}
      {r.notes.length > 0 && <Group title="Notes">{r.notes.map((n, i) => <Line key={i} kind="info">{n}</Line>)}</Group>}
      {rec.human_review && <Line kind="ok">Reviewed: {rec.human_review.state.replace(/_/g, ' ')} by {rec.human_review.by} — {rec.human_review.justification}</Line>}
      {r.decision === 'HUMAN_REVIEW' && !rec.human_review && onReview && (
        <div><button className="btn small primary" onClick={onReview}><i className="codicon codicon-person" /> Resolve this review</button></div>
      )}
    </>
  )
}
