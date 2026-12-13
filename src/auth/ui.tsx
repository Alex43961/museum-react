import { useState, type InputHTMLAttributes, type ReactNode } from 'react'
import { errorText } from './api'
import { useAction } from './hooks'

export const buttonClass = 'min-h-11 rounded bg-emerald-900 px-4 py-2 font-medium text-white hover:bg-emerald-800 focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-60'
const fieldClass = 'min-h-11 w-full rounded border border-stone-500 bg-white px-3 py-2 text-stone-900 focus-visible:outline-2 focus-visible:outline-emerald-800'

export function Panel({ title, children }: { title: string; children: ReactNode }) {
  return <section className="mx-auto w-full max-w-3xl space-y-5 rounded border border-stone-300 bg-[#fbf5e9] p-4 text-stone-900 sm:p-8">
    <h1 className="font-serif text-2xl font-bold">{title}</h1>
    {children}
  </section>
}

export function Field({ label, id, ...input }: InputHTMLAttributes<HTMLInputElement> & { label: string; id: string }) {
  return <div className="space-y-1">
    <label className="block font-medium" htmlFor={id}>{label}</label>
    <input className={fieldClass} id={id} {...input} />
  </div>
}

export function Password({ id, kind }: { id: string; kind: 'current-password' | 'new-password' }) {
  const [visible, setVisible] = useState(false)
  return <div className="space-y-1">
    <Field label="Пароль" id={id} name="password" type={visible ? 'text' : 'password'} autoComplete={kind} required />
    <button type="button" className="min-h-11 underline focus-visible:outline-2" onClick={() => setVisible(!visible)}>
      {visible ? 'Приховати пароль' : 'Показати пароль'}
    </button>
  </div>
}

export function Code({ id }: { id: string }) {
  return <Field label="Шестизначний код" id={id} name="code" inputMode="numeric" autoComplete="one-time-code"
    pattern="[0-9]{6}" maxLength={6} required />
}

export function Notice({ error }: { error: unknown }) {
  return error ? <p role="alert" className="text-red-900">{errorText(error)}</p> : null
}

export function SecretText({ text, filename }: { text: string; filename?: string }) {
  const action = useAction()
  const [copied, setCopied] = useState(false)
  function download() {
    const url = URL.createObjectURL(new Blob([text + '\n'], { type: 'text/plain;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    link.download = filename ?? 'museum-codes.txt'
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return <div className="space-y-2">
    <pre className="whitespace-pre-wrap break-all rounded bg-white p-3">{text}</pre>
    <div className="flex flex-wrap gap-2">
      <button className={buttonClass} type="button" disabled={action.busy} onClick={() => void action.run(async () => {
        await navigator.clipboard.writeText(text)
        setCopied(true)
      })}>Копіювати</button>
      {filename && <button className={buttonClass} type="button" onClick={download}>Зберегти файл</button>}
    </div>
    {copied && <p role="status">Скопійовано. Очистьте буфер обміну після використання.</p>}
    <Notice error={action.error} />
  </div>
}
