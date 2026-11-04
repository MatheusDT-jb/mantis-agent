import { useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api, type TelemetryFilter } from '../api'
import { useUi } from '../store'
import type { TelemetryStat, TelemetrySummary, UsageTotals } from '../types'
import { DecisionBadge, Modal } from './common'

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

  return (
    <Modal wide icon="graph" title="Telemetry" onClose={() => setTelemetryOpen(false)}
      footer={<button className="btn" onClick={() => setTelemetryOpen(false)}>Close</button>}>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <label className="small muted">From</label>
        <input type="date" value={filter.from ?? ''} onChange={(e) => setFilter({ ...filter, from: e.target.value || undefined })} />
        <label className="small muted">To</label>
        <input type="date" value={filter.to ?? ''} onChange={(e) => setFilter({ ...filter, to: e.target.value || undefined })} />
        <select value={filter.runId ?? ''} onChange={(e) => setFilter({ ...filter, runId: e.target.value || undefined })}>
          <option value="">All runs</option>
          {(runs.data ?? []).map((r) => (
            <option key={r.id} value={r.id}>Run {r.shortId} · {new Date(r.createdAt).toLocaleString()} · {r.documents} doc(s)</option>
          ))}
        </select>
        {(filter.from || filter.to || filter.runId) && <button className="btn small" onClick={() => setFilter({})}>Clear</button>}
        <span className="grow" />
        <div className="tabs-inline">
          <button className={`btn small ${tab === 'overview' ? 'primary' : ''}`} onClick={() => setTab('overview')}>Overview</button>
          <button className={`btn small ${tab === 'documents' ? 'primary' : ''}`} onClick={() => setTab('documents')}>Per document</button>
        </div>
        <button className="icon-btn" title="Refresh" onClick={refresh}><i className={`codicon codicon-refresh ${summary.isFetching ? 'spin' : ''}`} /></button>
      </div>

      {summary.isLoading && <div className="empty"><i className="codicon codicon-loading spin" />Loading metrics…</div>}
      {summary.error && <div className="error-text">{(summary.error as Error).message}</div>}
      {s && tab === 'overview' && <Overview s={s} />}
      {tab === 'documents' && <DocumentsTable loading={docs.isLoading} rows={docs.data ?? []} />}
    </Modal>
  )
}

function Overview({ s }: { s: TelemetrySummary }) {
  const d = s.documents, q = s.quality, c = s.costPerDocument, u = s.usage
  return (
    <>
      {!u.since ? (
        <div className="card small telemetry-note">
          <i className="codicon codicon-info" /> No AI usage recorded yet. Cost metrics only exist for runs processed after telemetry was enabled;
          document counts, quality and timing include earlier runs.
        </div>
      ) : (
        <div className="small muted">
          AI usage recorded since {new Date(u.since).toLocaleString()} · 1 AI credit = {usd(s.rates.usdPerAiCredit)} (configurable: Telemetry:UsdPerAiCredit)
        </div>
      )}

      <div className="kpi-grid">
        <Kpi icon="files" label="Documents processed" value={num(d.processed)}
          sub={`${num(d.done)} done · ${num(d.inReview)} awaiting review`} />
        <Kpi icon="pass" label="Confident data" value={pct(q.confidentPct)}
          sub={`${pct(q.uncertainPct)} uncertain · ${num(q.fieldsTotal)} fields`} tone="success" />
        <Kpi icon="sparkle" label="AI credits (pipeline)" value={credits(u.pipeline.aiCredits)}
          sub={`${usd(u.pipeline.estUsd)} est. · ${num(u.pipeline.calls)} calls`} />
        <Kpi icon="credit-card" label="Avg cost / document" value={usd(c.allDocuments)}
          sub={`${usd(c.investigatedOnly)} per investigated doc (${num(c.investigatedDocuments)})`} />
        <Kpi icon="watch" label="Avg processing time" value={ms(s.timing.processing.avgMs)}
          sub={`p50 ${ms(s.timing.processing.p50Ms)} · p90 ${ms(s.timing.processing.p90Ms)}`} />
        <Kpi icon="history" label="Avg time to done" value={ms(s.timing.timeToDone.avgMs)}
          sub={`review wait avg ${ms(s.timing.reviewWait.avgMs)} (${num(s.timing.reviewWait.count)})`} tone="human" />
      </div>

      <div className="telemetry-cols">
        <div className="card">
          <strong className="small">Data quality (fields)</strong>
          <Stack parts={[
            { label: 'Confident', value: q.confident, cls: 'ok' },
            { label: 'Uncertain', value: q.uncertain, cls: 'warn' },
            { label: 'Other (optional missing)', value: Math.max(0, q.fieldsTotal - q.confident - q.uncertain), cls: 'neutral' },
          ]} />
          <div className="small muted">
            Human-corrected: <b>{num(q.humanCorrected)}</b> ({pct(q.correctedPct)}) · human-confirmed: <b>{num(q.humanConfirmed)}</b>.
            Corrections are the closest accuracy signal without ground truth.
          </div>
        </div>
        <div className="card">
          <strong className="small">Decisions (records)</strong>
          <Bars rows={Object.entries(d.byDecision).map(([k, v]) => ({ label: <DecisionBadge decision={k} />, value: v }))} />
        </div>
        <div className="card">
          <strong className="small">Event types</strong>
          <Bars rows={Object.entries(d.byEventType).sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ label: k, value: v }))} />
        </div>
        <div className="card">
          <strong className="small">Average time per stage</strong>
          <Bars rows={s.timing.byStage.filter((x) => x.stat.count > 0).map((x) => ({ label: x.stage, value: x.stat.avgMs ?? 0, text: statText(x.stat) }))} />
        </div>
      </div>

      <div className="card">
        <div className="row">
          <strong className="small grow">Daily activity</strong>
          <span className="small muted"><span className="legend-dot docs" /> documents <span className="legend-dot cost" /> est. USD</span>
        </div>
        <Daily points={s.daily} />
      </div>

      <div className="telemetry-cols two">
        <div className="card">
          <strong className="small">AI usage by model</strong>
          <UsageTable rows={u.byModel} keyLabel="Model" />
        </div>
        <div className="card">
          <strong className="small">AI usage by purpose</strong>
          <UsageTable rows={u.byPurpose} keyLabel="Purpose" />
          <div className="small muted">
            Chat ({usd(u.chat.estUsd)}, {num(u.chat.calls)} calls) is reported separately and excluded from cost per document.
            Local models (Ollama, Laya) run at $0.
          </div>
        </div>
      </div>
    </>
  )
}

function DocumentsTable({ rows, loading }: { rows: import('../types').TelemetryDocument[]; loading: boolean }) {
  if (loading) return <div className="empty"><i className="codicon codicon-loading spin" /></div>
  if (rows.length === 0) return <div className="empty"><i className="codicon codicon-graph" />No documents in this range</div>
  return (
    <div style={{ overflow: 'auto', maxHeight: '60vh' }}>
      <table className="grid tele-docs">
        <thead>
          <tr>
            <th>Document</th><th>Run</th><th>Type</th><th>Decision</th><th title="confident / uncertain / human-corrected, of total">Fields ✓/?/✎</th><th>AI calls</th>
            <th>Tokens in/out</th><th>AI credits</th><th>Est. USD</th><th>Processing</th><th>Time to done</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.runId}/${r.documentName}`}>
              <td className="mono doc-name" title={r.documentName}>{r.investigated && <i className="codicon codicon-copilot" title="Investigated by Copilot" style={{ marginRight: 4 }} />}{r.documentName}</td>
              <td className="mono small">{r.runShortId}</td>
              <td>{r.eventType ?? '—'}</td>
              <td>
                {r.decision ? r.decision.split(', ').map((x) => <DecisionBadge key={x} decision={x} />) : <span className="badge neutral">{r.status}</span>}
                {r.reviewState && r.reviewState !== 'none' && <span className={`badge ${r.reviewState}`} style={{ marginLeft: 4 }}>{r.reviewState.replace(/_/g, ' ')}</span>}
              </td>
              <td className="mono">{r.fieldsConfident}/{r.fieldsUncertain}/{r.fieldsCorrected} <span className="muted">of {r.fieldsTotal}</span></td>
              <td className="mono">{r.llmCalls}</td>
              <td className="mono">{num(r.inputTokens)} / {num(r.outputTokens)}</td>
              <td className="mono">{credits(r.aiCredits)}</td>
              <td className="mono">{usd(r.estUsd)}</td>
              <td className="mono">{ms(r.processingMs)}</td>
              <td className="mono">{r.done ? ms(r.timeToDoneMs) : <span className="muted">open</span>}</td>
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
  if (total === 0) return <div className="small muted">No fields yet</div>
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
  if (rows.length === 0) return <div className="small muted">No data</div>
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
  if (points.length === 0) return <div className="small muted">No activity in this range</div>
  const W = 1000, H = 140, pad = 24
  const bw = Math.min(48, (W - 2 * pad) / points.length - 6)
  const maxDocs = Math.max(...points.map((p) => p.documents), 1)
  const maxUsd = Math.max(...points.map((p) => p.estUsd), 0)
  const x = (i: number) => pad + (i + 0.5) * ((W - 2 * pad) / points.length)
  const line = points.map((p, i) => `${x(i)},${H - pad - (maxUsd ? (p.estUsd / maxUsd) * (H - 2 * pad) : 0)}`).join(' ')
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="daily-chart" role="img" aria-label="Documents and estimated cost per day">
      <line x1={pad} x2={W - pad} y1={H - pad} y2={H - pad} className="axis" />
      {points.map((p, i) => {
        const h = (p.documents / maxDocs) * (H - 2 * pad)
        return (
          <g key={p.date}>
            <rect x={x(i) - bw / 2} y={H - pad - h} width={bw} height={h} className="docs" rx={3}>
              <title>{`${p.date}: ${p.documents} document(s), ${usd(p.estUsd)}, ${credits(p.aiCredits)} credits, ${num(p.tokens)} tokens`}</title>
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
  if (rows.length === 0) return <div className="small muted">No AI calls recorded</div>
  return (
    <table className="grid">
      <thead><tr><th>{keyLabel}</th><th>Calls</th><th>Tokens in/out</th><th>Cached</th><th>AI credits</th><th>Est. USD</th></tr></thead>
      <tbody>
        {rows.map((r) => (
          <tr key={`${r.provider ?? ''}/${r.key}`}>
            <td>{r.key}{r.provider && keyLabel === 'Model' ? <span className="muted small"> · {r.provider}</span> : null}</td>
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

const num = (v: number | null | undefined) => (v == null ? '—' : v.toLocaleString())
const pct = (v: number | null | undefined) => (v == null ? '—' : `${v.toFixed(1)}%`)
const credits = (v: number | null | undefined) => (v == null ? '—' : v.toLocaleString(undefined, { maximumFractionDigits: 3 }))
const usd = (v: number | null | undefined) =>
  v == null ? '—' : `$${v.toLocaleString(undefined, { minimumFractionDigits: v !== 0 && Math.abs(v) < 0.1 ? 4 : 2, maximumFractionDigits: v !== 0 && Math.abs(v) < 0.1 ? 4 : 2 })}`

function ms(v: number | null | undefined) {
  if (v == null) return '—'
  if (v < 1000) return `${Math.round(v)} ms`
  if (v < 60_000) return `${(v / 1000).toFixed(1)} s`
  if (v < 3_600_000) return `${(v / 60_000).toFixed(1)} min`
  if (v < 86_400_000) return `${(v / 3_600_000).toFixed(1)} h`
  return `${(v / 86_400_000).toFixed(1)} d`
}

const statText = (s: TelemetryStat) => `${ms(s.avgMs)} (p90 ${ms(s.p90Ms)})`
