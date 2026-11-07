import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { api, streamChat } from '../api'
import { useUi } from '../store'
import type { ChatMessage, Proposal, RunDetail } from '../types'
import { t } from '../i18n'

const SUGGESTION_KEYS = ['chat.suggestReview', 'chat.suggestMissing', 'chat.suggestJcp', 'chat.suggestScanned']

export default function Chat({ run }: { run?: RunDetail }) {
  const qc = useQueryClient()
  const { setReviewOpen, models } = useUi()
  const history = useQuery({ queryKey: ['chat', run?.id], queryFn: () => api.chatHistory(run!.id), enabled: !!run })
  const [pending, setPending] = useState<ChatMessage | null>(null)
  const [tools, setTools] = useState<string[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const bottom = useRef<HTMLDivElement>(null)

  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: 'smooth' })
  }, [history.data, pending?.content])

  if (!run) return <div className="empty"><i className="codicon codicon-comment-discussion" />{t('chat.noRun')}</div>

  const messages: ChatMessage[] = (history.data ?? []).map((m) => ({
    ...m,
    proposals: m.meta ? (JSON.parse(m.meta).proposals as Proposal[] | undefined) : undefined,
  }))

  const send = async (q: string) => {
    if (!q.trim() || busy) return
    setBusy(true)
    setError('')
    setTools([])
    setInput('')
    qc.setQueryData<ChatMessage[]>(['chat', run.id], (old) => [...(old ?? []), { role: 'user', content: q }])
    setPending({ role: 'assistant', content: '', streaming: true, proposals: [] })
    try {
      await streamChat(run.id, q, (e) => {
        if (e.type === 'delta') setPending((p) => (p ? { ...p, content: p.content + e.content } : p))
        else if (e.type === 'tool') setTools((t) => [...t, e.name])
        else if (e.type === 'proposal') setPending((p) => (p ? { ...p, proposals: [...(p.proposals ?? []), e.proposal] } : p))
        else if (e.type === 'message') setPending((p) => ({ role: 'assistant', content: e.content || p?.content || '', proposals: e.proposals }))
        else if (e.type === 'error') setError(e.message)
      }, undefined, models.chat)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
      setPending(null)
      qc.invalidateQueries({ queryKey: ['chat', run.id] })
    }
  }

  return (
    <div className="chat">
      <div className="chat-messages">
        {messages.length === 0 && !pending && (
          <div className="empty">
            <i className="codicon codicon-copilot" />
            {t('chat.empty', { id: run.shortId })}
          </div>
        )}
        {messages.map((m, i) => <Message key={m.id ?? i} m={m} onReview={() => setReviewOpen(true)} />)}
        {pending && (
          <>
            {tools.length > 0 && (
              <div className="small">{tools.map((t, i) => <span key={i} className="tool-chip"><i className="codicon codicon-tools" /> {t}</span>)}</div>
            )}
            <Message m={pending.content ? pending : { ...pending, content: `_${t('chat.thinking')}_` }} onReview={() => setReviewOpen(true)} />
          </>
        )}
        {error && <div className="error-text"><i className="codicon codicon-error" /> {error}</div>}
        <div ref={bottom} />
      </div>
      {messages.length <= 1 && !busy && (
        <div className="row" style={{ flexWrap: 'wrap', padding: '0 10px 8px', gap: 6 }}>
          {SUGGESTION_KEYS.map((k) => t(k)).map((s) => <button key={s} className="btn small" onClick={() => send(s)}>{s}</button>)}
        </div>
      )}
      <form className="chat-input" onSubmit={(e) => { e.preventDefault(); send(input) }}>
        <textarea rows={2} placeholder={t('chat.placeholder')} value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(input) } }} />
        <button className="btn primary" type="submit" disabled={busy || !input.trim()}>
          <i className={`codicon codicon-${busy ? 'loading spin' : 'send'}`} />
        </button>
      </form>
    </div>
  )
}

function Message({ m, onReview }: { m: ChatMessage; onReview: () => void }) {
  return (
    <div className={`msg ${m.role}`}>
      <div className="avatar"><i className={`codicon codicon-${m.role === 'user' ? 'account' : 'copilot'}`} /></div>
      <div className="bubble">
        <ReactMarkdown remarkPlugins={[remarkGfm]}
          components={{
            a: ({ href, children }) => <a href={href} target={href?.startsWith('/api/') ? '_self' : '_blank'} rel="noreferrer">{children}</a>,
            // Model text can be steered by a document: an image would load (and leak data to) any URL without a click.
            img: ({ alt }) => <span className="muted">{alt ? `[${alt}]` : ''}</span>,
          }}>
          {m.content}
        </ReactMarkdown>
        {(m.proposals ?? []).map((p, i) => (
          <div key={i} className="proposal">
            <div className="row"><i className="codicon codicon-edit" /><strong>{t('chat.proposedCorrection')}</strong><span className="badge pending">{t('chat.pendingConfirmation')}</span></div>
            <div className="small">{p.document} › <span className="mono">{p.field}</span>: <span className="mono">{String(p.old_value ?? '∅')}</span> → <span className="mono">{p.new_value}</span></div>
            <div className="small muted">{p.justification}</div>
            <div><button className="btn small primary" onClick={onReview}>{t('chat.reviewApply')}</button></div>
          </div>
        ))}
      </div>
    </div>
  )
}
