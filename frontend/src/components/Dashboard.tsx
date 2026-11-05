import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import { useUi } from '../store'
import { formatDuration, parseUtc } from '../hooks'
import type { RunContainer, RunDetail, RunStep } from '../types'
import { ConfidenceBar, DecisionBadge, StatusIcon } from './common'
import StepDetails from './StepDetails'
import { sourceBadge } from './runs'
import { addStrings, locale, t } from '../i18n'
import { enumLabel, stageLabel } from '../reviewText'

addStrings('en', {
  'dash.executions': 'Executions',
  'dash.latestExecution': 'Latest execution',
  'dash.noExecutions': 'Not executed yet',
  'dash.executionOption': '#{n} · {status} · {docs} doc(s) · {date}',
  'dash.executionTitle': 'Execution #{n} · {run}',
  'dash.mcpLocal': 'MCP · local',
  'dash.localModels': "Client's own model (verified)",
})
addStrings('pt', {
  'dash.executions': 'Execuções',
  'dash.latestExecution': 'Última execução',
  'dash.noExecutions': 'Ainda não executado',
  'dash.executionOption': 'nº {n} · {status} · {docs} doc(s) · {date}',
  'dash.executionTitle': 'Execução nº {n} · {run}',
  'dash.mcpLocal': 'MCP · local',
  'dash.localModels': 'Modelo do próprio cliente (verificado)',
})

const SEVERITY: Record<string, number> = { failed: 6, needs_human: 5, awaiting_client: 4.5, running: 4, warning: 3, queued: 2, success: 1, skipped: 0 }

function aggregate(steps: RunStep[]): { status: string; done: number } {
  const done = steps.filter((s) => !['queued', 'running'].includes(s.status)).length
  if (steps.some((s) => s.status === 'running')) return { status: 'running', done }
  if (steps.length && steps.every((s) => s.status === 'skipped')) return { status: 'skipped', done }
  if (steps.every((s) => s.status === 'queued')) return { status: 'queued', done }
  const worst = steps.reduce((a, s) => (SEVERITY[s.status] > SEVERITY[a] ? s.status : a), 'skipped')
  return { status: steps.some((s) => s.status === 'queued') && worst === 'success' ? 'running' : worst, done }
}

export default function Dashboard({ run, container }: { run?: RunDetail; container?: RunContainer }) {
  const { executionId, setExecutionId, setReviewOpen, openReview, setRecordView, setCompletionRunId } = useUi()
  const qc = useQueryClient()
  const [selected, setSelected] = useState<{ doc: string; stage: string } | null>(null)
  const cancel = useMutation({
    mutationFn: () => api.cancelRun(run!.id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['run', run?.id] })
      qc.invalidateQueries({ queryKey: ['runContainer', container?.id] })
    },
  })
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
          <label className="small muted" htmlFor="execution-picker">{t('dash.executions')}</label>
          <select id="execution-picker" className="grow" data-action="pick-execution" value={executionId ?? ''} disabled={!container?.executions.length}
            onChange={(e) => setExecutionId(e.target.value || undefined)}>
            <option value="">{container?.executions.length ? t('dash.latestExecution') : t('dash.noExecutions')}</option>
            {(container?.executions ?? []).map((x) => (
              <option key={x.id} value={x.id}>
                {sourceBadge(x.source)}{t('dash.executionOption', { n: x.number, status: enumLabel('runStatus', x.status), docs: x.documents, date: parseUtc(x.createdAt)?.toLocaleString(locale()) })}
              </option>
            ))}
          </select>
          <button className="icon-btn" title={t('docs.refresh')} onClick={() => { qc.invalidateQueries({ queryKey: ['runContainer', container?.id] }); qc.invalidateQueries({ queryKey: ['run', run?.id] }) }}>
            <i className="codicon codicon-refresh" />
          </button>
        </div>
        {!run ? (
          <div className="empty"><i className="codicon codicon-github-action" />{t('dash.emptyBefore')} <strong>{t('dash.emptyRunAgent')}</strong> {t('dash.emptyAfter')}</div>
        ) : (
          <>
            <h2>
              <StatusIcon status={run.status === 'completed' ? 'success' : run.status === 'failed' || run.status === 'cancelled' ? 'failed' : run.status === 'awaiting_client' ? 'awaiting_client' : 'running'} />
              {t('dash.executionTitle', { n: run.number ?? 1, run: run.runName ?? container?.name ?? run.shortId })}
              <span className={`badge ${run.status === 'completed' ? 'success' : run.status === 'failed' ? 'failed' : run.status === 'awaiting_client' ? 'awaiting_client' : 'running'}`}>{enumLabel('runStatus', run.status)}</span>
              {(run.source === 'mcp' || run.source === 'mcp-local') && (
                <span className="badge mcp" title={t('dash.mcpTitle', { client: [run.client?.label, run.client?.model].filter(Boolean).join(' · ') || '—' })}>
                  <i className="codicon codicon-plug" /> {run.source === 'mcp-local' ? t('dash.mcpLocal') : 'MCP'}
                </span>
              )}
              {run.source === 'cli' && <span className="badge neutral"><i className="codicon codicon-terminal" /> CLI</span>}
            </h2>
            <div className="small muted row" style={{ flexWrap: 'wrap', gap: 12 }}>
              <span><i className="codicon codicon-person" /> {run.startedBy}</span>
              <span><i className="codicon codicon-watch" /> {formatDuration(elapsed)}</span>
              {run.golden && <span><i className="codicon codicon-database" /> {run.golden.name} v{run.golden.version}</span>}
              <span><i className="codicon codicon-copilot" /> {run.investigator === 'client' ? t('dash.investigatorClient') : run.useCopilot ? t('dash.copilotOn') : t('dash.copilotOff')}</span>
              <span><i className="codicon codicon-law" /> {t('dash.policy', { profile: run.policyProfile })}</span>
              <span title={run.models ? Object.entries(run.models).map(([k, v]) => `${k}: ${v}`).join('\n') : t('dash.defaultModels')}>
                <i className="codicon codicon-type-hierarchy" /> {run.pipelineMode === 'copilot' ? t('status.copilotOnly') : run.pipelineMode === 'client' ? t('dash.clientModels') : run.pipelineMode === 'local' ? t('dash.localModels') : t('dash.hybrid')}
                {run.models && Object.keys(run.models).length > 0 ? ` · ${Object.values(run.models).join(', ')}` : ''}
              </span>
            </div>
            {run.message && <div className="error-text">{run.message}</div>}
            {(run.pendingTasks?.length ?? 0) > 0 && (
              <div className="small awaiting-note" data-testid="pending-tasks">
                <i className="codicon codicon-debug-pause" /> {t('dash.pendingTasks', { n: run.pendingTasks!.length })}
                {' '}{run.pendingTasks!.map((p) => `${p.document} (${t(`dash.taskKind.${p.kind}`)})`).join(', ')}
                {' · '}{t('dash.tasksExpire', { when: parseUtc(run.pendingTasks![0].expires_at)?.toLocaleString(locale()) ?? '' })}
              </div>
            )}
            <div className="row">
              {['running', 'queued', 'awaiting_client'].includes(run.status) && (
                <button className="btn small danger" onClick={() => cancel.mutate()}><i className="codicon codicon-debug-stop" /> {t('common.cancel')}</button>
              )}
              {run.artifacts.length > 0 && (
                <a className="btn small" href={`/api/executions/${run.id}/artifacts.zip`}><i className="codicon codicon-cloud-download" /> {t('dash.downloadAll')}</a>
              )}
              {run.status === 'completed' && (
                <button className="btn small" onClick={() => setCompletionRunId(run.id)}><i className="codicon codicon-checklist" /> {t('dash.summary')}</button>
              )}
              {openReviews > 0 && (
                <button className="btn small primary" data-tour="review-queue" onClick={() => setReviewOpen(true)}><i className="codicon codicon-person" /> {t('dash.reviewQueue', { n: openReviews })}</button>
              )}
            </div>
          </>
        )}
      </div>

      {run && (
        <>
          <div className="stage-graph" data-tour="stages">
            {run.stages.map((stage, i) => {
              const agg = aggregate(byStage[stage] ?? [])
              const total = (byStage[stage] ?? []).length
              const dur = (byStage[stage] ?? []).reduce((a, s) => a + (s.durationMs ?? 0), 0)
              return (
                <div key={stage} className="row" style={{ gap: 0 }}>
                  {i > 0 && <div className="stage-link" />}
                  <div className="stage">
                    <div className="name"><StatusIcon status={agg.status} /> {stageLabel(stage)}</div>
                    <div className="meta">{agg.done}/{total} · {formatDuration(dur) || '—'}</div>
                  </div>
                </div>
              )
            })}
          </div>

          <div className="section-title"><i className="codicon codicon-layers" /> {t('dash.jobs')}</div>
          <div style={{ padding: '0 12px', overflowX: 'auto' }} data-tour="jobs">
            <table className="matrix">
              <thead>
                <tr>
                  <th className="doc">{t('dash.colDocument')}</th>
                  {run.stages.map((s) => <th key={s}>{stageLabel(s)}</th>)}
                  <th>{t('dash.colResult')}</th>
                </tr>
              </thead>
              <tbody>
                {docs.map((doc) => {
                  const rec = recordOf(doc)
                  const rowSelected = selected?.doc === doc
                  return (
                    <tr key={doc} data-doc={doc} className={`job-row ${rowSelected ? 'selected' : ''}`} title={t('dash.rowTitle')}
                      onClick={() => setSelected(rowSelected && selected?.stage === 'route' ? null : { doc, stage: 'route' })}>
                      <td className="doc" title={doc}>{doc}</td>
                      {run.stages.map((stage) => {
                        const st = stepOf(doc, stage)
                        let status = st?.status ?? 'queued'
                        // route waited on a person: once the review is resolved, show its outcome instead
                        if (stage === 'route' && status === 'needs_human' && rec?.reviewState === 'approved_by_human') status = 'success'
                        if (stage === 'route' && status === 'needs_human' && rec?.reviewState === 'rejected_by_human') status = 'failed'
                        const isSel = selected?.doc === doc && selected?.stage === stage
                        return (
                          <td key={stage}>
                            <span data-stage={stage} className={`cell ${status} ${isSel ? 'selected' : ''}`}
                              title={`${stageLabel(stage)}: ${enumLabel('stepStatus', status)}${st?.message ? `\n${st.message}` : ''}${st?.durationMs ? `\n${formatDuration(st.durationMs)}` : ''}`}
                              onClick={(e) => { e.stopPropagation(); setSelected(isSel ? null : { doc, stage }) }}>
                              <StatusIcon status={status} />
                            </span>
                          </td>
                        )
                      })}
                      <td>
                        {rec ? <DecisionBadge decision={rec.decision} priority={rec.priority} reviewState={rec.reviewState} />
                          : <span className="muted small">—</span>}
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
              onOpenRecord={recordOf(selected.doc) ? () => setRecordView({ runId: run.id, recordId: recordOf(selected.doc)!.recordId }) : undefined}
              onReview={recordOf(selected.doc)?.reviewState === 'pending' ? () => openReview(recordOf(selected.doc)!.recordId) : undefined} />
          )}

          {run.records.length > 0 && (
            <>
              <div className="section-title"><i className="codicon codicon-json" /> {t('dash.records')}</div>
              <table className="grid">
                <thead><tr><th>{t('dash.colDocument')}</th><th>{t('dash.colType')}</th><th>{t('dash.colConfidence')}</th><th>{t('dash.colDecision')}</th><th>{t('dash.colReview')}</th><th /></tr></thead>
                <tbody>
                  {run.records.map((r) => (
                    <tr key={r.id}>
                      <td>{r.documentName}</td>
                      <td>{r.eventType ?? '—'}</td>
                      <td><ConfidenceBar value={r.documentConfidence} /></td>
                      <td><DecisionBadge decision={r.decision} priority={r.priority} reviewState={r.reviewState} /></td>
                      <td>{r.reviewState !== 'none' && (
                        r.reviewState === 'pending'
                          ? <button className="link" onClick={() => openReview(r.recordId)}><span className="badge pending">{t('dash.pendingResolve')}</span></button>
                          : <button className="link" onClick={() => openReview(r.recordId)}><span className={`badge ${r.reviewState}`}>{enumLabel('reviewState', r.reviewState)}</span></button>
                      )}</td>
                      <td>
                        <button className="icon-btn" title={t('dash.openRecord')} onClick={() => setRecordView({ runId: run.id, recordId: r.recordId })}><i className="codicon codicon-go-to-file" /></button>
                        <a className="icon-btn" title={t('dash.downloadJson')} href={`/api/executions/${run.id}/records/${encodeURIComponent(r.recordId)}`} download={`${r.recordId}.json`}><i className="codicon codicon-desktop-download" /></a>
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
