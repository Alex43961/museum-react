import { useEffect } from 'react'
import { Link, Navigate, Outlet } from 'react-router'
import type { Role } from './api'
import { useAction, useSession, useSessionVersion } from './hooks'
import { protectedAccess } from './navigation'
import { auth, sessionChannel } from './session'
import { buttonClass, Notice, Panel } from './ui'

export function SessionMonitor() {
  useEffect(() => {
    const channel = sessionChannel()
    const refresh = () => { if (document.visibilityState === 'visible') void auth.refresh() }
    const changed = () => { void auth.refresh(true) }
    window.addEventListener('focus', refresh)
    window.addEventListener('pageshow', refresh)
    document.addEventListener('visibilitychange', refresh)
    channel?.addEventListener('message', changed)
    void auth.refresh()
    return () => {
      window.removeEventListener('focus', refresh)
      window.removeEventListener('pageshow', refresh)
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
  return <Panel title="Не вдалося перевірити сеанс">
    <p>Перевірте з’єднання або відкрийте сайт у сучасному браузері.</p>
    <button className={buttonClass} onClick={() => void auth.refresh()}>Перевірити ще раз</button>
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
  if (access === 'forbidden') return <Panel title="Доступ обмежено"><Link to="/account">До кабінету</Link></Panel>
  return <Outlet key={version} />
}

export function AuthLinks() {
  const session = useSession()
  const action = useAction()
  if (session.state === 'loading') return <span role="status">Перевіряємо сеанс…</span>
  if (session.state === 'unavailable') return <button className="underline" onClick={() => void auth.refresh()}>Перевірити сеанс</button>
  return <div className="space-y-1">
    <nav aria-label="Обліковий запис" className="flex flex-wrap items-center gap-x-5 gap-y-1 [&_a]:py-3 [&_a]:underline [&_button]:min-h-11">
      {session.state === 'guest' ? <>
        <Link to="/login">Увійти</Link><Link to="/register">Зареєструватися</Link>
      </> : <>
        {session.state === 'authenticated' ? <>
          <Link to="/account">Мій кабінет</Link>
          {session.user.role === 'editor' && <Link to="/admin/articles">Редактор статей</Link>}
          {session.user.role === 'admin' && <Link to="/admin/users">Користувачі</Link>}
        </> : <Link to="/mfa">Продовжити перевірку</Link>}
        <button className="underline focus-visible:outline-2" disabled={action.busy} onClick={() =>
          void action.run(async () => { await auth.mutate('/auth/logout', { body: {} }, 'guest') })}>Вийти</button>
      </>}
    </nav>
    <Notice error={action.error} />
  </div>
}
