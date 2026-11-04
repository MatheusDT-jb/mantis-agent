import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api'
import { useUi } from '../store'
import { ConfidenceBar, DecisionBadge, Modal } from './common'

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
    <Modal wide icon="json" title={r ? r.document.file_name : 'Loading…'} onClose={() => setRecordView(undefined)}
      footer={
        <>
          <button className="btn" onClick={() => setRaw(!raw)}><i className="codicon codicon-code" /> {raw ? 'Fields view' : 'Raw JSON'}</button>
          <a className="btn primary" href={`/api/runs/${recordView.runId}/records/${encodeURIComponent(recordView.recordId)}`} download={`${recordView.recordId}.json`}>
            <i className="codicon codicon-desktop-download" /> Download JSON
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
            <span className="badge neutral">golden {r.validation?.golden_record.status}</span>
            {r.human_review && <span className={`badge ${r.human_review.state}`}>{r.human_review.state.replace(/_/g, ' ')} by {r.human_review.by}</span>}
            <span className="grow" />
            <span className="small muted">document confidence</span> <ConfidenceBar value={r.routing.document_confidence} />
          </div>
          <div className="card small">
            <strong>Routing justification</strong>
            <div>{r.routing.justification}</div>
            {r.classification && <div className="muted">Classification: {r.classification.justification}</div>}
            {r.classification?.tax_treatment_note && <div className="muted">Tax: {r.classification.tax_treatment_note}</div>}
          </div>
          <table className="grid">
            <thead><tr><th>Field</th><th>Value</th><th>Status</th><th>Confidence</th><th>LLM · evid · OCR · rules</th><th>Evidence</th></tr></thead>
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
              <strong>Rule issues</strong>
              {issues.map((x, i) => (
                <div key={i}><span className={`badge ${x.result === 'FAIL' ? 'failed' : 'MEDIUM'}`}>{x.result}</span> <span className="mono">{x.rule_id}</span> ({x.severity}) {x.description}: {x.details}</div>
              ))}
            </div>
          )}
          {r.investigation.triggered && (
            <div className="card small">
              <strong><i className="codicon codicon-copilot" /> Investigation</strong>
              <div className="muted">Triggers: {r.investigation.trigger_reasons.join('; ')}</div>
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
