import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import { useUi } from '../store'
import type { Me, RunContainer, RunDetail } from '../types'
import Dashboard from './Dashboard'
import Chat from './Chat'
import { t } from '../i18n'

/** Dashboard and chat of the current run. Copilot comes from the GitHub account linked to the Mantis account. */
export default function CopilotPanel({ me, run, container }: { me: Me; run?: RunDetail; container?: RunContainer }) {
  const { rightTab, setRightTab } = useUi()

  return (
    <div className="panel">
      <div className="panel-header">
        <span className="title"><i className="codicon codicon-copilot" /> Copilot</span>
        <div className="tabs" role="tablist">
          <button className={`tab ${rightTab === 'dashboard' ? 'active' : ''}`} onClick={() => setRightTab('dashboard')}>
            <i className="codicon codicon-dashboard" /> {t('copilot.tabDashboard')}
          </button>
          <button className={`tab ${rightTab === 'chat' ? 'active' : ''}`} onClick={() => setRightTab('chat')}>
            <i className="codicon codicon-comment-discussion" /> {t('copilot.tabChat')}
          </button>
        </div>
      </div>
      <div className="panel-body">
        {rightTab === 'dashboard' ? (
          <>
            {me.github?.linked ? <CopilotStatusBar me={me} /> : <LinkGitHubCard />}
            <Dashboard run={run} container={container} />
          </>
        ) : (
          <Chat run={run} />
        )}
      </div>
    </div>
  )
}

function LinkGitHubCard() {
  const setAccountTab = useUi((s) => s.setAccountTab)
  return (
    <div className="auth-card" data-testid="link-github-card">
      <h3><i className="codicon codicon-github" /> {t('copilot.linkTitle')}</h3>
      <div className="small muted">{t('copilot.linkIntro')}</div>
      <button className="btn primary block" onClick={() => setAccountTab('github')}>
        <i className="codicon codicon-github" /> {t('copilot.linkButton')}
      </button>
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
        <strong className="grow">{t('copilot.signedInUnavailable', { login: me.github?.login })}</strong>
        <button className="btn small" onClick={() => recheck.mutate()} disabled={recheck.isPending}>{t('copilot.recheck')}</button>
      </div>
      <div className="small muted">{t('copilot.runsStillWork', { detail: me.copilot?.detail ?? t('copilot.notChecked') })}</div>
    </div>
  )
}