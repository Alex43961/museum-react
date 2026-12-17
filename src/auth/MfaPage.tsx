import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link, Navigate } from 'react-router'
import { ApiError, type Session, type SessionReply } from './api'
import { localDeadline, timeRemaining } from './countdown'
import { SessionLoading, SessionUnavailable } from './routes'
import { useAction, useSession, useSessionVersion } from './hooks'
import { formatDate, formText } from './presentation'
import { enrollmentSecret, totpQr } from './qr'
import { auth } from './session'
import { buttonClass, Code, Field, Notice, Panel, SecretText } from './ui'

export function Reauthenticate({ onVerified, onFailure, onCancel, operation }: {
  onVerified: () => void; onFailure?: (error: unknown) => void; onCancel?: () => void; operation?: string
}) {
  const action = useAction()
  return <form className="space-y-3 border-t border-stone-400 pt-4" onSubmit={(event) => {
    event.preventDefault()
    const form = event.currentTarget
    const code = formText(form, 'code')
    form.reset()
    void action.run(async () => {
      try {
        await auth.mutate('/auth/mfa/reauth', { body: { code } })
      } catch (error) {
        if (!onFailure) throw error
        onFailure(error)
        return
      }
      onVerified()
    })
  }}>
    <p>Підтвердьте особу кодом із застосунку-аутентифікатора.</p>
    {operation && <p>Підтверджена дія: <strong>{operation}</strong></p>}
    <Code id="reauth-code" />
    <Notice error={action.error} />
    <button className={buttonClass} disabled={action.busy}>Підтвердити особу</button>
    {onCancel && <button className="ml-3 min-h-11 underline" type="button" onClick={onCancel}>Скасувати дію</button>}
  </form>
}

function PendingMfa() {
  const [mode, setMode] = useState<'totp' | 'backup_code' | 'grant'>('totp')
  const action = useAction()
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const code = formText(event.currentTarget, 'code').trim()
    event.currentTarget.reset()
    void action.run(async () => {
      if (mode === 'totp') await auth.mutate<SessionReply>('/auth/mfa/verify', { body: { code } }, 'session')
      else await auth.mutate<SessionReply>('/auth/mfa/recover', { body: { method: mode, code } }, 'session')
    })
  }
  return <Panel title="Двофакторна перевірка">
    <div className="flex flex-wrap gap-4">
      <button type="button" className="min-h-11 underline" disabled={action.busy} aria-pressed={mode === 'totp'}
        onClick={() => setMode('totp')}>Код із застосунку</button>
      <button type="button" className="min-h-11 underline" disabled={action.busy} aria-pressed={mode === 'backup_code'}
        onClick={() => setMode('backup_code')}>Резервний код</button>
      <button type="button" className="min-h-11 underline" disabled={action.busy} aria-pressed={mode === 'grant'}
        onClick={() => setMode('grant')}>Одноразовий дозвіл</button>
    </div>
    {mode === 'grant' && <p>Для першого налаштування або відновлення потрібен чинний дозвіл. Якщо термін дії минув, зверніться до адміністратора або офлайн-оператора.</p>}
    <form key={mode} className="space-y-3" onSubmit={submit}>
      {mode === 'totp' ? <Code id="verify-code" /> :
        <Field id="recovery-code" label={mode === 'grant' ? 'Одноразовий дозвіл' : 'Резервний код'} name="code"
          autoComplete="off" spellCheck={false} maxLength={mode === 'grant' ? 80 : 35} required />}
      <Notice error={action.error} />
      <button className={buttonClass} disabled={action.busy}>Продовжити</button>
    </form>
  </Panel>
}

type EnrollmentReply = { uri: string; expiresAt: string; serverTime?: string }
type Enrollment = EnrollmentReply & { localExpiresAt: number }

function Countdown({ expiresAt }: { expiresAt: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => {
      const current = Date.now()
      setNow(current)
      if (current >= expiresAt) clearInterval(timer)
    }, 250)
    return () => clearInterval(timer)
  }, [expiresAt])
  return <p role="timer" aria-live="off">Залишилося: <strong>{timeRemaining(expiresAt, now)}</strong></p>
}

function ExpiredMfa() {
  return <Panel title="Сеанс перевірки завершився">
    <p>Увійдіть знову. Якщо одноразовий дозвіл уже використано, запросіть новий або скористайтеся іншим чинним способом.</p>
    <Link className="museum-text-link underline" to="/login">До входу</Link>
  </Panel>
}

function EnrollmentForm({ enrollment, busy, confirm, onExpired }: {
  enrollment: Enrollment; busy: boolean; confirm: (code: string) => void; onExpired: () => void
}) {
  const [expired, setExpired] = useState(false)
  const qr = useMemo(() => totpQr(enrollment.uri), [enrollment.uri])
  useEffect(() => {
    const timer = setTimeout(() => { setExpired(true); onExpired() }, Math.max(0, enrollment.localExpiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [enrollment.localExpiresAt, onExpired])
  if (expired) return null
  const secret = enrollmentSecret(enrollment.uri)
  if (!secret) return <p role="alert">Некоректні дані налаштування. Поверніться пізніше та почніть заново.</p>
  return <>
    {qr ? <>
      <p>Відскануйте QR-код у застосунку-аутентифікаторі або введіть секрет вручну.</p>
      <svg role="img" aria-label="QR-код для налаштування TOTP" viewBox={`0 0 ${qr.size} ${qr.size}`}
        className="h-auto w-56 max-w-full bg-white" shapeRendering="crispEdges">
        <path d={qr.path} fill="black" />
      </svg>
    </> : <p role="status">Не вдалося створити QR-код. Скористайтеся ручним введенням.</p>}
    <p>Для ручного введення: TOTP, 6 цифр, 30 секунд, SHA-1.</p>
    <SecretText text={secret} />
    <p>Налаштування чинне до {formatDate(enrollment.expiresAt)}.</p>
    <form className="space-y-3" onSubmit={(event) => {
      event.preventDefault()
      const code = formText(event.currentTarget, 'code')
      event.currentTarget.reset()
      confirm(code)
    }}>
      <Code id="confirm-totp" />
      <button className={buttonClass} disabled={busy}>Підтвердити новий захист</button>
    </form>
  </>
}

function ManageMfa({ session, complete, onConfirming }: {
  session: Session; complete: (codes: string[], rotated: boolean) => void; onConfirming: (pending: boolean) => void
}) {
  const [enrollment, setEnrollment] = useState<Enrollment>()
  const [expiredSetup, setExpiredSetup] = useState<number>()
  const [fresh, setFresh] = useState(false)
  const [showReauth, setShowReauth] = useState(false)
  const action = useAction()
  useEffect(() => {
    const clear = () => setEnrollment(undefined)
    window.addEventListener('pagehide', clear)
    return () => window.removeEventListener('pagehide', clear)
  }, [])
  const recovering = session.state === 'mfa_recovery'
  const setupDeadline = recovering ? session.localExpiresAt : undefined
  useEffect(() => {
    if (!setupDeadline) return
    const timer = setTimeout(() => {
      setEnrollment(undefined)
      setExpiredSetup(setupDeadline)
      void auth.refresh()
    }, Math.max(0, setupDeadline - Date.now()))
    return () => clearTimeout(timer)
  }, [setupDeadline])
  if (setupDeadline && expiredSetup === setupDeadline) return <ExpiredMfa />
  const deadline = enrollment?.localExpiresAt ?? setupDeadline
  const stale = action.error instanceof ApiError && action.error.code === 'mfa_stale'
  return <Panel title={recovering ? 'Налаштування двофакторного захисту' : 'Двофакторний захист'}>
    <p>{recovering ? 'Доступ до кабінету з’явиться після підтвердження нового чинника.' :
      'Попередній чинник і резервні коди діють до підтвердження нового чинника.'}</p>
    {recovering && session.setupMode === 'recovery' && <p>Відновлення чинного двофакторного захисту.</p>}
    {deadline && <Countdown key={deadline} expiresAt={deadline} />}
    {!enrollment && <button className={buttonClass} disabled={action.busy} onClick={() => {
      setFresh(false)
      void action.run(async () => {
        const next = await auth.mutate<EnrollmentReply>('/auth/mfa/enroll', { body: {} })
        setEnrollment({ ...next, localExpiresAt: localDeadline(next.expiresAt, next.serverTime) })
      })
    }}>{recovering ? 'Почати налаштування' : 'Налаштувати новий чинник'}</button>}
    {enrollment && <EnrollmentForm enrollment={enrollment} busy={action.busy} onExpired={() => setEnrollment(undefined)}
      confirm={(code) => {
        setFresh(false)
        void action.run(async () => {
          onConfirming(true)
          try {
            const result = await auth.mutate<SessionReply & { recoveryCodes: string[] }>('/auth/mfa/enroll/confirm',
              { body: { code } }, 'session')
            setEnrollment(undefined)
            complete(result.recoveryCodes, true)
          } finally { onConfirming(false) }
        })
      }} />}
    {!recovering && <div className="flex flex-wrap gap-3">
      <button className={buttonClass} disabled={action.busy} onClick={() => {
        if (!window.confirm('Випустити нові резервні коди? Попередні коди буде скасовано.')) return
        setFresh(false)
        void action.run(async () => {
          const { recoveryCodes } = await auth.mutate<{ recoveryCodes: string[] }>('/auth/mfa/recovery-codes/regenerate', { body: {} })
          complete(recoveryCodes, false)
        })
      }}>Випустити нові резервні коди</button>
      {!(stale && !fresh) && <button className="min-h-11 underline" type="button" aria-expanded={showReauth}
        onClick={() => setShowReauth(!showReauth)}>{showReauth ? 'Приховати форму перевірки' : 'Повторна перевірка особи'}</button>}
    </div>}
    <Notice error={fresh ? undefined : action.error} />
    {!recovering && (showReauth || (stale && !fresh)) && <Reauthenticate onVerified={() => { setFresh(true); setShowReauth(false) }} />}
    {fresh && <p role="status">Особу підтверджено. Повторіть потрібну дію.</p>}
  </Panel>
}

export default function MfaPage({ manage = false }: { manage?: boolean }) {
  const session = useSession()
  const version = useSessionVersion()
  const [result, setResult] = useState<{ version: number; codes: string[] }>()
  const [confirming, setConfirming] = useState(false)
  useEffect(() => {
    const clear = () => setResult(undefined)
    const unsubscribe = auth.store.subscribe(({ version: current }) => {
      setResult((previous) => previous?.version === current ? previous : undefined)
    })
    window.addEventListener('pagehide', clear)
    return () => { unsubscribe(); window.removeEventListener('pagehide', clear) }
  }, [])
  if (session.state === 'loading') return <SessionLoading />
  if (session.state === 'unavailable') return <SessionUnavailable />
  if (session.state === 'guest') return <ExpiredMfa />
  if (session.state === 'mfa_pending') return <PendingMfa />
  if (session.state === 'authenticated') {
    if (session.user.role === 'user') return <Navigate to="/account" replace />
    if (result?.version === version) return <Panel title="Нові резервні коди">
      <p>Збережіть ці одноразові коди в захищеному місці. Побачити цей набір повторно неможливо.</p>
      <SecretText text={result.codes.join('\n')} filename="museum-recovery-codes.txt" />
      <Link className="museum-text-link underline" to="/account" onClick={() => setResult(undefined)}>Збережено, до кабінету</Link>
    </Panel>
    if (confirming && !manage) return <SessionLoading />
    if (!manage) return <Navigate to="/account" replace />
  }
  return <ManageMfa key={version} session={session} onConfirming={setConfirming} complete={(codes, rotated) => {
    const expected = version + Number(rotated)
    if (auth.store.getState().version === expected) setResult({ version: expected, codes })
  }} />
}
