import { useState, type FormEvent } from 'react'
import { MantisMark } from '../components/MantisMark'
import { locale, t } from '../i18n'
import { accountApi, errorText, normalizeUserCode, type AccountMe, type DeviceRequest } from './accountApi'
import './strings'
import './account.css'

/** The verification page of the device flow (`<app>/device?user_code=…`, planning/12 §4.2). The user is signed in. */
export default function DeviceApproval({ me, onDone }: { me: AccountMe; onDone: () => void }) {
  const initial = normalizeUserCode(new URLSearchParams(window.location.search).get('user_code') ?? '')
  const [code, setCode] = useState(initial)
  const [request, setRequest] = useState<DeviceRequest>()
  const [result, setResult] = useState<'approved' | 'denied'>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const lookup = async (e?: FormEvent) => {
    e?.preventDefault()
    setBusy(true)
    setError(undefined)
    try {
      setRequest(await accountApi.deviceRequest(code))
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const decide = async (approve: boolean) => {
    if (!request) return
    setBusy(true)
    setError(undefined)
    try {
      await accountApi.decideDevice(request.userCode, approve)
      // A used code entered again counts as leaked and signs that device out: don't leave it in the address.
      window.history.replaceState(null, '', window.location.pathname)
      setResult(approve ? 'approved' : 'denied')
    } catch (err) {
      setError(errorText(err))
      setRequest(undefined)
    } finally {
      setBusy(false)
    }
  }

  const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString(locale()) : '')

  return (
    <div className="auth-page" data-testid="device-approval">
      <div className="auth-box">
        <div className="auth-brand"><MantisMark size={28} /> {t('device.title')}</div>
        <div className="small muted">{t('device.signedInAs', { email: me.account?.email })}</div>
        {result ? (
          <>
            <div className={`auth-note ${result === 'denied' ? 'warn' : ''}`} role="status">
              <i className={`codicon codicon-${result === 'approved' ? 'pass' : 'circle-slash'}`} /> {t(`device.${result}`)}
            </div>
            <button className="btn block" onClick={onDone}><i className="codicon codicon-home" /> Mantis</button>
          </>
        ) : request ? (
          <>
            <h2>{t('device.wantsAccess', { client: request.clientName })}</h2>
            <div className="user-code">{request.userCode}</div>
            <div className="small">{t('device.willBeAble')}</div>
            <ul className="scope-list small">
              {request.scopes.filter((s) => s !== 'openid').map((s) => <li key={s}>{t(`scope.${s}`)}</li>)}
            </ul>
            {(request.requestedAt || request.requestedFromIp) && (
              <div className="small muted">
                {request.requestedAt && t('device.requested', { date: when(request.requestedAt) })}
                {request.requestedFromIp && ` ${t('device.from', { ip: request.requestedFromIp })}`}
              </div>
            )}
            {request.mcpOnly && <div className="small muted" data-testid="device-mcp-only"><i className="codicon codicon-plug" /> {t('device.mcpOnly')}</div>}
            <div className="auth-note warn"><i className="codicon codicon-warning" /> {t('device.warning')}</div>
            {error && <div className="error-text" role="alert"><i className="codicon codicon-error" /> {error}</div>}
            <div className="row">
              <button className="btn grow" disabled={busy} onClick={() => decide(false)}><i className="codicon codicon-close" /> {t('device.deny')}</button>
              <button className="btn primary grow" disabled={busy} onClick={() => decide(true)}><i className="codicon codicon-check" /> {t('device.approve')}</button>
            </div>
          </>
        ) : (
          <form onSubmit={lookup}>
            <div className="small muted">{t('device.intro')}</div>
            <label className="auth-field">{t('device.code')}
              <input type="text" className="user-code" value={code} onChange={(e) => setCode(normalizeUserCode(e.target.value))}
                placeholder="XXXX-XXXX" autoComplete="off" autoFocus spellCheck={false} inputMode="text" />
            </label>
            {error && <div className="error-text" role="alert"><i className="codicon codicon-error" /> {error}</div>}
            <button className="btn primary block" type="submit" disabled={busy || code.replace('-', '').length !== 8}>
              {busy ? <i className="codicon codicon-loading spin" /> : t('device.continue')}
            </button>
          </form>
        )}
      </div>
    </div>
  )
}
