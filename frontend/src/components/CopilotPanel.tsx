import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import { useUi } from '../store'
import type { Me, RunDetail } from '../types'
import Dashboard from './Dashboard'
import Chat from './Chat'

export default function CopilotPanel({ me, run }: { me?: Me; run?: RunDetail }) {
  const { rightTab, setRightTab } = useUi()
  const qc = useQueryClient()
  const logout = useMutation({ mutationFn: api.logout, onSuccess: () => qc.invalidateQueries({ queryKey: ['me'] }) })

  return (
    <div className="panel">
      <div className="panel-header">
        <span className="title"><i className="codicon codicon-copilot" /> Copilot</span>
        {me?.authenticated && (
          <>
            <div className="tabs" role="tablist">
              <button className={`tab ${rightTab === 'dashboard' ? 'active' : ''}`} onClick={() => setRightTab('dashboard')}>
                <i className="codicon codicon-dashboard" /> Dashboard
              </button>
              <button className={`tab ${rightTab === 'chat' ? 'active' : ''}`} onClick={() => setRightTab('chat')}>
                <i className="codicon codicon-comment-discussion" /> Chat
              </button>
            </div>
            <button className="icon-btn" title={`Sign out (${me.login})`} onClick={() => logout.mutate()}><i className="codicon codicon-sign-out" /></button>
          </>
        )}
      </div>
      <div className="panel-body">
        {!me?.authenticated ? (
          <>
            <AuthCard />
            {run && (
              <div style={{ borderTop: '1px solid var(--border)' }}>
                <div className="section-title"><i className="codicon codicon-info" /> You can still follow runs without Copilot</div>
                <Dashboard run={run} />
              </div>
            )}
          </>
        ) : rightTab === 'dashboard' ? (
          <>
            <CopilotStatusBar me={me} />
            <Dashboard run={run} />
          </>
        ) : (
          <Chat run={run} />
        )}
      </div>
    </div>
  )
}

function CopilotStatusBar({ me }: { me: Me }) {
  const qc = useQueryClient()
  const recheck = useMutation({ mutationFn: api.recheckCopilot, onSuccess: () => qc.invalidateQueries({ queryKey: ['me'] }) })
  if (me.copilot?.ok) return null
  return (
    <div className="card" style={{ margin: 10, borderColor: 'var(--warning)' }}>
      <div className="row"><i className="codicon codicon-warning" style={{ color: 'var(--warning)' }} />
        <strong className="grow">Signed in as {me.login}, but Copilot is not available</strong>
        <button className="btn small" onClick={() => recheck.mutate()} disabled={recheck.isPending}>Re-check</button>
      </div>
      <div className="small muted">{me.copilot?.detail ?? 'Not checked yet'} — runs still work; uncertain items go straight to human review.</div>
    </div>
  )
}

function AuthCard() {
  const qc = useQueryClient()
  const config = useQuery({ queryKey: ['auth-config'], queryFn: api.authConfig })
  const [flow, setFlow] = useState<{ flowId: string; userCode: string; verificationUri: string; expiresAt: number; interval: number } | null>(null)
  const [state, setState] = useState<string>('')
  const [error, setError] = useState<string>('')
  const [pat, setPat] = useState('')
  const [showPat, setShowPat] = useState(false)
  const [now, setNow] = useState(Date.now())
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const start = useMutation({
    mutationFn: api.deviceStart,
    onSuccess: (r) => {
      setError('')
      setState('pending')
      setFlow({ ...r, expiresAt: Date.now() + r.expiresIn * 1000 })
    },
    onError: (e: Error) => setError(e.message),
  })
  const patLogin = useMutation({
    mutationFn: () => api.pat(pat),
    onSuccess: () => { setPat(''); qc.invalidateQueries({ queryKey: ['me'] }) },
    onError: (e: Error) => setError(e.message),
  })

  useEffect(() => {
    if (!flow) return
    let interval = flow.interval
    let cancelled = false
    const poll = async () => {
      if (cancelled) return
      try {
        const r = await api.devicePoll(flow.flowId)
        if (r.status === 'authorized') {
          setFlow(null)
          setState('authorized')
          qc.invalidateQueries({ queryKey: ['me'] })
          return
        }
        if (r.status === 'slow_down') interval = (r.interval ?? interval) + 1
        if (['expired', 'denied', 'error'].includes(r.status)) {
          setFlow(null)
          setState(r.status)
          setError(r.error ?? r.status)
          return
        }
        setState(r.status)
      } catch (e) {
        setError((e as Error).message)
      }
      timer.current = setTimeout(poll, interval * 1000)
    }
    timer.current = setTimeout(poll, interval * 1000)
    return () => { cancelled = true; clearTimeout(timer.current) }
  }, [flow, qc])

  useEffect(() => {
    if (!flow) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [flow])

  const deviceEnabled = config.data?.deviceFlowEnabled
  return (
    <div className="auth-card">
      <h3><i className="codicon codicon-github" /> Sign in to GitHub Copilot</h3>
      <div className="small muted">
        Copilot investigates low-confidence extractions with validation tools and powers the chat. Your token is encrypted at rest and never sent to the browser.
      </div>
      {flow ? (
        <div className="col">
          <div className="small">1. Copy this code</div>
          <div className="user-code">{flow.userCode}</div>
          <div className="row">
            <button className="btn small" onClick={() => navigator.clipboard.writeText(flow.userCode)}><i className="codicon codicon-copy" /> Copy code</button>
            <a className="btn small primary" href={flow.verificationUri} target="_blank" rel="noreferrer"><i className="codicon codicon-link-external" /> 2. Open {flow.verificationUri.replace('https://', '')}</a>
          </div>
          <div className="row small muted">
            <i className="codicon codicon-loading spin" /> Waiting for authorization{state === 'slow_down' ? ' (slowing down)' : ''}… expires in {Math.max(0, Math.round((flow.expiresAt - now) / 1000))}s
            <span className="grow" />
            <button className="btn small" onClick={() => setFlow(null)}>Cancel</button>
          </div>
        </div>
      ) : (
        <button className="btn primary block" disabled={!deviceEnabled || start.isPending} onClick={() => start.mutate()}
          title={deviceEnabled ? '' : 'Device Flow needs a GitHub OAuth App client id (GitHub:ClientId). Use a PAT meanwhile.'}>
          <i className="codicon codicon-github" /> Sign in with GitHub (device code)
        </button>
      )}
      {!deviceEnabled && config.isSuccess && (
        <div className="small muted"><i className="codicon codicon-info" /> Device Flow is not configured on the server (missing OAuth App client id). Use a Personal Access Token below.</div>
      )}
      <div>
        <button className="btn small" onClick={() => setShowPat(!showPat)}>
          <i className={`codicon codicon-chevron-${showPat || !deviceEnabled ? 'down' : 'right'}`} /> Use a Personal Access Token instead
        </button>
      </div>
      {(showPat || !deviceEnabled) && (
        <form className="col" onSubmit={(e) => { e.preventDefault(); patLogin.mutate() }}>
          <input type="password" placeholder="github_pat_… (fine-grained, with Copilot Requests permission)" value={pat}
            onChange={(e) => setPat(e.target.value)} autoComplete="off" />
          <button className="btn" type="submit" disabled={!pat || patLogin.isPending}>
            <i className={`codicon codicon-${patLogin.isPending ? 'loading spin' : 'key'}`} /> Sign in with token
          </button>
        </form>
      )}
      {error && <div className="error-text"><i className="codicon codicon-error" /> {error}</div>}
    </div>
  )
}
