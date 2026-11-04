import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import { useUi } from '../store'
import { formatDuration, parseUtc } from '../hooks'
import type { RunDetail, RunStep } from '../types'
import { ConfidenceBar, DecisionBadge, StatusIcon } from './common'
import StepDetails from './StepDetails'

const STAGE_LABEL: Record<string, string> = {
  parse: 'Parse / OCR', classify: 'Classify', extract: 'Extract', validate: 'Validate', investigate: 'Investigate', route: 'Route',
}
const SEVERITY: Record<string, number> = { failed: 6, needs_human: 5, running: 4, warning: 3, queued: 2, success: 1, skipped: 0 }

function aggregate(steps: RunStep[]): { status: string; done: number } {
  const done = steps.filter((s) => !['queued', 'running'].includes(s.status)).length
  if (steps.some((s) => s.status === 'running')) return { status: 'running', done }
  if (steps.length && steps.every((s) => s.status === 'skipped')) return { status: 'skipped', done }
  if (steps.every((s) => s.status === 'queued')) return { status: 'queued', done }
  const worst = steps.reduce((a, s) => (SEVERITY[s.status] > SEVERITY[a] ? s.status : a), 'skipped')
  return { status: steps.some((s) => s.status === 'queued') && worst === 'success' ? 'running' : worst, done }
}

export default function Dashboard({ run }: { run?: RunDetail }) {
  const { setCurrentRunId, setReviewOpen, openReview, setRecordView, setCompletionRunId } = useUi()
  const qc = useQueryClient()
  const runs = useQuery({ queryKey: ['runs'], queryFn: api.runs })
  const [selected, setSelected] = useState<{ doc: string; stage: string } | null>(null)
  const cancel = useMutation({ mutationFn: () => api.cancelRun(run!.id), onSuccess: () => qc.invalidateQueries({ queryKey: ['run', run?.id] }) })
  const [elapsed, setElapsed] = useState(0)

  useEffect(() => {
    if (!run?.startedAt) return
    const tick = () => setElapsed((parseUtc(run.finishedAt)?.getTime() ?? Date.now()) - parseUtc(run.startedAt)!.getTime())
    tick()
    if (run.finishedAt) return
    const t = setInterval(tick, 1000)
    return () => clearInterval(t)
  }, [run?.startedAt, run?.finishedAt])

  const byStage = useMemo(() => {
    const m: Record<string, RunStep[]> = {}
    for (const s of run?.steps ?? []) (m[s.stage] ??= []).push(s)
    return m
  }, [run?.steps])

  const docs = useMemo(() => Array.from(new Set((run?.steps ?? []).map((s) => s.documentName))).sort(), [run?.steps])
  const stepOf = (doc: string, stage: string) => run?.steps.find((s) => s.documentName === doc && s.stage === stage)
  const recordOf = (doc: string) => run?.records.find((r) => r.documentName === doc)
  const openReviews = run?.records.filter((r) => r.reviewState === 'pending').length ?? 0

  return (
    <div>
      <div className="run-header">
        <div className="row">
          <select className="grow" value={run?.id ?? ''} onChange={(e) => setCurrentRunId(e.target.value || undefined)}>
            <option value="">— select a run —</option>
            {(runs.data ?? []).map((r) => (
              <option key={r.id} value={r.id}>
                Run {r.shortId} · {r.status} · {r.documents} docs · {parseUtc(r.createdAt)?.toLocaleString()}
              </option>
            ))}
          </select>
          <button className="icon-btn" title="Refresh" onClick={() => { qc.invalidateQueries({ queryKey: ['runs'] }); qc.invalidateQueries({ queryKey: ['run', run?.id] }) }}>
            <i className="codicon codicon-refresh" />
          </button>
        </div>
        {!run ? (
          <div className="empty"><i className="codicon codicon-github-action" />Select documents and press <strong>Run agent</strong> to start a workflow.</div>
        ) : (
          <>
            <h2>
              <StatusIcon status={run.status === 'completed' ? 'success' : run.status === 'failed' || run.status === 'cancelled' ? 'failed' : 'running'} />
              Run {run.shortId}
              <span className={`badge ${run.status === 'completed' ? 'success' : run.status === 'failed' ? 'failed' : 'running'}`}>{run.status}</span>
            </h2>
            <div className="small muted row" style={{ flexWrap: 'wrap', gap: 12 }}>
              <span><i className="codicon codicon-person" /> {run.startedBy}</span>
              <span><i className="codicon codicon-watch" /> {formatDuration(elapsed)}</span>
              <span><i className="codicon codicon-database" /> {run.golden.name} v{run.golden.version}</span>
              <span><i className="codicon codicon-copilot" /> Copilot {run.useCopilot ? 'on' : 'off'}</span>
              <span><i className="codicon codicon-law" /> policy {run.policyProfile}</span>
              <span title={run.models ? Object.entries(run.models).map(([k, v]) => `${k}: ${v}`).join('\n') : 'default models'}>
                <i className="codicon codicon-type-hierarchy" /> {run.pipelineMode === 'copilot' ? 'Copilot only' : 'Hybrid'}
                {run.models && Object.keys(run.models).length > 0 ? ` · ${Object.values(run.models).join(', ')}` : ''}
              </span>
            </div>
            {run.message && <div className="error-text">{run.message}</div>}
            <div className="row">
              {['running', 'queued'].includes(run.status) && (
                <button className="btn small danger" onClick={() => cancel.mutate()}><i className="codicon codicon-debug-stop" /> Cancel</button>
              )}
              {run.artifacts.length > 0 && (
                <a className="btn small" href={`/api/runs/${run.id}/artifacts.zip`}><i className="codicon codicon-cloud-download" /> Download all</a>
              )}
              {run.status === 'completed' && (
                <button className="btn small" onClick={() => setCompletionRunId(run.id)}><i className="codicon codicon-checklist" /> Summary</button>
              )}
              {openReviews > 0 && (
                <button className="btn small primary" onClick={() => setReviewOpen(true)}><i className="codicon codicon-person" /> Review queue ({openReviews})</button>
              )}
            </div>
          </>
        )}
      </div>

      {run && (
        <>
          <div className="stage-graph">
            {run.stages.map((stage, i) => {
              const agg = aggregate(byStage[stage] ?? [])
              const total = (byStage[stage] ?? []).length
              const dur = (byStage[stage] ?? []).reduce((a, s) => a + (s.durationMs ?? 0), 0)
              return (
                <div key={stage} className="row" style={{ gap: 0 }}>
                  {i > 0 && <div className="stage-link" />}
                  <div className="stage">
                    <div className="name"><StatusIcon status={agg.status} /> {STAGE_LABEL[stage] ?? stage}</div>
                    <div className="meta">{agg.done}/{total} · {formatDuration(dur) || '—'}</div>
                  </div>
                </div>
              )
            })}
          </div>

          <div className="section-title"><i className="codicon codicon-layers" /> Jobs (document × stage)</div>
          <div style={{ padding: '0 12px', overflowX: 'auto' }}>
            <table className="matrix">
              <thead>
                <tr>
                  <th className="doc">Document</th>
                  {run.stages.map((s) => <th key={s}>{STAGE_LABEL[s] ?? s}</th>)}
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {docs.map((doc) => {
                  const rec = recordOf(doc)
                  return (
                    <tr key={doc}>
                      <td className="doc" title={doc}>{doc}</td>
                      {run.stages.map((stage) => {
                        const st = stepOf(doc, stage)
                        const isSel = selected?.doc === doc && selected?.stage === stage
                        return (
                          <td key={stage}>
                            <span className={`cell ${st?.status ?? 'queued'} ${isSel ? 'selected' : ''}`}
                              title={`${STAGE_LABEL[stage]}: ${st?.status ?? 'queued'}${st?.message ? `\n${st.message}` : ''}${st?.durationMs ? `\n${formatDuration(st.durationMs)}` : ''}`}
                              onClick={() => setSelected(isSel ? null : { doc, stage })}>
                              <StatusIcon status={st?.status ?? 'queued'} />
                            </span>
                          </td>
                        )
                      })}
                      <td>
                        {rec ? (
                          rec.decision === 'HUMAN_REVIEW' && rec.reviewState === 'pending' ? (
                            <button className="btn small" onClick={() => openReview(rec.recordId)} title="Resolve this review">
                              <DecisionBadge decision={rec.decision} priority={rec.priority} />
                            </button>
                          ) : (
                            <button className="btn small" onClick={() => setRecordView({ runId: run.id, recordId: rec.recordId })} title="Open record">
                              <DecisionBadge decision={rec.decision} priority={rec.priority} />
                            </button>
                          )
                        ) : <span className="muted small">—</span>}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {selected && (
            <StepDetails runId={run.id} doc={selected.doc} stage={selected.stage} step={stepOf(selected.doc, selected.stage)}
              recordId={recordOf(selected.doc)?.recordId} onClose={() => setSelected(null)}
              onReview={recordOf(selected.doc)?.reviewState === 'pending' ? () => openReview(recordOf(selected.doc)!.recordId) : undefined} />
          )}

          {run.records.length > 0 && (
            <>
              <div className="section-title"><i className="codicon codicon-json" /> Records</div>
              <table className="grid">
                <thead><tr><th>Document</th><th>Type</th><th>Confidence</th><th>Decision</th><th>Review</th><th /></tr></thead>
                <tbody>
                  {run.records.map((r) => (
                    <tr key={r.id}>
                      <td>{r.documentName}</td>
                      <td>{r.eventType ?? '—'}</td>
                      <td><ConfidenceBar value={r.documentConfidence} /></td>
                      <td><DecisionBadge decision={r.decision} priority={r.priority} /></td>
                      <td>{r.reviewState !== 'none' && (
                        r.reviewState === 'pending'
                          ? <button className="link" onClick={() => openReview(r.recordId)}><span className="badge pending">pending · resolve</span></button>
                          : <button className="link" onClick={() => openReview(r.recordId)}><span className={`badge ${r.reviewState}`}>{r.reviewState.replace(/_/g, ' ')}</span></button>
                      )}</td>
                      <td>
                        <button className="icon-btn" title="Open record" onClick={() => setRecordView({ runId: run.id, recordId: r.recordId })}><i className="codicon codicon-go-to-file" /></button>
                        <a className="icon-btn" title="Download JSON" href={`/api/runs/${run.id}/records/${encodeURIComponent(r.recordId)}`} download={`${r.recordId}.json`}><i className="codicon codicon-desktop-download" /></a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </>
      )}
    </div>
  )
}
