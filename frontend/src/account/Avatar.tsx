import { useState } from 'react'
import { t } from '../i18n'
import { initials } from './helpers'
import './strings'
import './account.css'

/** GitHub photo of the linked account, or the initials of the Mantis account (planning/12 §2.1). */
export function Avatar({ name, email, avatarUrl, large }: { name?: string; email?: string; avatarUrl?: string | null; large?: boolean }) {
  const [broken, setBroken] = useState(false)
  const label = name || email || '?'
  return (
    <span className={`avatar ${large ? 'large' : ''}`} title={label} aria-hidden="true">
      {avatarUrl && !broken ? <img src={avatarUrl} alt="" onError={() => setBroken(true)} referrerPolicy="no-referrer" /> : initials(label)}
    </span>
  )
}


export function PasswordInput({ value, onChange, autoComplete, label, autoFocus }: {
  value: string; onChange: (v: string) => void; autoComplete: 'current-password' | 'new-password'; label: string; autoFocus?: boolean
}) {
  const [shown, setShown] = useState(false)
  return (
    <label className="auth-field">
      {label}
      <span className="auth-password">
        <input type={shown ? 'text' : 'password'} value={value} onChange={(e) => onChange(e.target.value)} autoComplete={autoComplete}
          required autoFocus={autoFocus} />
        <button type="button" className="icon-btn" onClick={() => setShown(!shown)} title={t(shown ? 'acct.hidePassword' : 'acct.showPassword')}
          aria-label={t(shown ? 'acct.hidePassword' : 'acct.showPassword')}>
          <i className={`codicon codicon-${shown ? 'eye-closed' : 'eye'}`} />
        </button>
      </span>
    </label>
  )
}
