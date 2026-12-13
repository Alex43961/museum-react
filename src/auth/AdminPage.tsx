import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router'
import { ApiError, type AdminUser, type Role } from './api'
import { Reauthenticate } from './MfaPage'
import { useAction, useSession } from './hooks'
import { formatDate, roles } from './presentation'
import { auth } from './session'
import { buttonClass, Notice, Panel, SecretText } from './ui'

type UserPage = { users: AdminUser[]; next: string | null }
type Grant = { grant: string; expiresAt: string }

function Users() {
  const [cursors, setCursors] = useState<string[]>([])
  const [page, setPage] = useState<UserPage>()
  const [error, setError] = useState<unknown>()
  const [reload, setReload] = useState(0)
  const cursor = cursors.at(-1)
  useEffect(() => {
    let active = true
    const query = cursor ? `?after=${encodeURIComponent(cursor)}` : ''
    void auth.read<UserPage>(`/admin/users${query}`).then(
      (data) => { if (active) setPage(data) },
      (failure: unknown) => { if (active) setError(failure) },
    )
    return () => { active = false }
  }, [cursor, reload])
  function change(next: string[]) {
    setPage(undefined)
    setError(undefined)
    setCursors(next)
  }
  return <Panel title="Керування користувачами">
    {error ? <><Notice error={error} /><button className={buttonClass} onClick={() => {
      setError(undefined)
      setReload(reload + 1)
    }}>Спробувати знову</button></> : !page && <p role="status">Завантажуємо користувачів…</p>}
    {page && <ul className="space-y-2">
      {page.users.map((user) => <li key={user.id} className="break-words border-b border-stone-300 pb-2">
        <Link className="font-medium underline" to={`/admin/users/${encodeURIComponent(user.id)}`}>
          {user.displayName ?? user.email}
        </Link>
        {' — '}{roles[user.role]}{user.blockedAt && ' · заблоковано'}
      </li>)}
      {!page.users.length && <li>На цій сторінці немає облікових записів.</li>}
    </ul>}
    <nav aria-label="Сторінки користувачів" className="flex flex-wrap gap-2">
      <button className={buttonClass} disabled={!cursor} onClick={() => change(cursors.slice(0, -1))}>Попередня</button>
      <button className={buttonClass} disabled={!page?.next}
        onClick={() => { if (page?.next) change([...cursors, page.next]) }}>Наступна</button>
    </nav>
  </Panel>
}

function GrantOutput({ value, dismiss }: { value: Grant; dismiss: () => void }) {
  useEffect(() => {
    const timer = setTimeout(dismiss, Math.max(0, Date.parse(value.expiresAt) - Date.now()))
    window.addEventListener('pagehide', dismiss)
    return () => { clearTimeout(timer); window.removeEventListener('pagehide', dismiss) }
  }, [value.expiresAt, dismiss])
  return <aside className="space-y-2">
    <h2 className="font-semibold">Одноразовий дозвіл</h2>
    <p>Чинний до {formatDate(value.expiresAt)}. Передайте його захищеним способом. Повторно переглянути дозвіл неможливо.</p>
    <SecretText text={value.grant} />
    <button className={buttonClass} onClick={dismiss}>Приховати дозвіл</button>
  </aside>
}

function UserActions({ user, self, reload }: { user: AdminUser; self: boolean; reload: () => Promise<void> }) {
  const [role, setRole] = useState(user.role)
  const [verified, setVerified] = useState(false)
  const [showReauth, setShowReauth] = useState(false)
  const [grant, setGrant] = useState<Grant>()
  const [success, setSuccess] = useState('')
  const [identity, setIdentity] = useState(false)
  const action = useAction()
  const path = `/admin/users/${encodeURIComponent(user.id)}` as const
  const stale = action.error instanceof ApiError && action.error.code === 'mfa_stale'
  function change(operation: () => Promise<void>) {
    setVerified(false)
    setSuccess('')
    setGrant(undefined)
    void action.run(operation)
  }
  return <div className="space-y-5">
    {!self && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
      event.preventDefault()
      if (!window.confirm('Змінити роль? Чинні сеанси користувача буде завершено.')) return
      change(async () => {
        await auth.mutate(`${path}/role`, { method: 'PATCH', body: { role } })
        setSuccess('Роль змінено.')
        await reload()
      })
    }}>
      <div className="grid gap-1">
        <label className="font-medium" htmlFor="user-role">Роль</label>
        <select id="user-role" className="min-h-11 rounded border border-stone-500 bg-white px-2" value={role}
          onChange={(event) => setRole(event.target.value as Role)} disabled={Boolean(user.blockedAt) || action.busy}>
          {Object.entries(roles).map(([value, title]) => <option key={value} value={value}>{title}</option>)}
        </select>
      </div>
      <button className={buttonClass} disabled={role === user.role || Boolean(user.blockedAt) || action.busy}>Змінити роль</button>
    </form>}
    {!self && user.blockedAt && <p>Для зміни ролі спочатку розблокуйте обліковий запис.</p>}
    <div className="flex flex-wrap gap-2">
      {!self && <button className={buttonClass} disabled={action.busy} onClick={() => {
        const blocked = !user.blockedAt
        if (!window.confirm(blocked ? 'Заблокувати цей обліковий запис і завершити всі його сеанси?' : 'Розблокувати обліковий запис?')) return
        change(async () => {
          await auth.mutate(`${path}/status`, { method: 'PATCH', body: { blocked } })
          setSuccess(blocked ? 'Обліковий запис заблоковано.' : 'Обліковий запис розблоковано.')
          await reload()
        })
      }}>{user.blockedAt ? 'Розблокувати' : 'Заблокувати'}</button>}
      <button className={buttonClass} disabled={action.busy} onClick={() => {
        if (!window.confirm(self ? 'Завершити всі власні сеанси й вийти?' : 'Завершити всі сеанси цього користувача?')) return
        change(async () => {
          const result = await auth.mutate<{ revoked: number }>(`${path}/sessions/revoke`, { body: {} }, self ? 'guest' : 'keep')
          setSuccess(`Завершено сеансів: ${result.revoked}.`)
        })
      }}>Завершити всі сеанси</button>
      {!(stale && !verified) && <button type="button" className="min-h-11 underline" aria-expanded={showReauth}
        onClick={() => setShowReauth(!showReauth)}>{showReauth ? 'Приховати форму перевірки' : 'Повторна перевірка особи'}</button>}
    </div>
    {!self && user.role === 'editor' && user.emailVerifiedAt && !user.blockedAt && <div className="space-y-2">
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={identity} onChange={(event) => setIdentity(event.target.checked)} />
        Особу користувача перевірено
      </label>
      <button className={buttonClass} disabled={!identity || action.busy} onClick={() => {
        if (!window.confirm('Видати одноразовий дозвіл і завершити чинні сеанси редактора?')) return
        change(async () => {
          setGrant(await auth.mutate<Grant>(`${path}/mfa/recovery-grants`, { body: { identityVerified: true } }))
          setIdentity(false)
        })
      }}>Видати дозвіл відновлення MFA</button>
    </div>}
    {grant && <GrantOutput value={grant} dismiss={() => setGrant(undefined)} />}
    {success && <p role="status">{success}</p>}
    <Notice error={verified ? undefined : action.error} />
    {(showReauth || (stale && !verified)) && <Reauthenticate onVerified={() => {
      setShowReauth(false)
      setVerified(true)
      setSuccess('Особу підтверджено. Перевірте й повторіть потрібну дію.')
    }} />}
  </div>
}

function Details({ id }: { id: string }) {
  const session = useSession()
  const [user, setUser] = useState<AdminUser>()
  const [error, setError] = useState<unknown>()
  const [attempt, setAttempt] = useState(0)
  const path = `/admin/users/${encodeURIComponent(id)}` as const
  useEffect(() => {
    let active = true
    void auth.read<{ user: AdminUser }>(path).then(
      (data) => { if (active) setUser(data.user) },
      (failure: unknown) => { if (active) setError(failure) },
    )
    return () => { active = false }
  }, [path, attempt])
  return <Panel title={user?.displayName ?? 'Обліковий запис'}>
    <Link className="underline" to="/admin/users">До списку користувачів</Link>
    {error ? <><Notice error={error} /><button className={buttonClass} onClick={() => {
      setError(undefined)
      setAttempt(attempt + 1)
    }}>Спробувати знову</button></> : !user && <p role="status">Завантажуємо обліковий запис…</p>}
    {user && session.state === 'authenticated' && <>
      <dl className="space-y-2 break-words">
        <div><dt className="font-semibold">Електронна адреса</dt><dd>{user.email}</dd></div>
        <div><dt className="font-semibold">Роль</dt><dd>{roles[user.role]}</dd></div>
        <div><dt className="font-semibold">Стан</dt><dd>{user.blockedAt ? `Заблоковано ${formatDate(user.blockedAt)}` :
          user.emailVerifiedAt ? 'Активний' : 'Очікує підтвердження адреси'}</dd></div>
        <div><dt className="font-semibold">Створено</dt><dd>{formatDate(user.createdAt)}</dd></div>
      </dl>
      <UserActions user={user} self={session.user.id === user.id}
        reload={async () => { setUser((await auth.read<{ user: AdminUser }>(path)).user) }} />
    </>}
  </Panel>
}

export default function AdminPage() {
  const { id } = useParams()
  return id ? <Details key={id} id={id} /> : <Users />
}
