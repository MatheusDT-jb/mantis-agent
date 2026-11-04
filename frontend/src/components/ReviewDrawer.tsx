import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import { useUi } from '../store'
import type { ReviewTask } from '../types'
import { ConfidenceBar } from './common'

export default function ReviewDrawer() {
  const { reviewOpen, setReviewOpen, currentRunId, setRecordView } = useUi()
  const tasks = useQuery({ queryKey: ['reviews', currentRunId], queryFn: () => api.reviews(currentRunId!), enabled: reviewOpen && !!currentRunId })
  const [selected, setSelected] = useState<string | null>(null)
  const [showResolved, setShowResolved] = useState(false)
  if (!reviewOpen) return null
  const list = (tasks.data ?? []).filter((t) => showResolved || t.status === 'open')
  const task = list.find((t) => t.id === selected) ?? list[0]

  return (
    <aside className="drawer" aria-label="Review queue">
      <div className="panel-header">
        <span className="title"><i className="codicon codicon-person" /> Human review queue</span>
        <label className="row small" style={{ textTransform: 'none', fontWeight: 400 }}>
          <input type="checkbox" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} /> show resolved
        </label>
        <button className="icon-btn" onClick={() => setReviewOpen(false)}><i className="codicon codicon-close" /></button>
      </div>
      <div className="row" style={{ padding: 8, gap: 6, flexWrap: 'wrap', borderBottom: '1px solid var(--border)' }}>
        {list.map((t) => (
          <button key={t.id} className={`btn small ${task?.id === t.id ? 'primary' : ''}`} onClick={() => setSelected(t.id)}>
            <span className={`badge ${t.priority}`}>{t.priority}</span> {t.documentName.slice(0, 28)}
            {t.status === 'resolved' && <i className="codicon codicon-check" />}
          </button>
        ))}
        {list.length === 0 && <div className="empty grow"><i className="codicon codicon-pass" />No open review items.</div>}
      </div>
      <div className="panel-body">
        {task && currentRunId && <TaskView key={task.id} task={task} runId={currentRunId} onOpenRecord={() => setRecordView({ runId: currentRunId, recordId: task.recordId })} />}
      </div>
    </aside>
  )
}

function TaskView({ task, runId, onOpenRecord }: { task: ReviewTask; runId: string; onOpenRecord: () => void }) {
  const qc = useQueryClient()
  const record = useQuery({ queryKey: ['record', runId, task.recordId], queryFn: () => api.record(runId, task.recordId) })
  const [justification, setJustification] = useState('')
  const [values, setValues] = useState<Record<string, string>>({})
  const resolve = useMutation({
    mutationFn: (action: 'approve' | 'reject' | 'correct') =>
      api.resolveReview(task.id, action, justification,
        action === 'correct' ? Object.entries(values).filter(([, v]) => v.trim() !== '').map(([field, value]) => ({ field, value })) : undefined),
    onSuccess: () => {
      setValues({})
      setJustification('')
      qc.invalidateQueries({ queryKey: ['reviews', runId] })
      qc.invalidateQueries({ queryKey: ['run', runId] })
      qc.invalidateQueries({ queryKey: ['record', runId, task.recordId] })
    },
  })

  const rec = record.data
  const flaggedFields = rec
    ? Object.entries(rec.fields).filter(([name, f]) => f.needs_review || task.reasons.some((r) => r.field === name))
    : []

  return (
    <div className="col" style={{ padding: 12 }}>
      <div className="row">
        <strong className="grow">{task.documentName}</strong>
        <button className="btn small" onClick={onOpenRecord}><i className="codicon codicon-go-to-file" /> Full record</button>
        <a className="btn small" href={`/api/runs/${runId}/records/${encodeURIComponent(task.recordId)}`} target="_blank" rel="noreferrer">
          <i className="codicon codicon-json" /> JSON
        </a>
      </div>
      {rec?.classification && (
        <div className="small muted">
          {rec.classification.event_type}{rec.classification.event_subtype ? ` (${rec.classification.event_subtype})` : ''} · classification confidence {rec.classification.confidence.toFixed(2)}
          {rec.classification.conflict ? ` · title declares ${rec.classification.declared_type_in_title}` : ''}
          <div>
            Voters: Laya {rec.classification.laya_label ?? 'unavailable'}
            {rec.classification.laya_probability != null ? ` (${rec.classification.laya_probability.toFixed(2)})` : ''}
            {' · '}keywords {rec.classification.keyword_label ?? '—'}
            {rec.classification.llm_label != null && (
              <>
                {' · '}Llama {rec.classification.llm_label}
                {rec.classification.llm_probability != null ? ` (${rec.classification.llm_probability.toFixed(2)})` : ''}
              </>
            )}
          </div>
        </div>
      )}
      <div className="card">
        <strong className="small">Why it is here</strong>
        {task.reasons.map((r, i) => (
          <div key={i} className="small row" style={{ alignItems: 'flex-start' }}>
            <span className={`badge ${r.priority}`}>{r.priority}</span>
            <span><span className="mono">{r.code}{r.field ? ` · ${r.field}` : ''}</span> — {r.message}</span>
          </div>
        ))}
      </div>

      {flaggedFields.map(([name, f]) => (
        <div key={name} className="card">
          <div className="row">
            <strong className="mono grow">{name}</strong>
            <span className="badge neutral">{f.status}</span>
            <ConfidenceBar value={f.confidence.final} />
          </div>
          <div className="small">Value: <span className="mono">{f.value == null ? '∅' : JSON.stringify(f.value)}</span>{f.raw_text ? <span className="muted"> (as written: “{f.raw_text}”)</span> : null}</div>
          {f.review_reason && <div className="small" style={{ color: 'var(--warning)' }}>{f.review_reason}</div>}
          {f.evidence.slice(0, 2).map((e, i) => (
            <div key={i} className="quote">p.{e.page} · {e.match}{e.ocr_confidence != null ? ` · OCR ${e.ocr_confidence.toFixed(2)}` : ''}{'\n'}{e.quote}</div>
          ))}
          {f.annotations.map((a, i) => <div key={i} className="small muted"><i className="codicon codicon-comment" /> {a.author}: {a.text}</div>)}
          {task.status === 'open' && (
            <input type="text" placeholder={`Correct ${name} (as written in the notice, e.g. 21/08/2026 or R$ 0,10)`} value={values[name] ?? ''}
              onChange={(e) => setValues({ ...values, [name]: e.target.value })} />
          )}
        </div>
      ))}

      {task.corrections.length > 0 && (
        <div className="card">
          <strong className="small">Correction history</strong>
          {task.corrections.map((c, i) => (
            <div key={i} className="small"><span className="mono">{c.field}</span>: {c.oldValue ?? '∅'} → {c.newValue ?? '∅'} · {c.by} · {c.justification}</div>
          ))}
        </div>
      )}

      {task.status === 'open' ? (
        <div className="card">
          <textarea rows={3} placeholder="Justification (required, kept in the audit trail)" value={justification} onChange={(e) => setJustification(e.target.value)} />
          <div className="row">
            <button className="btn success" disabled={!justification || resolve.isPending} onClick={() => resolve.mutate('approve')}><i className="codicon codicon-check" /> Approve as is</button>
            <button className="btn primary" disabled={!justification || !Object.values(values).some((v) => v.trim()) || resolve.isPending} onClick={() => resolve.mutate('correct')}>
              <i className="codicon codicon-edit" /> Apply corrections & revalidate
            </button>
            <button className="btn danger" disabled={!justification || resolve.isPending} onClick={() => resolve.mutate('reject')}><i className="codicon codicon-close" /> Reject</button>
          </div>
          {resolve.error && <div className="error-text">{(resolve.error as Error).message}</div>}
          {resolve.data && resolve.data.status === 'open' && (
            <div className="small" style={{ color: 'var(--warning)' }}>Revalidated: still needs review ({resolve.data.decision}). See the updated reasons above.</div>
          )}
        </div>
      ) : (
        <div className="card small"><strong>Resolved: {task.resolution}</strong> by {task.resolvedBy} — {task.justification}</div>
      )}
    </div>
  )
}
