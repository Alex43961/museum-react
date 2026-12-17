import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { Link, Navigate, Outlet } from 'react-router'
import type { Role, Session } from './api'
import { useAction, useSession, useSessionVersion } from './hooks'
import { protectedAccess } from './navigation'
import { auth, sessionChannel } from './session'
import { Notice, Panel } from './ui'

function securePreviewLogin() {
  const { protocol, hostname } = window.location
  if (protocol === 'http:' && (hostname === '127.0.0.1' || hostname === 'localhost')) {
    return 'https://localhost:3443/login'
  }
}

export function SessionMonitor() {
  useEffect(() => {
    void auth.refresh()
    if (window.location.protocol !== 'https:' || !navigator.locks) return
    const channel = sessionChannel()
    const refresh = () => { if (document.visibilityState === 'visible') void auth.refresh() }
    const check = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) void auth.checkContext()
    }
    const changed = () => { void auth.refresh(true) }
    window.addEventListener('focus', refresh)
    window.addEventListener('pageshow', refresh)
    window.addEventListener('online', check)
    document.addEventListener('visibilitychange', refresh)
    channel?.addEventListener('message', changed)
    const timer = window.setInterval(check, 60_000)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('pageshow', refresh)
      window.removeEventListener('online', check)
      document.removeEventListener('visibilitychange', refresh)
      channel?.removeEventListener('message', changed)
    }
  }, [])
  return null
}

export function SessionLoading() {
  return <p role="status" className="p-4">Перевіряємо сеанс…</p>
}

export function SessionUnavailable() {
  const previewLogin = securePreviewLogin()
  return <Panel title="Не вдалося перевірити сеанс">
    {previewLogin ? <a className="museum-link" href={previewLogin}>Увійти на захищеному сайті</a> :
      <p>Вхід тимчасово недоступний. Для захищеного входу потрібен сучасний браузер.</p>}
  </Panel>
}

export function Protected({ role }: { role?: Role }) {
  const session = useSession()
  const version = useSessionVersion()
  const access = protectedAccess(session, role)
  if (access === 'loading') return <SessionLoading />
  if (access === 'unavailable') return <SessionUnavailable />
  if (access === 'guest') return <Navigate to="/login" replace />
  if (access === 'mfa_pending' || access === 'mfa_recovery') return <Navigate to="/mfa" replace />
  if (access === 'forbidden') return <Panel title="Доступ обмежено">
    <Link className="museum-text-link" to="/account">До кабінету</Link>
  </Panel>
  return <Outlet key={version} />
}

export function AuthLinks({ onNavigate }: { onNavigate: (event: MouseEvent<HTMLAnchorElement>) => void }) {
  const session = useSession()
  const previewLogin = securePreviewLogin()
  if (previewLogin || session.state === 'guest') {
    return <nav aria-label="Обліковий запис" className="py-1 md:ms-auto">
      {previewLogin ? <a className="museum-nav-link" href={previewLogin}>Увійти</a> :
        <Link className="museum-nav-link" to="/login" onClick={onNavigate}>Увійти</Link>}
    </nav>
  }
  if (session.state === 'loading') return <span role="status" className="self-center py-2 text-sm md:ms-auto">Перевіряємо сеанс…</span>
  if (session.state === 'unavailable') {
    return <span role="status" className="self-center py-2 text-sm md:ms-auto">Вхід тимчасово недоступний</span>
  }
  return <AccountMenu session={session} onNavigate={onNavigate} />
}

function AccountMenu({ session, onNavigate }: {
  session: Session
  onNavigate: (event: MouseEvent<HTMLAnchorElement>) => void
}) {
  const action = useAction()
  const [open, setOpen] = useState(false)
  const navigation = useRef<HTMLElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !navigation.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [open])

  function closeAndFocus() {
    setOpen(false)
    trigger.current?.focus()
  }

  return (
    <nav ref={navigation} aria-label="Обліковий запис" className="relative py-1 md:ms-auto [&_[role=alert]]:text-museum-paper"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
      }}
      onKeyDown={(event) => {
        if (open && event.key === 'Escape') {
          event.preventDefault()
          closeAndFocus()
        }
      }}>
      <button ref={trigger} type="button" className="museum-nav-link gap-2"
        aria-expanded={open} aria-controls="museum-account-navigation" onClick={() => setOpen(!open)}>
        <svg aria-hidden="true" className="size-5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
          <circle cx="12" cy="7" r="4" /><path d="M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2" />
        </svg>
        Обліковий запис
        <svg aria-hidden="true" className={`size-4 shrink-0 ${open ? 'rotate-180' : ''}`} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="m3 6 5 5 5-5" />
        </svg>
      </button>
      <ul id="museum-account-navigation" className="museum-account-dropdown" hidden={!open}>
        {session.state === 'authenticated' ? <>
          <li><Link className="museum-nav-link" to="/account" onClick={onNavigate}>Мій кабінет</Link></li>
          {session.user.role === 'editor' && <li><Link className="museum-nav-link" to="/admin/articles" onClick={onNavigate}>Редактор статей</Link></li>}
          {session.user.role === 'admin' && <li><Link className="museum-nav-link" to="/admin/users" onClick={onNavigate}>Користувачі</Link></li>}
        </> : <li><Link className="museum-nav-link" to="/mfa" onClick={onNavigate}>Продовжити перевірку</Link></li>}
        <li><button type="button" className="museum-nav-link w-full text-start disabled:opacity-70" disabled={action.busy}
          onClick={() => void action.run(async () => { await auth.mutate('/auth/logout', { body: {} }, 'guest') })}>Вийти</button></li>
      </ul>
      <Notice error={action.error} />
    </nav>
  )
}
