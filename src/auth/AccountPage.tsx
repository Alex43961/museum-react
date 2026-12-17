import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import type { SessionItem } from './api'
import { useAction, useSession } from './hooks'
import { formatDate, roles } from './presentation'
import { auth } from './session'
import { buttonClass, Notice, Panel } from './ui'

export default function AccountPage() {
  const session = useSession()
  const [sessions, setSessions] = useState<SessionItem[]>()
  const [loadError, setLoadError] = useState<unknown>()
  const action = useAction()
  const email = session.state === 'authenticated' ? session.user.email : undefined

  useEffect(() => {
    if (!email) void auth.refresh()
  }, [email])

  useEffect(() => {
    let active = true
    void auth.read<{ sessions: SessionItem[] }>('/me/sessions').then(
      (result) => { if (active) setSessions(result.sessions) },
      (error: unknown) => { if (active) setLoadError(error) },
    )
    return () => { active = false }
  }, [])

  if (session.state !== 'authenticated') return null
  const { user } = session
  return <Panel title="Мій кабінет">
    <dl className="space-y-2">
      <div><dt className="font-semibold">Ім’я</dt><dd>{user.displayName}</dd></div>
      <div><dt className="font-semibold">Електронна адреса</dt><dd>{email || 'Завантажуємо…'}</dd></div>
      <div><dt className="font-semibold">Роль</dt><dd>{roles[user.role]}</dd></div>
    </dl>
    {user.role !== 'user' && <Link className="museum-text-link underline" to="/account/mfa">Керувати двофакторним захистом</Link>}
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">Активні сеанси</h2>
      {loadError ? <><Notice error={loadError} /><button className={buttonClass} disabled={action.busy} onClick={() => {
        void action.run(async () => {
          setSessions((await auth.read<{ sessions: SessionItem[] }>('/me/sessions')).sessions)
          setLoadError(undefined)
        })
      }}>Оновити список</button></> : !sessions && <p role="status">Завантажуємо сеанси…</p>}
      <ul className="space-y-3">
        {sessions?.map((item) => <li key={item.id} className="space-y-2 border-b border-stone-300 pb-3">
          <p className="font-medium">{item.current ? 'Поточний сеанс' : 'Інший сеанс'}</p>
          <p>Початок: {formatDate(item.createdAt)}. Остання дія: {formatDate(item.lastSeenAt)}.</p>
          <p>Завершення не пізніше: {formatDate(item.expiresAt)}.</p>
          <button className={buttonClass} disabled={action.busy} onClick={() => {
            if (!window.confirm(item.current ? 'Завершити поточний сеанс і вийти?' : 'Завершити цей сеанс?')) return
            void action.run(async () => {
              await auth.mutate(`/me/sessions/${encodeURIComponent(item.id)}`, { method: 'DELETE' }, item.current ? 'sync' : 'keep')
              setSessions((current) => current?.filter(({ id }) => id !== item.id))
            })
          }}>Завершити сеанс</button>
        </li>)}
      </ul>
      {sessions?.some((item) => !item.current) && <button className={buttonClass} disabled={action.busy} onClick={() => {
        if (!window.confirm('Завершити всі сеанси, крім поточного?')) return
        void action.run(async () => {
          await auth.mutate('/me/sessions/revoke-others', { body: {} })
          setSessions((current) => current?.filter((item) => item.current))
        })
      }}>Завершити решту сеансів</button>}
      <Notice error={action.error} />
    </section>
  </Panel>
}
