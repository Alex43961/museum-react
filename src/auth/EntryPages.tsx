import { useState } from 'react'
import { Link, Navigate } from 'react-router'
import { request, type SessionReply } from './api'
import { sessionHome } from './navigation'
import { SessionLoading, SessionUnavailable } from './routes'
import { auth } from './session'
import { useAction, useSession } from './hooks'
import { formText } from './presentation'
import { buttonClass, Field, Notice, Panel, Password } from './ui'

export function LoginPage() {
  const session = useSession()
  const action = useAction()
  if (session.state === 'loading') return <SessionLoading />
  if (session.state === 'unavailable') return <SessionUnavailable />
  if (session.state !== 'guest') return <Navigate to={sessionHome(session)} replace />
  return <Panel title="Вхід">
    <form className="space-y-4" onSubmit={(event) => {
      event.preventDefault()
      const form = event.currentTarget
      const body = { email: formText(form, 'email'), password: formText(form, 'password') }
      void action.run(async () => {
        try { await auth.mutate<SessionReply>('/auth/login', { body }, 'session') } finally {
          const password = form.elements.namedItem('password')
          if (password instanceof HTMLInputElement) password.value = ''
        }
      })
    }}>
      <Field label="Електронна адреса" id="login-email" name="email" type="email" autoComplete="username" maxLength={254} required />
      <Password id="login-password" kind="current-password" />
      <Notice error={action.error} />
      <button className={buttonClass} disabled={action.busy}>{action.busy ? 'Входимо…' : 'Увійти'}</button>
    </form>
    <nav aria-label="Допомога з входом" className="flex flex-wrap gap-x-4">
      <Link className="museum-text-link underline" to="/password/forgot">Забули пароль?</Link>
      <Link className="museum-text-link underline" to="/register">Зареєструватися</Link>
    </nav>
  </Panel>
}

export function MailPage({ reset = false }: { reset?: boolean }) {
  const [accepted, setAccepted] = useState(false)
  const action = useAction()
  return <Panel title={reset ? 'Відновлення пароля' : 'Реєстрація'}>
    <p>{reset ? 'Запросіть посилання для встановлення нового пароля.' :
      'Спочатку підтвердьте адресу. Ім’я та пароль можна буде вказати після переходу за посиланням у листі.'}</p>
    <form className="space-y-4" onSubmit={(event) => {
      event.preventDefault()
      const body = { email: formText(event.currentTarget, 'email') }
      void action.run(async () => {
        await request(reset ? '/auth/password/forgot' : accepted ? '/auth/email/resend' : '/auth/register',
          { method: 'POST', body, anonymous: true })
        setAccepted(true)
      })
    }}>
      <Field label="Електронна адреса" id="request-email" name="email" type="email" autoComplete="email" maxLength={254} required />
      {accepted && <p role="status">Якщо для цієї адреси можна надіслати лист, він надійде незабаром. Також перевірте папку спаму.</p>}
      <Notice error={action.error} />
      <button className={buttonClass} disabled={action.busy}>
        {action.busy ? 'Надсилаємо…' : accepted ? 'Надіслати повторно' : 'Надіслати лист'}
      </button>
    </form>
    <Link className="museum-text-link underline" to="/login">До входу</Link>
  </Panel>
}
