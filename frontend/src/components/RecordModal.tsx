import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api'
import { useUi } from '../store'
import { ConfidenceBar, DecisionBadge, Modal } from './common'
import { t } from '../i18n'
import { enumLabel } from '../reviewText'

export default function RecordModal() {
  const { recordView, setRecordView } = useUi()
  const rec = useQuery({
    queryKey: ['record', recordView?.runId, recordView?.recordId],
    queryFn: () => api.record(recordView!.runId, recordView!.recordId),
    enabled: !!recordView,
  })
  const [raw, setRaw] = useState(false)
  if (!recordView) return null
  const r = rec.data
  const issues = r?.validation ? [...r.validation.golden_record.checks, ...r.validation.rules].filter((x) => x.result === 'FAIL' || x.result === 'WARN') : []

  return (
    <Modal wide icon="json" title={r ? r.document.file_name : t('common.loading')} onClose={() => setRecordView(undefined)}
      footer={
        <>
          <button className="btn" onClick={() => setRaw(!raw)}><i className="codicon codicon-code" /> {raw ? t('record.fieldsView') : t('record.rawJson')}</button>
          <a className="btn primary" href={`/api/executions/${recordView.runId}/records/${encodeURIComponent(recordView.recordId)}`} download={`${recordView.recordId}.json`}>
            <i className="codicon codicon-desktop-download" /> {t('dash.downloadJson')}
          </a>
        </>
      }>
      {r && (raw ? (
        <pre className="logbox" style={{ maxHeight: '65vh', margin: 0 }}>{JSON.stringify(r, null, 2)}</pre>
      ) : (
        <>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <DecisionBadge decision={r.routing.decision} priority={r.routing.priority} />
            <span className="badge neutral">{r.classification?.event_type}{r.classification?.event_subtype ? ` · ${r.classification.event_subtype}` : ''}</span>
            <span className="badge neutral">{r.document.source_kind} · {r.document.parser}</span>
            <span className="badge neutral">{t('record.golden', { status: r.validation?.golden_record.status })}</span>
            {r.human_review && <span className={`badge ${r.human_review.state}`}>{t('record.reviewedBy', { state: enumLabel('reviewState', r.human_review.state), by: r.human_review.by })}</span>}
            <span className="grow" />
            <span className="small muted">{t('step.documentConfidence')}</span> <ConfidenceBar value={r.routing.document_confidence} />
          </div>
          <div className="card small">
            <strong>{t('record.routingJustification')}</strong>
            <div>{r.routing.justification}</div>
            {r.classification && <div className="muted">{t('record.classification', { text: r.classification.justification })}</div>}
            {r.classification?.tax_treatment_note && <div className="muted">{t('step.tax', { note: r.classification.tax_treatment_note })}</div>}
          </div>
          <table className="grid">
            <thead><tr><th>{t('record.colField')}</th><th>{t('record.colValue')}</th><th>{t('record.colStatus')}</th><th>{t('record.colConfidence')}</th><th>{t('record.colScores')}</th><th>{t('record.colEvidence')}</th></tr></thead>
            <tbody>
              {Object.entries(r.fields).filter(([, f]) => f.status !== 'NOT_APPLICABLE').map(([name, f]) => (
                <tr key={name} style={f.needs_review ? { background: 'var(--human-soft)' } : undefined}>
                  <td className="mono">{name}{f.required ? ' *' : ''}</td>
                  <td className="mono">{f.value == null ? '∅' : typeof f.value === 'object' ? JSON.stringify(f.value) : String(f.value)}</td>
                  <td><span className="badge neutral">{f.status}</span></td>
                  <td>{['EXTRACTED', 'INFERRED'].includes(f.status) ? <ConfidenceBar value={f.confidence.final} /> : '—'}</td>
                  <td className="mono small">
                    {fmt(f.confidence.llm)} · {fmt(f.confidence.evidence)} · {fmt(f.confidence.ocr)} · {fmt(f.confidence.rules)}
                    {f.confidence.investigation != null ? ` · inv ${fmt(f.confidence.investigation)}` : ''}
                  </td>
                  <td className="small" style={{ maxWidth: 320 }}>
                    {f.evidence[0] ? <span title={f.evidence.map((e) => e.quote).join('\n---\n')}>p.{f.evidence[0].page}: “{f.evidence[0].quote.slice(0, 90)}”</span> : f.derivation ?? '—'}
                    {f.review_reason && <div style={{ color: 'var(--warning)' }}>{f.review_reason}</div>}
                    {f.annotations.map((a, i) => <div key={i} className="muted">{a.author}: {a.text}</div>)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {issues.length > 0 && (
            <div className="card small">
              <strong>{t('record.ruleIssues')}</strong>
              {issues.map((x, i) => (
                <div key={i}><span className={`badge ${x.result === 'FAIL' ? 'failed' : 'MEDIUM'}`}>{x.result}</span> <span className="mono">{x.rule_id}</span> ({x.severity}) {x.description}: {x.details}</div>
              ))}
            </div>
          )}
          {r.investigation.triggered && (
            <div className="card small">
              <strong><i className="codicon codicon-copilot" /> {t('record.investigation')}</strong>
              <div className="muted">{t('record.triggers', { list: r.investigation.trigger_reasons.join('; ') })}</div>
              {r.investigation.error && <div className="error-text">{r.investigation.error}</div>}
              {r.investigation.summary && <div>{r.investigation.summary}</div>}
              {r.investigation.tool_calls.length > 0 && <div>{r.investigation.tool_calls.map((t, i) => <span key={i} className="tool-chip">{t.tool}</span>)}</div>}
            </div>
          )}
        </>
      ))}
    </Modal>
  )
}

const fmt = (v?: number | null) => (v == null ? '—' : v.toFixed(2))
