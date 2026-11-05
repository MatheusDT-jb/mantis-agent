import { useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api'
import { formatDuration } from '../hooks'
import { describeReason, describeTrigger, enumLabel, fieldDisplay, fieldLabel, groupRules, stageLabel } from '../reviewText'
import type { CorporateActionRecord, FieldResult, RunStep } from '../types'
import { ConfidenceBar, DecisionBadge, StatusIcon } from './common'
import { locale, t } from '../i18n'

const ACCEPT = 0.9

const STATUS_KEY: Record<string, string> = {
  success: 'step.statusSuccess',
  warning: 'step.statusWarning',
  failed: 'step.statusFailed',
  needs_human: 'step.statusNeedsHuman',
  awaiting_client: 'step.statusAwaitingClient',
  running: 'step.statusRunning',
  queued: 'step.statusQueued',
  skipped: 'step.statusSkipped',
}

/** Human-readable outcome of one document × stage, built from the record (falls back to the step message while running). */
export default function StepDetails({ runId, step, doc, stage, recordId, onClose, onReview, onOpenRecord }: {
  runId: string; step?: RunStep; doc: string; stage: string; recordId?: string; onClose: () => void; onReview?: () => void; onOpenRecord?: () => void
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
    <div className="step-details" data-tour="step-details">
      <div className="row">
        <StatusIcon status={status} />
        <strong>{stageLabel(stage)}</strong>
        <span className="muted">· {doc}</span>
        <span className="grow" />
        <span className={`badge ${status}`}>{STATUS_KEY[status] ? t(STATUS_KEY[status]) : status}</span>
        {step?.durationMs != null && <span className="small muted">{formatDuration(step.durationMs)}</span>}
        <button className="icon-btn" onClick={onClose} aria-label={t('common.close')} data-action="close"><i className="codicon codicon-close" /></button>
      </div>
      {rec ? <StageBody stage={stage} rec={rec} status={status} onReview={onReview} /> : (
        <div className="small">{step?.message || t('step.noOutput')}</div>
      )}
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <button className="link small" onClick={() => setShowLog(!showLog)}>
          <i className={`codicon codicon-chevron-${showLog ? 'down' : 'right'}`} /> {t('step.technicalLog')}
        </button>
        <span className="grow" />
        {onOpenRecord && (
          <button className="btn small" onClick={onOpenRecord} data-tour="open-result">
            <i className="codicon codicon-json" /> {t('step.openResult')}
          </button>
        )}
      </div>
      {showLog && <div className="logbox" style={{ margin: 0 }}>{log.data || step?.message || t('step.noOutput')}</div>}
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
      <Line kind="ok">{t(d.pages === 1 ? 'step.readPagesOne' : 'step.readPagesMany', { n: d.pages, chars: d.text_chars ? t('step.chars', { n: d.text_chars.toLocaleString(locale()) }) : '', parser: d.parser })}</Line>
      {scanned ? (
        <Line kind={d.ocr_mean_confidence! >= ACCEPT ? 'info' : 'warn'}>
          {t('step.scannedBefore')} <strong>{Math.round(d.ocr_mean_confidence! * 100)}%</strong>{t('step.scannedAfter')}
        </Line>
      ) : <Line kind="ok">{t('step.nativePdf')}</Line>}
    </>
  )
}

function ClassifyBody({ rec, status }: { rec: CorporateActionRecord; status: string }) {
  const c = rec.classification
  if (!c) return <Line kind="fail">{t('step.notClassified')}</Line>
  const confirmed = /Copilot confirmed/.test(c.justification)
  const humanSet = /set by human/.test(c.justification)
  const flagged = status === 'warning' || c.conflict || (c.confidence < ACCEPT && !confirmed)
  return (
    <>
      <div className="row"><span>{t('field.event_type')} <strong>{c.event_type}</strong>{c.event_subtype ? ` (${c.event_subtype.toLowerCase()})` : ''}</span><span className="grow" /><span className="small muted">{t('step.finalConfidence')}</span><ConfidenceBar value={c.confidence} /></div>
      <Line kind={(c.llm_label ?? c.laya_label) === c.event_type ? 'ok' : 'warn'}>
        {c.classifier?.startsWith('copilot:')
          ? <>Copilot <span className="mono">{c.classifier.slice(8)}</span> {t('step.says')} <strong>{c.llm_label ?? t('step.noAnswer')}</strong>{c.llm_probability != null ? t('step.selfReported', { pct: Math.round(c.llm_probability * 100) }) : ''}.</>
          : <>{t('step.layaSays')} <strong>{c.laya_label ?? t('step.unavailable')}</strong>{c.laya_probability != null ? ` (${Math.round(c.laya_probability * 100)}%)` : ''}.</>}
      </Line>
      <Line kind={!c.keyword_label || c.keyword_label === c.event_type ? 'ok' : 'warn'}>
        {t('step.keywordsPoint')} <strong>{c.keyword_label ?? t('step.noSpecificType')}</strong>.
      </Line>
      {c.conflict && <Line kind="warn">{t('step.titleSays')} <strong>{c.declared_type_in_title}</strong>{t('step.bodyReadsLike', { type: c.event_type })}</Line>}
      {flagged
        ? <Line kind="warn">{t('step.belowThreshold', { pct: ACCEPT * 100, conflict: c.conflict ? t('step.orConflict') : '' })}</Line>
        : <Line kind="ok">{t('step.confidentEnough', { pct: ACCEPT * 100 })}</Line>}
      {confirmed && <Line kind="ok">{t('step.copilotConfirmedBefore')} <strong>{c.event_type}</strong> {t('step.copilotConfirmedAfter')}</Line>}
      {humanSet && <Line kind="ok">{t('step.humanSet')}</Line>}
      {c.tax_treatment_note && <div className="small muted">{t('step.tax', { note: c.tax_treatment_note })}</div>}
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
        <span>{fieldLabel(name)}{f.required ? '' : <span className="muted"> {t('step.optional')}</span>}: <strong className="mono">{fieldDisplay(name, f)}</strong></span>
        <span className="grow" />
        {['EXTRACTED', 'INFERRED'].includes(f.status) && <ConfidenceBar value={f.confidence.final} />}
      </span>
      {f.status === 'INFERRED' && f.derivation && <div className="small muted">{t('step.inferred', { how: f.derivation })}</div>}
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
      <div className="small">{t('step.fieldsFound', { found: found.length, total: rows.length })}
        {rec.run?.models?.extractor ? <span className="muted"> {t('step.extractedBy')} <span className="mono">{rec.run.models.extractor}</span>.</span> : null}</div>
      <Group title={t('step.groupMissing')} count={missing.length}>{missing.map(([n, f]) => <FieldLine key={n} name={n} f={f} kind="fail" />)}</Group>
      <Group title={t('step.groupLowConfidence')} count={unsure.length}>{unsure.map(([n, f]) => <FieldLine key={n} name={n} f={f} kind="warn" />)}</Group>
      <Group title={t('step.groupAnnouncedLater')} count={pending.length}>{pending.map(([n, f]) => <FieldLine key={n} name={n} f={f} kind="wait" />)}</Group>
      <Group title={t('step.groupExtracted')} count={confident.length}>{confident.map(([n, f]) => <FieldLine key={n} name={n} f={f} kind="ok" />)}</Group>
      {absent.length > 0 && <div className="small muted">{t('step.notInNotice', { list: absent.map(([n]) => fieldLabel(n)).join(', ') })}</div>}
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
          {golden.status === 'MATCH' ? t('step.goldenMatch', { by: golden.matched_by ? t('step.matchedBy', { by: golden.matched_by }) : '' })
            : golden.status === 'PARTIAL' ? t('step.goldenPartial') : t('step.goldenNotFound')}
        </Line>
      )}
      <Group title={t('step.groupFailed')} count={g.failed.length}>
        {g.failed.map((r) => <Line key={r.rule_id} kind="fail"><strong>{t('step.expected', { text: r.description })}</strong> <span className="mono muted">{r.rule_id}</span><div className="small">{r.details}</div></Line>)}
      </Group>
      <Group title={t('step.groupWarnings')} count={g.warnings.length}>
        {g.warnings.map((r) => <Line key={r.rule_id} kind="warn"><strong>{t('step.expected', { text: r.description })}</strong> <span className="mono muted">{r.rule_id}</span><div className="small">{r.details}</div></Line>)}
      </Group>
      <Line kind="ok">{t(g.passed === 1 ? 'step.passedOne' : 'step.passedMany', { n: g.passed, skipped: g.skipped ? t('step.notApplicable', { n: g.skipped }) : '' })}</Line>
      {g.notes.length > 0 && (
        <Group title={t('step.groupMinorNotes')}>
          {g.notes.map((r) => <Line key={r.rule_id} kind="info">{t('step.expected', { text: r.description })} <span className="mono muted">{r.rule_id}</span><div className="small muted">{r.details}</div></Line>)}
        </Group>
      )}
    </>
  )
}

function InvestigateBody({ rec, status }: { rec: CorporateActionRecord; status: string }) {
  const inv = rec.investigation
  if (!inv.triggered || status === 'skipped') return <Line kind="ok">{t('step.investigationNotNeeded')}</Line>
  let cls: { verdict?: string; event_type?: string; note?: string } | null = null
  try { cls = inv.classification_verdict ? JSON.parse(inv.classification_verdict) : null } catch { cls = null }
  return (
    <>
      <Group title={t('step.groupWhyCopilot')}>
        {inv.trigger_reasons.map((tr) => <Line key={tr} kind="info">{describeTrigger(tr)}</Line>)}
      </Group>
      {inv.error && <Line kind="fail">{t('step.copilotError', { error: inv.error })}</Line>}
      {cls?.verdict && cls.verdict !== 'NOT_REVIEWED' && (
        <Line kind={cls.verdict === 'CONFIRMED' ? 'ok' : cls.verdict === 'CHANGED' ? 'warn' : 'fail'}>
          {cls.verdict === 'CONFIRMED' ? <>{t('step.eventTypeConfirmed')} <strong>{cls.event_type}</strong></> : cls.verdict === 'CHANGED' ? <>{t('step.eventTypeChanged')} <strong>{cls.event_type}</strong></> : t('step.eventTypeUnresolved')}
          {cls.note && <div className="small muted">{cls.note}</div>}
        </Line>
      )}
      {(inv.verdicts ?? []).length > 0 && (
        <Group title={t('step.groupFieldChecks')}>
          {inv.verdicts!.map((v) => (
            <Line key={v.field} kind={v.verdict === 'UNRESOLVED' ? 'fail' : v.verdict === 'CORRECTED' ? 'warn' : 'ok'}>
              {v.verdict === 'CONFIRMED' ? t('step.fieldConfirmed', { label: fieldLabel(v.field) }) : v.verdict === 'CORRECTED' ? <>{t('step.fieldCorrected', { label: fieldLabel(v.field) })} <strong className="mono">{v.value}</strong></> : t('step.fieldUnresolved', { label: fieldLabel(v.field) })}
              {v.evidence_verified === false && v.verdict !== 'UNRESOLVED' ? <span className="muted"> {t('step.quoteNotVerified')}</span> : null}
              {v.note && <div className="small muted">{v.note}</div>}
            </Line>
          ))}
        </Group>
      )}
      {inv.summary && <div className="small muted">{inv.summary}</div>}
      <div className="small muted">{t(inv.tool_calls.length === 1 ? 'step.toolCallsOne' : 'step.toolCallsMany', { n: inv.tool_calls.length })}{inv.model ? ` · ${inv.model}` : ''}</div>
    </>
  )
}

function RouteBody({ rec, onReview }: { rec: CorporateActionRecord; onReview?: () => void }) {
  const r = rec.routing
  return (
    <>
      <div className="row"><DecisionBadge decision={r.decision} priority={r.priority} /><span className="grow" /><span className="small muted">{t('step.documentConfidence')}</span><ConfidenceBar value={r.document_confidence} /></div>
      <div className="small">{r.justification}</div>
      {r.reasons.length > 0 && (
        <Group title={t('step.groupNeedsPerson')}>
          {r.reasons.map((x, i) => { const p = describeReason(x, rec); return <Line key={i} kind={x.priority === 'HIGH' ? 'fail' : 'warn'}><strong>{p.title}</strong><div className="small">{p.text}</div></Line> })}
        </Group>
      )}
      {r.notes.length > 0 && <Group title={t('step.groupNotes')}>{r.notes.map((n, i) => <Line key={i} kind="info">{n}</Line>)}</Group>}
      {rec.human_review && <Line kind="ok">{t('step.reviewed', { state: enumLabel('reviewState', rec.human_review.state), by: rec.human_review.by, justification: rec.human_review.justification })}</Line>}
      {r.decision === 'HUMAN_REVIEW' && !rec.human_review && onReview && (
        <div><button className="btn small primary" onClick={onReview}><i className="codicon codicon-person" /> {t('step.resolveReview')}</button></div>
      )}
    </>
  )
}
