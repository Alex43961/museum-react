import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Writable } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Pool } from 'pg'
import { buildApp } from '../src/app.js'
import { readAuthConfig, type EnabledAuthConfig } from '../src/auth-config.js'
import { createToken, tokenDigest } from '../src/auth/identity.js'
import { createPasswords } from '../src/auth/passwords.js'
import { createDenialRecorder } from '../src/auth/security-events.js'
import { authorizationDenial, hasFreshMfa, type Role, type Session } from '../src/auth/session-authorization.js'
import { applyMigrations } from '../src/db/migrations.js'
import { withDockerRun } from './docker-run.js'
import { createIsolatedPostgres } from './postgres.js'

const origin = 'https://museum.example.test'
const password = 'коректний пароль 🦉 для входу'
const replacement = 'новий пароль після відновлення'
const visitor = 'Visitor+Sessions@example.test'
const editor = 'editor@example.test'
const admin = 'admin@example.test'
const other = 'other@example.test'
const proxy = '192.0.2.100'
const authHeaders = { origin, 'x-museum-request': '1', 'content-type': 'application/json' }
const recoveryHeaders = { 'x-museum-recover-session': '1' }
const clearedSession = '__Host-museum-session=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax'
const second = 1000
const hour = 3600 * second

type App = ReturnType<typeof buildApp>
type Response = Awaited<ReturnType<App['inject']>>
type Context = { cookie: string; csrfToken: string }

function cookieLines(response: Response): string[] {
  const raw = response.headers['set-cookie']
  return raw ? [raw].flat() : []
}

function cookie(response: Response, name: 'session' | 'csrf') {
  const line = cookieLines(response).find((value) => value.startsWith(`__Host-museum-${name}=`))
  assert.ok(line, `expected ${name} cookie`)
  return line.split(';', 1)[0]
}

function get(app: App, path: string, context?: Context, headers: Record<string, string> = {}) {
  return app.inject({ url: `/api/v1${path}`, headers: { ...(context && { cookie: context.cookie }), ...headers } })
}

async function fresh(app: App): Promise<Context> {
  const response = await get(app, '/auth/csrf')
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  return { cookie: cookie(response, 'csrf'), csrfToken: response.json().csrfToken }
}

function post(app: App, path: string, payload: object, context?: Context, headers: Record<string, string> = {},
  remoteAddress = '192.0.2.1') {
  return app.inject({ url: `/api/v1${path}`, method: 'POST', payload, remoteAddress,
    headers: { ...authHeaders, ...(context && { cookie: context.cookie, 'x-csrf-token': context.csrfToken }), ...headers } })
}

function login(app: App, context: Context, email: string, supplied = password,
  headers?: Record<string, string>, ip?: string) {
  return post(app, '/auth/login', { email, password: supplied }, context, headers, ip)
}

async function open(app: App, email = visitor, supplied = password, previous?: Context): Promise<Context> {
  const response = await login(app, previous ?? await fresh(app), email, supplied)
  assert.equal(response.statusCode, 200, response.body)
  return { cookie: cookie(response, 'session'), csrfToken: response.json().csrfToken }
}

function remove(app: App, context: Context, id: string, headers: Record<string, string> = {}) {
  return app.inject({ method: 'DELETE', url: `/api/v1/me/sessions/${id}`,
    headers: { origin, 'x-museum-request': '1', cookie: context.cookie, 'x-csrf-token': context.csrfToken, ...headers } })
}

function check(response: Response, status: number, code: string) {
  assert.equal(response.statusCode, status, response.body)
  assert.deepEqual(response.json(), { code })
  assert.equal(response.headers['cache-control'], 'no-store')
}

test('role checks are exact and freshness requires a verified, recent MFA timestamp', () => {
  const at = new Date('2026-12-01T12:00:00Z')
  const session: Session = {
    id: randomUUID(), user: { id: randomUUID(), displayName: 'Музей', role: 'admin' }, state: 'authenticated',
    created_at: at, last_seen_at: at, expires_at: new Date(at.getTime() + hour), revoked_at: null, mfa_verified_at: at,
  }
  assert.equal(authorizationDenial(session, { state: 'authenticated', roles: ['editor'] }), 'role')
  assert.equal(authorizationDenial(session, { state: 'authenticated', roles: ['admin'] }), undefined)
  const pending = { ...session, state: 'mfa_pending' } as const
  assert.equal(authorizationDenial(pending, { state: 'mfa_pending' }), undefined)
  assert.equal(authorizationDenial(pending, { state: 'authenticated' }), 'mfa_required')
  assert.equal(hasFreshMfa(pending, at, 300), false)
  assert.equal(hasFreshMfa(session, new Date(at.getTime() - 1), 300), false)
  assert.equal(hasFreshMfa(session, new Date(at.getTime() + 299_999), 300), true)
  assert.equal(hasFreshMfa(session, new Date(at.getTime() + 300_000), 300), false)
})

test('denial recorder bounds admissions per reason even when writes are pending', async () => {
  let time = 0
  let attempts = 0
  const gate = delay(0)
  const pool = { query: async () => { attempts++; await gate } } as unknown as Pool
  const record = createDenialRecorder(pool, Buffer.alloc(32, 37), () => time)
  const denial = { type: 'authorization_denied', outcome: 'denied', reason: 'invalid_session' } as const
  const pending = [record('192.0.2.1', 'first', denial), record('::ffff:192.0.2.1', 'duplicate', denial)]
  assert.equal(attempts, 1)
  for (let index = 0; index < 10_000; index++) {
    pending.push(record(`2001:db8::${(index + 1).toString(16)}`, 'unique', denial))
  }
  assert.equal(attempts, 16)
  pending.push(record('192.0.2.1', 'separate_reason', { ...denial, reason: 'csrf' }))
  assert.equal(attempts, 17)
  time = 60_000
  pending.push(record('192.0.2.1', 'next_window', denial))
  assert.equal(attempts, 18)
  await Promise.all(pending)
})

test('login, sessions, CSRF and security events use isolated PostgreSQL', { timeout: 120_000 }, async (t) => {
  await withDockerRun(t.signal, (message) => t.diagnostic(message), async (run, signal) => {
    const { client, databaseUrl, confirmTarget } = await createIsolatedPostgres(run, signal, (message) => t.diagnostic(message))
    const settings: EnabledAuthConfig = {
      ...readAuthConfig({ AUTH_RATE_LOGIN_ACCOUNT_LIMIT: '100', AUTH_RATE_LOGIN_IP_LIMIT: '100',
        AUTH_RATE_WINDOW_SECONDS: '86400', AUTH_TRUSTED_PROXY_IP: proxy }),
      publicOrigin: origin,
      mailKeys: { activeVersion: 1, keys: new Map([[1, Buffer.alloc(32, 30)]]) },
      totpKeys: { activeVersion: 1, keys: new Map([[1, Buffer.alloc(32, 32)]]) },
      rateLimitSecret: Buffer.alloc(32, 31),
    }
    const base = Date.now()
    let clock = base
    const delivery = { send: async () => {} }
    const logs: string[] = []
    const logStream = new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk)); done() } })
    const app = buildApp(databaseUrl, { auth: { config: settings, delivery, clock: () => new Date(clock) }, logStream })
    const passwords = createPasswords()
    const privateValues = [password, replacement, visitor, editor, admin, other]

    const digest = (context: Context) => tokenDigest(context.cookie.split('=', 2)[1])
    async function denialCount(reason: string) {
      const { rows: [row] } = await client.query<{ count: number }>(`select count(*)::int as count
        from museum.security_events where outcome = 'denied' and metadata->>'reason' = $1`, [reason])
      return row.count
    }
    async function sessionId(context: Context): Promise<string> {
      const { rows: [row] } = await client.query<{ id: string }>('select id from museum.sessions where digest = $1', [digest(context)])
      assert.ok(row)
      return row.id
    }

    async function insertAccount(email: string, role: Role, hash: string) {
      await client.query(`insert into museum.users (email, role, password_hash, email_verified_at, display_name)
        values ($1, $2, $3, statement_timestamp(), 'Музей')`, [email, role, hash])
    }

    async function resetToken(email: string) {
      const token = createToken()
      privateValues.push(token.text)
      await client.query(`insert into museum.user_tokens (user_id, purpose, digest, expires_at)
        select id, 'reset_password', $2, statement_timestamp() + interval '30 minutes'
        from museum.users where email_key = lower($1)`, [email, token.digest])
      return token.text
    }

    async function waitForAccountLock(queryStart: string) {
      for (let attempt = 0; attempt < 100; attempt++) {
        // The fixture holds its row lock in the same transaction that observes the waiters.
        await client.query('select pg_stat_clear_snapshot()')
        const result = await client.query(`select 1 from pg_stat_activity where pid <> pg_backend_pid()
          and wait_event_type = 'Lock' and datname = current_database() and query like $1`, [`${queryStart}%`])
        if (result.rowCount) return
        await delay(10, undefined, { signal })
      }
      assert.fail('expected request to wait on the account row')
    }

    try {
      await confirmTarget()
      await applyMigrations(databaseUrl)
      const hash = await passwords.hash(password)
      privateValues.push(hash)
      for (const [email, role] of [[visitor, 'user'], [other, 'user'], [admin, 'admin'], [editor, 'editor'],
        ['blocked@example.test', 'user']] as const) {
        await insertAccount(email, role, hash)
      }
      await client.query("update museum.users set blocked_at = statement_timestamp() where email = 'blocked@example.test'")
      await client.query("insert into museum.users (email) values ('inactive@example.test')")

      await t.test('missing credentials do not log and 200 unknown credentials from one IP log once', async () => {
        const before = await denialCount('invalid_session')
        const counters = (await client.query('select count(*) from museum.auth_rate_limits')).rows
        for (let index = 0; index < 25; index++) {
          for (const response of [await get(app, '/auth/me'), await post(app, '/auth/logout', {})]) {
            check(response, 401, 'authentication_required')
            assert.deepEqual(cookieLines(response), [])
          }
        }
        assert.equal(await denialCount('invalid_session'), before)

        let unknown: Context | undefined
        for (let batch = 0; batch < 20; batch++) {
          const responses = await Promise.all(Array.from({ length: 10 }, () => {
            const credential = createToken().text
            unknown ??= { cookie: `__Host-museum-session=${credential}`, csrfToken: '' }
            return get(app, '/auth/me', { cookie: `__Host-museum-session=${credential}`, csrfToken: '' })
          }))
          for (const response of responses) {
            check(response, 401, 'authentication_required')
            assert.deepEqual(cookieLines(response), [])
          }
        }
        assert.equal(await denialCount('invalid_session'), before + 1)
        assert.deepEqual((await client.query('select count(*) from museum.auth_rate_limits')).rows, counters)
        assert.ok(unknown)
        privateValues.push(unknown.cookie.split('=')[1], '127.0.0.1', '192.0.2.1', proxy)
        const recovery = await get(app, '/auth/csrf', unknown, recoveryHeaders)
        assert.equal(recovery.statusCode, 200)
        assert.ok(cookieLines(recovery).includes(clearedSession))
        const guest = { cookie: cookie(recovery, 'csrf'), csrfToken: recovery.json().csrfToken }
        assert.equal((await login(app, guest, visitor)).statusCode, 200)
      })

      await t.test('login issues opaque Secure cookies and only a digest is stored', async () => {
        const guest = await fresh(app)
        assert.notEqual(guest.cookie.split('=')[1], guest.csrfToken)
        const response = await login(app, guest, visitor.toUpperCase())
        assert.equal(response.statusCode, 200, response.body)
        assert.equal(response.headers['cache-control'], 'no-store')
        assert.ok(cookieLines(response).includes(`${cookie(response, 'session')}; Max-Age=604800; Path=/; Secure; HttpOnly; SameSite=Lax`))
        assert.ok(cookieLines(response).includes('__Host-museum-csrf=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax'))
        const session = { cookie: cookie(response, 'session'), csrfToken: response.json().csrfToken }
        assert.notEqual(guest.csrfToken, session.csrfToken)
        const id = await sessionId(session)
        assert.notEqual(id, session.cookie.split('=')[1])
        assert.ok(!response.body.includes(session.cookie.split('=')[1]))
        privateValues.push(session.csrfToken, session.cookie.split('=')[1], guest.csrfToken, guest.cookie.split('=')[1])
        const me = await get(app, '/auth/me', session)
        assert.deepEqual(me.json(), { state: 'authenticated',
          user: { id: response.json().user.id, role: 'user', displayName: 'Музей', email: visitor } })
        assert.equal(response.json().user.email, undefined)
        for (const invalidCookie of [`__Host-museum-session=${id}`, `${session.cookie}; ${session.cookie}`]) {
          const invalid = { ...session, cookie: invalidCookie }
          check(await get(app, '/auth/me', invalid), 401, 'authentication_required')
          const recovery = await get(app, '/auth/csrf', invalid, recoveryHeaders)
          assert.equal(recovery.statusCode, 200)
          assert.ok(cookieLines(recovery).includes(clearedSession))
        }
      })

      await t.test('wrong password, unknown, inactive and blocked accounts have the same external response', async () => {
        const guest = await fresh(app)
        for (const [email, supplied] of [[visitor, 'wrong password'], ['unknown@example.test', password],
          ['inactive@example.test', password], ['blocked@example.test', password], ['not an email', password]]) {
          const response = await login(app, guest, email, supplied, { 'request-id': password })
          check(response, 401, 'invalid_credentials')
          assert.deepEqual(cookieLines(response), [])
        }
      })

      await t.test('editor and admin get only mfa_pending, including after database state checks', async () => {
        for (const email of [editor, admin]) {
          clock = base
          const response = await login(app, await fresh(app), email)
          assert.equal(response.statusCode, 200, response.body)
          const session = { cookie: cookie(response, 'session'), csrfToken: response.json().csrfToken }
          assert.ok(cookieLines(response).includes(`${session.cookie}; Max-Age=300; Path=/; Secure; HttpOnly; SameSite=Lax`))
          assert.deepEqual((await get(app, '/auth/me', session)).json(), { state: 'mfa_pending' })
          const denied = await get(app, '/me/sessions', session)
          check(denied, 403, 'mfa_required')
          assert.deepEqual(cookieLines(denied), [])
          assert.deepEqual(cookieLines(await get(app, '/auth/csrf', session, recoveryHeaders)), [])
          check(await post(app, '/me/sessions/revoke-others', {}, session), 403, 'mfa_required')
          check(await remove(app, session, await sessionId(session)), 403, 'mfa_required')
          clock = base + 299 * second
          assert.equal((await get(app, '/auth/me', session)).statusCode, 200)
          clock = base + 300 * second
          check(await get(app, '/auth/me', session), 401, 'authentication_required')
        }
        clock = base
        const tampered = await open(app, editor)
        await client.query(`update museum.sessions set state = 'authenticated', mfa_verified_at = created_at where digest = $1`,
          [digest(tampered)])
        check(await get(app, '/me/sessions', tampered), 401, 'authentication_required')
        const pending = await open(app, admin)
        assert.equal((await post(app, '/auth/logout', {}, pending)).statusCode, 200)
        check(await get(app, '/auth/me', pending), 401, 'authentication_required')
      })

      await t.test('exact Origin, CSRF binding and rotation apply to all session changes', async () => {
        const guest = await fresh(app)
        const secondGuest = await fresh(app)
        check(await get(app, '/auth/csrf', guest, { origin: `${origin}.invalid` }), 403, 'request_origin_denied')
        for (const headers of [{ ...authHeaders, origin: '' }, { ...authHeaders, origin: `${origin}/` },
          { ...authHeaders, 'x-museum-request': '' }]) {
          check(await login(app, guest, visitor, password, headers), 403, 'request_origin_denied')
        }
        check(await login(app, guest, visitor, password, { 'content-type': 'text/plain' }), 415, 'unsupported_media_type')
        check(await post(app, '/auth/login', { email: visitor, password }), 403, 'csrf_denied')
        check(await login(app, { ...guest, csrfToken: secondGuest.csrfToken }, visitor), 403, 'csrf_denied')
        const initial = await open(app, visitor, password, guest)
        assert.equal((await get(app, '/auth/csrf', initial)).json().csrfToken, initial.csrfToken)
        const otherBrowser = await open(app)
        const denied = await post(app, '/auth/logout', {}, { ...initial, csrfToken: guest.csrfToken })
        check(denied, 403, 'csrf_denied')
        assert.deepEqual(cookieLines(denied), [])
        check(await remove(app, initial, await sessionId(otherBrowser), { 'x-csrf-token': otherBrowser.csrfToken }), 403, 'csrf_denied')
        check(await post(app, '/me/sessions/revoke-others', {}, initial, { origin: 'null' }), 403, 'request_origin_denied')
        const rotated = await open(app, visitor, password, initial)
        assert.notEqual(rotated.cookie, initial.cookie)
        assert.notEqual(rotated.csrfToken, initial.csrfToken)
        const stale = await get(app, '/auth/me', initial)
        check(stale, 401, 'authentication_required')
        assert.deepEqual(cookieLines(stale), [])
        const staleCsrf = await get(app, '/auth/csrf', initial)
        assert.equal(staleCsrf.statusCode, 200)
        assert.ok(!cookieLines(staleCsrf).some((line) => line.startsWith('__Host-museum-session=')))
        assert.equal((await get(app, '/auth/me', rotated)).statusCode, 200)
        check(await post(app, '/auth/logout', {}, { ...rotated, csrfToken: initial.csrfToken }), 403, 'csrf_denied')
        const logout = await post(app, '/auth/logout', {}, rotated)
        assert.equal(logout.statusCode, 200, logout.body)
        assert.ok(cookieLines(logout).includes('__Host-museum-session=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax'))
        check(await get(app, '/auth/me', rotated), 401, 'authentication_required')
        const recovery = await get(app, '/auth/csrf', rotated, recoveryHeaders)
        assert.equal(recovery.statusCode, 200)
        assert.ok(cookieLines(recovery).includes(clearedSession))
        const loggedOut = { cookie: cookie(logout, 'csrf'), csrfToken: logout.json().csrfToken }
        assert.notEqual(loggedOut.cookie, guest.cookie)
        check(await login(app, { ...loggedOut, csrfToken: guest.csrfToken }, visitor), 403, 'csrf_denied')
        assert.equal((await login(app, loggedOut, visitor)).statusCode, 200)
      })

      await t.test('idle and absolute limits do not restore expired sessions or extend the absolute end', async () => {
        const idle = await open(app)
        clock = base + 24 * hour - 1
        assert.equal((await get(app, '/auth/csrf', idle)).json().csrfToken, idle.csrfToken)
        clock += 1
        const recovery = await get(app, '/auth/csrf', idle, recoveryHeaders)
        assert.equal(recovery.statusCode, 200)
        assert.ok(cookieLines(recovery).includes(clearedSession))
        assert.ok(cookie(recovery, 'csrf'))
        check(await get(app, '/auth/me', idle), 401, 'authentication_required')
        clock = base
        check(await get(app, '/auth/me', idle), 401, 'authentication_required')

        const absolute = await open(app)
        for (let day = 1; day <= 7; day++) {
          clock = base + day * 23 * hour
          assert.equal((await get(app, '/auth/me', absolute)).statusCode, 200)
        }
        const { rows: [row] } = await client.query(`select last_seen_at, expires_at from museum.sessions where digest = $1`, [digest(absolute)])
        assert.equal(row.last_seen_at.getTime(), clock)
        assert.equal(row.expires_at.getTime(), base + 7 * 24 * hour)
        clock = row.expires_at.getTime()
        check(await get(app, '/auth/me', absolute), 401, 'authentication_required')
        clock = base
        check(await get(app, '/auth/me', absolute), 401, 'authentication_required')
      })

      await t.test('a session loses access when its account is blocked or its role becomes privileged', async () => {
        for (const [change, undo] of [
          ['blocked_at = statement_timestamp()', 'blocked_at = null'], ["role = 'editor'", "role = 'user'"],
        ]) {
          const session = await open(app, other)
          await client.query(`update museum.users set ${change} where email = $1`, [other])
          check(await get(app, '/auth/me', session), 401, 'authentication_required')
          await client.query(`update museum.users set ${undo} where email = $1`, [other])
          check(await get(app, '/auth/me', session), 401, 'authentication_required')
        }
      })

      await t.test('login uses the committed role and block status after Argon2', async () => {
        for (const [change, undo, expected] of [
          ["role = 'editor'", "role = 'user'", 'mfa_pending'],
          ['blocked_at = statement_timestamp()', 'blocked_at = null', 'invalid_credentials'],
        ]) {
          const guest = await fresh(app)
          await client.query('begin')
          let attempt: Promise<Response> | undefined
          try {
            await client.query(`update museum.users set ${change} where email = $1`, [other])
            attempt = login(app, guest, other).then((response) => response)
            await waitForAccountLock('select id, email_key, password_hash')
            await client.query('commit')
            const response = await attempt
            if (expected === 'mfa_pending') {
              assert.equal(response.statusCode, 200, response.body)
              assert.equal(response.json().state, expected)
              const logout = await post(app, '/auth/logout', {},
                { cookie: cookie(response, 'session'), csrfToken: response.json().csrfToken })
              assert.equal(logout.statusCode, 200, logout.body)
            } else {
              check(response, 401, expected)
            }
          } finally {
            await client.query('rollback')
            await Promise.allSettled([attempt])
            await client.query(`update museum.users set ${undo} where email = $1`, [other])
          }
        }
      })

      await t.test('list and revocation are scoped to the account; self-revocation clears its cookie', async () => {
        const current = await open(app)
        const individual = await open(app)
        const remaining = await open(app)
        const foreign = await open(app, other)
        const id = await sessionId(current)
        const individualId = await sessionId(individual)
        const foreignId = await sessionId(foreign)
        const response = await get(app, '/me/sessions', current)
        assert.equal(response.statusCode, 200)
        assert.equal(response.headers['cache-control'], 'no-store')
        const { sessions } = response.json()
        assert.ok(sessions.some((entry: { id: string }) => entry.id === individualId))
        assert.ok(!sessions.some((entry: { id: string }) => entry.id === foreignId))
        assert.deepEqual(sessions.filter((entry: { current: boolean }) => entry.current).map((entry: { id: string }) => entry.id), [id])
        assert.deepEqual(Object.keys(sessions[0]).sort(), ['createdAt', 'current', 'expiresAt', 'id', 'lastSeenAt'])
        check(await remove(app, current, foreignId), 404, 'session_not_found')
        check(await remove(app, current, randomUUID()), 404, 'session_not_found')
        check(await remove(app, current, individualId, { origin: '' }), 403, 'request_origin_denied')
        assert.equal((await remove(app, current, individualId)).statusCode, 204)
        check(await get(app, '/auth/me', individual), 401, 'authentication_required')
        const bulk = await post(app, '/me/sessions/revoke-others', {}, current)
        assert.equal(bulk.statusCode, 200, bulk.body)
        assert.ok(bulk.json().revoked >= 1)
        check(await get(app, '/auth/me', remaining), 401, 'authentication_required')
        assert.equal((await get(app, '/auth/me', foreign)).statusCode, 200)
        assert.equal((await get(app, '/me/sessions', current)).json().sessions.length, 1)
        const self = await remove(app, current, id.toUpperCase())
        assert.equal(self.statusCode, 204)
        assert.ok(cookieLines(self).some((line) => line.startsWith('__Host-museum-session=; Max-Age=0;')))
        check(await get(app, '/auth/me', current), 401, 'authentication_required')
      })

      await t.test('a password reset revokes sessions and wins against login already verifying the old hash', async () => {
        const old = await open(app)
        const guest = await fresh(app)
        const token = await resetToken(visitor)
        let reset: Promise<Response> | undefined
        let staleLogin: Promise<Response> | undefined
        await client.query('begin')
        try {
          await client.query('select id from museum.users where email = $1 for update', [visitor])
          reset = post(app, '/auth/password/reset', { token, password: replacement }).then((response) => response)
          await waitForAccountLock('%select id, blocked_at, email_verified_at from museum.users')
          staleLogin = login(app, guest, visitor).then((response) => response)
          await waitForAccountLock('select id, email_key, password_hash')
        } finally {
          await client.query('rollback')
          await Promise.allSettled([reset, staleLogin])
        }
        assert.equal((await reset)?.statusCode, 204)
        assert.ok(staleLogin)
        check(await staleLogin, 401, 'invalid_credentials')
        check(await get(app, '/auth/me', old), 401, 'authentication_required')
        assert.equal((await client.query(`select 1 from museum.sessions where revoked_at is null and user_id =
          (select id from museum.users where email = $1)`, [visitor])).rowCount, 0)
        assert.ok(await open(app, visitor, replacement))
      })

      await t.test('rate limits are atomic, account keys are canonical and IP spoofing is ignored', async () => {
        const limited = buildApp(databaseUrl, { auth: { config: { ...settings, rateLimits: {
          ...settings.rateLimits, loginPerAccount: 2, loginPerIp: 2,
        } }, delivery }, logStream })
        try {
          const guest = await fresh(limited)
          const byAccount = await Promise.all(Array.from({ length: 5 }, (_, index) => login(limited, guest,
            index % 2 ? 'RATE-Account@example.test' : 'rate-account@example.test', password, {}, `192.0.2.${20 + index}`)))
          assert.deepEqual(byAccount.map((response) => response.statusCode).sort(), [401, 401, 429, 429, 429])
          for (const [index, ip] of ['192.0.2.50', '::ffff:192.0.2.50', '192.0.2.50'].entries()) {
            const response = await login(limited, guest, `rate-ip-${index}@example.test`, password,
              { 'x-forwarded-for': `198.51.100.${index + 10}`, forwarded: `for=203.0.113.${index + 10}` }, ip)
            check(response, index < 2 ? 401 : 429, index < 2 ? 'invalid_credentials' : 'rate_limited')
          }
          for (let index = 0; index < 3; index++) {
            const response = await login(limited, guest, `rate-proxy-${index}@example.test`, password,
              { 'x-forwarded-for': `198.51.100.${index + 10}, 2001:db8::1` }, proxy)
            check(response, index < 2 ? 401 : 429, index < 2 ? 'invalid_credentials' : 'rate_limited')
          }
        } finally {
          await limited.close()
        }
      })

      await t.test('concurrent CSRF and rate-limit denials are recorded once per canonical IP', async () => {
        const limited = buildApp(databaseUrl, { auth: { config: { ...settings, rateLimits: {
          ...settings.rateLimits, loginPerIp: 1,
        } }, delivery }, logStream })
        try {
          const guest = await fresh(limited)
          const ip = '198.51.100.200'
          const headers = (index: number) => ({ 'x-forwarded-for': index % 2 ? ip : `::ffff:${ip}` })
          privateValues.push(ip)
          const csrfBefore = await denialCount('csrf')
          const denied = await Promise.all(Array.from({ length: 25 }, (_, index) =>
            login(limited, { ...guest, csrfToken: password }, visitor, replacement, headers(index), proxy)))
          for (const response of denied) check(response, 403, 'csrf_denied')
          assert.equal(await denialCount('csrf'), csrfBefore + 1)
          check(await login(limited, guest, 'denials@example.test', password, headers(0), proxy), 401, 'invalid_credentials')
          const rateBefore = await denialCount('rate_limited')
          const limitedResponses = await Promise.all(Array.from({ length: 25 }, (_, index) =>
            login(limited, guest, visitor, replacement, headers(index), proxy)))
          for (const response of limitedResponses) check(response, 429, 'rate_limited')
          assert.equal(await denialCount('rate_limited'), rateBefore + 1)
        } finally {
          await limited.close()
        }
      })

      await t.test('recovery does not clear a live cookie when PostgreSQL cannot validate it', async () => {
        const session = await open(app, other)
        await client.query('alter table museum.sessions rename to unavailable_sessions')
        try {
          const response = await get(app, '/auth/csrf', session, recoveryHeaders)
          check(response, 503, 'auth_unavailable')
          assert.deepEqual(cookieLines(response), [])
        } finally {
          await client.query('alter table museum.unavailable_sessions rename to sessions')
        }
        assert.equal((await get(app, '/auth/me', session)).statusCode, 200)
      })

      await t.test('the journal is allowlisted and a failed event write rolls back session changes', async () => {
        const before = await client.query('select count(*) from museum.sessions')
        await client.query(`alter table museum.security_events add constraint reject_session_event
          check (event_type <> 'session_created') not valid`)
        try {
          const response = await login(app, await fresh(app), visitor, replacement, { 'request-id': password })
          check(response, 503, 'auth_unavailable')
          assert.deepEqual(cookieLines(response), [])
          assert.deepEqual((await client.query('select count(*) from museum.sessions')).rows, before.rows)
        } finally {
          await client.query('alter table museum.security_events drop constraint reject_session_event')
        }

        const { rows: events } = await client.query(`select event_type, outcome, metadata, request_id
          from museum.security_events`)
        for (const [type, outcome, reason] of [
          ['login', 'success'], ['login', 'denied', 'credentials'], ['login', 'denied', 'rate_limited'],
          ['session_created', 'success'], ['session_revoked', 'success'], ['logout', 'success'],
          ['sessions_revoked', 'success', 'revoke_others'], ['sessions_revoked', 'success', 'password_reset'],
          ['authorization_denied', 'denied', 'csrf'], ['authorization_denied', 'denied', 'origin'],
          ['authorization_denied', 'denied', 'mfa_required'], ['authorization_denied', 'denied', 'session_not_found'],
        ]) {
          assert.ok(events.some((event) => event.event_type === type && event.outcome === outcome
            && (!reason || event.metadata.reason === reason)), `${type}/${outcome}/${reason}`)
        }
        for (const event of events) {
          assert.ok(Object.keys(event.metadata).every((key) => ['reason', 'sessionId', 'count'].includes(key)))
        }
        const diagnostic = logs.join('\n') + JSON.stringify(events)
        for (const value of privateValues) assert.ok(!diagnostic.includes(value), 'diagnostics contained test credential data')
      })
    } finally {
      await app.close()
      await client.end()
    }
  })
})
