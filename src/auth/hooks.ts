import { useRef, useState } from 'react'
import { useStore } from 'zustand'
import { auth } from './session'

export const useSession = () => useStore(auth.store, (view) => view.session)
export const useSessionVersion = () => useStore(auth.store, (view) => view.version)

export function useAction() {
  const active = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>()
  async function run(action: () => Promise<void>) {
    if (active.current) return
    active.current = true
    setBusy(true)
    setError(undefined)
    try { await action() } catch (failure) { setError(failure) } finally {
      active.current = false
      setBusy(false)
    }
  }
  return { run, busy, error }
}
