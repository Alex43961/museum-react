import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Writable } from 'node:stream'
import { test } from 'node:test'
import pg from 'pg'
import { buildApp } from '../src/app.js'
import { readAuthConfig, type EnabledAuthConfig } from '../src/auth-config.js'
import { createToken, tokenDigest } from '../src/auth/identity.js'
import { createMailContent, type MailMessage } from '../src/auth/mail-content.js'
import { createMailOutbox } from '../src/auth/outbox.js'
import { createPasswords } from '../src/auth/passwords.js'
import { applyMigrations } from '../src/db/migrations.js'
import { withDockerRun } from './docker-run.js'
import { createIsolatedPostgres } from './postgres.js'

const publicOrigin = 'https://museum.example.test'
const prefix = '/api/v1/auth'
const goodPassword = 'коректний пароль 🦉 для музею'
const replacement = 'інший пароль для відновлення'
const headers = { origin: publicOrigin, 'x-museum-request': '1', 'content-type': 'application/json' }
const diagnosticFixture = 'fixture-not-a-real-secret-museum'

function config(overrides: Record<string, string> = {}): EnabledAuthConfig {
  return {
    ...readAuthConfig({ AUTH_RATE_MAIL_IP_LIMIT: '100', AUTH_RATE_MAIL_ADDRESS_LIMIT: '100',
      AUTH_RATE_TOKEN_IP_LIMIT: '100', ...overrides }),
    publicOrigin,
    mailKeys: { activeVersion: 1, keys: new Map([[1, Buffer.alloc(32, 20)]]) },
    totpKeys: { activeVersion: 1, keys: new Map([[1, Buffer.alloc(32, 22)]]) },
    rateLimitSecret: Buffer.alloc(32, 21),
  }
}

function post(app: ReturnType<typeof buildApp>, path: string, payload: Record<string, unknown>,
  remoteAddress = '192.0.2.1', requestHeaders = headers) {
  return app.inject({ method: 'POST', url: `${prefix}${path}`, headers: requestHeaders, payload, remoteAddress })
}

function readLink(message: MailMessage) {
  const link = message.text.match(/https:\/\/\S+/u)?.[0]
  assert.ok(link)
  const url = new URL(link)
  assert.equal(url.origin, publicOrigin)
  assert.equal(url.search, '')
  const token = new URLSearchParams(url.hash.slice(1)).get('token')
  assert.ok(token)
  return token
}

test('auth API and outbox use an isolated PostgreSQL database', { timeout: 120_000 }, async (t) => {
  await withDockerRun(t.signal, (message) => t.diagnostic(message), async (run, signal) => {
    const { client, databaseUrl, confirmTarget } = await createIsolatedPostgres(run, signal, (message) => t.diagnostic(message))
    const settings = config()
    const warnings: string[] = []
    const received: MailMessage[] = []
    const delivery = { send: async (message: MailMessage) => { received.push(message) } }
    const logStream = new Writable({ write(chunk, _encoding, next) { warnings.push(String(chunk)); next() } })
    const app = buildApp(databaseUrl, { auth: { config: settings, delivery }, logStream })
    const pool = new pg.Pool({ connectionString: databaseUrl })
    const content = createMailContent(settings.mailKeys, publicOrigin, settings.apiPrefix)
    const events: Parameters<Parameters<typeof createMailOutbox>[3]>[0][] = []
    const record = (event: (typeof events)[number]) => { events.push(event) }
    const worker = createMailOutbox(pool, content, delivery, record)
    const passwords = createPasswords()
    const accountEmail = 'Visitor+Museum@example.test'
    let accountId: string
    let verification: string

    try {
      await confirmTarget()
      await applyMigrations(databaseUrl)
      await t.test('origin, CSRF header, body schema and no-store are enforced', async () => {
        for (const requestHeaders of [
          { ...headers, origin: 'https://elsewhere.example.test' }, { ...headers, origin: '' },
          { ...headers, 'x-museum-request': '' },
        ]) {
          const denied = await post(app, '/register', { email: 'unauthorized@example.test' }, '192.0.2.1', requestHeaders)
          assert.equal(denied.statusCode, 403)
          assert.equal(denied.headers['cache-control'], 'no-store')
          assert.deepEqual(denied.json(), { code: 'request_origin_denied' })
        }
        const form = await app.inject({
          method: 'POST', url: `${prefix}/register`,
          headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
          payload: 'email=invalid%40example.test',
        })
        assert.equal(form.statusCode, 415)
        const malformed = await app.inject({
          method: 'POST', url: `${prefix}/register`, headers, payload: `{"email":"${diagnosticFixture}"`,
        })
        assert.equal(malformed.statusCode, 400)
        assert.deepEqual(malformed.json(), { code: 'invalid_input' })
        for (const payload of [{ email: 'not-an-email' }, { email: 'x@example.test\t' },
          { email: true }, { email: 'x@example.test', password: goodPassword }]) {
          const invalid = await post(app, '/register', payload)
          assert.equal(invalid.statusCode, 400)
          assert.deepEqual(invalid.json(), { code: 'invalid_input' })
        }
        assert.equal((await client.query('select id from museum.users')).rowCount, 0)
      })

      await t.test('auth request size limits and landing-page CSP match the HTTP responses', async () => {
        for (const [path, limit] of [['/register', 2048], ['/email/confirm', 4096]] as const) {
          const oversized = await post(app, path, { padding: 'x'.repeat(limit) })
          assert.equal(oversized.statusCode, 413)
          assert.deepEqual(oversized.json(), { code: 'request_too_large' })
        }
        for (const path of ['/email/confirm', '/password/reset']) {
          const response = await app.inject({ url: `${prefix}${path}` })
          assert.equal(response.statusCode, 200)
          assert.equal(response.headers['referrer-policy'], 'no-referrer')
          assert.equal(response.headers['cache-control'], 'no-store')
          const scripts = [...response.body.matchAll(/<script>([\s\S]*?)<\/script>/gu)]
          assert.equal(scripts.length, 1)
          const hash = createHash('sha256').update(scripts[0][1]).digest('base64')
          assert.ok(String(response.headers['content-security-policy']).split('; ')
            .includes(`script-src 'sha256-${hash}'`))
        }
      })

      await t.test('a failed outbox write rolls back creation of the account and token', async () => {
        await client.query(`alter table museum.mail_outbox add constraint "${diagnosticFixture}" check (false) not valid`)
        try {
          const failed = await post(app, '/register', { email: 'rollback@example.test' })
          assert.equal(failed.statusCode, 503)
          assert.deepEqual(failed.json(), { code: 'auth_unavailable' })
          for (const table of ['users', 'user_tokens', 'mail_outbox']) {
            assert.equal((await client.query(`select 1 from museum.${table}`)).rowCount, 0)
          }
        } finally {
          await client.query(`alter table museum.mail_outbox drop constraint "${diagnosticFixture}"`)
        }
      })

      await t.test('registration and resend keep live links valid, persist only a digest, and activate atomically once', async () => {
        const registrations = await Promise.all(Array.from({ length: 6 }, () => post(app, '/register', { email: accountEmail })))
        const [first] = registrations
        for (const response of registrations) {
          assert.equal(response.statusCode, 202)
          assert.equal(response.body, first.body)
        }
        assert.equal(first.statusCode, 202)
        assert.deepEqual(first.json(), { status: 'accepted' })
        assert.equal(first.headers['cache-control'], 'no-store')
        const pending = (await client.query(`
          select id, email, email_key, display_name, email_verified_at, password_hash from museum.users
        `)).rows[0]
        accountId = pending.id
        assert.deepEqual(pending, { id: accountId, email: accountEmail, email_key: accountEmail.toLowerCase(),
          display_name: null, email_verified_at: null, password_hash: null })
        const outboxBeforeSending = (await client.query('select ciphertext, key_version from museum.mail_outbox')).rows[0]
        assert.equal(outboxBeforeSending.key_version, 1)
        assert.equal(await worker.processOne(), true)
        assert.equal(received[0].to, accountEmail)
        verification = readLink(received[0])
        assert.equal(outboxBeforeSending.ciphertext.includes(verification), false)
        const initialToken = (await client.query(`
          select digest, consumed_at, revoked_at, extract(epoch from expires_at - created_at)::int as lifetime
          from museum.user_tokens where digest = $1
        `, [tokenDigest(verification)])).rows[0]
        assert.deepEqual(initialToken, { digest: tokenDigest(verification), consumed_at: null, revoked_at: null, lifetime: 86400 })

        const resend = await post(app, '/email/resend', { email: accountEmail.toLowerCase() })
        assert.equal(resend.statusCode, 202)
        assert.equal(resend.body, first.body)
        const noAccount = await post(app, '/email/resend', { email: 'nobody@example.test' })
        assert.equal(noAccount.statusCode, 202)
        assert.equal(noAccount.body, first.body)
        assert.equal((await client.query('select id from museum.users')).rowCount, 1)
        assert.deepEqual((await client.query(`
          select count(*)::int as links, count(distinct expires_at)::int as deadlines
          from museum.user_tokens where revoked_at is null
        `)).rows, [{ links: 3, deadlines: 1 }])
        assert.equal((await client.query('select 1 from museum.mail_outbox')).rowCount, 3)

        const landing = await app.inject({ url: `${prefix}/email/confirm`, headers: { host: 'elsewhere.example.test' } })
        assert.equal(landing.statusCode, 200)
        assert.equal(landing.headers['cache-control'], 'no-store')
        assert.ok(landing.headers['content-security-policy'])
        assert.equal((await client.query('select 1 from museum.user_tokens where consumed_at is not null')).rowCount, 0)
        const wrongPurpose = await post(app, '/password/reset', { token: verification, password: goodPassword })
        assert.deepEqual(wrongPurpose.json(), { code: 'invalid_token' })
        const invalid = await post(app, '/email/confirm', { token: verification, password: 'short', displayName: 'Музей' })
        assert.deepEqual(invalid.json(), { code: 'invalid_input' })
        const noReset = await post(app, '/password/forgot', { email: accountEmail })
        assert.equal(noReset.body, first.body)
        assert.equal((await client.query("select 1 from museum.user_tokens where purpose = 'reset_password'")).rowCount, 0)

        const body = { token: verification, password: goodPassword, displayName: '  Олена  ' }
        const concurrent = await Promise.all([post(app, '/email/confirm', body), post(app, '/email/confirm', body)])
        assert.deepEqual(concurrent.map((result) => result.statusCode).sort(), [204, 400])
        assert.deepEqual(concurrent.find((result) => result.statusCode === 400)?.json(), { code: 'invalid_token' })
        assert.equal((await post(app, '/email/confirm', body)).statusCode, 400)
        const activated = (await client.query('select display_name, email_verified_at, password_hash from museum.users')).rows[0]
        assert.equal(activated.display_name, 'Олена')
        assert.ok(activated.email_verified_at instanceof Date)
        assert.equal(await passwords.verify(goodPassword, activated.password_hash), true)
        assert.equal((await client.query('select 1 from museum.user_tokens where revoked_at is not null')).rowCount, 2)
        assert.equal((await post(app, '/register', { email: accountEmail })).body, first.body)
        assert.equal((await client.query('select 1 from museum.user_tokens')).rowCount, 3)
        while (await worker.processOne()) { /* Drain the revoked verification messages. */ }
        const completed = await client.query('select status, ciphertext, key_version from museum.mail_outbox order by status')
        assert.deepEqual(completed.rows, ['sent', 'discarded', 'discarded'].map((status) => ({
          status, ciphertext: null, key_version: null,
        })))
        assert.equal(received.length, 1)
      })

      await t.test('password recovery revokes sessions and sibling tokens, preserves MFA and never signs the user in', async () => {
        const noAccount = await post(app, '/password/forgot', { email: 'nobody@example.test' })
        const known = await post(app, '/password/forgot', { email: accountEmail })
        assert.equal(noAccount.statusCode, 202)
        assert.equal(known.statusCode, 202)
        assert.equal(known.body, noAccount.body)
        assert.equal((await post(app, '/password/forgot', { email: accountEmail })).statusCode, 202)
        while (await worker.processOne()) { /* Deliver the two reset links. */ }
        const resets = received.slice(1).map(readLink)
        assert.equal(resets.length, 2)
        const stored = await client.query(`
          select extract(epoch from expires_at - created_at)::int as lifetime from museum.user_tokens
          where purpose = 'reset_password'
        `)
        assert.deepEqual(stored.rows, [{ lifetime: 1800 }, { lifetime: 1800 }])
        const factor = await client.query(`
          insert into museum.mfa_totp (user_id, ciphertext, key_version, last_used_step) values ($1, $2, 1, 42) returning *
        `, [accountId, Buffer.alloc(32, 1)])
        await client.query(`
          insert into museum.sessions (user_id, digest, state, expires_at) values
          ($1, $2, 'authenticated', now() + interval '1 day'), ($1, $3, 'mfa_pending', now() + interval '1 day')
        `, [accountId, Buffer.alloc(32, 2), Buffer.alloc(32, 3)])

        const reversePurpose = await post(app, '/email/confirm',
          { token: resets[0], password: goodPassword, displayName: 'Не змінювати' })
        assert.deepEqual(reversePurpose.json(), { code: 'invalid_token' })
        const replies = await Promise.all(resets.map((token) => post(app, '/password/reset', { token, password: replacement })))
        assert.deepEqual(replies.map((response) => response.statusCode).sort(), [204, 400])
        assert.equal(replies[0].headers['set-cookie'], undefined)
        assert.equal(replies[1].headers['set-cookie'], undefined)
        const reset = (await client.query('select display_name, password_hash, blocked_at from museum.users')).rows[0]
        assert.equal(reset.display_name, 'Олена')
        assert.equal(reset.blocked_at, null)
        assert.equal(await passwords.verify(goodPassword, reset.password_hash), false)
        assert.equal(await passwords.verify(replacement, reset.password_hash), true)
        assert.deepEqual((await client.query('select * from museum.mfa_totp')).rows, factor.rows)
        const sessions = await client.query('select revoked_at is not null as revoked from museum.sessions')
        assert.deepEqual(sessions.rows, [{ revoked: true }, { revoked: true }])
        assert.deepEqual((await client.query(`
          select count(*) filter (where consumed_at is not null)::int as consumed,
            count(*) filter (where revoked_at is not null)::int as revoked
          from museum.user_tokens where purpose = 'reset_password'
        `)).rows, [{ consumed: 1, revoked: 1 }])
        for (const token of resets) {
          assert.deepEqual((await post(app, '/password/reset', { token, password: replacement })).json(), { code: 'invalid_token' })
        }
      })

      await t.test('expired tokens and tokens for blocked or pending accounts cannot change credentials', async () => {
        const expired = createToken()
        await client.query(`
          insert into museum.user_tokens (user_id, purpose, digest, created_at, expires_at)
          values ($1, 'reset_password', $2, now() - interval '2 hours', now() - interval '1 hour')
        `, [accountId, expired.digest])
        const expiredResponse = await post(app, '/password/reset', { token: expired.text, password: goodPassword })
        assert.equal(expiredResponse.statusCode, 400)
        assert.deepEqual(expiredResponse.json(), { code: 'invalid_token' })
        const blocked = createToken()
        await client.query(`
          insert into museum.user_tokens (user_id, purpose, digest, expires_at)
          values ($1, 'reset_password', $2, now() + interval '5 minutes')
        `, [accountId, blocked.digest])
        await client.query('update museum.users set blocked_at = now() where id = $1', [accountId])
        const pendingUser = (await client.query(`
          insert into museum.users (email) values ('pending-reset@example.test') returning id
        `)).rows[0].id
        const pending = createToken()
        await client.query(`
          insert into museum.user_tokens (user_id, purpose, digest, expires_at)
          values ($1, 'reset_password', $2, now() + interval '5 minutes')
        `, [pendingUser, pending.digest])
        for (const token of [blocked.text, pending.text]) {
          const response = await post(app, '/password/reset', { token, password: goodPassword })
          assert.equal(response.statusCode, 400)
          assert.deepEqual(response.json(), { code: 'invalid_token' })
        }
        assert.equal((await client.query('select 1 from museum.users where id = $1 and blocked_at is not null', [accountId])).rowCount, 1)
        assert.equal((await client.query('select 1 from museum.users where id = $1 and password_hash is null', [pendingUser])).rowCount, 1)
      })

      await t.test('outbox retries failures, recovers an expired lease and fences concurrent workers', async () => {
        const email = 'retry@example.test'
        assert.equal((await post(app, '/register', { email })).statusCode, 202)
        const outbox = `
          select mail.id, mail.attempt_count, mail.status, mail.ciphertext, mail.lease_id, mail.key_version
          from museum.mail_outbox mail join museum.user_tokens token on token.id = mail.token_id
          join museum.users account on account.id = token.user_id where account.email = $1
        `
        const smtpFixtures: string[] = []
        const flaky = createMailOutbox(pool, content, {
          send: async (message) => {
            smtpFixtures.push(message.to, message.subject, message.text, readLink(message))
            throw new Error(`${diagnosticFixture} ${message.to} ${message.text}`)
          },
        }, record)
        assert.equal(await flaky.processOne(), true)
        assert.equal(await flaky.processOne(), false)
        const retry = (await client.query(outbox, [email])).rows[0]
        assert.equal(retry.status, 'pending')
        assert.equal(retry.attempt_count, 1)
        assert.equal(retry.lease_id, null)
        assert.ok(retry.ciphertext)
        const tokenIsRevoked = async (id: string) => (await client.query(`
          select revoked_at is not null as revoked from museum.user_tokens
          where id = (select token_id from museum.mail_outbox where id = $1)
        `, [id])).rows[0].revoked
        assert.equal(await tokenIsRevoked(retry.id), false)
        assert.deepEqual(events.at(-1), { mailId: retry.id, attempt: 1, category: 'smtp_failure', state: 'retry_scheduled' })
        await client.query(`
          update museum.mail_outbox set next_attempt_at = now(), lease_id = gen_random_uuid(),
            lease_expires_at = now() - interval '1 second' where id = $1
        `, [retry.id])

        let signalSending!: () => void
        let finishSend!: () => void
        const sending = new Promise<void>((resolve) => { signalSending = resolve })
        const finishing = new Promise<void>((resolve) => { finishSend = resolve })
        const peer = createMailOutbox(pool, content, { send: async () => {
          signalSending()
          await finishing
          throw new Error(diagnosticFixture)
        } }, record)
        const inflight = peer.processOne()
        try {
          await Promise.race([sending, inflight])
          assert.equal((await client.query(outbox, [email])).rows[0].attempt_count, 2)
          assert.equal(await worker.processOne(), false)
          await client.query("update museum.mail_outbox set lease_expires_at = now() - interval '1 second' where id = $1", [retry.id])
          assert.equal(await worker.processOne(), true)
        } finally {
          finishSend()
          assert.equal(await inflight, true)
        }
        assert.deepEqual((await client.query(outbox, [email])).rows, [
          { id: retry.id, attempt_count: 3, status: 'sent', ciphertext: null, lease_id: null, key_version: null },
        ])
        assert.deepEqual(events.at(-1), { mailId: retry.id, attempt: 2, category: 'lease_lost', state: 'lease_lost' })
        assert.equal(received.filter((message) => message.to === email).length, 1)

        const exhausted = 'exhausted@example.test'
        assert.equal((await post(app, '/register', { email: exhausted })).statusCode, 202)
        const exhaustedId = (await client.query(outbox, [exhausted])).rows[0].id
        for (let attempt = 1; attempt <= 5; attempt += 1) {
          await client.query('update museum.mail_outbox set next_attempt_at = now() where id = $1', [exhaustedId])
          assert.equal(await flaky.processOne(), true)
        }
        assert.deepEqual((await client.query(outbox, [exhausted])).rows, [
          { id: exhaustedId, attempt_count: 5, status: 'discarded', ciphertext: null, lease_id: null, key_version: null },
        ])
        assert.equal(await flaky.processOne(), false)
        assert.equal(await tokenIsRevoked(exhaustedId), true)
        assert.deepEqual(events.at(-1), { mailId: exhaustedId, attempt: 5, category: 'smtp_failure', state: 'discarded' })
        assert.equal(await tokenIsRevoked(retry.id), false)
        for (const sensitive of [...smtpFixtures, diagnosticFixture, settings.rateLimitSecret.toString('base64'),
          settings.mailKeys.keys.get(1)!.toString('base64')]) {
          assert.equal(JSON.stringify(events).includes(sensitive), false)
        }

        const late = 'late@example.test'
        assert.equal((await post(app, '/register', { email: late })).statusCode, 202)
        await client.query(`
          update museum.user_tokens set created_at = now() - interval '2 days', expires_at = now() - interval '1 day'
          where user_id = (select id from museum.users where email = $1)
        `, [late])
        assert.equal(await worker.processOne(), true)
        assert.equal(received.some((message) => message.to === late), false)
        const discarded = (await client.query(outbox, [late])).rows[0]
        assert.equal(discarded.status, 'discarded')
        assert.equal(discarded.ciphertext, null)
        assert.equal((await post(app, '/email/resend', { email: late })).statusCode, 202)
        assert.equal(await worker.processOne(), false)
        assert.equal((await post(app, '/register', { email: late })).statusCode, 202)
        assert.equal(await worker.processOne(), true)
      })

      await t.test('three terminal failures release verification slots without resetting the deadline', async () => {
        const email = 'outage@example.test'
        const failed = createMailOutbox(pool, content, {
          send: async () => { throw new Error(diagnosticFixture) },
        }, record)
        const tokens = async () => (await client.query(`
          select token.revoked_at, token.expires_at::text as deadline, mail.status
          from museum.user_tokens token join museum.mail_outbox mail on mail.token_id = token.id
          where token.user_id = (select id from museum.users where email_key = $1)
          order by token.created_at, token.id
        `, [email])).rows
        assert.equal((await post(app, '/register', { email })).statusCode, 202)
        for (let index = 0; index < 2; index += 1) {
          assert.equal((await post(app, '/email/resend', { email })).statusCode, 202)
        }
        const [initial] = await tokens()
        for (let attempt = 0; attempt < 15; attempt += 1) {
          await client.query("update museum.mail_outbox set next_attempt_at = now() where status = 'pending'")
          assert.equal(await failed.processOne(), true)
        }
        const discarded = await tokens()
        assert.equal(discarded.length, 3)
        assert.ok(discarded.every((token) => token.revoked_at instanceof Date &&
          token.status === 'discarded' && token.deadline === initial.deadline))

        const requests = ['/email/resend', '/email/resend', '/register', '/register', '/email/resend']
        const responses = await Promise.all(requests.map((path) => post(app, path, { email })))
        assert.ok(responses.every((response) => response.statusCode === 202))
        const reissued = await tokens()
        assert.equal(reissued.length, 6)
        assert.ok(reissued.every((token) => token.deadline === initial.deadline))
        assert.equal(reissued.filter((token) => !token.revoked_at && token.status === 'pending').length, 3)
        assert.equal(await worker.processOne(), true)
        const token = readLink(received.at(-1)!)
        assert.equal((await post(app, '/email/confirm', { token, password: goodPassword, displayName: 'Музей' })).statusCode, 204)
        while (await worker.processOne()) { /* Drain revoked sibling messages. */ }

        assert.equal((await post(app, '/password/forgot', { email })).statusCode, 202)
        assert.equal(await worker.processOne(), true)
        const goodReset = readLink(received.at(-1)!)
        assert.equal((await post(app, '/password/forgot', { email })).statusCode, 202)
        let failedReset = ''
        const brokenReset = createMailOutbox(pool, content, {
          send: async (message) => {
            // Simulate delivery with an acknowledgement lost on every attempt.
            failedReset = readLink(message)
            throw new Error(diagnosticFixture)
          },
        }, record)
        for (let attempt = 0; attempt < 5; attempt += 1) {
          await client.query("update museum.mail_outbox set next_attempt_at = now() where status = 'pending'")
          assert.equal(await brokenReset.processOne(), true)
        }
        assert.ok(failedReset)
        const denied = await post(app, '/password/reset', { token: failedReset, password: replacement })
        assert.deepEqual(denied.json(), { code: 'invalid_token' })
        assert.equal((await post(app, '/password/forgot', { email })).statusCode, 202)
        assert.equal(await worker.processOne(), true)
        assert.equal((await post(app, '/password/reset', { token: goodReset, password: replacement })).statusCode, 204)
      })

      await t.test('an expired final attempt cannot revoke a token before another worker takes the lease', async () => {
        const email = 'lost-lease@example.test'
        assert.equal((await post(app, '/register', { email })).statusCode, 202)
        const { id } = (await client.query(`
          update museum.mail_outbox set attempt_count = 4 where status = 'pending' returning id
        `)).rows[0]
        const state = async () => (await client.query(`
          select mail.status, token.revoked_at is not null as revoked from museum.mail_outbox mail
          join museum.user_tokens token on token.id = mail.token_id where mail.id = $1
        `, [id])).rows[0]
        const finalAttempt = createMailOutbox(pool, content, {
          send: async () => {
            await client.query("update museum.mail_outbox set lease_expires_at = now() - interval '1 second' where id = $1", [id])
            throw new Error(diagnosticFixture)
          },
        }, record)
        assert.equal(await finalAttempt.processOne(), true)
        assert.deepEqual(events.at(-1), { mailId: id, attempt: 5, category: 'lease_lost', state: 'lease_lost' })
        assert.deepEqual(await state(), { status: 'pending', revoked: false })
        assert.equal(await worker.processOne(), true)
        assert.deepEqual(events.at(-1), { mailId: id, attempt: 5, category: 'attempts_exhausted', state: 'discarded' })
        assert.deepEqual(await state(), { status: 'discarded', revoked: true })
      })

      await t.test('database rate limits apply to IPs and case-insensitive email without disclosing account state', async () => {
        const limited = buildApp(databaseUrl, { auth: { config: config({
          AUTH_RATE_MAIL_IP_LIMIT: '2', AUTH_RATE_MAIL_ADDRESS_LIMIT: '1', AUTH_RATE_TOKEN_IP_LIMIT: '1',
          AUTH_TRUSTED_PROXY_IP: '192.0.2.100',
        }), delivery }, logStream })
        try {
          const issue = await post(limited, '/register', { email: 'Limited@example.test' }, '192.0.2.22')
          assert.equal(issue.statusCode, 202)
          const suppressed = await post(limited, '/email/resend', { email: 'limited@example.test' }, '192.0.2.23')
          assert.equal(suppressed.statusCode, 202)
          assert.equal(suppressed.body, issue.body)
          assert.equal((await client.query(`
            select 1 from museum.user_tokens where user_id = (select id from museum.users where email_key = 'limited@example.test')
          `)).rowCount, 1)
          assert.equal((await post(limited, '/password/forgot', { email: 'missing@example.test' }, '192.0.2.22')).statusCode, 202)
          const forwarded = { ...headers, 'x-forwarded-for': '192.0.2.99' }
          const denied = await post(limited, '/register', { email: 'other@example.test' }, '192.0.2.22', forwarded)
          assert.equal(denied.statusCode, 429)
          assert.deepEqual(denied.json(), { code: 'rate_limited' })
          assert.equal((await post(limited, '/register', { email: 'behind-proxy@example.test' }, '192.0.2.100', forwarded)).statusCode, 202)
          const body = { token: createToken().text, password: replacement }
          assert.equal((await post(limited, '/password/reset', body, '192.0.2.24')).statusCode, 400)
          assert.equal((await post(limited, '/password/reset', body, '192.0.2.24')).statusCode, 429)
        } finally {
          await limited.close()
        }
      })

      await t.test('concurrent IP counters enforce the limit across mail key rotation', async () => {
        const limited = config({ AUTH_RATE_MAIL_IP_LIMIT: '5', AUTH_RATE_WINDOW_SECONDS: '86400' })
        const before = buildApp(databaseUrl, { auth: { config: limited, delivery }, logStream })
        const after = buildApp(databaseUrl, { auth: { config: {
          ...limited, mailKeys: { activeVersion: 2, keys: new Map([...limited.mailKeys.keys, [2, Buffer.alloc(32, 22)]]) },
        }, delivery }, logStream })
        const remote = '192.0.2.25'
        try {
          const responses = await Promise.all(Array.from({ length: 20 }, (_, index) =>
            post(before, '/register', { email: `concurrent-limit-${index}@example.test` }, remote)))
          assert.equal(responses.filter((response) => response.statusCode === 202).length, 5)
          assert.equal(responses.filter((response) => response.statusCode === 429).length, 15)
          assert.equal((await post(after, '/register', { email: 'rotated-limit@example.test' }, remote)).statusCode, 429)
        } finally {
          await before.close()
          await after.close()
        }
      })

      assert.ok(warnings.some((message) => message.includes('Auth request could not be completed')))
      for (const sensitive of [diagnosticFixture, goodPassword, replacement, accountEmail, ...received.map(readLink)]) {
        assert.equal(warnings.some((message) => message.includes(sensitive)), false)
      }
    } finally {
      await app.close()
      await pool.end()
      await client.end()
    }
  })
})
