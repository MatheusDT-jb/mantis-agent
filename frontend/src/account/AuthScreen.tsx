import { useState, type FormEvent } from 'react'
import { MantisMark } from '../components/MantisMark'
import { t } from '../i18n'
import { useUi } from '../store'
import { MIN_PASSWORD, accountApi, errorText, type AccountMe } from './accountApi'
import { PasswordInput } from './Avatar'

type Mode = 'signin' | 'signup'

/** Full-page sign-in / create account (planning/12 §2.1). Shown when nobody is signed in. Mantis never sends email. */
export default function AuthScreen({ onSignedIn }: { onSignedIn: (me: AccountMe) => void }) {
  const lang = useUi((s) => s.lang)
  const setLang = useUi((s) => s.setLang)
  const [mode, setMode] = useState<Mode>('signin')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const go = (m: Mode) => { setMode(m); setError(undefined); setPassword(''); setConfirm('') }

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(undefined)
    try {
      await action()
    } catch (e) {
      setError(errorText(e))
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
    if (mode === 'signin') void run(async () => onSignedIn(await accountApi.signIn(email.trim(), password, lang)))
    else {
      if (!checkNewPassword()) return
      void run(async () => onSignedIn(await accountApi.signUp(name.trim(), email.trim(), password, lang)))
    }
  }

  const title = mode === 'signin' ? 'acct.signInTitle' : 'acct.signUpTitle'
  const button = mode === 'signin' ? 'acct.signIn' : 'acct.signUp'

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
        <form onSubmit={submit}>
          {mode === 'signup' && (
            <label className="auth-field">{t('acct.name')}
              <input type="text" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" required maxLength={100} autoFocus />
            </label>
          )}
          <label className="auth-field">{t('acct.email')}
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" required maxLength={256}
              autoFocus={mode !== 'signup'} />
          </label>
          <PasswordInput value={password} onChange={setPassword} label={t('acct.password')}
            autoComplete={mode === 'signin' ? 'current-password' : 'new-password'} />
          {mode === 'signup' && (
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
        <div className="auth-links">
          {mode === 'signin' && <span>{t('acct.noAccount')} <button type="button" className="link-btn" onClick={() => go('signup')}>{t('acct.signUp')}</button></span>}
          {mode === 'signup' && <span>{t('acct.haveAccount')} <button type="button" className="link-btn" onClick={() => go('signin')}>{t('acct.signIn')}</button></span>}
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
