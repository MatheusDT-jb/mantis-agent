import { useEffect, useState } from 'react'
import { MantisMark } from '../components/MantisMark'
import { t } from '../i18n'
import { accountApi, errorText, type AccountApiError, type AccountMe, type AuthorizationRequest } from './accountApi'
import './strings'
import './account.css'

/**
 * Consent page of an MCP client's sign-in (`<app>/authorize?client_id=…`, planning/12 §4.3, §6.1). The client (VS Code)
 * opened the browser here; the user is signed in. Approving sends the browser back to the client with a code that only
 * the client can exchange (PKCE); its tokens work on the MCP endpoint only.
 */
export default function AuthorizeConsent({ me, onDone }: { me: AccountMe; onDone: () => void }) {
  const [query] = useState(() => window.location.search)
  const [request, setRequest] = useState<AuthorizationRequest>()
  const [copilot, setCopilot] = useState(false)
  const [result, setResult] = useState<'approved' | 'denied'>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  useEffect(() => {
    accountApi.describeAuthorization(query).then(setRequest, (e: AccountApiError) =>
      setError(e.status === 400 ? t('authz.invalid') : errorText(e)))
  }, [query])

  const decide = async (approve: boolean) => {
    setBusy(true)
    setError(undefined)
    try {
      const { redirect } = await accountApi.decideAuthorization(query, approve, copilot)
      // The request can't be approved twice: don't leave it in the address.
      window.history.replaceState(null, '', window.location.pathname)
      setResult(approve ? 'approved' : 'denied')
      window.location.assign(redirect)
    } catch (e) {
      setError((e as AccountApiError).status === 400 ? t('authz.invalid') : errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const back = request ? new URL(request.redirectUri).host : ''
  return (
    <div className="auth-page" data-testid="authorize-consent">
      <div className="auth-box">
        <div className="auth-brand"><MantisMark size={28} /> {t('authz.title')}</div>
        <div className="small muted">{t('device.signedInAs', { email: me.account?.email })}</div>
        {result ? (
          <>
            <div className={`auth-note ${result === 'denied' ? 'warn' : ''}`} role="status" data-testid="authorize-result">
              <i className={`codicon codicon-${result === 'approved' ? 'pass' : 'circle-slash'}`} />{' '}
              {t(`authz.${result}`, { client: request?.clientName ?? '' })}
            </div>
            <button className="btn block" onClick={onDone}><i className="codicon codicon-home" /> Mantis</button>
          </>
        ) : request ? (
          <>
            <h2>{t('authz.wantsAccess', { client: request.clientName })}</h2>
            {request.clientHost && (
              <div className="small muted"><i className="codicon codicon-verified" /> {t('authz.identifiedBy', { host: request.clientHost })}</div>
            )}
            <div className="small">{t('authz.willBeAble')}</div>
            <ul className="scope-list small">
              {request.scopes.map((s) => <li key={s}>{t(`scope.${s}`)}</li>)}
            </ul>
            {request.copilotOffered && (
              <label className="row small" style={{ alignItems: 'flex-start' }}>
                <input type="checkbox" checked={copilot} onChange={(e) => setCopilot(e.target.checked)} data-testid="authorize-copilot" />
                <span>{t('authz.copilot')}</span>
              </label>
            )}
            <div className="small muted">{t('authz.onlyMcp')}</div>
            <div className="auth-note warn"><i className="codicon codicon-warning" /> {t('authz.warning', { client: request.clientName, host: back })}</div>
            {error && <div className="error-text" role="alert"><i className="codicon codicon-error" /> {error}</div>}
            <div className="row">
              <button className="btn grow" disabled={busy} onClick={() => decide(false)} data-testid="authorize-deny">
                <i className="codicon codicon-close" /> {t('device.deny')}
              </button>
              <button className="btn primary grow" disabled={busy} onClick={() => decide(true)} data-testid="authorize-approve">
                <i className="codicon codicon-check" /> {t('device.approve')}
              </button>
            </div>
          </>
        ) : error ? (
          <>
            <div className="error-text" role="alert"><i className="codicon codicon-error" /> {error}</div>
            <button className="btn block" onClick={onDone}><i className="codicon codicon-home" /> Mantis</button>
          </>
        ) : (
          <div className="small muted"><i className="codicon codicon-loading spin" /></div>
        )}
      </div>
    </div>
  )
}
