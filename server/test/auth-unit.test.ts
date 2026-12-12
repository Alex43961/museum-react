import assert from 'node:assert/strict'
import { argon2 } from 'node:crypto'
import { test } from 'node:test'
import { readAuthConfig, readAuthMailConfig } from '../src/auth-config.js'
import { createToken, isValidEmail } from '../src/auth/identity.js'
import { createMailContent } from '../src/auth/mail-content.js'
import { createPasswords, isValidPassword, PasswordCapacityError } from '../src/auth/passwords.js'

const password = 'довгий пароль 🦉 на пробу'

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
  assert.equal(read({ AUTH_TRUSTED_PROXY_IP: '192.0.2.1' })?.auth.trustedProxyIp, '192.0.2.1')
  assert.throws(() => read({ AUTH_TRUSTED_PROXY_IP: '192.0.2.0/24' }), /AUTH_TRUSTED_PROXY_IP/u)
})
