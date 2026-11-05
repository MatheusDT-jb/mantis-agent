import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import { Modal } from '../components/common'
import { locale, t } from '../i18n'
import { mcpJson, mcpUrl, vscodeAddCommand, vscodeInstallUrl } from '../mcpConfig'
import { useUi } from '../store'
import { MIN_PASSWORD, accountApi, errorText, type AccountMe, type GithubFlow } from './accountApi'
import { PasswordInput } from './Avatar'

export type AccountTab = 'profile' | 'password' | 'github' | 'devices' | 'delete'
type Tab = AccountTab
const TABS: { id: Tab; icon: string }[] = [
  { id: 'profile', icon: 'account' }, { id: 'password', icon: 'key' }, { id: 'github', icon: 'github' },
  { id: 'devices', icon: 'device-desktop' }, { id: 'delete', icon: 'trash' },
]

const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString(locale()) : '')
const message = errorText

/** Account settings (planning/12 §2.1, §4.6). `onChanged` refreshes /api/auth/me; `onSignedOut` returns to the sign-in page. */
export default function AccountModal({ me, initialTab = 'profile', onClose, onChanged, onSignedOut }: {
  me: AccountMe; initialTab?: Tab; onClose: () => void; onChanged: () => void; onSignedOut: () => void
}) {
  const [tab, setTab] = useState<Tab>(initialTab)
  return (
    <Modal icon="account" title={t('acct.title')} onClose={onClose}>
      <div className="account-tabs tabs" role="tablist">
        {TABS.map((x) => (
          <button key={x.id} role="tab" aria-selected={tab === x.id} className={`tab ${tab === x.id ? 'active' : ''}`} onClick={() => setTab(x.id)}
            data-testid={`account-tab-${x.id}`}>
            <i className={`codicon codicon-${x.icon}`} /> {t(`acct.tab.${x.id}`)}
          </button>
        ))}
      </div>
      {tab === 'profile' && <Profile me={me} onChanged={onChanged} />}
      {tab === 'password' && <ChangePassword />}
      {tab === 'github' && <GitHubLink me={me} onChanged={onChanged} />}
      {tab === 'devices' && <Devices />}
      {tab === 'delete' && <DeleteAccount onDeleted={onSignedOut} />}
    </Modal>
  )
}

function Profile({ me, onChanged }: { me: AccountMe; onChanged: () => void }) {
  const [name, setName] = useState(me.account?.name ?? '')
  const save = useMutation({ mutationFn: () => accountApi.updateProfile(name.trim()), onSuccess: onChanged })
  return (
    <form className="account-section" onSubmit={(e) => { e.preventDefault(); save.mutate() }}>
      <label className="auth-field">{t('acct.name')}
        <input type="text" value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} />
      </label>
      <label className="auth-field">{t('acct.email')}
        <input type="text" value={me.account?.email ?? ''} disabled />
        <span className="small muted">{t('acct.emailFixed')}</span>
      </label>
      {me.account?.createdAt && <div className="small muted">{t('acct.memberSince', { date: when(me.account.createdAt) })}</div>}
      {save.error && <div className="error-text"><i className="codicon codicon-error" /> {message(save.error)}</div>}
      <div className="row">
        <button className="btn primary" type="submit" disabled={save.isPending || !name.trim() || name.trim() === me.account?.name}>{t('acct.save')}</button>
        {save.isSuccess && <span className="small muted"><i className="codicon codicon-check" /> {t('acct.saved')}</span>}
      </div>
    </form>
  )
}

function ChangePassword() {
  const lang = useUi((s) => s.lang)
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState<string>()
  const change = useMutation({
    mutationFn: () => accountApi.changePassword(current, next, lang),
    onSuccess: () => { setCurrent(''); setNext(''); setConfirm('') },
    onError: (e) => setError(message(e)),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    setError(undefined)
    if (next.length < MIN_PASSWORD) return setError(t('acct.passwordTooShort', { n: MIN_PASSWORD }))
    if (next !== confirm) return setError(t('acct.passwordsDiffer'))
    change.mutate()
  }
  return (
    <form className="account-section" onSubmit={submit}>
      <PasswordInput value={current} onChange={setCurrent} label={t('acct.currentPassword')} autoComplete="current-password" />
      <PasswordInput value={next} onChange={setNext} label={t('acct.newPassword')} autoComplete="new-password" />
      <PasswordInput value={confirm} onChange={setConfirm} label={t('acct.confirmPassword')} autoComplete="new-password" />
      <div className="small muted">{t('acct.passwordHint', { n: MIN_PASSWORD })}</div>
      {error && <div className="error-text"><i className="codicon codicon-error" /> {error}</div>}
      {change.isSuccess && <div className="auth-note"><i className="codicon codicon-check" /> {t('acct.passwordChanged')}</div>}
      <div><button className="btn primary" type="submit" disabled={change.isPending}>{t('acct.changePassword')}</button></div>
    </form>
  )
}

function GitHubLink({ me, onChanged }: { me: AccountMe; onChanged: () => void }) {
  const [flow, setFlow] = useState<(GithubFlow & { expiresAt: number }) | null>(null)
  const [error, setError] = useState<string>()
  const [pat, setPat] = useState('')
  const [showPat, setShowPat] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const linked = !!me.github?.linked
  const copilot = me.copilot
  const config = useQuery({ queryKey: ['github-config'], queryFn: accountApi.githubConfig, enabled: !linked })
  const deviceEnabled = !!config.data?.deviceFlowEnabled

  const start = useMutation({
    mutationFn: accountApi.githubDeviceStart,
    onSuccess: (f) => { setError(undefined); setFlow({ ...f, expiresAt: Date.now() + f.expiresIn * 1000 }) },
    onError: (e) => setError(message(e)),
  })
  const linkPat = useMutation({
    mutationFn: () => accountApi.githubLinkPat(pat.trim()),
    onSuccess: () => { setPat(''); setError(undefined); onChanged() },
    onError: (e) => setError(message(e)),
  })
  const unlink = useMutation({ mutationFn: accountApi.githubUnlink, onSuccess: onChanged, onError: (e) => setError(message(e)) })
  const recheck = useMutation({ mutationFn: accountApi.githubRecheck, onSuccess: onChanged, onError: (e) => setError(message(e)) })

  useEffect(() => {
    if (!flow) return
    const state = { cancelled: false, interval: flow.interval }
    const poll = async () => {
      if (state.cancelled) return
      if (Date.now() > flow.expiresAt) { setFlow(null); return }
      try {
        const r = await accountApi.githubDevicePoll(flow.flowId)
        if (r.status === 'authorized') { setFlow(null); onChanged(); return }
        if (['expired', 'denied', 'error'].includes(r.status)) { setFlow(null); setError(r.error ?? r.status); return }
        if (r.status === 'slow_down') state.interval = r.interval ?? state.interval + 5
      } catch (e) {
        setFlow(null)
        setError(message(e))
        return
      }
      timer.current = setTimeout(poll, state.interval * 1000)
    }
    timer.current = setTimeout(poll, state.interval * 1000)
    return () => { state.cancelled = true; clearTimeout(timer.current) }
  }, [flow, onChanged])

  return (
    <div className="account-section">
      <div className="small muted">{t('acct.githubIntro')}</div>
      {linked ? (
        <div className="card">
          <div className="row"><i className="codicon codicon-github" /> <strong>{t('acct.githubLinked', { login: me.github?.login })}</strong></div>
          <div className="small">
            {copilot?.ok
              ? <><i className="codicon codicon-pass" /> {t('acct.copilotReady', { n: copilot.models.length })}</>
              : <><i className="codicon codicon-warning" /> {t('acct.copilotUnavailable', { detail: copilot?.detail ?? '—' })}</>}
          </div>
          <div className="row">
            <button className="btn small" disabled={recheck.isPending} onClick={() => recheck.mutate()}>
              <i className={`codicon codicon-${recheck.isPending ? 'loading spin' : 'refresh'}`} /> {t('acct.recheck')}
            </button>
            <button className="btn small danger" disabled={unlink.isPending} onClick={() => { if (confirm(t('acct.githubUnlinkConfirm'))) unlink.mutate() }}>
              <i className="codicon codicon-debug-disconnect" /> {t('acct.githubUnlink')}
            </button>
          </div>
        </div>
      ) : flow ? (
        <div className="col">
          <div className="small">{t('copilot.copyThisCode')}</div>
          <div className="user-code">{flow.userCode}</div>
          <div className="row">
            <button className="btn small" onClick={() => navigator.clipboard.writeText(flow.userCode)}><i className="codicon codicon-copy" /> {t('copilot.copyCode')}</button>
            <a className="btn small primary" href={flow.verificationUri} target="_blank" rel="noreferrer">
              <i className="codicon codicon-link-external" /> {t('copilot.open', { url: flow.verificationUri.replace('https://', '') })}
            </a>
            <span className="grow" />
            <button className="btn small" onClick={() => setFlow(null)}>{t('common.cancel')}</button>
          </div>
          <div className="row small muted"><i className="codicon codicon-loading spin" /> {t('acct.githubWaiting')}</div>
        </div>
      ) : (
        <>
          <div className="small">{t('acct.githubNotLinked')}</div>
          <div>
            <button className="btn primary" disabled={start.isPending || !deviceEnabled} onClick={() => start.mutate()} data-testid="github-link">
              <i className="codicon codicon-github" /> {t('acct.githubLink')}
            </button>
          </div>
          {!deviceEnabled && config.isSuccess && <div className="small muted"><i className="codicon codicon-info" /> {t('copilot.deviceNotConfigured')}</div>}
          {deviceEnabled && (
            <div>
              <button className="btn small" onClick={() => setShowPat(!showPat)}>
                <i className={`codicon codicon-chevron-${showPat ? 'down' : 'right'}`} /> {t('copilot.usePat')}
              </button>
            </div>
          )}
          {(showPat || (!deviceEnabled && config.isSuccess)) && (
            <form className="col" onSubmit={(e) => { e.preventDefault(); linkPat.mutate() }}>
              <input type="password" placeholder={t('copilot.patPlaceholder')} value={pat} onChange={(e) => setPat(e.target.value)} autoComplete="off" />
              <div>
                <button className="btn" type="submit" disabled={!pat.trim() || linkPat.isPending}>
                  <i className={`codicon codicon-${linkPat.isPending ? 'loading spin' : 'key'}`} /> {t('acct.githubLinkToken')}
                </button>
              </div>
            </form>
          )}
        </>
      )}
      {error && <div className="error-text"><i className="codicon codicon-error" /> {error}</div>}
    </div>
  )
}

function Devices() {
  const qc = useQueryClient()
  const devices = useQuery({ queryKey: ['account', 'devices'], queryFn: accountApi.devices })
  const revoke = useMutation({ mutationFn: accountApi.revokeDevice, onSuccess: () => qc.invalidateQueries({ queryKey: ['account', 'devices'] }) })
  return (
    <div className="account-section">
      <VsCodeMcp />
      <div className="small muted">{t('acct.devicesIntro')}</div>
      {devices.isLoading && <div className="small muted"><i className="codicon codicon-loading spin" /></div>}
      {devices.error && <div className="error-text">{message(devices.error)}</div>}
      {devices.data?.length === 0 && <div className="small">{t('acct.devicesNone')}</div>}
      {devices.data?.map((d) => (
        <div className="device-row" key={d.id} data-testid="device-row">
          <i className={`codicon codicon-${d.client === 'mantis-cli' ? 'terminal' : /vscode\.dev\//.test(d.client ?? '') ? 'vscode' : 'plug'}`} />
          <div className="grow">
            <strong>{d.clientName}</strong>
            <div className="small muted">
              {t('acct.deviceApproved', { date: when(d.approvedAt) })}
              {d.lastUsedAt && ` · ${t('acct.deviceLastUsed', { date: when(d.lastUsedAt) })}`}
              {d.lastIp && ` · ${t('acct.deviceFrom', { ip: d.lastIp })}`}
            </div>
            <div className="small muted">{d.scopes.filter((s) => s !== 'openid').map((s) => t(`scope.${s}`)).join(' · ')}</div>
          </div>
          <button className="btn small danger" disabled={revoke.isPending}
            onClick={() => { if (confirm(t('acct.revokeConfirm', { name: d.clientName }))) revoke.mutate(d.id) }}>
            {t('acct.revoke')}
          </button>
        </div>
      ))}
    </div>
  )
}

/** Connect VS Code to the Mantis MCP server (planning/12 §6.1). OAuth first: the entry holds only the URL, and VS Code
 * opens the browser to sign in and approve on first use (it then shows in the list below). An access token is the
 * fallback for clients without OAuth. */
function VsCodeMcp() {
  const qc = useQueryClient()
  const status = useQuery({ queryKey: ['status'], queryFn: api.status })
  const [fallback, setFallback] = useState(false)
  const tokens = useQuery({ queryKey: ['tokens'], queryFn: api.tokens, enabled: fallback })
  const [token, setToken] = useState<string>()
  const [copied, setCopied] = useState('')
  const create = useMutation({
    mutationFn: () => api.createToken(t('acct.mcpTokenName'), tokens.data?.presets['mcp-workflow'] ?? [], tokens.data?.defaultDays ?? 30),
    onSuccess: (r) => { setToken(r.token); qc.invalidateQueries({ queryKey: ['tokens'] }) },
  })
  const url = status.data ? mcpUrl(status.data) : undefined
  const copy = async (text: string, what: string) => {
    await navigator.clipboard.writeText(text)
    setCopied(what)
    setTimeout(() => setCopied(''), 1500)
  }
  const download = (u: string, withToken: boolean) => {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([mcpJson(u, withToken)], { type: 'application/json' }))
    a.download = 'mcp.json'
    a.click()
    URL.revokeObjectURL(a.href)
  }
  const buttons = (u: string, withToken: boolean) => {
    const id = withToken ? 'mcp-token-' : 'mcp-'
    return (
      <div className="row">
        <a className={`btn small ${withToken ? '' : 'primary'}`} href={vscodeInstallUrl(u, false, withToken)} data-testid={`${id}install-vscode`}>
          <i className="codicon codicon-vscode" /> {t('acct.mcpInstall')}
        </a>
        <a className="btn small" href={vscodeInstallUrl(u, true, withToken)} data-testid={`${id}install-insiders`}>
          <i className="codicon codicon-vscode-insiders" /> {t('acct.mcpInstallInsiders')}
        </a>
        <button className="btn small" onClick={() => download(u, withToken)} data-testid={`${id}download`}>
          <i className="codicon codicon-desktop-download" /> {t('acct.mcpDownload')}
        </button>
        <button className="btn small" onClick={() => copy(vscodeAddCommand(u, withToken), `${id}command`)} title={t('acct.mcpCommandHint')} data-testid={`${id}copy-command`}>
          <i className={`codicon codicon-${copied === `${id}command` ? 'check' : 'terminal'}`} /> {copied === `${id}command` ? t('tokens.copied') : t('acct.mcpCommand')}
        </button>
      </div>
    )
  }
  return (
    <div className="mcp-connect" data-testid="mcp-vscode">
      <div className="row"><i className="codicon codicon-vscode" /> <strong>{t('acct.mcpTitle')}</strong></div>
      <div className="small muted">{t('acct.mcpIntro')}</div>
      {status.isLoading && <div className="small muted"><i className="codicon codicon-loading spin" /></div>}
      {url === null && <div className="small"><i className="codicon codicon-info" /> {t('acct.mcpDisabled')}</div>}
      {url && (
        <>
          <ol className="mcp-steps">
            <li>
              <div>{t('acct.mcpStep1')}</div>
              {buttons(url, false)}
            </li>
            <li>{t('acct.mcpStep2')}</li>
          </ol>
          <div className="small muted">{t('acct.mcpServer')} <code className="mono">{url}</code></div>
          <details className="mcp-fallback" data-testid="mcp-token-fallback" onToggle={(e) => setFallback((e.target as HTMLDetailsElement).open)}>
            <summary className="small">{t('acct.mcpTokenTitle')}</summary>
            <div className="small muted">{t('acct.mcpTokenIntro')}</div>
            {token ? (
              <div className="token-created" data-testid="mcp-token">
                <div className="row small"><i className="codicon codicon-warning" /> <strong>{t('tokens.copyNow')}</strong></div>
                <div className="row">
                  <code className="mono grow token-value">{token}</code>
                  <button className="btn small" onClick={() => copy(token, 'token')}>
                    <i className={`codicon codicon-${copied === 'token' ? 'check' : 'copy'}`} /> {copied === 'token' ? t('tokens.copied') : t('tokens.copy')}
                  </button>
                </div>
              </div>
            ) : (
              <div className="row">
                <button className="btn small" data-testid="mcp-create-token" disabled={create.isPending || !tokens.data} onClick={() => create.mutate()}>
                  <i className={`codicon codicon-${create.isPending ? 'loading spin' : 'key'}`} /> {t('acct.mcpCreateToken')}
                </button>
                <span className="small muted">{t('acct.mcpHaveToken')}</span>
              </div>
            )}
            {create.error && <div className="error-text"><i className="codicon codicon-error" /> {message(create.error)}</div>}
            {buttons(url, true)}
          </details>
        </>
      )}
    </div>
  )
}

function DeleteAccount({ onDeleted }: { onDeleted: () => void }) {
  const [password, setPassword] = useState('')
  const del = useMutation({ mutationFn: () => accountApi.deleteAccount(password), onSuccess: onDeleted })
  return (
    <form className="account-section danger-zone" onSubmit={(e) => { e.preventDefault(); del.mutate() }}>
      <div className="small">{t('acct.deleteIntro')}</div>
      <PasswordInput value={password} onChange={setPassword} label={t('acct.deleteConfirm')} autoComplete="current-password" />
      {del.error && <div className="error-text"><i className="codicon codicon-error" /> {message(del.error)}</div>}
      <div><button className="btn danger" type="submit" disabled={!password || del.isPending}><i className="codicon codicon-trash" /> {t('acct.deleteButton')}</button></div>
    </form>
  )
}
