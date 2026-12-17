import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Link, useParams } from 'react-router'
import { ApiError, type AdminUser, type Role } from './api'
import { localDeadline, timeRemaining } from './countdown'
import { Reauthenticate } from './MfaPage'
import { useAction, useSession, useSessionVersion } from './hooks'
import { formatDate, roles } from './presentation'
import { auth } from './session'
import { buttonClass, Notice, Panel, SecretText } from './ui'

type UserPage = { users: AdminUser[]; next: string | null }
type GrantStatus = { id: string; expiresAt: string; serverTime: string }
type Grant = GrantStatus & { grant: string }
type TimedGrant = GrantStatus & { deadline: number }
type UserDetails = { user: AdminUser; recoveryGrant: GrantStatus | null }
type Intent = {
  label: string
  execute: (isCurrent: () => boolean) => Promise<void>
  version: number
  deadline: number
}

function timedGrant(status: GrantStatus): TimedGrant {
  const { id, expiresAt, serverTime } = status
  return { id, expiresAt, serverTime, deadline: localDeadline(expiresAt, serverTime, performance.now()) }
}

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
        <Link className="museum-text-link font-medium underline" to={`/admin/users/${encodeURIComponent(user.id)}`}>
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

function GrantOutput({ status, secret, dismiss }: { status: TimedGrant; secret?: string; dismiss: () => void }) {
  const [now, setNow] = useState(() => performance.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(performance.now()), 250)
    return () => clearInterval(timer)
  }, [])
  return <aside className="space-y-2">
    <h2 className="font-semibold">Одноразовий дозвіл</h2>
    <p role="timer" aria-live="off">Залишилося: <strong>{timeRemaining(status.deadline, now)}</strong></p>
    {secret && now < status.deadline && <>
      <p role="alert">Скопіюйте дозвіл зараз і передайте його захищеним способом. Після приховування, закриття або
        перезавантаження сторінки код не можна переглянути знову. За потреби відкличте його або видайте новий.</p>
      <SecretText text={secret} />
      <button className={buttonClass} onClick={dismiss}>Приховати дозвіл</button>
    </>}
    {!secret && <p>Код не можна переглянути повторно. Якщо він втрачений, замініть дозвіл або відкличте його.</p>}
  </aside>
}

function UserActions({ user, self, initialGrant, reload }: {
  user: AdminUser; self: boolean; initialGrant?: TimedGrant; reload: () => Promise<TimedGrant | undefined>
}) {
  const [role, setRole] = useState(user.role)
  const [pending, setPending] = useState<Intent>()
  const intent = useRef<Intent>(undefined)
  const [grant, setGrant] = useState(initialGrant)
  const [secret, setSecret] = useState<Grant>()
  const [success, setSuccess] = useState('')
  const [verificationError, setVerificationError] = useState<unknown>()
  const [identity, setIdentity] = useState(false)
  const action = useAction()
  const path = `/admin/users/${encodeURIComponent(user.id)}` as const
  const grantPath = `${path}/mfa/recovery-grants` as const
  useLayoutEffect(() => {
    function hide() {
      intent.current = undefined
      setPending(undefined)
      setSecret(undefined)
    }
    window.addEventListener('pagehide', hide)
    return () => {
      intent.current = undefined
      window.removeEventListener('pagehide', hide)
    }
  }, [])
  useEffect(() => {
    if (!grant) return
    const timer = setTimeout(() => {
      setGrant((current) => current === grant ? undefined : current)
      setSecret((current) => current?.id === grant.id ? undefined : current)
    }, Math.max(0, grant.deadline - performance.now()))
    return () => clearTimeout(timer)
  }, [grant])
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(() => {
      if (intent.current !== pending) return
      intent.current = undefined
      setPending(undefined)
      setVerificationError(new ApiError(409, 'context_changed'))
    }, Math.max(0, pending.deadline - performance.now()))
    return () => clearTimeout(timer)
  }, [pending])

  function cancel(error?: unknown) {
    intent.current = undefined
    setPending(undefined)
    setVerificationError(error)
  }

  function execute(next: Intent, afterVerification = false) {
    const current = () => intent.current === next && auth.store.getState().version === next.version &&
      performance.now() < next.deadline
    void action.run(async () => {
      try {
        if (!current()) throw new ApiError(409, 'context_changed')
        await next.execute(current)
      } catch (error) {
        // This denial is sent before any administrative side effect.
        if (!afterVerification && current() && error instanceof ApiError && error.status === 403 && error.code === 'mfa_stale') {
          setPending(next)
          return
        }
        if (intent.current === next) intent.current = undefined
        throw error
      }
      if (intent.current === next) intent.current = undefined
    })
  }

  function change(label: string, operation: Intent['execute'], expiresAt = Infinity) {
    if (intent.current || action.busy) return
    const next = { label: `${label} — ${user.email}`, execute: operation, version: auth.store.getState().version,
      deadline: Math.min(performance.now() + 300_000, expiresAt) }
    intent.current = next
    setSuccess('')
    setVerificationError(undefined)
    execute(next)
  }

  async function refreshDetails() {
    const status = await reload()
    setGrant((previous) => previous && status?.id === previous.id && previous.deadline <= status.deadline ? previous : status)
    setSecret((current) => current?.id === status?.id ? current : undefined)
  }

  function issueOrReplace() {
    const label = grant ? 'Замінити одноразовий дозвіл' : 'Видати одноразовий дозвіл'
    if (!identity || !window.confirm(`${label}? Чинні сеанси редактора буде завершено.`)) return
    change(label, async (current) => {
      const issued = await auth.mutate<Grant>(grant ? `${grantPath}/replace` : grantPath,
        { body: { identityVerified: true, ...(grant && { grantId: grant.id }) } }, 'keep', current)
      if (!current()) return
      setGrant(timedGrant(issued))
      setSecret(issued)
      setIdentity(false)
    }, grant?.deadline)
  }
  const locked = action.busy || Boolean(pending)
  return <div className="space-y-5">
    {!self && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
      event.preventDefault()
      if (!window.confirm('Змінити роль? Чинні сеанси користувача буде завершено.')) return
      change(`Змінити роль на «${roles[role]}»`, async (current) => {
        await auth.mutate(`${path}/role`, { method: 'PATCH', body: { role } }, 'keep', current)
        setSuccess('Роль змінено.')
        await refreshDetails()
      })
    }}>
      <div className="grid gap-1">
        <label className="font-medium" htmlFor="user-role">Роль</label>
        <select id="user-role" className="min-h-11 rounded border border-stone-500 bg-white px-2" value={role}
          onChange={(event) => { if (pending) cancel(); setRole(event.target.value as Role) }}
          disabled={Boolean(user.blockedAt) || action.busy}>
          {Object.entries(roles).map(([value, title]) => <option key={value} value={value}>{title}</option>)}
        </select>
      </div>
      <button className={buttonClass} disabled={role === user.role || Boolean(user.blockedAt) || locked}>Змінити роль</button>
    </form>}
    {!self && user.blockedAt && <p>Для зміни ролі спочатку розблокуйте обліковий запис.</p>}
    <div className="flex flex-wrap gap-2">
      {!self && <button className={buttonClass} disabled={locked} onClick={() => {
        const blocked = !user.blockedAt
        if (!window.confirm(blocked ? 'Заблокувати цей обліковий запис і завершити всі його сеанси?' : 'Розблокувати обліковий запис?')) return
        change(blocked ? 'Заблокувати обліковий запис' : 'Розблокувати обліковий запис', async (current) => {
          await auth.mutate(`${path}/status`, { method: 'PATCH', body: { blocked } }, 'keep', current)
          setSuccess(blocked ? 'Обліковий запис заблоковано.' : 'Обліковий запис розблоковано.')
          await refreshDetails()
        })
      }}>{user.blockedAt ? 'Розблокувати' : 'Заблокувати'}</button>}
      <button className={buttonClass} disabled={locked} onClick={() => {
        if (!window.confirm(self ? 'Завершити всі власні сеанси й вийти?' : 'Завершити всі сеанси цього користувача?')) return
        change('Завершити всі сеанси', async (current) => {
          const result = await auth.mutate<{ revoked: number }>(`${path}/sessions/revoke`, { body: {} },
            self ? 'guest' : 'keep', current)
          setSuccess(`Завершено сеансів: ${result.revoked}.`)
        })
      }}>Завершити всі сеанси</button>
    </div>
    {!self && user.role === 'editor' && user.emailVerifiedAt && !user.blockedAt && <div className="space-y-2">
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={identity} disabled={action.busy}
          onChange={(event) => { if (pending) cancel(); setIdentity(event.target.checked) }} />
        Особу користувача перевірено
      </label>
      <div className="flex flex-wrap gap-2">
        <button className={buttonClass} disabled={!identity || locked} onClick={issueOrReplace}>
          {grant ? 'Замінити дозвіл відновлення MFA' : 'Видати дозвіл відновлення MFA'}
        </button>
        {grant && <button className={buttonClass} disabled={locked} onClick={() => {
          if (!window.confirm('Відкликати цей невикористаний дозвіл?')) return
          change('Відкликати одноразовий дозвіл', async (current) => {
            await auth.mutate(`${grantPath}/revoke`, { body: { grantId: grant.id } }, 'keep', current)
            setGrant(undefined)
            setSecret(undefined)
            setSuccess('Дозвіл відкликано.')
          }, grant.deadline)
        }}>Відкликати дозвіл</button>}
        <button className="min-h-11 underline" disabled={locked} onClick={() => void action.run(refreshDetails)}>
          Оновити стан дозволу
        </button>
      </div>
    </div>}
    {grant && <GrantOutput key={grant.id} status={grant} secret={secret?.id === grant.id ? secret.grant : undefined}
      dismiss={() => setSecret(undefined)} />}
    {success && <p role="status">{success}</p>}
    {action.error instanceof ApiError && action.error.status >= 500
      ? <p role="alert">Не вдалося підтвердити результат запиту. Оновіть сторінку й перевірте стан перед новою дією.</p>
      : <Notice error={verificationError ?? action.error} />}
    {pending && <Reauthenticate operation={pending.label} onCancel={() => cancel()}
      onFailure={(error) => { if (intent.current === pending) cancel(error) }} onVerified={() => {
        if (intent.current !== pending) return
        setPending(undefined)
        execute(pending, true)
      }} />}
  </div>
}

function Details({ id }: { id: string }) {
  const session = useSession()
  const [user, setUser] = useState<AdminUser>()
  const [initialGrant, setInitialGrant] = useState<TimedGrant>()
  const [error, setError] = useState<unknown>()
  const [attempt, setAttempt] = useState(0)
  const path = `/admin/users/${encodeURIComponent(id)}` as const
  useEffect(() => {
    let active = true
    void auth.read<UserDetails>(path).then(
      (data) => {
        if (!active) return
        setUser(data.user)
        setInitialGrant(data.recoveryGrant ? timedGrant(data.recoveryGrant) : undefined)
      },
      (failure: unknown) => { if (active) setError(failure) },
    )
    return () => { active = false }
  }, [path, attempt])
  return <Panel title={user?.displayName ?? 'Обліковий запис'}>
    <Link className="museum-text-link underline" to="/admin/users">До списку користувачів</Link>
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
      <UserActions user={user} self={session.user.id === user.id} initialGrant={initialGrant}
        reload={async () => {
          const data = await auth.read<UserDetails>(path)
          setUser(data.user)
          return data.recoveryGrant ? timedGrant(data.recoveryGrant) : undefined
        }} />
    </>}
  </Panel>
}

export default function AdminPage() {
  const { id } = useParams()
  const version = useSessionVersion()
  return id ? <Details key={`${id}:${version}`} id={id} /> : <Users key={version} />
}
