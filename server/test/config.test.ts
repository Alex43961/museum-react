import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readAuthConfig } from '../src/auth-config.js'
import { readDatabaseUrl, readServerConfig } from '../src/config.js'

test('server defaults to loopback and uses the dedicated development database', () => {
  const config = readServerConfig({ MUSEUM_DEV_DB_PASSWORD: 'placeholder:@/%' })
  const url = new URL(config.databaseUrl)
  assert.equal(config.host, '127.0.0.1')
  assert.equal(config.port, 3001)
  assert.equal(url.host, '127.0.0.1:55432')
  assert.equal(url.pathname, '/museum_react_dev')
  assert.equal(decodeURIComponent(url.password), 'placeholder:@/%')
})

test('an explicit PostgreSQL URL takes precedence and an invalid one never falls back', () => {
  const databaseUrl = 'postgresql://example:placeholder@localhost:1234/example'
  assert.equal(readDatabaseUrl({ DATABASE_URL: databaseUrl }), databaseUrl)

  for (const invalidUrl of [
    '',
    'https://example:placeholder@localhost/example',
    'postgres://example@localhost/example',
    'postgres://example:placeholder@localhost/',
    'postgres://example:placeholder@localhost:0/example',
    'postgres://example:placeholder@localhost:99999/example',
    'postgres://example:%GG@localhost/example',
  ]) {
    assert.throws(
      () => readDatabaseUrl({ DATABASE_URL: invalidUrl, MUSEUM_DEV_DB_PASSWORD: 'placeholder' }),
      { message: /^DATABASE_URL must be a valid PostgreSQL URL/ },
    )
  }
  assert.throws(() => readDatabaseUrl({}), { message: 'MUSEUM_DEV_DB_PASSWORD is required' })
})

test('invalid HTTP bind settings are rejected', () => {
  for (const port of ['0', '65536', '1.5', ' 3001', '3001\n', '']) {
    assert.throws(() => readServerConfig({ SERVER_PORT: port }), { message: /^SERVER_PORT / })
  }
  for (const host of [
    'http://localhost', 'localhost:3001', '127.1', '999.1.1.1', '127.0.0.1.', 'a..b',
    'a-.b', '-a.b', 'localhost\n', '::gg', '[::1]', 'x'.repeat(64),
  ]) {
    assert.throws(() => readServerConfig({ SERVER_HOST: host }), { message: /^SERVER_HOST / })
  }
})

test('HTTP bind accepts hostnames and IP literals', () => {
  for (const host of ['localhost', 'museum.example.', '0.0.0.0', '127.0.0.1', '::1', '::']) {
    assert.equal(readServerConfig({ SERVER_HOST: host, MUSEUM_DEV_DB_PASSWORD: 'placeholder' }).host, host)
  }
})

test('auth configuration uses the approved timeouts and secure cookies', () => {
  const config = readAuthConfig({})
  assert.equal(config.apiPrefix, '/api/v1')
  assert.deepEqual(config.cookies, { secure: true, httpOnly: true, sameSite: 'lax' })
  assert.equal(config.emailVerificationSeconds, 86400)
  assert.equal(config.passwordResetSeconds, 1800)
  assert.equal(config.mfaPendingSeconds, 300)
  assert.equal(config.mfaFreshSeconds, 300)
  assert.deepEqual(config.userSession, { idleSeconds: 86400, maxSeconds: 604800 })
  assert.deepEqual(config.privilegedSession, { idleSeconds: 1800, maxSeconds: 28800 })
  assert.equal(config.securityEventsRetentionSeconds, 7776000)
  assert.equal(readAuthConfig({ AUTH_SECURITY_EVENTS_RETENTION_SECONDS: '1' }).securityEventsRetentionSeconds, 7776000)
})

test('auth limits are configurable and unsafe origins or lifetimes fail closed', () => {
  const config = readAuthConfig({
    AUTH_RATE_LOGIN_ACCOUNT_LIMIT: '7',
    AUTH_RATE_WINDOW_SECONDS: '600',
    AUTH_PUBLIC_ORIGIN: 'https://localhost:3443',
  })
  assert.equal(config.rateLimits.loginPerAccount, 7)
  assert.equal(config.rateLimits.windowSeconds, 600)
  assert.equal(config.publicOrigin, 'https://localhost:3443')
  for (const origin of ['http://localhost:3443', 'https://localhost/path', 'https://name@example.test']) {
    assert.throws(() => readAuthConfig({ AUTH_PUBLIC_ORIGIN: origin }), { message: /^AUTH_PUBLIC_ORIGIN / })
  }
  assert.throws(() => readAuthConfig({ AUTH_RATE_LOGIN_ACCOUNT_LIMIT: '0' }), { message: /^AUTH_RATE_LOGIN_ACCOUNT_LIMIT / })
  assert.throws(() => readAuthConfig({ AUTH_USER_SESSION_MAX_SECONDS: '600' }), { message: /^Session inactivity / })
})

test('keyrings retain older versions and never include malformed key values in errors', () => {
  const oldKey = Buffer.alloc(32, 7)
  const newKey = Buffer.alloc(32, 8)
  const keys = JSON.stringify({ 1: oldKey.toString('base64'), 2: newKey.toString('base64') })
  const config = readAuthConfig({ AUTH_TOTP_KEYS: keys, AUTH_TOTP_ACTIVE_KEY_VERSION: '2' })
  assert.equal(config.totpKeys?.activeVersion, 2)
  assert.deepEqual(config.totpKeys?.keys.get(1), oldKey)
  assert.deepEqual(config.totpKeys?.keys.get(2), newKey)
  assert.throws(() => readAuthConfig({ AUTH_MAIL_KEYS: keys, AUTH_MAIL_ACTIVE_KEY_VERSION: '3' }), {
    message: 'AUTH_MAIL_ACTIVE_KEY_VERSION is absent from AUTH_MAIL_KEYS',
  })
  assert.throws(() => readAuthConfig({ AUTH_MAIL_KEYS: '{"1":"invalid-fixture"}', AUTH_MAIL_ACTIVE_KEY_VERSION: '1' }), {
    message: 'AUTH_MAIL_KEYS must map positive integer versions to canonical base64-encoded 32-byte keys',
  })
})
