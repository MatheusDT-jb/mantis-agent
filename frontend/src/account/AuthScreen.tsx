import { useState, type FormEvent } from 'react'
import { MantisMark } from '../components/MantisMark'
import { t } from '../i18n'
import { useUi } from '../store'
import { AccountApiError, MIN_PASSWORD, accountApi, type AccountMe } from './accountApi'
import { PasswordInput } from './Avatar'
import { clearResetParams, readResetParams } from './helpers'

type Mode = 'signin' | 'signup' | 'forgot' | 'reset'

/** Full-page sign-in / create account / forgot / reset (planning/12 §2.1–2.2). Shown when nobody is signed in. */
export default function AuthScreen({ onSignedIn }: { onSignedIn: (me: AccountMe) => void }) {
  const lang = useUi((s) => s.lang)
  const setLang = useUi((s) => s.setLang)
  const reset = readResetParams()
  const [mode, setMode] = useState<Mode>(reset ? 'reset' : 'signin')
  const [name, setName] = useState('')
  const [email, setEmail] = useState(reset?.email ?? '')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()

  const go = (m: Mode) => { setMode(m); setError(undefined); setNotice(undefined); setPassword(''); setConfirm('') }

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(undefined)
    try {
      await action()
    } catch (e) {
      const err = e as AccountApiError
      setError(err.status === 429 ? t('acct.lockedOut') : err.message)
    } finally {
      setBusy(false)
    }
  }

  const checkNewPassword = () => {
    if (password.length < MIN_PASSWORD) { setError(t('acct.passwordTooShort', { n: MIN_PASSWORD })); return false }
    if (password !== confirm) { setError(t('acct.passwordsDiffer')); return false }
    return true
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (mode === 'signin') void run(async () => onSignedIn(await accountApi.signIn(email.trim(), password)))
    else if (mode === 'signup') {
      if (!checkNewPassword()) return
      void run(async () => onSignedIn(await accountApi.signUp(name.trim(), email.trim(), password, lang)))
    } else if (mode === 'forgot') void run(async () => {
      await accountApi.forgotPassword(email.trim(), lang)
      setNotice(t('acct.forgotSent', { email: email.trim() }))
    })
    else if (mode === 'reset' && reset) {
      if (!checkNewPassword()) return
      void run(async () => {
        try {
          await accountApi.resetPassword(reset.email, reset.token, password)
        } catch (err) {
          if ((err as AccountApiError).status === 400) throw new AccountApiError(400, t('acct.resetInvalid'))
          throw err
        }
        clearResetParams()
        go('signin')
        setNotice(t('acct.resetDone'))
      })
    }
  }

  const title = { signin: 'acct.signInTitle', signup: 'acct.signUpTitle', forgot: 'acct.forgotTitle', reset: 'acct.resetTitle' }[mode]
  const button = { signin: 'acct.signIn', signup: 'acct.signUp', forgot: 'acct.sendLink', reset: 'acct.resetSave' }[mode]

  return (
    <div className="auth-page" data-testid="auth-screen">
      <div className="auth-box">
        <div className="auth-brand">
          <MantisMark size={28} />
          <div className="col" style={{ gap: 0 }}>
            Mantis
            <span className="small">{t('acct.tagline')}</span>
          </div>
        </div>
        <h2>{t(title)}</h2>
        {mode === 'signup' && <div className="small muted">{t('acct.signUpIntro')}</div>}
        {mode === 'forgot' && <div className="small muted">{t('acct.forgotIntro')}</div>}
        {mode === 'reset' && reset && <div className="small muted">{t('acct.resetFor', { email: reset.email })}</div>}
        {notice && <div className="auth-note" role="status"><i className="codicon codicon-info" /> {notice}</div>}
        {!(mode === 'forgot' && notice) && (
          <form onSubmit={submit}>
            {mode === 'signup' && (
              <label className="auth-field">{t('acct.name')}
                <input type="text" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" required maxLength={100} autoFocus />
              </label>
            )}
            {mode !== 'reset' && (
              <label className="auth-field">{t('acct.email')}
                <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" required maxLength={256}
                  autoFocus={mode !== 'signup'} />
              </label>
            )}
            {(mode === 'signin' || mode === 'signup' || mode === 'reset') && (
              <PasswordInput value={password} onChange={setPassword} label={t(mode === 'reset' ? 'acct.newPassword' : 'acct.password')}
                autoComplete={mode === 'signin' ? 'current-password' : 'new-password'} autoFocus={mode === 'reset'} />
            )}
            {(mode === 'signup' || mode === 'reset') && (
              <>
                <PasswordInput value={confirm} onChange={setConfirm} label={t('acct.confirmPassword')} autoComplete="new-password" />
                <div className="small muted">{t('acct.passwordHint', { n: MIN_PASSWORD })}</div>
              </>
            )}
            {error && <div className="error-text" role="alert"><i className="codicon codicon-error" /> {error}</div>}
            <button className="btn primary block" type="submit" disabled={busy}>
              {busy ? <><i className="codicon codicon-loading spin" /> {t('acct.working')}</> : t(button)}
            </button>
          </form>
        )}
        <div className="auth-links">
          {mode === 'signin' && <button type="button" className="link-btn" onClick={() => go('forgot')}>{t('acct.forgot')}</button>}
          {mode === 'signin' && <span>{t('acct.noAccount')} <button type="button" className="link-btn" onClick={() => go('signup')}>{t('acct.signUp')}</button></span>}
          {mode === 'signup' && <span>{t('acct.haveAccount')} <button type="button" className="link-btn" onClick={() => go('signin')}>{t('acct.signIn')}</button></span>}
          {(mode === 'forgot' || mode === 'reset') && (
            <button type="button" className="link-btn" onClick={() => { if (mode === 'reset') clearResetParams(); go('signin') }}>
              <i className="codicon codicon-arrow-left" /> {t('acct.backToSignIn')}
            </button>
          )}
        </div>
        <div className="auth-footer">
          <span />
          <button type="button" className="link-btn" onClick={() => setLang(lang === 'pt' ? 'en' : 'pt')}>
            <i className="codicon codicon-globe" /> {t('lang.name')}
          </button>
        </div>
      </div>
    </div>
  )
}
