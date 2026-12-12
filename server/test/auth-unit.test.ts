import assert from 'node:assert/strict'
import { argon2 } from 'node:crypto'
import { test } from 'node:test'
import { readAuthConfig, readAuthMailConfig } from '../src/auth-config.js'
import { createToken, isValidEmail } from '../src/auth/identity.js'
import { createMailContent } from '../src/auth/mail-content.js'
import { createPasswords, isValidPassword, PasswordCapacityError } from '../src/auth/passwords.js'
import { authorizationDenial, permissions, type Session } from '../src/auth/session-authorization.js'
import { createTotpEnvelope, findTotpStep, totpCode, totpUri } from '../src/auth/totp.js'

const password = 'довгий пароль 🦉 на пробу'

test('TOTP matches RFC 6238 SHA-1 vectors and accepts only a new step in the configured window', () => {
  const seed = Buffer.from('12345678901234567890')
  for (const [seconds, expected] of [
    [59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'],
    [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130'],
  ] as const) assert.equal(totpCode(seed, BigInt(Math.floor(seconds / 30)), 8), expected)
  const at = new Date(90_000)
  for (const step of [2n, 3n, 4n]) assert.equal(findTotpStep(seed, totpCode(seed, step), at), step)
  assert.equal(findTotpStep(seed, totpCode(seed, 1n), at), undefined)
  assert.equal(findTotpStep(seed, totpCode(seed, 5n), at), undefined)
  assert.equal(findTotpStep(seed, totpCode(seed, 4n), at, 4n), undefined)
  assert.equal(findTotpStep(seed, 'abcdef', at), undefined)
  const uri = new URL(totpUri(seed, 'https://museum.example.test', 'user+otp@example.test'))
  assert.equal(uri.searchParams.get('secret'), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
  assert.equal(uri.searchParams.get('period'), '30')
})

test('TOTP envelopes separate accounts and purposes and retain old key versions', () => {
  const secret = Buffer.alloc(20, 12)
  const keys = new Map([[1, Buffer.alloc(32, 13)], [2, Buffer.alloc(32, 14)]])
  const original = createTotpEnvelope({ activeVersion: 1, keys })
  const rotated = createTotpEnvelope({ activeVersion: 2, keys })
  const first = original.encrypt(secret, 'factor:account-a')
  assert.ok(!original.encrypt(secret, 'factor:account-a').ciphertext.equals(first.ciphertext))
  assert.deepEqual(rotated.decrypt(first.ciphertext, first.version, 'factor:account-a'), secret)
  assert.throws(() => rotated.decrypt(first.ciphertext, first.version, 'factor:account-b'))
  assert.throws(() => rotated.decrypt(first.ciphertext, first.version, 'enrollment:account-a:session'))
  const modified = Buffer.from(first.ciphertext)
  modified[modified.length - 1] ^= 1
  assert.throws(() => rotated.decrypt(modified, first.version, 'factor:account-a'))
  assert.equal(rotated.encrypt(secret, 'factor:account-a').version, 2)
})

test('permissions are explicit for each role and limited sessions have no account permissions', () => {
  const now = new Date()
  const allowed = {
    user: ['ownAccount', 'comment'],
    editor: ['ownAccount', 'comment', 'manageContent', 'moderateComments'],
    admin: ['ownAccount', 'comment', 'manageUsers'],
  } as const
  for (const [role, abilities] of Object.entries(allowed)) {
    const session: Session = { id: 'session', state: 'authenticated', created_at: now, last_seen_at: now,
      expires_at: new Date(now.getTime() + 1000), mfa_verified_at: role === 'user' ? null : now, revoked_at: null,
      user: { id: 'account', role: role as Session['user']['role'], displayName: 'Музей' } }
    for (const [name, requirement] of Object.entries(permissions)) {
      assert.equal(authorizationDenial(session, requirement, now) === undefined, (abilities as readonly string[]).includes(name))
      for (const state of ['mfa_pending', 'mfa_recovery'] as const) {
        assert.equal(authorizationDenial({ ...session, state }, requirement, now), 'mfa_required')
      }
    }
  }
})

test('Argon2id hashes contain parameters and unique salts and reject incorrect or invalid inputs', async () => {
  const passwords = createPasswords()
  const [first, second] = await Promise.all([passwords.hash(password), passwords.hash(password)])
  assert.notEqual(first, second)
  const [, algorithm, version, parameters, salt, tag] = first.split('$')
  assert.equal(algorithm, 'argon2id')
  assert.equal(version, 'museum-v1')
  assert.equal(parameters, 'm=65536,t=3,p=1')
  assert.equal(Buffer.from(salt, 'base64url').length, 16)
  assert.notEqual(salt, second.split('$')[4])
  const expected = await new Promise<Buffer>((resolve, reject) => {
    argon2('argon2id', { message: password, nonce: Buffer.from(salt, 'base64url'), tagLength: 32,
      memory: 65_536, passes: 3, parallelism: 1 }, (error, result) => error ? reject(error) : resolve(result))
  })
  assert.equal(tag, expected.toString('base64url'))
  assert.equal(await passwords.verify(password, first), true)
  assert.equal(await passwords.verify(`${password}x`, first), false)
  assert.equal(passwords.needsRehash(first), false)
  assert.equal(passwords.needsRehash(first.replace('m=65536', 'm=32768')), true)
  for (const broken of [first + '\n', first.replace('museum-v1', 'museum-v2'), first.replace('65536', '99999'),
    first.replace('t=3', 't=9'), first.replace('p=1', 'p=9'), first.replace(salt, 'x'.repeat(22)), 'malformed']) {
    assert.equal(await passwords.verify(password, broken), false)
  }
  assert.equal(isValidPassword('😺'.repeat(128)), true)
  assert.equal(isValidPassword('😺'.repeat(129)), false)
  assert.equal(isValidPassword('a'.repeat(15) + '\ud800'), false)
  await assert.rejects(passwords.hash('short'), TypeError)
})

test('Argon2 capacity is bounded across hashes and verifications and recovers after overload', async () => {
  const passwords = createPasswords(1, 1)
  const stored = await passwords.hash(password)
  const running = passwords.verify(password, stored)
  const queued = passwords.hash(password)
  await assert.rejects(passwords.hash(password), PasswordCapacityError)
  assert.equal(await running, true)
  assert.equal(await passwords.verify(password, await queued), true)
})

test('unknown login accounts consume the same Argon2 capacity as existing accounts', async () => {
  const passwords = createPasswords(1, 0)
  const stored = await passwords.hash(password)
  const dummy = passwords.verifyLogin(password, null)
  await assert.rejects(passwords.verifyLogin(password, stored), PasswordCapacityError)
  assert.equal(await dummy, false)
  assert.equal(await passwords.verifyLogin(password, stored), true)
})

test('mail envelopes are randomized, bound to the token record, and readable after rotating the active key', () => {
  const keys = new Map([[1, Buffer.alloc(32, 1)], [2, Buffer.alloc(32, 2)]])
  const first = createMailContent({ activeVersion: 1, keys }, 'https://museum.example.test', '/api/v1')
  const token = createToken().text
  const old = first.encrypt(token, 'fixture')
  assert.notDeepEqual(old.ciphertext, first.encrypt(token, 'fixture').ciphertext)
  assert.equal(old.ciphertext.includes(token), false)
  const next = createMailContent({ activeVersion: 2, keys }, 'https://museum.example.test', '/api/v1')
  assert.equal(next.encrypt(token, 'fixture').keyVersion, 2)
  const message = next.message('one@example.test', 'verify_email', 'fixture', old.ciphertext, old.keyVersion)
  assert.ok(message.text.includes(`https://museum.example.test/api/v1/auth/email/confirm#token=${token}`))
  assert.throws(() => next.message(message.to, 'verify_email', 'different', old.ciphertext, old.keyVersion))
  const damaged = Buffer.from(old.ciphertext)
  damaged[damaged.length - 1] ^= 1
  assert.throws(() => next.message(message.to, 'verify_email', 'fixture', damaged, old.keyVersion))
})

test('email syntax and mail settings fail closed and allow an unauthenticated loopback mail catcher', () => {
  assert.equal(isValidEmail('Valid+Museum@EXAMPLE.test'), true)
  for (const invalid of ['a@domain', 'x..y@example.test', 'x@-example.test', 'x@example.test\t', 'x@a\u00a0.test']) {
    assert.equal(isValidEmail(invalid), false)
  }
  assert.equal(readAuthMailConfig({}, readAuthConfig({})), undefined)
  const env = {
    AUTH_PUBLIC_ORIGIN: 'https://museum.example.test',
    AUTH_MAIL_KEYS: JSON.stringify({ 1: Buffer.alloc(32, 7).toString('base64') }),
    AUTH_MAIL_ACTIVE_KEY_VERSION: '1',
    AUTH_TOTP_KEYS: JSON.stringify({ 1: Buffer.alloc(32, 9).toString('base64') }),
    AUTH_TOTP_ACTIVE_KEY_VERSION: '1',
    AUTH_RATE_LIMIT_SECRET: Buffer.alloc(32, 8).toString('base64'),
    AUTH_SMTP_HOST: '127.0.0.1',
    AUTH_SMTP_SECURITY: 'local',
    AUTH_SMTP_FROM: 'museum@example.test',
  }
  const read = (overrides = {}) => readAuthMailConfig({ ...env, ...overrides }, readAuthConfig({ ...env, ...overrides }))
  assert.equal(read()?.smtp.port, 1025)
  assert.equal(read({ AUTH_SMTP_SECURITY: 'starttls' })?.smtp.port, 587)
  assert.throws(() => read({ AUTH_SMTP_HOST: 'external.example.test' }), /loopback/u)
  assert.throws(() => read({ AUTH_SMTP_USER: 'fixture', AUTH_SMTP_PASSWORD: 'fixture' }), /no credentials/u)
  assert.throws(() => read({ AUTH_SMTP_PORT: '65536' }), /65535/u)
  assert.throws(() => read({ AUTH_PUBLIC_ORIGIN: undefined }), /AUTH_PUBLIC_ORIGIN/u)
  assert.deepEqual(read()?.auth.rateLimitSecret, Buffer.alloc(32, 8))
  for (const secret of [undefined, 'invalid-secret-fixture', Buffer.alloc(31, 8).toString('base64'),
    env.AUTH_RATE_LIMIT_SECRET.trimEnd() + '\n']) {
    assert.throws(() => read({ AUTH_RATE_LIMIT_SECRET: secret }), {
      message: 'AUTH_RATE_LIMIT_SECRET must be a canonical base64-encoded 32-byte secret',
    })
  }
  assert.throws(() => read({ AUTH_RATE_LIMIT_SECRET: Buffer.alloc(32, 7).toString('base64') }), /differ from encryption keys/u)
  assert.throws(() => read({ AUTH_RATE_LIMIT_SECRET: Buffer.alloc(32, 9).toString('base64') }), /differ from encryption keys/u)
  assert.equal(read({ AUTH_TRUSTED_PROXY_IP: '192.0.2.1' })?.auth.trustedProxyIp, '192.0.2.1')
  assert.throws(() => read({ AUTH_TRUSTED_PROXY_IP: '192.0.2.0/24' }), /AUTH_TRUSTED_PROXY_IP/u)
})

test('enabled auth requires a complete valid TOTP keyring without leaking invalid values', () => {
  const env = {
    AUTH_PUBLIC_ORIGIN: 'https://museum.example.test',
    AUTH_MAIL_KEYS: JSON.stringify({ 1: Buffer.alloc(32, 10).toString('base64') }),
    AUTH_MAIL_ACTIVE_KEY_VERSION: '1',
    AUTH_RATE_LIMIT_SECRET: Buffer.alloc(32, 11).toString('base64'),
    AUTH_SMTP_HOST: '127.0.0.1',
    AUTH_SMTP_SECURITY: 'local',
    AUTH_SMTP_FROM: 'museum@example.test',
  }
  const read = (settings: typeof env & Record<string, string | undefined>) => readAuthMailConfig(settings, readAuthConfig(settings))
  const key = Buffer.alloc(32, 12)
  const keyring = JSON.stringify({ 2: key.toString('base64') })
  const malformed = 'invalid-totp-fixture'
  assert.throws(() => read(env), { message: 'Auth requires AUTH_TOTP_KEYS and AUTH_TOTP_ACTIVE_KEY_VERSION' })
  assert.throws(() => read({ ...env, AUTH_TOTP_KEYS: keyring }), /must be configured together/u)
  assert.throws(() => read({ ...env, AUTH_TOTP_ACTIVE_KEY_VERSION: '2' }), /must be configured together/u)
  assert.throws(() => read({ ...env, AUTH_TOTP_KEYS: keyring, AUTH_TOTP_ACTIVE_KEY_VERSION: '0' }), /positive integer/u)
  assert.throws(() => read({ ...env, AUTH_TOTP_KEYS: keyring, AUTH_TOTP_ACTIVE_KEY_VERSION: '1' }), /absent/u)
  assert.throws(() => read({ ...env, AUTH_TOTP_KEYS: JSON.stringify({ 2: malformed }), AUTH_TOTP_ACTIVE_KEY_VERSION: '2' }),
    { message: 'AUTH_TOTP_KEYS must map positive integer versions to canonical base64-encoded 32-byte keys' })
  const { auth } = read({ ...env, AUTH_TOTP_KEYS: keyring, AUTH_TOTP_ACTIVE_KEY_VERSION: '2' })!
  assert.equal(auth.totpKeys.activeVersion, 2)
  assert.deepEqual(auth.totpKeys.keys.get(2), key)

  const partial = { AUTH_TOTP_KEYS: keyring, AUTH_TOTP_ACTIVE_KEY_VERSION: '2' }
  assert.throws(() => readAuthMailConfig(partial, readAuthConfig(partial)), /Auth requires AUTH_PUBLIC_ORIGIN/u)
})
