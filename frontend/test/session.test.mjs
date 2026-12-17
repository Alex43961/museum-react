import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ApiError, createApi, errorText } from '../../src/auth/api.ts'
import { protectedAccess, sessionHome } from '../../src/auth/navigation.ts'
import { createSessionClient } from '../../src/auth/session.ts'

const user = { id: 'fixture-user', displayName: 'Марія', role: 'user', email: 'user@example.test' }
const authenticated = { state: 'authenticated', user }
const guest = { state: 'guest' }

function queue() {
  let tail = Promise.resolve()
  return (action) => {
    const next = tail.then(action)
    tail = next.catch(() => {})
    return next
  }
}

function fixture(initial = guest) {
  let session = initial
  let csrfToken = 'test-csrf'
  let changeCount = 0
  const calls = []
  const transitions = new Map([
    ['/auth/login', authenticated],
    ['/auth/mfa/verify', { state: 'authenticated', user: { ...user, role: 'editor' } }],
    ['/auth/mfa/recover', { state: 'mfa_recovery' }],
    ['/auth/logout', guest],
  ])
  let handler
  const lock = queue()
  function set(next) {
    session = next
    csrfToken = `test-csrf-${++changeCount}`
  }
  const api = async (path, options = {}) => {
    calls.push([path, options])
    const custom = handler?.(path)
    if (custom) return custom
    if (path === '/auth/me') {
      if (session.state === 'guest') throw new ApiError(401, 'authentication_required')
      return session
    }
    if (path === '/auth/csrf') return { csrfToken }
    assert.equal(options.csrf, csrfToken)
    const next = transitions.get(path)
    assert.ok(next)
    set(next)
    if (session.state === 'authenticated') {
      const { id, role, displayName } = session.user
      return { state: session.state, user: { id, role, displayName }, csrfToken }
    }
    return { ...session, csrfToken }
  }
  const create = (notify) => createSessionClient(api, lock, notify)
  return { client: create(), create, calls, set, intercept: (next) => { handler = next } }
}

test('reload restores server session without exposing a guest or retaining credentials and tokens', async () => {
  const { client, calls } = fixture(authenticated)
  assert.equal(client.store.getState().session.state, 'loading')
  await client.refresh()
  assert.deepEqual(client.store.getState(), { session: authenticated, version: 1 })
  assert.deepEqual(calls.map(([path]) => path), ['/auth/me', '/auth/csrf'])
  assert.equal(calls[1][1].recover, false)
})

test('passive context checks avoid touching sessions and reconcile a changed context', async () => {
  const { client, calls, set } = fixture(authenticated)
  await client.refresh()
  calls.length = 0
  await client.checkContext()
  assert.deepEqual(calls, [['/auth/csrf', {}]])
  assert.deepEqual(client.store.getState().session, authenticated)

  calls.length = 0
  set(guest)
  await client.checkContext()
  assert.deepEqual(calls, [['/auth/csrf', {}], ['/auth/me', {}], ['/auth/csrf', { recover: true }]])
  assert.deepEqual(client.store.getState().session, guest)
})

test('a failed or unrecognized session check stays unavailable until the server confirms the context', async () => {
  const { client, intercept } = fixture(authenticated)
  intercept(() => Promise.reject(new ApiError(401, 'request_failed')))
  await client.refresh()
  assert.deepEqual(client.store.getState().session, { state: 'unavailable' })
  intercept(undefined)
  await client.checkContext()
  assert.deepEqual(client.store.getState().session, authenticated)
  intercept(() => Promise.reject(new ApiError(503, 'auth_unavailable')))
  await client.checkContext()
  assert.deepEqual(client.store.getState().session, { state: 'unavailable' })
})

test('ordinary login rotates the in-memory context and goes to a fixed internal route', async () => {
  const { client, calls } = fixture()
  await client.refresh()
  assert.equal(calls[1][1].recover, true)
  await client.mutate('/auth/login', { body: { email: 'user@example.test', password: 'fixture' } }, 'session')
  assert.equal(client.store.getState().session.user.email, undefined)
  await client.refresh()
  assert.deepEqual(client.store.getState().session, authenticated)
  assert.equal(sessionHome(client.store.getState().session), '/account')
  await client.mutate('/auth/logout', { body: {} }, 'guest')
  assert.deepEqual(client.store.getState().session, guest)
})

test('limited MFA contexts redirect away from the full cabinet and do not expose an account', async () => {
  const { client } = fixture({ state: 'mfa_pending' })
  await client.refresh()
  assert.equal(sessionHome(client.store.getState().session), '/mfa')
  await client.mutate('/auth/mfa/recover', { body: { code: 'fixture', method: 'grant' } }, 'session')
  assert.deepEqual(client.store.getState().session, { state: 'mfa_recovery' })
  assert.equal(protectedAccess(client.store.getState().session), 'mfa_recovery')
})

test('successful TOTP upgrades the limited session', async () => {
  const { client } = fixture({ state: 'mfa_pending' })
  await client.refresh()
  await client.mutate('/auth/mfa/verify', { body: { code: '123456' } }, 'session')
  assert.equal(protectedAccess(client.store.getState().session, 'editor'), 'allowed')
})

test('initial, guest and role-specific protected route decisions', () => {
  assert.equal(protectedAccess({ state: 'loading' }), 'loading')
  assert.equal(protectedAccess(guest, 'admin'), 'guest')
  assert.equal(protectedAccess(authenticated, 'editor'), 'forbidden')
  for (const role of ['editor', 'admin']) {
    const session = { state: 'authenticated', user: { ...user, role } }
    assert.equal(protectedAccess(session, role), 'allowed')
    assert.equal(protectedAccess(session, role === 'admin' ? 'editor' : 'admin'), 'forbidden')
  }
})

test('CSRF recovery does not automatically replay a rejected mutation', async () => {
  const { client, calls, set, intercept } = fixture(authenticated)
  await client.refresh()
  intercept((path) => {
    if (path !== '/auth/logout') return undefined
    set(authenticated)
    return Promise.reject(new ApiError(403, 'csrf_denied'))
  })
  await assert.rejects(client.mutate('/auth/logout', { body: {} }, 'guest'), { code: 'csrf_denied' })
  assert.equal(calls.filter(([path]) => path === '/auth/logout').length, 1)
  intercept(undefined)
  await client.mutate('/auth/logout', { body: {} }, 'guest')
  assert.deepEqual(client.store.getState().session, guest)
})

test('closing a confirmed action while its CSRF check is pending prevents dispatch', async () => {
  const { client, calls, intercept } = fixture(authenticated)
  await client.refresh()
  let release
  const entered = new Promise((started) => {
    intercept((path) => path === '/auth/csrf' ? new Promise((resolve) => { release = resolve; started() }) : undefined)
  })
  let current = true
  const path = '/admin/users/fixture-target/status'
  const attempt = client.mutate(path, { method: 'PATCH', body: { blocked: true } }, 'keep', () => current)
  const rejection = assert.rejects(attempt, { code: 'context_changed' })
  await entered
  current = false
  release({ csrfToken: 'test-csrf' })
  await rejection
  assert.equal(calls.some(([request]) => request === path), false)
})

test('shared lock orders cookie recovery and login across two tabs and rejects a stale action', async () => {
  const { client, create, calls, intercept } = fixture()
  await client.refresh()
  const tab = create()
  await tab.refresh()
  let unblock
  const gate = new Promise((resolve) => { unblock = resolve })
  intercept((path) => path === '/auth/me' ? gate.then(() => { throw new ApiError(401, 'authentication_required') }) : undefined)
  const recovery = client.refresh()
  const login = tab.mutate('/auth/login', { body: {} }, 'session')
  const stale = client.mutate('/auth/logout', { body: {} }, 'guest')
  const rejection = assert.rejects(stale, { code: 'context_changed' })
  unblock()
  await recovery
  intercept(undefined)
  await login
  await rejection
  assert.ok(calls.findLastIndex(([path, options]) => path === '/auth/csrf' && options.recover) < calls.findIndex(([path]) => path === '/auth/login'))
  assert.equal(calls.filter(([path]) => path === '/auth/logout').length, 0)
  assert.deepEqual(client.store.getState().session, authenticated)
})

test('old protected read cannot win after logout, and expired MFA recovers the invalid cookie', async () => {
  const { client, calls, set, intercept } = fixture(authenticated)
  await client.refresh()
  let complete
  intercept((path) => path === '/me/sessions' ? new Promise((resolve) => { complete = resolve }) : undefined)
  const read = client.read('/me/sessions')
  await client.mutate('/auth/logout', { body: {} }, 'guest')
  complete({ sessions: [] })
  await assert.rejects(read, { code: 'context_changed' })
  set({ state: 'mfa_pending' })
  await client.refresh()
  set(guest)
  await assert.rejects(client.mutate('/auth/mfa/verify', { body: {} }, 'session'), { code: 'context_changed' })
  assert.deepEqual(client.store.getState().session, guest)
  assert.equal(calls.at(-1)[1].recover, true)
})

test('revocation on another device is detected by authenticated API reads', async () => {
  const { client, set, intercept } = fixture(authenticated)
  await client.refresh()
  set(guest)
  intercept((path) => path === '/me/sessions' ? Promise.reject(new ApiError(401, 'authentication_required')) : undefined)
  await assert.rejects(client.read('/me/sessions'), { status: 401 })
  assert.deepEqual(client.store.getState().session, guest)
})

test('API accepts only relative trusted paths from callers, omits cookies for email, and sanitizes errors', async () => {
  const forbidden = createApi(() => { assert.fail('unsafe API path reached fetch') })
  await assert.rejects(forbidden('/../../login'), { status: 400 })
  for (const status of [401, 403, 409, 429, 503]) {
    const api = createApi(async (path, options) => {
      assert.equal(path, '/api/v1/auth/register')
      assert.equal(options.credentials, 'omit')
      assert.equal(options.redirect, 'error')
      assert.equal(options.headers['X-Museum-Request'], '1')
      return new Response(JSON.stringify({ code: 'fixture-unknown-secret' }), { status, headers: { 'Retry-After': '15' } })
    })
    await assert.rejects(api('/auth/register', { method: 'POST', body: {}, anonymous: true }), (error) => {
      assert.equal(error.status, status)
      assert.equal(error.code, 'request_failed')
      assert.doesNotMatch(errorText(error), /fixture-unknown-secret/)
      if (status === 429) assert.match(errorText(error), /15/)
      return true
    })
  }
})

test('session refresh failure yields unavailable, with no credential, CSRF or profile in the store', async () => {
  const { client, intercept } = fixture(authenticated)
  await client.refresh()
  intercept(() => Promise.reject(new ApiError(503, 'auth_unavailable')))
  await client.refresh()
  assert.deepEqual(client.store.getState(), { session: { state: 'unavailable' }, version: 2 })
})

test('unrecognized session responses cannot grant protected access', async () => {
  const { client, intercept } = fixture()
  intercept(() => Promise.resolve({ state: 'unknown', csrfToken: 'fixture' }))
  await client.refresh()
  assert.equal(protectedAccess(client.store.getState().session, 'admin'), 'unavailable')
})

test('email hydrates from the full own-profile response without changing the session scope', async () => {
  const { client, intercept } = fixture(authenticated)
  await client.refresh()
  const version = client.store.getState().version
  assert.equal(client.store.getState().session.user.email, 'user@example.test')
  intercept((path) => path === '/auth/me' ? Promise.resolve({ ...authenticated, user: { ...user, email: 'new@example.test' } }) : undefined)
  await client.refresh()
  assert.equal(client.store.getState().session.user.email, 'new@example.test')
  assert.equal(client.store.getState().version, version)
  intercept((path) => path === '/auth/me' ? Promise.resolve({ state: 'mfa_recovery', user }) : undefined)
  await client.refresh()
  assert.deepEqual(client.store.getState().session, { state: 'mfa_recovery' })
})

test('authentication flow never accesses persistent web storage', async (t) => {
  for (const name of ['localStorage', 'sessionStorage']) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, get() { throw new Error(`authentication tried to access ${name}`) } })
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  const { client } = fixture()
  await client.refresh()
  await client.mutate('/auth/login', { body: { password: 'fixture' } }, 'session')
  await client.mutate('/auth/logout', { body: {} }, 'guest')
})
