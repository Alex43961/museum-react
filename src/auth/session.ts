import { createStore } from 'zustand/vanilla'
import { ApiError, asSession, request, type Session } from './api.ts'

type Snapshot = Session | { state: 'loading' } | { state: 'guest' } | { state: 'unavailable' }
type View = { session: Snapshot; version: number }
type Lock = <T>(action: () => Promise<T>) => Promise<T>
type Csrf = { csrfToken: string }
type Mutation = { method?: 'POST' | 'PATCH' | 'DELETE'; body?: object }
type Outcome = 'keep' | 'sync' | 'session' | 'guest'

function csrfFrom(raw: unknown) {
  if (typeof raw === 'object' && raw !== null && 'csrfToken' in raw && typeof raw.csrfToken === 'string' && raw.csrfToken) {
    return raw.csrfToken
  }
  throw new ApiError(503, 'auth_unavailable')
}

export function createSessionClient(api = request, lock: Lock, notify = () => {}) {
  const store = createStore<View>(() => ({ session: { state: 'loading' }, version: 0 }))
  let csrf: string | undefined
  let pending: Promise<void> | undefined

  function publish(session: Snapshot, token?: string) {
    const previous = store.getState()
    const contextChanged = previous.session.state !== session.state || csrf !== token ||
      (session.state === 'authenticated' && previous.session.state === 'authenticated' &&
        (session.user.id !== previous.session.user.id || session.user.role !== previous.session.user.role))
    const profileChanged = session.state === 'authenticated' && previous.session.state === 'authenticated' &&
      (session.user.displayName !== previous.session.user.displayName || session.user.email !== previous.session.user.email)
    csrf = token
    const setupChanged = session.state === 'mfa_recovery' && previous.session.state === 'mfa_recovery' &&
      (session.expiresAt !== previous.session.expiresAt || session.setupMode !== previous.session.setupMode ||
        Math.abs((session.localExpiresAt ?? 0) - (previous.session.localExpiresAt ?? 0)) > 2000)
    if (contextChanged || profileChanged || setupChanged) store.setState({ session, version: previous.version + Number(contextChanged) })
  }

  async function me(): Promise<Session | { state: 'guest' }> {
    try {
      const profile = asSession(await api<unknown>('/auth/me'))
      if (profile.state === 'authenticated' && !profile.user.email) throw new ApiError(503, 'auth_unavailable')
      return profile
    } catch (error) {
      if (error instanceof ApiError && error.status === 401 && error.code === 'authentication_required') return { state: 'guest' }
      throw error
    }
  }

  async function synchronize() {
    const session = await me()
    const result = await api<Csrf>('/auth/csrf', { recover: session.state === 'guest' })
    publish(session, csrfFrom(result))
  }

  function reconcile(action: () => Promise<void>): Promise<void> {
    if (!pending) pending = lock(action).catch(() => publish({ state: 'unavailable' }))
      .finally(() => { pending = undefined })
    return pending
  }

  function refresh(afterCurrent = false): Promise<void> {
    if (pending && afterCurrent) return pending.then(() => refresh())
    return reconcile(synchronize)
  }

  function checkContext() {
    return reconcile(async () => {
      // A passive check must not extend the session's idle deadline via /auth/me.
      if (!csrf || csrfFrom(await api<Csrf>('/auth/csrf')) !== csrf) await synchronize()
    })
  }

  async function mutate<T>(path: `/${string}`, { method = 'POST', body }: Mutation, outcome: Outcome = 'keep',
    isCurrent = () => true) {
    const version = store.getState().version
    return lock(async () => {
      try {
        if (!csrf || version !== store.getState().version || !isCurrent()) throw new ApiError(409, 'context_changed')
        // Recheck the cookie context inside the same origin-wide lock; stale UI must
        // never submit an action using a freshly acquired token for another session.
        const token = csrfFrom(await api<Csrf>('/auth/csrf'))
        if (token !== csrf) {
          await synchronize()
          throw new ApiError(409, 'context_changed')
        }
        if (!isCurrent()) throw new ApiError(409, 'context_changed')
        const result = await api<T>(path, { method, body, csrf })
        if (outcome === 'session') {
          publish(asSession(result), csrfFrom(result))
        } else if (outcome === 'guest') {
          publish({ state: 'guest' }, csrfFrom(result))
        } else if (outcome === 'sync') {
          await synchronize()
        }
        if (outcome !== 'keep') notify()
        return result
      } catch (error) {
        if (error instanceof ApiError && (error.status === 401 || error.code === 'csrf_denied' || error.code === 'mfa_required')) {
          try { await synchronize() } catch { publish({ state: 'unavailable' }) }
        }
        if (error instanceof ApiError && error.status === 503 && outcome !== 'keep') {
          publish({ state: 'unavailable' })
          notify()
        }
        throw error
      }
    })
  }

  async function read<T>(path: `/${string}`) {
    const version = store.getState().version
    try {
      const result = await api<T>(path)
      if (version !== store.getState().version) throw new ApiError(409, 'context_changed')
      return result
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.code === 'mfa_required' || error.code === 'forbidden')) {
        await refresh()
      }
      throw error
    }
  }

  return { store, refresh, checkContext, read, mutate }
}

export const channelName = 'museum:session'
let channel: BroadcastChannel | undefined
export function sessionChannel() {
  if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') channel ??= new BroadcastChannel(channelName)
  return channel
}

const browserLock: Lock = (action) => window.location.protocol === 'https:' && navigator.locks
  ? navigator.locks.request(channelName, action)
  : Promise.reject(new ApiError(503, 'browser_unsupported'))

export const auth = createSessionClient(request, browserLock, () => sessionChannel()?.postMessage('changed'))
