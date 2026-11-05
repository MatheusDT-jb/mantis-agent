import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, ApiError } from '../api'
import { useUi } from '../store'
import type { CorporateActionRecord, Me, ReviewAssistProposal, ReviewTask } from '../types'
import { describeReason, displayValue, enumLabel, fieldDisplay, fieldLabel, suggestions } from '../reviewText'
import { ConfidenceBar, DecisionBadge, Modal } from './common'
import { addStrings, t } from '../i18n'

// `t` is shadowed by the task in the list's map callback
const tr = t
addStrings('en', { 'review.superseded': 'Superseded: a newer execution processed this document again' })
addStrings('pt', { 'review.superseded': 'Substituída: uma execução mais recente processou este documento de novo' })

type Tab = 'resolve' | 'details'

export default function ReviewModal() {
  const { reviewOpen, reviewFocus } = useUi()
  if (!reviewOpen) return null
  // keyed so the selection resets whenever the modal is opened on another record
  return <ReviewModalBody key={reviewFocus ?? '_all'} focus={reviewFocus} />
}

function ReviewModalBody({ focus }: { focus?: string }) {
  const { setReviewOpen, viewedExecutionId: currentRunId, setRecordView } = useUi()
  const tasks = useQuery({ queryKey: ['reviews', currentRunId], queryFn: () => api.reviews(currentRunId!), enabled: !!currentRunId })
  const [selected, setSelected] = useState<string | null>(null)
  const [showResolved, setShowResolved] = useState(false)
  const [tab, setTab] = useState<Tab>('resolve')

  const focusId = tasks.data?.find((x) => x.recordId === focus)?.id
  const current = selected ?? focusId ?? null
  const list = (tasks.data ?? []).filter((t) => showResolved || t.status === 'open' || t.id === current)
  const task = list.find((t) => t.id === current) ?? list[0]

  return (
    <Modal wide icon="person" title={t('review.title')} onClose={() => setReviewOpen(false)}>
      <div className="review-layout">
        <nav className="review-list" aria-label={t('review.items')}>
          {list.map((t) => (
            <button key={t.id} className={`review-item ${task?.id === t.id ? 'active' : ''}`} onClick={() => setSelected(t.id)}>
              <span className={`badge ${t.priority}`}>{t.priority}</span>
              <span className="grow">{t.documentName.replace(/\.[^.]+$/, '').replace(/_/g, ' ')}</span>
              {t.status === 'resolved' && <i className="codicon codicon-pass-filled" style={{ color: 'var(--success)' }} title={t.resolution} />}
              {t.status === 'superseded' && <i className="codicon codicon-history" title={tr('review.superseded')} />}
            </button>
          ))}
          {list.length === 0 && <div className="empty"><i className="codicon codicon-pass" />{t('review.nothingWaiting')}</div>}
          <label className="row small muted" style={{ marginTop: 'auto', paddingTop: 8 }}>
            <input type="checkbox" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} /> {t('review.showResolved')}
          </label>
        </nav>
        <section className="review-main">
          {task && currentRunId && (
            <>
              <div className="row">
                <strong className="grow">{task.documentName}</strong>
                <div className="tabs">
                  <button className={`tab ${tab === 'resolve' ? 'active' : ''}`} onClick={() => setTab('resolve')}><i className="codicon codicon-comment-discussion" /> {t('review.tabResolve')}</button>
                  <button className={`tab ${tab === 'details' ? 'active' : ''}`} onClick={() => setTab('details')}><i className="codicon codicon-list-tree" /> {t('review.tabDetails')}</button>
                </div>
              </div>
              {tab === 'resolve'
                ? <ResolveView key={task.id} task={task} runId={currentRunId} />
                : <TaskView key={task.id} task={task} runId={currentRunId} onOpenRecord={() => setRecordView({ runId: currentRunId, recordId: task.recordId })} />}
            </>
          )}
        </section>
      </div>
    </Modal>
  )
}

interface Turn {
  role: 'user' | 'assistant' | 'system'
  content: string
  proposal?: ReviewAssistProposal
  applied?: boolean
  error?: boolean
}

/** Simplified view: plain-language problems + a mini chat that turns the analyst's instruction into a proposal. */
function ResolveView({ task, runId }: { task: ReviewTask; runId: string }) {
  const qc = useQueryClient()
  const record = useQuery({ queryKey: ['record', runId, task.recordId], queryFn: () => api.record(runId, task.recordId) })
  const me = useQuery<Me>({ queryKey: ['me'], queryFn: api.me })
  const copilotReady = !!me.data?.copilot?.ok
  const reviewModel = useUi((s) => s.models.review)
  const [turns, setTurns] = useState<Turn[]>([])
  const [input, setInput] = useState('')
  const endRef = useRef<HTMLDivElement>(null)
  const rec = record.data

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }) }, [turns.length])

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['reviews', runId] })
    qc.invalidateQueries({ queryKey: ['run', runId] })
    qc.invalidateQueries({ queryKey: ['record', runId, task.recordId] })
  }

  const assist = useMutation({
    mutationFn: (message: string) =>
      api.reviewAssist(task.id, message, turns.filter((t) => t.role !== 'system').map((t) => ({ role: t.role, content: t.content })), reviewModel),
    onMutate: (message) => { setTurns((t) => [...t, { role: 'user', content: message }]); setInput('') },
    onSuccess: (p) => setTurns((prev) => [...prev, { role: 'assistant', content: p.reply || t('review.assistDefaultReply'), proposal: p.action === 'none' ? undefined : p }]),
    onError: (e) => setTurns((t) => [...t, { role: 'assistant', content: (e as Error).message, error: true }]),
  })

  const lastUserMessage = () => [...turns].reverse().find((t) => t.role === 'user')?.content ?? ''

  const apply = useMutation({
    mutationFn: ({ action, corrections, justification }: { action: 'approve' | 'reject' | 'correct'; corrections?: { field: string; value: string | null }[]; justification: string; index?: number }) =>
      api.resolveReview(task.id, action, justification, corrections),
    onSuccess: (res, vars) => {
      setTurns((prev) => [
        ...prev.map((x, i) => (i === vars.index ? { ...x, applied: true } : x)),
        { role: 'system', content: res.status === 'resolved'
          ? t('review.doneResolved', { state: res.reviewState === 'rejected_by_human' ? t('review.stateRejected') : t('review.stateApproved', { decision: enumLabel('decisionText', res.decision.toLowerCase()) }) })
          : t('review.stillNeedsAttention', { decision: enumLabel('decisionText', res.decision.toLowerCase()) }) },
      ])
      refresh()
    },
    onError: (e) => setTurns((prev) => [...prev, { role: 'system', content: t('review.couldNotApply', { error: (e as ApiError).message }), error: true }]),
  })

  const send = (text: string) => {
    const msg = text.trim()
    if (!msg || assist.isPending) return
    assist.mutate(msg)
  }

  const open = task.status === 'open'
  const problems = task.reasons.map((r) => describeReason(r, rec))

  return (
    <div className="col resolve-view">
      {rec && (
        <div className="row small muted" style={{ flexWrap: 'wrap' }}>
          <DecisionBadge decision={rec.routing.decision} priority={rec.routing.priority} />
          <span>{rec.classification?.event_type}{rec.classification?.event_subtype ? ` · ${rec.classification.event_subtype}` : ''}</span>
          <span>· {fieldLabel('isin')} {displayValue(rec.fields.isin?.value)}</span>
          <span>· {fieldLabel('ticker')} {displayValue(rec.fields.ticker?.value)}</span>
        </div>
      )}

      <div className="section-label">{open ? t('review.needsAttention') : t('review.wasFlagged')}</div>
      <div className="col" style={{ gap: 8 }} data-tour="review-problems">
        {problems.map((p, i) => (
          <div key={i} className={`problem ${p.priority}`}>
            <i className={`codicon codicon-${p.icon}`} />
            <div><strong>{p.title}</strong><div className="small">{p.text}</div></div>
          </div>
        ))}
      </div>
      {problems.length === 0 && <div className="small muted">{t('review.noProblems')}</div>}

      {!open && (
        <div className="card small"><strong>{t('review.resolved', { resolution: task.resolution })}</strong> {t('review.by', { by: task.resolvedBy })}{task.justification ? ` — ${task.justification}` : ''}</div>
      )}

      {(turns.length > 0 || open) && <div className="section-label">{t('review.howToFix')}</div>}
      <div className="mini-chat">
        {turns.length === 0 && open && (
          <div className="small muted">
            {t('review.hintBefore')} <em>{t('review.hintExample1')}</em> {t('review.hintOr')} <em>{t('review.hintExample2')}</em>.
            {copilotReady ? t('review.hintCopilot') : ''}
          </div>
        )}
        {turns.map((t, i) => (
          <div key={i} className={`msg ${t.role}`}>
            <div className="avatar"><i className={`codicon codicon-${t.role === 'user' ? 'account' : t.role === 'system' ? 'info' : 'copilot'}`} /></div>
            <div className={`bubble ${t.error ? 'error' : ''}`}>
              <div style={{ whiteSpace: 'pre-wrap' }}>{t.content}</div>
              {t.proposal && rec && (
                <ProposalCard proposal={t.proposal} record={rec} applied={!!t.applied || !open} busy={apply.isPending}
                  onApply={() => apply.mutate({
                    action: t.proposal!.action as 'approve' | 'reject' | 'correct',
                    corrections: t.proposal!.action === 'correct' ? t.proposal!.corrections : undefined,
                    justification: t.proposal!.justification || lastUserMessage(),
                    index: i,
                  })}
                  onDismiss={() => setTurns((x) => x.map((y, j) => (j === i ? { ...y, proposal: undefined } : y)))} />
              )}
            </div>
          </div>
        ))}
        {assist.isPending && (
          <div className="msg assistant"><div className="avatar"><i className="codicon codicon-copilot" /></div><div className="bubble muted"><i className="codicon codicon-loading spin" /> {t('chat.thinking')}</div></div>
        )}
        <div ref={endRef} />
      </div>

      {open && (
        <>
          {turns.length === 0 && (
            <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
              {suggestions(task.reasons).map((s) => (
                <button key={s} className="chip" onClick={() => (s.endsWith(' ') ? setInput(s) : copilotReady ? send(s) : setInput(s))}>{s}</button>
              ))}
            </div>
          )}
          <div className="chat-input" data-tour="review-input">
            <textarea rows={2} value={input} placeholder={copilotReady ? t('review.typeSolution') : t('review.justificationNoCopilot')}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && copilotReady) { e.preventDefault(); send(input) } }} />
            {copilotReady ? (
              <button className="btn primary" disabled={!input.trim() || assist.isPending} onClick={() => send(input)}><i className="codicon codicon-send" /></button>
            ) : (
              <div className="col" style={{ gap: 4 }}>
                <button className="btn small success" disabled={!input.trim() || apply.isPending} onClick={() => apply.mutate({ action: 'approve', justification: input.trim() })}><i className="codicon codicon-check" /> {t('review.approve')}</button>
                <button className="btn small danger" disabled={!input.trim() || apply.isPending} onClick={() => apply.mutate({ action: 'reject', justification: input.trim() })}><i className="codicon codicon-close" /> {t('review.reject')}</button>
              </div>
            )}
          </div>
          {!copilotReady && <div className="small muted"><i className="codicon codicon-info" /> {t('review.signInHint')}</div>}
        </>
      )}
    </div>
  )
}

function ProposalCard({ proposal, record, applied, busy, onApply, onDismiss }: {
  proposal: ReviewAssistProposal; record: CorporateActionRecord; applied: boolean; busy: boolean; onApply: () => void; onDismiss: () => void
}) {
  const current = (field: string) => (field === 'event_type' ? record.classification?.event_type : fieldDisplay(field, record.fields[field]))
  const title = { approve: t('review.proposalApprove'), reject: t('review.proposalReject'), correct: t('review.proposalCorrect'), none: '' }[proposal.action]
  return (
    <div className={`proposal ${proposal.action}`}>
      <div className="row"><i className={`codicon codicon-${proposal.action === 'reject' ? 'close' : proposal.action === 'approve' ? 'check' : 'edit'}`} /><strong className="grow">{title}</strong></div>
      {proposal.action === 'correct' && (
        <table className="grid small">
          <tbody>
            {proposal.corrections.map((c) => (
              <tr key={c.field}>
                <td>{fieldLabel(c.field)}</td>
                <td className="mono muted">{current(c.field) ?? '—'}</td>
                <td><i className="codicon codicon-arrow-right" /></td>
                <td className="mono"><strong>{c.value ?? t('review.emptyValue')}</strong></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {proposal.justification && <div className="small muted">{t('review.auditNote', { text: proposal.justification })}</div>}
      {applied ? (
        <div className="small" style={{ color: 'var(--success)' }}><i className="codicon codicon-check" /> {t('review.applied')}</div>
      ) : (
        <div className="row">
          <button className={`btn small ${proposal.action === 'reject' ? 'danger' : 'primary'}`} disabled={busy} onClick={onApply}>
            <i className={`codicon codicon-${busy ? 'loading spin' : 'check'}`} /> {t('review.apply')}
          </button>
          <button className="btn small" disabled={busy} onClick={onDismiss}>{t('common.dismiss')}</button>
        </div>
      )}
    </div>
  )
}

/** Extended view: every flagged field with evidence, manual corrections and the full audit trail. */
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
    <div className="col">
      <div className="row">
        <span className="grow small muted">{t('review.detailsIntro')}</span>
        <button className="btn small" onClick={onOpenRecord}><i className="codicon codicon-go-to-file" /> {t('review.fullRecord')}</button>
        <a className="btn small" href={`/api/executions/${runId}/records/${encodeURIComponent(task.recordId)}`} target="_blank" rel="noreferrer">
          <i className="codicon codicon-json" /> JSON
        </a>
      </div>
      {rec?.classification && (
        <div className="small muted">
          {rec.classification.event_type}{rec.classification.event_subtype ? ` (${rec.classification.event_subtype})` : ''} · {t('review.classificationConfidence', { value: rec.classification.confidence.toFixed(2) })}
          {rec.classification.conflict ? ` · ${t('review.titleDeclares', { type: rec.classification.declared_type_in_title })}` : ''}
          <div>
            {t('review.voters')} Laya {rec.classification.laya_label ?? t('step.unavailable')}
            {rec.classification.laya_probability != null ? ` (${rec.classification.laya_probability.toFixed(2)})` : ''}
            {' · '}{t('review.keywords')} {rec.classification.keyword_label ?? '—'}
          </div>
        </div>
      )}
      <div className="card">
        <strong className="small">{t('review.whyHere')}</strong>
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
          <div className="small">{t('review.value')} <span className="mono">{f.value == null ? '∅' : JSON.stringify(f.value)}</span>{f.raw_text ? <span className="muted"> {t('review.asWritten', { raw: f.raw_text })}</span> : null}</div>
          {f.review_reason && <div className="small" style={{ color: 'var(--warning)' }}>{f.review_reason}</div>}
          {f.evidence.slice(0, 2).map((e, i) => (
            <div key={i} className="quote">p.{e.page} · {e.match}{e.ocr_confidence != null ? ` · OCR ${e.ocr_confidence.toFixed(2)}` : ''}{'\n'}{e.quote}</div>
          ))}
          {f.annotations.map((a, i) => <div key={i} className="small muted"><i className="codicon codicon-comment" /> {a.author}: {a.text}</div>)}
          {task.status === 'open' && (
            <input type="text" placeholder={t('review.correctPlaceholder', { name })} value={values[name] ?? ''}
              onChange={(e) => setValues({ ...values, [name]: e.target.value })} />
          )}
        </div>
      ))}

      {task.corrections.length > 0 && (
        <div className="card">
          <strong className="small">{t('review.correctionHistory')}</strong>
          {task.corrections.map((c, i) => (
            <div key={i} className="small"><span className="mono">{c.field}</span>: {c.oldValue ?? '∅'} → {c.newValue ?? '∅'} · {c.by} · {c.justification}</div>
          ))}
        </div>
      )}

      {task.status === 'open' ? (
        <div className="card">
          <textarea rows={3} placeholder={t('review.justificationRequired')} value={justification} onChange={(e) => setJustification(e.target.value)} />
          <div className="row">
            <button className="btn success" disabled={!justification || resolve.isPending} onClick={() => resolve.mutate('approve')}><i className="codicon codicon-check" /> {t('review.approveAsIs')}</button>
            <button className="btn primary" disabled={!justification || !Object.values(values).some((v) => v.trim()) || resolve.isPending} onClick={() => resolve.mutate('correct')}>
              <i className="codicon codicon-edit" /> {t('review.applyCorrections')}
            </button>
            <button className="btn danger" disabled={!justification || resolve.isPending} onClick={() => resolve.mutate('reject')}><i className="codicon codicon-close" /> {t('review.reject')}</button>
          </div>
          {resolve.error && <div className="error-text">{(resolve.error as Error).message}</div>}
          {resolve.data && resolve.data.status === 'open' && (
            <div className="small" style={{ color: 'var(--warning)' }}>{t('review.revalidatedStill', { decision: resolve.data.decision })}</div>
          )}
        </div>
      ) : (
        <div className="card small"><strong>{t('review.resolved', { resolution: task.resolution })}</strong> {t('review.by', { by: task.resolvedBy })} — {task.justification}</div>
      )}
    </div>
  )
}
