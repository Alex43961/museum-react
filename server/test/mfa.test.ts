import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { Writable } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { buildApp } from '../src/app.js'
import { readAuthConfig, type EnabledAuthConfig } from '../src/auth-config.js'
import { createToken, tokenDigest } from '../src/auth/identity.js'
import { createPasswords } from '../src/auth/passwords.js'
import { runRetentionBatch } from '../src/auth/retention.js'
import type { Role } from '../src/auth/session-authorization.js'
import { totpCode } from '../src/auth/totp.js'
import { applyMigrations } from '../src/db/migrations.js'
import { withDockerRun } from './docker-run.js'
import { createIsolatedPostgres } from './postgres.js'

const origin = 'https://museum.example.test'
const password = 'фіктивний пароль для сценаріїв MFA'
const changedPassword = 'новий фіктивний пароль після скидання'
const step = 30_000

type App = ReturnType<typeof buildApp>
type Response = Awaited<ReturnType<App['inject']>>
type Context = { cookie: string; csrfToken: string }
type Account = { id: string; email: string }

function call(app: App, url: string, context?: Context, payload?: object, method: 'POST' | 'PATCH' = 'POST',
  extra: Record<string, string> = {}) {
  return app.inject({ url: `/api/v1${url}`, method: payload ? method : 'GET', payload,
    headers: {
      ...(payload && { origin, 'x-museum-request': '1', 'content-type': 'application/json' }),
      ...(context && { cookie: context.cookie, 'x-csrf-token': context.csrfToken }), ...extra,
    } })
}

function check(response: Response, status: number, code?: string) {
  assert.equal(response.statusCode, status, code)
  assert.equal(response.headers['cache-control'], 'no-store')
  if (code) assert.equal(response.json().code, code)
}

function context(response: Response, name: 'session' | 'csrf' = 'session'): Context {
  check(response, 200)
  const header = response.headers['set-cookie']
  const match = (header ? [header].flat() : []).find((cookie) => cookie.startsWith(`__Host-museum-${name}=`))
  assert.ok(match)
  const { csrfToken } = response.json()
  assert.equal(typeof csrfToken, 'string')
  return { cookie: match.split(';')[0], csrfToken }
}

function decodeBase32(uri: string) {
  const secret = new URL(uri).searchParams.get('secret')
  assert.ok(secret && /^[A-Z2-7]{32}$/u.test(secret), 'expected a canonical TOTP seed')
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const bits = [...secret].map((char) => alphabet.indexOf(char).toString(2).padStart(5, '0')).join('')
  return Buffer.from(Array.from({ length: 20 }, (_, index) => Number.parseInt(bits.slice(index * 8, index * 8 + 8), 2)))
}

test('MFA, RBAC and offline administration use isolated PostgreSQL', { timeout: 120_000 }, async (t) => {
  await withDockerRun(t.signal, (message) => t.diagnostic(message), async (run, signal) => {
    const { client, databaseUrl, confirmTarget } = await createIsolatedPostgres(run, signal, (message) => t.diagnostic(message))
    const keys = new Map([[1, Buffer.alloc(32, 51)], [2, Buffer.alloc(32, 52)]])
    const config: EnabledAuthConfig = {
      ...readAuthConfig({ AUTH_RATE_LOGIN_ACCOUNT_LIMIT: '100', AUTH_RATE_LOGIN_IP_LIMIT: '100', AUTH_RATE_MFA_ACCOUNT_LIMIT: '100' }),
      publicOrigin: origin, rateLimitSecret: Buffer.alloc(32, 53),
      mailKeys: { activeVersion: 1, keys: new Map([[1, Buffer.alloc(32, 54)]]) },
      totpKeys: { activeVersion: 1, keys },
    }
    const logs: string[] = []
    const secretValues = [password, changedPassword]
    const logStream = new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk)); done() } })
    let clock = Date.now()
    const build = (settings = config) => buildApp(databaseUrl,
      { auth: { config: settings, delivery: { send: async () => {} }, clock: () => new Date(clock) }, logStream })
    const app = build()
    const codeFor = (seed: Buffer, offset = 0) => totpCode(seed, BigInt(Math.floor(clock / step) + offset))
    const advance = (milliseconds = step) => { clock += milliseconds }
    const route = (account: Account, suffix = '') => `/admin/users/${account.id}${suffix}`

    async function signIn(account: Account, state: 'authenticated' | 'mfa_pending', backend = app, supplied = password) {
      const guest = context(await call(backend, '/auth/csrf'), 'csrf')
      const response = await call(backend, '/auth/login', guest, { email: account.email, password: supplied })
      const signedIn = context(response)
      assert.equal(response.json().state, state)
      secretValues.push(signedIn.csrfToken, signedIn.cookie.split('=')[1])
      return signedIn
    }

    async function recover(pending: Context, method: 'grant' | 'backup_code', code: string) {
      const response = await call(app, '/auth/mfa/recover', pending, { method, code })
      assert.equal(response.json().state, 'mfa_recovery')
      const recovery = context(response)
      assert.notEqual(recovery.cookie, pending.cookie)
      assert.notEqual(recovery.csrfToken, pending.csrfToken)
      return recovery
    }

    async function enroll(recovery: Context) {
      const enrollment = await call(app, '/auth/mfa/enroll', recovery, {})
      check(enrollment, 200)
      const uri: string = enrollment.json().uri
      secretValues.push(uri, new URL(uri).searchParams.get('secret') ?? '')
      return decodeBase32(uri)
    }

    function completed(response: Response, previous: Context) {
      const session = context(response)
      assert.equal(response.json().state, 'authenticated')
      assert.notEqual(session.cookie, previous.cookie)
      assert.notEqual(session.csrfToken, previous.csrfToken)
      assert.ok([response.headers['set-cookie']].flat().some((line) => line?.includes('Max-Age=28800; Path=/; Secure; HttpOnly; SameSite=Lax')))
      const codes: string[] = response.json().recoveryCodes
      assert.equal(new Set(codes).size, 10)
      assert.ok(codes.every((code) => /^[0-9a-f]{8}(?:-[0-9a-f]{8}){3}$/u.test(code)))
      secretValues.push(...codes, session.csrfToken, session.cookie.split('=')[1])
      return { session, codes }
    }

    async function editorGrant(admin: Context, editor: Account) {
      const response = await call(app, route(editor, '/mfa/recovery-grants'), admin, { identityVerified: true })
      check(response, 200)
      const value = response.json().grant as string
      secretValues.push(value)
      return value
    }

    async function reauth(session: Context, seed: Buffer) {
      check(await call(app, '/auth/mfa/reauth', session, { code: codeFor(seed) }), 204)
    }

    async function waitForBlockedRequest() {
      for (let attempt = 0; attempt < 80; attempt++) {
        const { rowCount } = await client.query(`select 1 from pg_stat_activity
          where pg_backend_pid() = any(pg_blocking_pids(pid))`)
        if (rowCount) return
        await delay(10)
      }
      assert.fail('Expected the request to wait for the fixture transaction')
    }

    try {
      await confirmTarget()
      await applyMigrations(databaseUrl)
      const hash = await createPasswords().hash(password)
      secretValues.push(hash)
      async function insert(name: string, role: Role = 'user'): Promise<Account> {
        const email = `${name}@example.test`
        const { rows: [row] } = await client.query<{ id: string }>(`insert into museum.users
          (email, role, display_name, password_hash, email_verified_at) values ($1, $2, 'Музей', $3, statement_timestamp())
          returning id`, [email, role, hash])
        return { id: row.id, email }
      }
      const first = await insert('bootstrap-first')
      const second = await insert('bootstrap-second')
      const editor = await insert('editor', 'editor')
      const temporary = await insert('temporary', 'editor')
      const visitor = await insert('visitor')
      const { rows: [target] } = await client.query<{ db: string; cluster: string }>(
        'select current_database() as db, system_identifier::text as cluster from pg_control_system()')
      const offlineEnv = Object.fromEntries(Object.entries(process.env)
        .filter(([name]) => !name.toUpperCase().startsWith('AUTH_') && name.toUpperCase() !== 'NODE_OPTIONS'))

      function offline(operation: 'bootstrap' | 'grant-recovery', account: Account, cluster = target.cluster,
        expectedFailure = /already|does not match/u) {
        const script = fileURLToPath(new URL('../src/auth/admin-cli.js', import.meta.url))
        return new Promise<{ grant: string; expiresAt: string } | undefined>((resolve, reject) => {
          execFile(process.execPath, [script, operation, target.db, cluster, account.id, '--identity-verified'], {
            env: { ...offlineEnv, DATABASE_URL: databaseUrl, AUTH_RATE_LIMIT_SECRET: config.rateLimitSecret.toString('base64') },
            timeout: 10_000,
          }, (error, stdout, stderr) => {
            if (error) {
              if (error.code === 1 && !stdout && expectedFailure.test(stderr)) return resolve(undefined)
              return reject(new Error('offline fixture command failed unexpectedly'))
            }
            const result = JSON.parse(stdout) as { grant: string; expiresAt: string }
            secretValues.push(result.grant)
            resolve(result)
          })
        })
      }

      let primary!: { account: Account; session: Context; seed: Buffer }
      let secondary!: { account: Account; session: Context; seed: Buffer }
      let editorial!: { session: Context; seed: Buffer; codes: string[] }

      await t.test('bootstrap rejects invalid targets and rolls back a failure after claiming the singleton', async () => {
        const inactive = { id: randomUUID(), email: 'inactive@example.test' }
        await client.query('insert into museum.users (id, email) values ($1, $2)', [inactive.id, inactive.email])
        assert.equal(await offline('bootstrap', { ...first, id: 'not-a-uuid' }, target.cluster, /^Usage:/u), undefined)
        const missing = { ...first, id: randomUUID() }
        for (const account of [missing, inactive]) {
          assert.equal(await offline('bootstrap', account, target.cluster, /must be an active, verified account/u), undefined)
        }
        const session = await signIn(first, 'authenticated')
        await client.query(`alter table museum.security_events add constraint test_fail_bootstrap_audit
          check (event_type <> 'admin_bootstrap') not valid`)
        try {
          assert.equal(await offline('bootstrap', first, target.cluster, /^Offline administrator operation failed\./u), undefined)
        } finally {
          await client.query('alter table museum.security_events drop constraint test_fail_bootstrap_audit')
        }
        const { rows: [bootstrap] } = await client.query(
          'select first_admin_user_id, claimed_at, protected_at from museum.admin_bootstrap where id = 1')
        assert.deepEqual(bootstrap, { first_admin_user_id: null, claimed_at: null, protected_at: null })
        assert.equal((await client.query("select 1 from museum.users where role = 'admin'")).rowCount, 0)
        assert.equal((await client.query('select 1 from museum.mfa_recovery_grants')).rowCount, 0)
        check(await call(app, '/auth/me', session), 200)
      })

      await t.test('bootstrap verifies the cluster and concurrent offline claims grant only the first account', async () => {
        const prior = await signIn(first, 'authenticated')
        assert.equal(await offline('bootstrap', first, '0'), undefined)
        const results = await Promise.all([offline('bootstrap', first), offline('bootstrap', second)])
        assert.equal(results.filter(Boolean).length, 1)
        const index = results[0] ? 0 : 1
        const account = [first, second][index]
        const other = [first, second][1 - index]
        assert.equal(await offline('bootstrap', other), undefined)
        clock = Math.max(clock, Date.now() + 1000)
        const priorResponse = await call(app, '/auth/me', prior)
        assert.equal(priorResponse.statusCode, index === 0 ? 401 : 200)
        const pending = await signIn(account, 'mfa_pending')
        check(await call(app, '/admin/users', pending), 403, 'mfa_required')
        check(await call(app, '/auth/mfa/enroll', pending, {}), 403, 'mfa_required')
        check(await call(app, '/auth/mfa/recover', pending, { method: 'grant', code: randomUUID() }), 403, 'invalid_mfa')
        const recovery = await recover(pending, 'grant', results[index]!.grant)
        assert.deepEqual((await call(app, '/auth/me', recovery)).json(), {
          state: 'mfa_recovery', setupMode: 'initial', expiresAt: new Date(clock + 3600_000).toISOString(),
          serverTime: new Date(clock).toISOString(),
        })
        check(await call(app, '/admin/users', recovery), 403, 'mfa_required')
        check(await call(app, '/auth/me', pending), 401, 'authentication_required')
        const seed = await enroll(recovery)
        check(await call(app, '/auth/mfa/enroll/confirm', recovery, { code: 'incorrect' }), 403, 'invalid_mfa')
        const confirmed = await Promise.all(Array.from({ length: 2 }, () =>
          call(app, '/auth/mfa/enroll/confirm', recovery, { code: codeFor(seed) })))
        assert.deepEqual(confirmed.map((response) => response.statusCode).sort(), [200, 401])
        const { session } = completed(confirmed.find((response) => response.statusCode === 200)!, recovery)
        check(await call(app, '/auth/me', recovery), 401, 'authentication_required')
        check(await call(app, '/auth/logout', { ...session, csrfToken: recovery.csrfToken }, {}), 403, 'csrf_denied')
        assert.ok((await client.query('select protected_at from museum.admin_bootstrap where id = 1')).rows[0].protected_at)
        primary = { account, session, seed }

        const path = route(other, '/role')
        check(await call(app, path, session, { role: 'admin' }, 'PATCH', { origin: 'https://wrong.example.test' }),
          403, 'request_origin_denied')
        check(await call(app, path, session, { role: 'admin' }, 'PATCH'), 200)
        if (index === 1) check(await call(app, '/auth/me', prior), 401, 'authentication_required')
        check(await call(app, route(other, '/mfa/recovery-grants'), session, { identityVerified: true }), 409, 'recovery_not_allowed')
        const issued = await offline('grant-recovery', other)
        assert.ok(issued)
        clock = Math.max(clock, Date.now() + 1000)
        const otherRecovery = await recover(await signIn(other, 'mfa_pending'), 'grant', issued.grant)
        const otherSeed = await enroll(otherRecovery)
        const result = completed(await call(app, '/auth/mfa/enroll/confirm', otherRecovery, { code: codeFor(otherSeed) }), otherRecovery)
        secondary = { account: other, session: result.session, seed: otherSeed }
      })

      await t.test('only fresh administrators issue editor grants and one concurrent redemption succeeds', async () => {
        const path = route(editor, '/mfa/recovery-grants')
        check(await call(app, path, primary.session, { identityVerified: false }), 400, 'invalid_input')
        check(await call(app, route(primary.account, '/mfa/recovery-grants'), primary.session, { identityVerified: true }),
          403, 'self_change_forbidden')
        const requests = await Promise.all(Array.from({ length: 2 }, () => call(app, path, primary.session, { identityVerified: true })))
        assert.deepEqual(requests.map((response) => response.statusCode).sort(), [200, 409])
        const grant = requests.find((response) => response.statusCode === 200)!.json().grant as string
        secretValues.push(grant)
        const pending = await Promise.all(Array.from({ length: 2 }, () => signIn(editor, 'mfa_pending')))
        const claims = await Promise.all(pending.map((prior) => call(app, '/auth/mfa/recover', prior, { method: 'grant', code: grant })))
        assert.deepEqual(claims.map((response) => response.statusCode).sort(), [200, 401])
        const recovery = context(claims.find((response) => response.statusCode === 200)!)
        check(await call(app, '/me/sessions', recovery), 403, 'mfa_required')
        const seed = await enroll(recovery)
        const done = completed(await call(app, '/auth/mfa/enroll/confirm', recovery, { code: codeFor(seed) }), recovery)
        editorial = { ...done, seed }
        check(await call(app, '/me/sessions', done.session), 200)
        check(await call(app, '/admin/users', done.session), 403, 'forbidden')
        check(await call(app, '/admin/users', await signIn(visitor, 'authenticated')), 403, 'forbidden')
        const page = await call(app, '/admin/users?limit=1', primary.session)
        check(page, 200)
        const { users, next } = page.json()
        assert.equal(users.length, 1)
        assert.deepEqual(Object.keys(users[0]).sort(),
          ['blockedAt', 'createdAt', 'displayName', 'email', 'emailVerifiedAt', 'id', 'role'])
        const following = await call(app, `/admin/users?limit=1&after=${next}`, primary.session)
        check(following, 200)
        assert.notEqual(following.json().users[0].id, users[0].id)
        check(await call(app, '/admin/users?limit=51', primary.session), 400, 'invalid_input')
        check(await call(app, route(editor), primary.session), 200)
        check(await call(app, `/admin/users/${randomUUID()}`, primary.session), 404, 'user_not_found')
      })

      await t.test('session authorization uses the time after waiting for the session row', async (t) => {
        const target = await insert('session-lock-target')
        for (const scenario of [
          { name: 'absolute expiry', status: 401, code: 'authentication_required' },
          { name: 'idle expiry', status: 401, code: 'authentication_required' },
          { name: 'Fresh MFA expiry', status: 403, code: 'mfa_stale' },
          { name: 'still valid', status: 200 },
        ]) {
          await t.test(scenario.name, async () => {
            const freshMfa = scenario.name === 'Fresh MFA expiry'
            const account = freshMfa ? primary.account : visitor
            const token = createToken()
            secretValues.push(token.text)
            const cookie = `__Host-museum-session=${token.text}`
            const boundary = clock + 1
            const created = scenario.name === 'absolute expiry' ? boundary - config.userSession.maxSeconds * 1000
              : clock - (freshMfa ? config.mfaFreshSeconds : config.userSession.idleSeconds) * 1000
            const lastSeen = scenario.name === 'idle expiry' ? boundary - config.userSession.idleSeconds * 1000 : clock - 1
            const expires = scenario.name === 'absolute expiry' ? boundary
              : created + (freshMfa ? config.privilegedSession.maxSeconds : config.userSession.maxSeconds) * 1000
            await client.query(`insert into museum.sessions
              (user_id, digest, state, created_at, last_seen_at, expires_at, mfa_verified_at)
              values ($1, $2, 'authenticated', $3, $4, $5, $6)`, [
              account.id, token.digest, new Date(created), new Date(lastSeen), new Date(expires),
              freshMfa ? new Date(boundary - config.mfaFreshSeconds * 1000) : null,
            ])
            const csrf = await call(app, '/auth/csrf', undefined, undefined, 'POST', { cookie })
            check(csrf, 200)
            const session = { cookie, csrfToken: csrf.json().csrfToken as string }
            secretValues.push(session.csrfToken)

            let waiting: PromiseLike<Response> | undefined
            await client.query('begin')
            try {
              await client.query('select 1 from museum.sessions where digest = $1 for update', [token.digest])
              waiting = freshMfa ? call(app, route(target, '/sessions/revoke'), session, {}) : call(app, '/auth/me', session)
              await waitForBlockedRequest()
              clock = boundary
            } finally {
              await client.query('rollback')
            }
            check(await waiting, scenario.status, scenario.code)
            const { rows: [row] } = await client.query('select revoked_at, last_seen_at from museum.sessions where digest = $1',
              [token.digest])
            assert.deepEqual(row.revoked_at, scenario.status === 401 ? new Date(boundary) : null)
            assert.deepEqual(row.last_seen_at, new Date(scenario.status === 200 ? boundary : lastSeen))
          })
        }
      })

      await t.test('invalid and stale codes, cross-session replay, reauthentication and key rotation', async () => {
        const rotated = build({ ...config, totpKeys: { activeVersion: 2, keys } })
        try {
          const oldStep = codeFor(editorial.seed)
          const pending = await Promise.all(Array.from({ length: 2 }, () => signIn(editor, 'mfa_pending', rotated)))
          check(await call(rotated, '/auth/mfa/verify', pending[0], { code: oldStep }), 403, 'invalid_mfa')
          advance(3 * step)
          check(await call(rotated, '/auth/mfa/verify', pending[0], { code: oldStep }), 403, 'invalid_mfa')
          const code = codeFor(editorial.seed)
          secretValues.push(code)
          const responses = await Promise.all(pending.map((session) => call(rotated, '/auth/mfa/verify', session, { code })))
          assert.deepEqual(responses.map((response) => response.statusCode).sort(), [200, 403])
          const winner = responses.findIndex((response) => response.statusCode === 200)
          const issued = context(responses[winner])
          assert.notEqual(issued.cookie, pending[winner].cookie)
          assert.notEqual(issued.csrfToken, pending[winner].csrfToken)
          assert.equal(responses[winner].json().recoveryCodes, undefined)
          check(await call(rotated, '/auth/me', pending[winner]), 401, 'authentication_required')
          const factor = await client.query('select key_version from museum.mfa_totp where user_id = $1', [editor.id])
          assert.equal(factor.rows[0].key_version, 2)
          advance(300_000)
          check(await call(app, route(visitor, '/sessions/revoke'), primary.session, {}), 403, 'mfa_stale')
          check(await call(app, '/admin/users', primary.session), 200)
          await reauth(primary.session, primary.seed)
          check(await call(app, '/auth/mfa/reauth', primary.session, { code: codeFor(primary.seed) }), 403, 'invalid_mfa')
          check(await call(app, route(visitor, '/sessions/revoke'), primary.session, {}), 200)
          editorial.session = issued
        } finally {
          await rotated.close()
        }
      })

      await t.test('a backup code limits access to recovery and old factor is replaced only on confirmation', async () => {
        const pending = await Promise.all(Array.from({ length: 2 }, () => signIn(editor, 'mfa_pending')))
        const keyVersion = (await client.query('select key_version from museum.mfa_totp where user_id = $1', [editor.id])).rows[0].key_version
        const claimed = await Promise.all(pending.map((session) =>
          call(app, '/auth/mfa/recover', session, { method: 'backup_code', code: editorial.codes[0] })))
        assert.deepEqual(claimed.map((response) => response.statusCode).sort(), [200, 401])
        const recovery = context(claimed.find((response) => response.statusCode === 200)!)
        check(await call(app, '/auth/me', editorial.session), 401, 'authentication_required')
        check(await call(app, '/auth/mfa/verify', recovery, { code: codeFor(editorial.seed) }), 401, 'authentication_required')
        const replay = await signIn(editor, 'mfa_pending')
        check(await call(app, '/auth/mfa/recover', replay, { method: 'backup_code', code: editorial.codes[0] }),
          403, 'invalid_mfa')
        const replacement = await enroll(recovery)
        check(await call(app, '/auth/mfa/enroll/confirm', recovery, { code: 'incorrect' }), 403, 'invalid_mfa')
        assert.equal((await client.query('select key_version from museum.mfa_totp where user_id = $1', [editor.id])).rows[0].key_version, keyVersion)
        const done = completed(await call(app, '/auth/mfa/enroll/confirm', recovery, { code: codeFor(replacement) }), recovery)
        const regenerated = await call(app, '/auth/mfa/recovery-codes/regenerate', done.session, {})
        check(regenerated, 200)
        secretValues.push(...regenerated.json().recoveryCodes)
        const retry = await signIn(editor, 'mfa_pending')
        for (const code of [editorial.codes[0], editorial.codes[1], done.codes[0]]) {
          check(await call(app, '/auth/mfa/recover', retry, { method: 'backup_code', code }), 403, 'invalid_mfa')
        }
        check(await call(app, '/auth/mfa/verify', retry, { code: 'incorrect' }), 403, 'invalid_mfa')
        check(await call(app, '/auth/mfa/recover', retry, { method: 'backup_code', code: done.codes[1] }), 403, 'invalid_mfa')
        check(await call(app, '/auth/mfa/verify', retry, { code: 'incorrect' }), 429, 'rate_limited')
        editorial = { ...done, seed: replacement }
      })

      await t.test('email reset revokes sessions but cannot recover MFA', async () => {
        const token = createToken()
        secretValues.push(token.text)
        await client.query(`insert into museum.user_tokens (user_id, purpose, digest, expires_at)
          values ($1, 'reset_password', $2, statement_timestamp() + interval '30 minutes')`, [editor.id, token.digest])
        check(await call(app, '/auth/password/reset', undefined, { token: token.text, password: changedPassword }), 204)
        check(await call(app, '/auth/me', editorial.session), 401, 'authentication_required')
        const pending = await signIn(editor, 'mfa_pending', app, changedPassword)
        check(await call(app, '/auth/mfa/enroll', pending, {}), 403, 'mfa_required')
        check(await call(app, '/auth/mfa/recover', pending, { method: 'grant', code: token.text }), 403, 'invalid_mfa')
        advance()
        const verified = await call(app, '/auth/mfa/verify', pending, { code: codeFor(editorial.seed) })
        editorial.session = context(verified)
      })

      await t.test('two sessions cannot overwrite an active enrollment; expiry and revocation allow replacement', async () => {
        advance()
        const pending = await signIn(editor, 'mfa_pending', app, changedPassword)
        const peer = context(await call(app, '/auth/mfa/verify', pending, { code: codeFor(editorial.seed) }))
        const contenders = [editorial.session, peer]
        const outcomes = await Promise.all(contenders.map((session) => call(app, '/auth/mfa/enroll', session, {})))
        assert.deepEqual(outcomes.map((response) => response.statusCode).sort(), [200, 409])
        const index = outcomes.findIndex((response) => response.statusCode === 200)
        const [owner, other] = [contenders[index], contenders[1 - index]]
        check(outcomes[1 - index], 409, 'mfa_enrollment_in_progress')
        const original = outcomes[index].json()
        secretValues.push(original.uri, new URL(original.uri).searchParams.get('secret')!)
        const repeated = await call(app, '/auth/mfa/enroll', owner, {})
        check(repeated, 200)
        assert.ok(repeated.json().uri === original.uri, 'owner enrollment URI changed')
        assert.equal(repeated.json().expiresAt, original.expiresAt)
        check(await call(app, '/auth/mfa/enroll/confirm', other, { code: codeFor(decodeBase32(original.uri)) }),
          403, 'invalid_mfa')

        advance(300_000)
        await reauth(other, editorial.seed)
        const next = await enroll(other)
        assert.ok(!next.equals(decodeBase32(original.uri)), 'expired enrollment was reused')
        check(await call(app, '/auth/logout', other, {}), 200)
        advance()
        await reauth(owner, editorial.seed)
        const afterRevocation = await enroll(owner)
        assert.ok(!afterRevocation.equals(next), 'revoked session enrollment was reused')
        editorial.session = owner
      })

      await t.test('factor replacement serializes with verification, code regeneration and session management', async () => {
        const replacement = await enroll(editorial.session)
        advance()
        const pending = await signIn(editor, 'mfa_pending', app, changedPassword)
        const oldFactorSession = context(await call(app, '/auth/mfa/verify', pending, { code: codeFor(editorial.seed) }))
        advance()
        const anotherPending = await signIn(editor, 'mfa_pending', app, changedPassword)
        const [confirmed, verification, regenerated, listed] = await Promise.all([
          call(app, '/auth/mfa/enroll/confirm', editorial.session, { code: codeFor(replacement) }),
          call(app, '/auth/mfa/verify', anotherPending, { code: codeFor(editorial.seed) }),
          call(app, '/auth/mfa/recovery-codes/regenerate', oldFactorSession, {}),
          call(app, '/me/sessions', oldFactorSession),
        ])
        const done = completed(confirmed, editorial.session)
        for (const response of [verification, regenerated, listed]) {
          if (response.statusCode === 401) check(response, 401, 'authentication_required')
          else check(response, 200)
        }
        if (verification.statusCode === 200) {
          check(await call(app, '/auth/me', context(verification)), 401, 'authentication_required')
        }
        if (regenerated.statusCode === 200) secretValues.push(...regenerated.json().recoveryCodes)
        check(await call(app, '/auth/me', oldFactorSession), 401, 'authentication_required')
        editorial = { ...done, seed: replacement }
      })

      await t.test('MFA attempt budget is shared by multiple pending sessions for the same account', async () => {
        const limited = build({ ...config, rateLimits: { ...config.rateLimits, mfaPerAccount: 1 } })
        try {
          const pending = await Promise.all(Array.from({ length: 2 }, () => signIn(temporary, 'mfa_pending', limited)))
          const responses = await Promise.all(pending.map((session) =>
            call(limited, '/auth/mfa/verify', session, { code: 'incorrect' })))
          assert.deepEqual(responses.map((response) => response.statusCode).sort(), [403, 429])
        } finally {
          await limited.close()
        }
      })

      await t.test('existing-factor recovery lasts fifteen minutes; ordinary TOTP entry expires after five', async () => {
        await reauth(primary.session, primary.seed)
        const pending = await signIn(editor, 'mfa_pending', app, changedPassword)
        const recovered = await recover(pending, 'backup_code', editorial.codes[0])
        const deadline = new Date(clock + 900_000).toISOString()
        assert.deepEqual((await call(app, '/auth/me', recovered)).json(), {
          state: 'mfa_recovery', setupMode: 'recovery', expiresAt: deadline, serverTime: new Date(clock).toISOString(),
        })
        advance(10 * 60_000)
        const seed = await enroll(recovered)
        assert.equal((await call(app, '/auth/mfa/enroll', recovered, {})).json().expiresAt, deadline)
        advance(300_000)
        check(await call(app, '/auth/mfa/enroll/confirm', recovered, { code: codeFor(seed) }), 401, 'authentication_required')
        const cleanup = await call(app, '/auth/csrf', recovered, undefined, 'POST', { 'x-museum-recover-session': '1' })
        check(cleanup, 200)
        assert.ok([cleanup.headers['set-cookie']].flat().some((line) => line?.startsWith('__Host-museum-session=; Max-Age=0;')))
        const expiring = await signIn(temporary, 'mfa_pending')
        advance(300_000)
        check(await call(app, '/auth/mfa/verify', expiring, { code: 'incorrect' }), 401, 'authentication_required')
      })

      await t.test('initial setup completes at 30 and 59 minutes with an independent one-hour grant window', async () => {
        const previousClock = clock
        try {
          for (const minutes of [30, 59]) {
            const account = await insert(`initial-${minutes}`, 'admin')
            const grant = (await offline('grant-recovery', account))!
            clock = Date.parse(grant.expiresAt) - 60_000
            const pending = await Promise.all(Array.from({ length: 2 }, () => signIn(account, 'mfa_pending')))
            const recovered = await recover(pending[0], 'grant', grant.grant)
            const deadline = new Date(clock + 3600_000).toISOString()
            assert.equal((await call(app, '/auth/me', recovered)).json().expiresAt, deadline)
            check(await call(app, '/admin/users', recovered), 403, 'mfa_required')
            const replay = await signIn(account, 'mfa_pending')
            check(await call(app, '/auth/mfa/recover', replay, { method: 'grant', code: grant.grant }), 403, 'invalid_mfa')
            const seed = await enroll(recovered)
            assert.equal((await call(app, '/auth/mfa/enroll', recovered, {})).json().expiresAt, deadline)
            advance(minutes * 60_000)
            check(await call(app, '/admin/users', recovered), 403, 'mfa_required')
            const confirmed = completed(await call(app, '/auth/mfa/enroll/confirm', recovered, { code: codeFor(seed) }), recovered)
            check(await call(app, '/admin/users', confirmed.session), 200)
            await client.query("update museum.users set role = 'user' where id = $1", [account.id])
          }
        } finally { clock = previousClock }
      })

      await t.test('grants and initial setup expire at sixty minutes, and offline reissue needs no second bootstrap', async () => {
        const previousClock = clock
        try {
          const account = await insert('initial-boundary', 'admin')
          const grant = (await offline('grant-recovery', account))!
          const { rows: [issued] } = await client.query<{ seconds: number }>(
            'select extract(epoch from expires_at - created_at)::int as seconds from museum.mfa_recovery_grants where user_id = $1',
            [account.id])
          assert.equal(issued.seconds, 3600)
          clock = Date.parse(grant.expiresAt)
          const pending = await signIn(account, 'mfa_pending')
          check(await call(app, '/auth/mfa/recover', pending, { method: 'grant', code: grant.grant }), 403, 'invalid_mfa')

          const reissue = await insert('initial-reissue', 'admin')
          const old = (await offline('grant-recovery', reissue))!
          clock = Date.now() + 1000
          const first = await recover(await signIn(reissue, 'mfa_pending'), 'grant', old.grant)
          const fresh = (await offline('grant-recovery', reissue))!
          clock = Math.max(clock, Date.now() + 1000)
          check(await call(app, '/auth/me', first), 401, 'authentication_required')
          const another = await signIn(reissue, 'mfa_pending')
          check(await call(app, '/auth/mfa/recover', another, { method: 'grant', code: old.grant }), 403, 'invalid_mfa')
          const active = await recover(another, 'grant', fresh.grant)
          const seed = await enroll(active)
          advance(3600_000)
          check(await call(app, '/auth/mfa/enroll/confirm', active, { code: codeFor(seed) }), 401, 'authentication_required')
          check(await call(app, '/admin/users', await signIn(reissue, 'mfa_pending')), 403, 'mfa_required')
        } finally { clock = previousClock }
      })

      await t.test('blocked accounts require unlocking before role changes or MFA grants', async () => {
        await reauth(primary.session, primary.seed)
        const inactive = { id: randomUUID(), email: 'inactive-promotion@example.test' }
        await client.query('insert into museum.users (id, email) values ($1, $2)', [inactive.id, inactive.email])
        const role = (account: Account, next: Role) => call(app, route(account, '/role'), primary.session, { role: next }, 'PATCH')
        const block = (blocked: boolean) => call(app, route(temporary, '/status'), primary.session, { blocked }, 'PATCH')
        check(await role(inactive, 'editor'), 409, 'account_not_activated')
        check(await block(true), 200)
        check(await role(temporary, 'user'), 409, 'account_blocked')
        check(await role(temporary, 'editor'), 409, 'account_blocked')
        check(await call(app, route(temporary, '/mfa/recovery-grants'), primary.session, { identityVerified: true }),
          409, 'account_blocked')
        const { rows: events } = await client.query<{ event_type: string }>(
          `select event_type from museum.security_events where target_user_id in ($1, $2)
          and event_type = 'user_role_changed'`, [temporary.id, inactive.id])
        assert.equal(events.length, 0)
        check(await block(false), 200)
        check(await role(temporary, 'user'), 200)
        check(await role(temporary, 'editor'), 200)
      })

      await t.test('blocking or demoting the issuer revokes previously issued, unused MFA recovery grants', async () => {
        async function signInSecondary() {
          advance()
          const pending = await signIn(secondary.account, 'mfa_pending')
          secondary.session = context(await call(app, '/auth/mfa/verify', pending, { code: codeFor(secondary.seed) }))
        }
        await signInSecondary()
        const status = (blocked: boolean) => call(app, route(secondary.account, '/status'), primary.session, { blocked }, 'PATCH')
        const role = (value: Role) => call(app, route(secondary.account, '/role'), primary.session, { role: value }, 'PATCH')
        const attempted = await editorGrant(secondary.session, temporary)
        await client.query(`alter table museum.security_events add constraint test_fail_admin_audit
          check (event_type <> 'user_blocked') not valid`)
        try {
          check(await status(true), 503, 'auth_unavailable')
        } finally {
          await client.query('alter table museum.security_events drop constraint test_fail_admin_audit')
        }
        check(await call(app, '/admin/users', secondary.session), 200)
        assert.equal((await client.query('select revoked_at from museum.mfa_recovery_grants where id = $1',
          [attempted.split('.')[0]])).rows[0].revoked_at, null)
        check(await status(true), 200)
        check(await status(false), 200)
        await signInSecondary()

        for (const [remove, restore] of [[() => status(true), () => status(false)], [() => role('user'), () => role('admin')]]) {
          const grant = await editorGrant(secondary.session, temporary)
          const pending = await signIn(temporary, 'mfa_pending')
          check(await remove(), 200)
          check(await call(app, '/auth/mfa/recover', pending, { method: 'grant', code: grant }), 403, 'invalid_mfa')
          const { rows: [stored] } = await client.query<{
            revoked_at: Date | null; consumed_at: Date | null
          }>('select revoked_at, consumed_at from museum.mfa_recovery_grants where id = $1', [grant.split('.')[0]])
          assert.ok(stored.revoked_at)
          assert.equal(stored.consumed_at, null)
          check(await restore(), 200)
          await signInSecondary()
        }
        await editorGrant(primary.session, temporary)
        advance()
      })

      await t.test('MFA confirmation and retention serialize at the enrollment deadline', async () => {
        const target = await insert('enrollment-retention-race', 'editor')
        const grant = await editorGrant(primary.session, target)
        const recovery = await recover(await signIn(target, 'mfa_pending'), 'grant', grant)
        const pool = new pg.Pool({ connectionString: databaseUrl })
        const confirm = (seed: Buffer) => call(app, '/auth/mfa/enroll/confirm', recovery, { code: codeFor(seed) })
        const deadlineOf = async () => {
          const deadline = new Date(clock + 1_000)
          await client.query('update museum.mfa_totp_enrollments set expires_at = $2 where user_id = $1',
            [target.id, deadline])
          return deadline
        }
        const assertNoFactor = async () => {
          assert.equal((await client.query('select 1 from museum.mfa_totp where user_id = $1', [target.id])).rowCount, 0)
          assert.equal((await call(app, '/auth/me', recovery)).json().state, 'mfa_recovery')
        }
        const enrollmentExists = async () => (await pool.query(
          'select 1 from museum.mfa_totp_enrollments where user_id = $1', [target.id])).rowCount === 1
        try {
          const seed = await enroll(recovery)
          const deadline = await deadlineOf()
          await client.query('begin')
          let waiting: PromiseLike<Response> | undefined
          try {
            await client.query('select 1 from museum.mfa_totp_enrollments where user_id = $1 for update', [target.id])
            waiting = confirm(seed)
            await waitForBlockedRequest()
            clock = deadline.getTime()
            await runRetentionBatch(pool, 'mfa_totp_enrollments', deadline)
            assert.ok(await enrollmentExists())
          } finally {
            await client.query('rollback')
          }
          check(await waiting, 403, 'invalid_mfa')
          await assertNoFactor()
          await runRetentionBatch(pool, 'mfa_totp_enrollments', deadline)
          assert.ok(!await enrollmentExists())
          check(await confirm(seed), 403, 'invalid_mfa')
          await assertNoFactor()

          const nextSeed = await enroll(recovery)
          const nextDeadline = await deadlineOf()
          waiting = undefined
          await client.query('begin')
          try {
            // Pause writes after confirmation has locked and checked the enrollment.
            await client.query('lock table museum.mfa_totp in share mode')
            waiting = confirm(nextSeed)
            await waitForBlockedRequest()
            clock = nextDeadline.getTime()
            await runRetentionBatch(pool, 'mfa_totp_enrollments', nextDeadline)
            assert.ok(await enrollmentExists())
          } finally {
            await client.query('rollback')
          }
          completed(await waiting, recovery)
          assert.equal((await client.query('select 1 from museum.mfa_totp where user_id = $1', [target.id])).rowCount, 1)
          assert.equal((await client.query('select 1 from museum.mfa_totp_enrollments where user_id = $1',
            [target.id])).rowCount, 0)
        } finally {
          await pool.end()
        }
      })

      await t.test('a delayed recovery response reports remaining time against the original session deadline', async () => {
        const target = await insert('delayed-recovery', 'editor')
        const grant = await editorGrant(primary.session, target)
        const started = performance.now()
        const delayed = buildApp(databaseUrl, { auth: { config, delivery: { send: async () => {} },
          clock: () => new Date(clock + performance.now() - started) }, logStream })
        try {
          const pending = await signIn(target, 'mfa_pending', delayed)
          await client.query(`create function museum.test_delay_recovery_commit() returns trigger language plpgsql as $$
            begin perform pg_sleep(0.12); return null; end $$;
            create constraint trigger test_delay_recovery_commit after insert on museum.security_events
            deferrable initially deferred for each row
            when (new.event_type = 'mfa_recovery_started') execute function museum.test_delay_recovery_commit()`)
          let response: Response
          try {
            response = await call(delayed, '/auth/mfa/recover', pending, { method: 'grant', code: grant })
          } finally {
            await client.query(`drop trigger test_delay_recovery_commit on museum.security_events;
              drop function museum.test_delay_recovery_commit()`)
          }
          const recovery = context(response)
          secretValues.push(recovery.csrfToken, recovery.cookie.split('=')[1])
          const { serverTime, expiresAt } = response.json()
          const { rows: [stored] } = await client.query<{ created_at: Date; expires_at: Date }>(
            `select created_at, expires_at from museum.sessions where user_id = $1 and state = 'mfa_recovery'`, [target.id])
          assert.equal(Date.parse(expiresAt), stored.expires_at.getTime())
          assert.equal(stored.expires_at.getTime() - stored.created_at.getTime(), 3_600_000)
          assert.ok(Date.parse(serverTime) - stored.created_at.getTime() >= 100)
          assert.ok(Date.parse(serverTime) < Date.parse(expiresAt))
        } finally {
          await delayed.close()
        }
      })

      await t.test('grant status, atomic replacement and conditional revocation preserve role and expiry rules', async () => {
        const target = await insert('grant-lifecycle', 'editor')
        const other = await insert('other-grant-target', 'editor')
        const path = route(target, '/mfa/recovery-grants')
        const issue = () => call(app, path, primary.session, { identityVerified: true })
        const first = await issue()
        check(first, 200)
        const original = first.json()
        secretValues.push(original.grant)
        assert.equal(Date.parse(original.serverTime), clock)
        assert.equal(Date.parse(original.expiresAt) - Date.parse(original.serverTime), 3600_000)
        const status = await call(app, route(target), primary.session)
        check(status, 200)
        assert.deepEqual(status.json().recoveryGrant, {
          id: original.id, expiresAt: original.expiresAt, serverTime: original.serverTime,
        })
        const revoke = (grantId: string, session = primary.session) => call(app, `${path}/revoke`, session, { grantId })
        const replace = (grantId: string, session = primary.session) =>
          call(app, `${path}/replace`, session, { grantId, identityVerified: true })
        const ordinary = await signIn(await insert('grant-lifecycle-visitor'), 'authenticated')
        check(await revoke(original.id, ordinary), 403, 'forbidden')
        check(await replace(original.id, ordinary), 403, 'forbidden')
        const editorPending = await signIn(target, 'mfa_pending')
        check(await replace(original.id, editorPending), 403, 'mfa_required')
        check(await call(app, `${route(other, '/mfa/recovery-grants')}/revoke`, primary.session, { grantId: original.id }),
          409, 'recovery_grant_changed')
        advance(300_000)
        check(await revoke(original.id), 403, 'mfa_stale')
        check(await replace(original.id), 403, 'mfa_stale')
        await reauth(primary.session, primary.seed)

        await client.query(`alter table museum.security_events add constraint test_fail_grant_issue
          check (event_type <> 'mfa_grant_issued') not valid`)
        try {
          check(await replace(original.id), 503, 'auth_unavailable')
        } finally {
          await client.query('alter table museum.security_events drop constraint test_fail_grant_issue')
        }
        assert.equal((await call(app, route(target), primary.session)).json().recoveryGrant.id, original.id)

        const replacements = await Promise.all([replace(original.id), replace(original.id)])
        assert.deepEqual(replacements.map((response) => response.statusCode).sort(), [200, 409])
        const next = replacements.find((response) => response.statusCode === 200)!.json()
        secretValues.push(next.grant)
        assert.notEqual(original.id, next.id)
        assert.equal((await call(app, route(target), primary.session)).json().recoveryGrant.id, next.id)
        check(await revoke(original.id), 409, 'recovery_grant_changed')
        const pending = await signIn(target, 'mfa_pending')
        check(await call(app, '/auth/mfa/recover', pending, { method: 'grant', code: original.grant }), 403, 'invalid_mfa')
        check(await revoke(next.id), 200)
        check(await call(app, '/auth/mfa/recover', pending, { method: 'grant', code: next.grant }), 403, 'invalid_mfa')
        assert.equal((await call(app, route(target), primary.session)).json().recoveryGrant, null)
        const issued = await issue()
        check(issued, 200)
        const current = issued.json()
        secretValues.push(current.grant)
        const { rows: events } = await client.query<{ event_type: string; grant_id: string }>(
          `select event_type, metadata->>'grantId' as grant_id from museum.security_events
            where target_user_id = $1 and event_type in ('mfa_grant_issued', 'mfa_grant_revoked')`, [target.id])
        assert.deepEqual(events.map(({ event_type, grant_id }) => `${event_type}:${grant_id}`).sort(), [
          `mfa_grant_issued:${original.id}`, `mfa_grant_revoked:${original.id}`,
          `mfa_grant_issued:${next.id}`, `mfa_grant_revoked:${next.id}`, `mfa_grant_issued:${current.id}`,
        ].sort())
        const previousClock = clock
        try {
          clock = Date.parse(current.expiresAt) - 1
          const almostExpired = await signIn(target, 'mfa_pending')
          advance(1)
          check(await call(app, '/auth/mfa/recover', almostExpired, { method: 'grant', code: current.grant }),
            403, 'invalid_mfa')
        } finally {
          clock = previousClock
        }
        const racePending = await signIn(target, 'mfa_pending')
        const [revocation, redemption] = await Promise.all([
          revoke(current.id),
          call(app, '/auth/mfa/recover', racePending, { method: 'grant', code: current.grant }),
        ])
        if (revocation.statusCode === 200) check(redemption, 403, 'invalid_mfa')
        else {
          check(revocation, 409, 'recovery_grant_changed')
          check(redemption, 200)
        }
        advance()
      })

      await t.test('administrative writes revoke sessions and concurrent administrators cannot remove each other', async () => {
        const primaryPending = await signIn(primary.account, 'mfa_pending')
        primary.session = context(await call(app, '/auth/mfa/verify', primaryPending, { code: codeFor(primary.seed) }))
        const secondPending = await signIn(secondary.account, 'mfa_pending')
        secondary.session = context(await call(app, '/auth/mfa/verify', secondPending, { code: codeFor(secondary.seed) }))
        const current = await signIn(visitor, 'authenticated')
        const changes = await Promise.all(Array.from({ length: 2 }, () =>
          call(app, route(visitor, '/role'), primary.session, { role: 'editor' }, 'PATCH')))
        assert.deepEqual(changes.map((response) => response.statusCode), [200, 200])
        assert.deepEqual(changes.map((response) => response.json().revoked).sort(), [0, 1])
        check(await call(app, '/auth/me', current), 401, 'authentication_required')
        const limited = await signIn(visitor, 'mfa_pending')
        check(await call(app, route(visitor, '/status'), primary.session, { blocked: true }, 'PATCH'), 200)
        check(await call(app, '/auth/me', limited), 401, 'authentication_required')
        const guest = context(await call(app, '/auth/csrf'), 'csrf')
        check(await call(app, '/auth/login', guest, { email: visitor.email, password }), 401, 'invalid_credentials')
        check(await call(app, route(visitor, '/status'), primary.session, { blocked: false }, 'PATCH'), 200)
        const unblocked = await signIn(visitor, 'mfa_pending')
        const revocations = await Promise.all(Array.from({ length: 2 }, () =>
          call(app, route(visitor, '/sessions/revoke'), primary.session, {})))
        assert.deepEqual(revocations.map((response) => response.json().revoked).sort(), [0, 1])
        check(await call(app, '/auth/me', unblocked), 401, 'authentication_required')
        check(await call(app, route(primary.account, '/status'), primary.session, { blocked: true }, 'PATCH'),
          403, 'self_change_forbidden')
        check(await call(app, route(primary.account, '/role'), primary.session, { role: 'user' }, 'PATCH'),
          403, 'self_change_forbidden')
        const outcomes = await Promise.all([
          call(app, route(primary.account, '/status'), secondary.session, { blocked: true }, 'PATCH'),
          call(app, route(secondary.account, '/status'), primary.session, { blocked: true }, 'PATCH'),
        ])
        assert.deepEqual(outcomes.map((response) => response.statusCode).sort(), [200, 401])
        const remaining = outcomes[0].statusCode === 200 ? secondary : primary
        await client.query('begin')
        try {
          await client.query("update museum.users set role = 'user' where id = $1", [remaining.account.id])
          await client.query('update museum.sessions set revoked_at = greatest(created_at, statement_timestamp()) where digest = $1',
            [tokenDigest(remaining.session.cookie.split('=')[1])])
          await assert.rejects(client.query('commit'), { constraint: 'last_active_admin' })
        } finally {
          await client.query('rollback')
        }
        check(await call(app, '/admin/users', remaining.session), 200)
        const newSeed = await enroll(remaining.session)
        const confirmed = completed(await call(app, '/auth/mfa/enroll/confirm', remaining.session, { code: codeFor(newSeed) }),
          remaining.session)
        check(await call(app, '/admin/users', confirmed.session), 200)
        advance()
        const pending = await signIn(remaining.account, 'mfa_pending')
        const active = context(await call(app, '/auth/mfa/verify', pending, { code: codeFor(newSeed) }))
        const absolute = clock + 8 * 3600_000
        advance(30 * 60_000 - step)
        check(await call(app, '/admin/users', confirmed.session), 401, 'authentication_required')
        check(await call(app, '/admin/users', active), 200)
        while (clock < absolute - 1) {
          clock = Math.min(clock + 29 * 60_000, absolute - 1)
          check(await call(app, '/auth/me', active), 200)
        }
        advance(1)
        check(await call(app, '/auth/me', active), 401, 'authentication_required')
      })

      await t.test('audit persists decisions and revocations without publishing credentials', async () => {
        const { rows } = await client.query('select event_type, metadata, actor_user_id, target_user_id from museum.security_events')
        for (const event of ['mfa_confirmed', 'mfa_verified', 'mfa_reauthenticated', 'mfa_recovery_started', 'mfa_codes_replaced',
          'mfa_grant_issued', 'admin_bootstrap', 'user_role_changed', 'user_blocked', 'user_unblocked', 'admin_sessions_revoked']) {
          assert.ok(rows.some((row) => row.event_type === event), event)
        }
        const stored = await client.query('select digest from museum.sessions where digest = $1',
          [tokenDigest(editorial.session.cookie.split('=')[1])])
        assert.equal(stored.rowCount, 1)
        const diagnostics = logs.join('\n') + JSON.stringify(rows)
        for (const value of secretValues) {
          assert.ok(value && !diagnostics.includes(value.length < 8 ? JSON.stringify(value) : value),
            'diagnostics contain a sensitive value')
        }
      })
    } finally {
      await app.close()
      await client.end()
    }
  })
})
