import { useCallback, useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Group, Panel, Separator } from 'react-resizable-panels'
import { api, ApiError } from './api'
import { useUi } from './store'
import { useRunHub, useSettingsSync } from './hooks'
import type { Me } from './types'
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
import RunBar from './components/RunBar'
import { MantisMark } from './components/MantisMark'
import AuthScreen from './account/AuthScreen'
import DeviceApproval from './account/DeviceApproval'
import AccountMenu from './account/AccountMenu'
import AccountModal from './account/AccountModal'
import { isAuthorizePage, isDevicePage } from './account/helpers'
import AuthorizeConsent from './account/AuthorizeConsent'
import './account/strings'
import './account/account.css'
import { t } from './i18n'

/**
 * Every screen needs a Mantis account (planning/12 §2): signed out, the sign-in page; on /device, the device-flow
 * approval page (the mantis CLI's sign-in); on /authorize, the consent page of an MCP client's sign-in; otherwise the workspace.
 */
export default function App() {
  const theme = useUi((s) => s.theme)
  const qc = useQueryClient()
  const [devicePage, setDevicePage] = useState(isDevicePage)
  const [authorizePage, setAuthorizePage] = useState(isAuthorizePage)

  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  const me = useQuery({ queryKey: ['me'], queryFn: api.me })

  // Another account may sign in next in this browser: nothing cached from this one stays (except `me`, which this
  // component observes: removing it would leave the observer on a dropped query).
  const switchAccount = useCallback((account: Me) => {
    qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' })
    qc.setQueryData<Me>(['me'], account)
  }, [qc])
  const signedOut = useCallback(() => switchAccount({ authenticated: false }), [switchAccount])

  if (me.isPending) return <div className="auth-page"><i className="codicon codicon-loading spin" /></div>
  if (!me.data?.authenticated) return <AuthScreen onSignedIn={switchAccount} />
  if (devicePage)
    return <DeviceApproval me={me.data} onDone={() => { window.history.replaceState(null, '', '/'); setDevicePage(false) }} />
  if (authorizePage)
    return <AuthorizeConsent me={me.data} onDone={() => { window.history.replaceState(null, '', '/'); setAuthorizePage(false) }} />
  return <Workspace me={me.data} onSignedOut={signedOut} />
}

function Workspace({ me, onSignedOut }: { me: Me; onSignedOut: () => void }) {
  const theme = useUi((s) => s.theme)
  const toggleTheme = useUi((s) => s.toggleTheme)
  const currentRunId = useUi((s) => s.currentRunId)
  const executionId = useUi((s) => s.executionId)
  const setViewedExecutionId = useUi((s) => s.setViewedExecutionId)
  const setCompletionRunId = useUi((s) => s.setCompletionRunId)
  const setTelemetryOpen = useUi((s) => s.setTelemetryOpen)
  const lang = useUi((s) => s.lang)
  const setLang = useUi((s) => s.setLang)
  const setTourOpen = useUi((s) => s.setTourOpen)
  const accountTab = useUi((s) => s.accountTab)
  const setAccountTab = useUi((s) => s.setAccountTab)
  const qc = useQueryClient()

  const status = useQuery({ queryKey: ['status'], queryFn: api.status, refetchInterval: 15000 })
  useSettingsSync(true)
  // The selected run (planning/13): its documents, golden set and executions; the dashboard shows one execution.
  const runs = useQuery({ queryKey: ['runs'], queryFn: () => api.runs() })
  const container = useQuery({ queryKey: ['runContainer', currentRunId], queryFn: () => api.runDetail(currentRunId!), enabled: !!currentRunId })
  const viewedId = executionId ?? container.data?.executions[0]?.id
  const run = useQuery({ queryKey: ['run', viewedId], queryFn: () => api.run(viewedId!), enabled: !!viewedId })
  useEffect(() => { setViewedExecutionId(viewedId) }, [viewedId, setViewedExecutionId])
  const [tokensOpen, setTokensOpen] = useState(false)
  const refreshMe = useCallback(() => { void qc.invalidateQueries({ queryKey: ['me'] }) }, [qc])

  // A call that comes back 401 means the session ended (expired, password changed elsewhere): back to sign-in.
  useEffect(() => {
    window.addEventListener('mantis:unauthorized', refreshMe)
    return () => window.removeEventListener('mantis:unauthorized', refreshMe)
  }, [refreshMe])
  const setCurrentRunId = useUi((s) => s.setCurrentRunId)

  // A run remembered by the browser may not exist anymore (e.g. the "no data" environment is wiped at every start).
  useEffect(() => {
    if (container.error instanceof ApiError && container.error.status === 404) setCurrentRunId(undefined)
  }, [container.error, setCurrentRunId])
  // Nothing selected: open the most recently changed run.
  useEffect(() => {
    if (!currentRunId && runs.data?.length) setCurrentRunId(runs.data[0].id)
  }, [currentRunId, runs.data, setCurrentRunId])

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

  useRunHub(viewedId, {
    onEvent: () => {
      qc.invalidateQueries({ queryKey: ['run', viewedId] })
      qc.invalidateQueries({ queryKey: ['runContainer', currentRunId] })
    },
    onCompleted: () => {
      qc.invalidateQueries({ queryKey: ['run', viewedId] })
      qc.invalidateQueries({ queryKey: ['runContainer', currentRunId] })
      qc.invalidateQueries({ queryKey: ['runs'] })
      qc.invalidateQueries({ queryKey: ['chat', viewedId] })
      qc.invalidateQueries({ queryKey: ['reviews', viewedId] })
      setCompletionRunId(viewedId)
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
        <RunBar runs={runs.data} container={container.data} execution={run.data} />
        <div className="spacer" />
        <button className="icon-btn lang-btn" title={t('lang.toggle')} onClick={() => setLang(lang === 'pt' ? 'en' : 'pt')} data-tour="lang">
          <i className="codicon codicon-globe" /> {t('lang.name')}
        </button>
        <button className="icon-btn" title={t('header.tour')} aria-label={t('header.tour')} onClick={() => setTourOpen(true)} data-tour="tour">
          <i className="codicon codicon-question" />
        </button>
        <button className="icon-btn" title={t('header.telemetry')} onClick={() => setTelemetryOpen(true)} data-tour="telemetry">
          <i className="codicon codicon-graph" />
        </button>
        <button className="icon-btn" title={t('header.theme')} onClick={toggleTheme}>
          <i className={`codicon codicon-${theme === 'light' ? 'color-mode' : 'lightbulb'}`} />
        </button>
        <a className="icon-btn" href="/scalar" target="_blank" rel="noreferrer" title={t('header.api')}>
          <i className="codicon codicon-plug" />
        </a>
        <button className="icon-btn" title={t('tokens.title')} aria-label={t('tokens.title')} data-action="access-tokens" onClick={() => setTokensOpen(true)}>
          <i className="codicon codicon-key" />
        </button>
        <AccountMenu me={me} onOpenAccount={() => setAccountTab('profile')} onSignedOut={onSignedOut} />
      </header>

      <Group orientation="horizontal" className="workspace">
        <Panel defaultSize="27%" minSize="18%">
          <DocumentsPanel container={container.data} />
        </Panel>
        <Separator className="separator" />
        <Panel defaultSize="30%" minSize="18%">
          <GoldenPanel container={container.data} />
        </Panel>
        <Separator className="separator" />
        <Panel defaultSize="43%" minSize="26%">
          <CopilotPanel me={me} run={run.data} container={container.data} />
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
          <i className="codicon codicon-copilot" /> {me.copilot?.ok ? t('status.copilotReady') : me.github?.linked ? t('status.copilotUnavailable') : t('status.copilotSignedOut')}
        </span>
      </footer>

      <CompletionModal />
      <ReviewModal />
      <SettingsModal />
      <RecordModal />
      <TelemetryModal />
      <Tour />
      {tokensOpen && <AccessTokensModal onClose={() => setTokensOpen(false)} />}
      {accountTab && (
        <AccountModal me={me} initialTab={accountTab} onClose={() => setAccountTab(null)} onChanged={refreshMe}
          onSignedOut={() => { setAccountTab(null); onSignedOut() }} />
      )}
    </div>
  )
}
