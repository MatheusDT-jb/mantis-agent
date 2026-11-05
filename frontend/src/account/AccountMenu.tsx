import { useEffect, useRef, useState } from 'react'
import { t } from '../i18n'
import { accountApi, type AccountMe } from './accountApi'
import { Avatar } from './Avatar'

/** Top-right account button: GitHub photo (or initials) and name; menu with Account and Sign out (planning/12 §2.1). */
export default function AccountMenu({ me, onOpenAccount, onSignedOut }: { me: AccountMe; onOpenAccount: () => void; onSignedOut: () => void }) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const account = me.account

  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !box.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', close)
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', close) }
  }, [open])

  const signOut = async () => {
    setOpen(false)
    try { await accountApi.signOut() } finally { onSignedOut() }
  }

  return (
    <div className="account-menu" ref={box}>
      <button className="account-trigger" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} title={t('acct.menu')}
        data-testid="account-menu">
        <Avatar name={account?.name} email={account?.email} avatarUrl={me.github?.avatarUrl} />
        <span className="small">{account?.name || account?.email}</span>
        <i className="codicon codicon-chevron-down" />
      </button>
      {open && (
        <div className="account-dropdown" role="menu">
          <div className="who">
            <Avatar name={account?.name} email={account?.email} avatarUrl={me.github?.avatarUrl} large />
            <div className="col" style={{ gap: 2, minWidth: 0 }}>
              <strong>{account?.name}</strong>
              <span className="small">{account?.email}</span>
              {me.github?.linked && <span className="small"><i className="codicon codicon-github" /> {me.github.login}</span>}
            </div>
          </div>
          <button className="item" role="menuitem" onClick={() => { setOpen(false); onOpenAccount() }}>
            <i className="codicon codicon-account" /> {t('acct.title')}
          </button>
          <button className="item" role="menuitem" onClick={signOut} data-testid="sign-out">
            <i className="codicon codicon-sign-out" /> {t('acct.signOut')}
          </button>
        </div>
      )}
    </div>
  )
}
