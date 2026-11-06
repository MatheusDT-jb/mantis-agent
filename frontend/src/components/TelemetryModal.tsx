import { useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api, type TelemetryFilter } from '../api'
import { useUi } from '../store'
import { parseUtc } from '../hooks'
import type { TelemetryStat, TelemetrySummary, UsageTotals } from '../types'
import { DecisionBadge, Modal } from './common'
import { addStrings, locale, t } from '../i18n'
import { enumLabel, stageLabel } from '../reviewText'

addStrings('en', { 'tele.allExecutions': 'All executions', 'tele.executionOption': '{run} · #{n} · {date} · {docs} doc(s)' })
addStrings('pt', { 'tele.allExecutions': 'Todas as execuções', 'tele.executionOption': '{run} · nº {n} · {date} · {docs} doc(s)' })

/** Operational metrics: documents, data quality, AI usage/cost, timing (planning/06-telemetry.md). */
export default function TelemetryModal() {
  const { telemetryOpen, setTelemetryOpen } = useUi()
  const [filter, setFilter] = useState<TelemetryFilter>({})
  const [tab, setTab] = useState<'overview' | 'documents'>('overview')
  const runs = useQuery({ queryKey: ['telemetry-runs'], queryFn: api.telemetryRuns, enabled: telemetryOpen })
  const summary = useQuery({
    queryKey: ['telemetry-summary', filter], queryFn: () => api.telemetrySummary(filter), enabled: telemetryOpen,
  })
  const docs = useQuery({
    queryKey: ['telemetry-documents', filter], queryFn: () => api.telemetryDocuments(filter),
    enabled: telemetryOpen && tab === 'documents',
  })
  if (!telemetryOpen) return null
  const s = summary.data
  const refresh = () => { summary.refetch(); runs.refetch(); if (tab === 'documents') docs.refetch() }
  // KPIs stay per execution; runs group them (planning/13 §12)
  const runOptions = Array.from(new Map((runs.data ?? []).filter((r) => r.runId)
    .map((r) => [r.runId!, { id: r.runId!, name: r.runName ?? r.shortId }])).values())

  return (
    <Modal wide icon="graph" title={t('header.telemetry')} onClose={() => setTelemetryOpen(false)}
      footer={<button className="btn" onClick={() => setTelemetryOpen(false)}>{t('common.close')}</button>}>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <label className="small muted">{t('tele.from')}</label>
        <input type="date" value={filter.from ?? ''} onChange={(e) => setFilter({ ...filter, from: e.target.value || undefined })} />
        <label className="small muted">{t('tele.to')}</label>
        <input type="date" value={filter.to ?? ''} onChange={(e) => setFilter({ ...filter, to: e.target.value || undefined })} />
        <select value={filter.runId ?? ''} data-action="telemetry-run" onChange={(e) => setFilter({ ...filter, runId: e.target.value || undefined, executionId: undefined })}>
          <option value="">{t('tele.allRuns')}</option>
          {runOptions.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
        <select value={filter.executionId ?? ''} data-action="telemetry-execution" onChange={(e) => setFilter({ ...filter, executionId: e.target.value || undefined })}>
          <option value="">{t('tele.allExecutions')}</option>
          {(runs.data ?? []).filter((r) => (!filter.source || r.source === filter.source) && (!filter.runId || r.runId === filter.runId)).map((r) => (
            <option key={r.id} value={r.id}>{t('tele.executionOption', {
              run: r.runName ?? r.shortId, n: r.number ?? 1, date: parseUtc(r.createdAt)?.toLocaleString(locale()), docs: r.documents,
            })}</option>
          ))}
        </select>
        <select value={filter.source ?? ''} title={t('tele.sourceTitle')} onChange={(e) => setFilter({ ...filter, source: e.target.value || undefined })}>
          <option value="">{t('tele.allSources')}</option>
          <option value="ui">{t('tele.sourceUi')}</option>
          <option value="mcp">MCP</option>
          <option value="mcp-local">MCP · local</option>
          <option value="cli">CLI</option>
        </select>
        {(filter.from || filter.to || filter.runId || filter.executionId || filter.source) && <button className="btn small" onClick={() => setFilter({})}>{t('tele.clear')}</button>}
        <span className="grow" />
        <div className="tabs-inline">
          <button className={`btn small ${tab === 'overview' ? 'primary' : ''}`} onClick={() => setTab('overview')}>{t('tele.overview')}</button>
          <button className={`btn small ${tab === 'documents' ? 'primary' : ''}`} onClick={() => setTab('documents')}>{t('tele.perDocument')}</button>
        </div>
        <button className="icon-btn" title={t('docs.refresh')} onClick={refresh}><i className={`codicon codicon-refresh ${summary.isFetching ? 'spin' : ''}`} /></button>
      </div>

      {summary.isLoading && <div className="empty"><i className="codicon codicon-loading spin" />{t('tele.loading')}</div>}
      {summary.error && <div className="error-text">{(summary.error as Error).message}</div>}
      {s && tab === 'overview' && <Overview s={s} />}
      {tab === 'documents' && <DocumentsTable loading={docs.isLoading} rows={docs.data ?? []} />}
    </Modal>
  )
}

function Overview({ s }: { s: TelemetrySummary }) {
  const d = s.documents, q = s.quality, c = s.costPerDocument, u = s.usage
  const client = s.clientSide
  const onlyClient = !!client && client.documents > 0 && client.documents === d.total
  return (
    <>
      {client && client.documents > 0 && (
        <div className="card small telemetry-note client-side" data-testid="telemetry-client-side">
          <i className="codicon codicon-plug" />{' '}
          {t('tele.clientSide', { n: num(client.documents), runs: num(client.executions) })}{' '}
          {client.tokensReported > 0
            ? t('tele.clientSideReported', { n: num(client.tokensReported), tokens: num(client.inputTokens + client.outputTokens) })
            : t('tele.clientSideNone')}
        </div>
      )}
      {onlyClient ? null : !u.since ? (
        <div className="card small telemetry-note">
          <i className="codicon codicon-info" /> {t('tele.noUsage')}
        </div>
      ) : (
        <div className="small muted">
          {t('tele.usageSince', { date: parseUtc(u.since)?.toLocaleString(locale()), usd: usd(s.rates.usdPerAiCredit) })}
        </div>
      )}

      <div className="kpi-grid">
        <Kpi icon="files" label={t('tele.kpiProcessed')} value={num(d.processed)}
          sub={t('tele.kpiProcessedSub', { done: num(d.done), review: num(d.inReview) })} />
        <Kpi icon="pass" label={t('tele.kpiConfident')} value={pct(q.confidentPct)}
          sub={t('tele.kpiConfidentSub', { uncertain: pct(q.uncertainPct), fields: num(q.fieldsTotal) })} tone="success" />
        <Kpi icon="sparkle" label={t('tele.kpiCredits')} value={onlyClient ? '—' : credits(u.pipeline.aiCredits)}
          sub={onlyClient ? t('tele.notSentByClient') : t('tele.kpiCreditsSub', { usd: usd(u.pipeline.estUsd), calls: num(u.pipeline.calls) })} />
        <Kpi icon="credit-card" label={t('tele.kpiAvgCost')} value={usd(c.allDocuments)}
          sub={onlyClient ? t('tele.notSentByClient')
            : t('tele.kpiAvgCostSub', { usd: usd(c.investigatedOnly), n: num(c.investigatedDocuments) })
              + (client && client.documents > 0 ? ` · ${t('tele.kpiAvgCostClient', { n: num(client.documents) })}` : '')} />
        <Kpi icon="watch" label={t('tele.kpiAvgProcessing')} value={ms(s.timing.processing.avgMs)}
          sub={`p50 ${ms(s.timing.processing.p50Ms)} · p90 ${ms(s.timing.processing.p90Ms)}`} />
        <Kpi icon="history" label={t('tele.kpiTimeToDone')} value={ms(s.timing.timeToDone.avgMs)}
          sub={t('tele.kpiTimeToDoneSub', { avg: ms(s.timing.reviewWait.avgMs), n: num(s.timing.reviewWait.count) })} tone="human" />
      </div>

      <div className="telemetry-cols">
        <div className="card">
          <strong className="small">{t('tele.dataQuality')}</strong>
          <Stack parts={[
            { label: t('tele.confident'), value: q.confident, cls: 'ok' },
            { label: t('tele.uncertain'), value: q.uncertain, cls: 'warn' },
            { label: t('tele.other'), value: Math.max(0, q.fieldsTotal - q.confident - q.uncertain), cls: 'neutral' },
          ]} />
          <div className="small muted">
            {t('tele.humanCorrected')} <b>{num(q.humanCorrected)}</b> ({pct(q.correctedPct)}) · {t('tele.humanConfirmed')} <b>{num(q.humanConfirmed)}</b>. {t('tele.correctionsSignal')}
          </div>
        </div>
        <div className="card">
          <strong className="small">{t('tele.decisions')}</strong>
          <Bars rows={Object.entries(d.byDecision).map(([k, v]) => ({ label: <DecisionBadge decision={k} />, value: v }))} />
        </div>
        <div className="card">
          <strong className="small">{t('tele.eventTypes')}</strong>
          <Bars rows={Object.entries(d.byEventType).sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ label: k, value: v }))} />
        </div>
        <div className="card">
          <strong className="small">{t('tele.avgPerStage')}</strong>
          <Bars rows={s.timing.byStage.filter((x) => x.stat.count > 0).map((x) => ({ label: stageLabel(x.stage), value: x.stat.avgMs ?? 0, text: statText(x.stat) }))} />
        </div>
      </div>

      <div className="card">
        <div className="row">
          <strong className="small grow">{t('tele.dailyActivity')}</strong>
          <span className="small muted"><span className="legend-dot docs" /> {t('tele.legendDocs')} <span className="legend-dot cost" /> {t('tele.legendUsd')}</span>
        </div>
        <Daily points={s.daily} />
      </div>

      <div className="telemetry-cols two">
        <div className="card">
          <strong className="small">{t('tele.usageByModel')}</strong>
          <UsageTable rows={u.byModel} keyLabel={t('tele.colModel')} />
        </div>
        <div className="card">
          <strong className="small">{t('tele.usageByPurpose')}</strong>
          <UsageTable rows={u.byPurpose} keyLabel={t('tele.colPurpose')} />
          <div className="small muted">
            {t('tele.chatSeparate', { usd: usd(u.chat.estUsd), calls: num(u.chat.calls) })}
          </div>
        </div>
      </div>
    </>
  )
}

function DocumentsTable({ rows, loading }: { rows: import('../types').TelemetryDocument[]; loading: boolean }) {
  if (loading) return <div className="empty"><i className="codicon codicon-loading spin" /></div>
  if (rows.length === 0) return <div className="empty"><i className="codicon codicon-graph" />{t('tele.noDocuments')}</div>
  return (
    <div style={{ overflow: 'auto', maxHeight: '60vh' }}>
      <table className="grid tele-docs">
        <thead>
          <tr>
            <th>{t('dash.colDocument')}</th><th>{t('tele.colRun')}</th><th>{t('dash.colType')}</th><th>{t('dash.colDecision')}</th><th title={t('tele.colFieldsTitle')}>{t('tele.colFields')}</th><th>{t('tele.colAiCalls')}</th>
            <th>{t('tele.colTokens')}</th><th>{t('tele.colCredits')}</th><th>{t('tele.colUsd')}</th><th>{t('tele.colProcessing')}</th><th>{t('tele.colTimeToDone')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.runId}/${r.documentName}`}>
              <td className="mono doc-name" title={r.documentName}>{r.investigated && <i className="codicon codicon-copilot" title={t('tele.investigated')} style={{ marginRight: 4 }} />}{r.documentName}</td>
              <td className="mono small">{r.runShortId}</td>
              <td>{r.eventType ?? '—'}</td>
              <td>
                {r.decision ? r.decision.split(', ').map((x) => <DecisionBadge key={x} decision={x} />) : <span className="badge neutral">{r.status}</span>}
                {r.reviewState && r.reviewState !== 'none' && <span className={`badge ${r.reviewState}`} style={{ marginLeft: 4 }}>{enumLabel('reviewState', r.reviewState)}</span>}
              </td>
              <td className="mono">{r.fieldsConfident}/{r.fieldsUncertain}/{r.fieldsCorrected} <span className="muted">{t('tele.ofTotal', { n: r.fieldsTotal })}</span></td>
              {r.usage === 'client-not-sent' ? (
                <td className="muted small client-usage" colSpan={4} title={t('tele.clientRowTitle')}>
                  <i className="codicon codicon-plug" /> {t('tele.clientRowNotSent')}
                </td>
              ) : (
                <>
                  <td className="mono">{r.llmCalls}</td>
                  <td className="mono">{num(r.inputTokens)} / {num(r.outputTokens)}</td>
                  {r.usage === 'client-reported' ? (
                    <td className="muted small client-usage" colSpan={2} title={t('tele.clientRowTitle')}>{t('tele.clientRowTokensOnly')}</td>
                  ) : (
                    <>
                      <td className="mono">{credits(r.aiCredits)}</td>
                      <td className="mono">{usd(r.estUsd)}</td>
                    </>
                  )}
                </>
              )}
              <td className="mono">{ms(r.processingMs)}</td>
              <td className="mono">{r.done ? ms(r.timeToDoneMs) : <span className="muted">{t('tele.open')}</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Kpi({ icon, label, value, sub, tone }: { icon: string; label: string; value: string; sub: string; tone?: string }) {
  return (
    <div className={`kpi ${tone ?? ''}`}>
      <div className="kpi-label"><i className={`codicon codicon-${icon}`} /> {label}</div>
      <div className="kpi-value">{value}</div>
      <div className="kpi-sub">{sub}</div>
    </div>
  )
}

function Stack({ parts }: { parts: { label: string; value: number; cls: string }[] }) {
  const total = parts.reduce((a, p) => a + p.value, 0)
  if (total === 0) return <div className="small muted">{t('tele.noFields')}</div>
  return (
    <>
      <div className="stack-bar">
        {parts.filter((p) => p.value > 0).map((p) => (
          <div key={p.label} className={`stack-part ${p.cls}`} style={{ width: `${(100 * p.value) / total}%` }} title={`${p.label}: ${p.value}`} />
        ))}
      </div>
      <div className="row small" style={{ flexWrap: 'wrap' }}>
        {parts.map((p) => <span key={p.label}><span className={`legend-dot ${p.cls}`} />{p.label} {num(p.value)}</span>)}
      </div>
    </>
  )
}

function Bars({ rows }: { rows: { label: ReactNode; value: number; text?: string }[] }) {
  if (rows.length === 0) return <div className="small muted">{t('tele.noData')}</div>
  const max = Math.max(...rows.map((r) => r.value), 1)
  return (
    <div className="col" style={{ gap: 4 }}>
      {rows.map((r, i) => (
        <div key={i} className="bar-row">
          <div className="bar-label">{r.label}</div>
          <div className="bar-track"><div className="bar-fill" style={{ width: `${(100 * r.value) / max}%` }} /></div>
          <div className="bar-value mono">{r.text ?? num(r.value)}</div>
        </div>
      ))}
    </div>
  )
}

function Daily({ points }: { points: TelemetrySummary['daily'] }) {
  if (points.length === 0) return <div className="small muted">{t('tele.noActivity')}</div>
  const W = 1000, H = 140, pad = 24
  const bw = Math.min(48, (W - 2 * pad) / points.length - 6)
  const maxDocs = Math.max(...points.map((p) => p.documents), 1)
  const maxUsd = Math.max(...points.map((p) => p.estUsd), 0)
  const x = (i: number) => pad + (i + 0.5) * ((W - 2 * pad) / points.length)
  const line = points.map((p, i) => `${x(i)},${H - pad - (maxUsd ? (p.estUsd / maxUsd) * (H - 2 * pad) : 0)}`).join(' ')
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="daily-chart" role="img" aria-label={t('tele.dailyAria')}>
      <line x1={pad} x2={W - pad} y1={H - pad} y2={H - pad} className="axis" />
      {points.map((p, i) => {
        const h = (p.documents / maxDocs) * (H - 2 * pad)
        return (
          <g key={p.date}>
            <rect x={x(i) - bw / 2} y={H - pad - h} width={bw} height={h} className="docs" rx={3}>
              <title>{t('tele.dailyTitle', { date: p.date, n: p.documents, usd: usd(p.estUsd), credits: credits(p.aiCredits), tokens: num(p.tokens) })}</title>
            </rect>
            <text x={x(i)} y={H - 6} textAnchor="middle" className="tick">{p.date.slice(5)}</text>
          </g>
        )
      })}
      {maxUsd > 0 && <polyline points={line} className="cost" />}
      {maxUsd > 0 && points.map((p, i) => (
        <circle key={p.date} cx={x(i)} cy={H - pad - (p.estUsd / maxUsd) * (H - 2 * pad)} r={3} className="cost-dot" />
      ))}
    </svg>
  )
}

function UsageTable({ rows, keyLabel }: { rows: UsageTotals[]; keyLabel: string }) {
  if (rows.length === 0) return <div className="small muted">{t('tele.noAiCalls')}</div>
  return (
    <table className="grid">
      <thead><tr><th>{keyLabel}</th><th>{t('tele.colCalls')}</th><th>{t('tele.colTokens')}</th><th>{t('tele.colCached')}</th><th>{t('tele.colCredits')}</th><th>{t('tele.colUsd')}</th></tr></thead>
      <tbody>
        {rows.map((r) => (
          <tr key={`${r.provider ?? ''}/${r.key}`}>
            <td>{r.key}{r.provider && keyLabel === t('tele.colModel') ? <span className="muted small"> · {r.provider}</span> : null}</td>
            <td className="mono">{num(r.calls)}</td>
            <td className="mono">{num(r.inputTokens)} / {num(r.outputTokens)}</td>
            <td className="mono">{num(r.cacheReadTokens)}</td>
            <td className="mono">{credits(r.aiCredits)}</td>
            <td className="mono">{usd(r.estUsd)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

const num = (v: number | null | undefined) => (v == null ? '—' : v.toLocaleString(locale()))
const pct = (v: number | null | undefined) => (v == null ? '—' : `${v.toFixed(1)}%`)
const credits = (v: number | null | undefined) => (v == null ? '—' : v.toLocaleString(locale(), { maximumFractionDigits: 3 }))
const usd = (v: number | null | undefined) =>
  v == null ? '—' : `$${v.toLocaleString(locale(), { minimumFractionDigits: v !== 0 && Math.abs(v) < 0.1 ? 4 : 2, maximumFractionDigits: v !== 0 && Math.abs(v) < 0.1 ? 4 : 2 })}`

function ms(v: number | null | undefined) {
  if (v == null) return '—'
  if (v < 1000) return `${Math.round(v)} ms`
  if (v < 60_000) return `${(v / 1000).toFixed(1)} s`
  if (v < 3_600_000) return `${(v / 60_000).toFixed(1)} min`
  if (v < 86_400_000) return `${(v / 3_600_000).toFixed(1)} h`
  return `${(v / 86_400_000).toFixed(1)} d`
}

const statText = (s: TelemetryStat) => `${ms(s.avgMs)} (p90 ${ms(s.p90Ms)})`
