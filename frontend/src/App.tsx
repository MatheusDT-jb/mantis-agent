import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Group, Panel, Separator } from 'react-resizable-panels'
import { api, ApiError } from './api'
import { useUi } from './store'
import { useRunHub, useSettingsSync } from './hooks'
import DocumentsPanel from './components/DocumentsPanel'
import GoldenPanel from './components/GoldenPanel'
import CopilotPanel from './components/CopilotPanel'
import CompletionModal from './components/CompletionModal'
import ReviewModal from './components/ReviewModal'
import SettingsModal from './components/SettingsModal'
import RecordModal from './components/RecordModal'
import TelemetryModal from './components/TelemetryModal'
import Tour from './components/Tour'
import AccessTokensModal from './components/AccessTokensModal'
import { StatusIcon } from './components/common'
import { MantisMark } from './components/MantisMark'
import { t } from './i18n'

export default function App() {
  const theme = useUi((s) => s.theme)
  const toggleTheme = useUi((s) => s.toggleTheme)
  const currentRunId = useUi((s) => s.currentRunId)
  const setCompletionRunId = useUi((s) => s.setCompletionRunId)
  const setTelemetryOpen = useUi((s) => s.setTelemetryOpen)
  const lang = useUi((s) => s.lang)
  const setLang = useUi((s) => s.setLang)
  const setTourOpen = useUi((s) => s.setTourOpen)
  const qc = useQueryClient()

  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  const status = useQuery({ queryKey: ['status'], queryFn: api.status, refetchInterval: 15000 })
  const me = useQuery({ queryKey: ['me'], queryFn: api.me })
  const signedIn = !!me.data?.authenticated
  // Run settings follow the user across browsers and the mantis CLI (stored server-side per user).
  useSettingsSync(signedIn)
  const run = useQuery({ queryKey: ['run', currentRunId], queryFn: () => api.run(currentRunId!), enabled: !!currentRunId && signedIn })
  const [tokensOpen, setTokensOpen] = useState(false)

  // Every API call needs a signed-in user: when one comes back 401, refresh who is signed in (the panels follow).
  useEffect(() => {
    const onUnauthorized = () => qc.invalidateQueries({ queryKey: ['me'] })
    window.addEventListener('mantis:unauthorized', onUnauthorized)
    return () => window.removeEventListener('mantis:unauthorized', onUnauthorized)
  }, [qc])
  const setCurrentRunId = useUi((s) => s.setCurrentRunId)

  // A run remembered by the browser may not exist anymore (e.g. the "no data" environment is wiped at every start).
  useEffect(() => {
    if (run.error instanceof ApiError && run.error.status === 404) setCurrentRunId(undefined)
  }, [run.error, setCurrentRunId])

  // Deep link `/?run=<id>` (e.g. ui_url returned to MCP clients): open that run, then tidy the address bar.
  const setRightTab = useUi((s) => s.setRightTab)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const linked = params.get('run')
    if (!linked) return
    setCurrentRunId(linked)
    setRightTab('dashboard')
    params.delete('run')
    const q = params.toString()
    window.history.replaceState(null, '', `${window.location.pathname}${q ? `?${q}` : ''}${window.location.hash}`)
  }, [setCurrentRunId, setRightTab])

  useRunHub(currentRunId, {
    onEvent: () => qc.invalidateQueries({ queryKey: ['run', currentRunId] }),
    onCompleted: () => {
      qc.invalidateQueries({ queryKey: ['run', currentRunId] })
      qc.invalidateQueries({ queryKey: ['chat', currentRunId] })
      qc.invalidateQueries({ queryKey: ['reviews', currentRunId] })
      setCompletionRunId(currentRunId)
    },
  })

  const w = status.data?.worker
  const copilotOnlyEnv = status.data?.models === 'Copilot'
  const pipelineMode = useUi((s) => s.pipelineMode)
  const setPipelineMode = useUi((s) => s.setPipelineMode)
  // Without local models the hybrid pipeline cannot run: switch the remembered choice to Copilot-only.
  useEffect(() => {
    if (copilotOnlyEnv && pipelineMode !== 'copilot') setPipelineMode('copilot')
  }, [copilotOnlyEnv, pipelineMode, setPipelineMode])

  return (
    <div className="app">
      <header className="titlebar">
        <div className="brand">
          <MantisMark size={22} />
          Mantis
          <span className="small" style={{ opacity: 0.7, fontWeight: 400 }}>· {t('header.subtitle')}</span>
        </div>
        {run.data && (
          <div className="run-pill" title={t('header.currentRun')}>
            <StatusIcon status={runStatusToStep(run.data.status)} /> {t('header.run', { id: run.data.shortId, status: run.data.status })}
          </div>
        )}
        <div className="spacer" />
        <button className="icon-btn lang-btn" title={t('lang.toggle')} onClick={() => setLang(lang === 'pt' ? 'en' : 'pt')} data-tour="lang">
          <i className="codicon codicon-globe" /> {t('lang.name')}
        </button>
        <button className="icon-btn" title={t('header.tour')} aria-label={t('header.tour')} onClick={() => setTourOpen(true)} data-tour="tour">
          <i className="codicon codicon-question" />
        </button>
        <button className="icon-btn" title={t('header.telemetry')} onClick={() => setTelemetryOpen(true)} data-tour="telemetry" disabled={!signedIn}>
          <i className="codicon codicon-graph" />
        </button>
        <button className="icon-btn" title={t('header.theme')} onClick={toggleTheme}>
          <i className={`codicon codicon-${theme === 'light' ? 'color-mode' : 'lightbulb'}`} />
        </button>
        <a className="icon-btn" href="/scalar" target="_blank" rel="noreferrer" title={t('header.api')}>
          <i className="codicon codicon-plug" />
        </a>
        {signedIn && (
          <button className="icon-btn" title={t('tokens.title')} aria-label={t('tokens.title')} data-action="access-tokens" onClick={() => setTokensOpen(true)}>
            <i className="codicon codicon-key" />
          </button>
        )}
        {me.data?.authenticated ? (
          <div className="user">
            {me.data.avatarUrl && <img src={me.data.avatarUrl} alt="" />}
            {me.data.login}
          </div>
        ) : (
          <div className="user small" style={{ opacity: 0.8 }}><i className="codicon codicon-account" /> {t('header.notSignedIn')}</div>
        )}
      </header>

      <Group orientation="horizontal" className="workspace">
        <Panel defaultSize="27%" minSize="18%">
          <DocumentsPanel />
        </Panel>
        <Separator className="separator" />
        <Panel defaultSize="30%" minSize="18%">
          <GoldenPanel />
        </Panel>
        <Separator className="separator" />
        <Panel defaultSize="43%" minSize="26%">
          <CopilotPanel me={me.data} run={run.data} />
        </Panel>
      </Group>

      <footer className="statusbar">
        <span className="item"><i className="codicon codicon-server-environment" /> {t('status.mode', { mode: status.data?.mode ?? '…' })}{status.data?.mode === 'Dev' && status.data?.data ? ` · ${status.data.data === 'Clean' ? t('status.noData') : t('status.initialData')}` : ''}</span>
        <span className="item"><i className="codicon codicon-database" /> {status.data?.db ?? '…'}</span>
        <span className="item"><i className="codicon codicon-archive" /> {status.data?.blob ?? '…'}</span>
        <span className="item" title={w?.ollama}>
          <i className={`codicon codicon-${w?.status === 'ok' ? 'check' : 'warning'}`} /> {w ? t('status.workerOk', { status: w.status }) : t('status.workerOffline')}
        </span>
        <span className="item" title={copilotOnlyEnv ? t('status.copilotOnlyTitle') : t('status.localLlm')}>
          <i className="codicon codicon-hubot" /> {copilotOnlyEnv ? t('status.copilotOnly') : w?.model ?? '—'}
        </span>
        <span className="spacer" />
        <span className="item">
          <i className="codicon codicon-copilot" /> {me.data?.copilot?.ok ? t('status.copilotReady') : me.data?.authenticated ? t('status.copilotUnavailable') : t('status.copilotSignedOut')}
        </span>
      </footer>

      <CompletionModal />
      <ReviewModal />
      <SettingsModal />
      <RecordModal />
      <TelemetryModal />
      {signedIn && <Tour />}
      {tokensOpen && <AccessTokensModal onClose={() => setTokensOpen(false)} />}
    </div>
  )
}

function runStatusToStep(s: string) {
  if (s === 'completed') return 'success'
  if (s === 'failed' || s === 'cancelled') return 'failed'
  if (s === 'awaiting_client') return 'awaiting_client'
  if (s === 'running' || s === 'finalizing' || s === 'queued') return 'running'
  return 'queued'
}
