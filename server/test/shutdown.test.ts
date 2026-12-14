import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { test } from 'node:test'

const main = new URL('../src/main.js', import.meta.url).href
const shutdown = new URL('../src/shutdown.js', import.meta.url).href
const ipcSignals = `
  process.on('message', (signals) => {
    for (const signal of signals) process.emit(signal)
    process.disconnect()
  })
`
const infrastructureEnv = () => Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !name.toUpperCase().startsWith('AUTH_') && name.toUpperCase() !== 'NODE_OPTIONS'))

test('the server process exits before listening when enabled auth has no TOTP keyring', () => {
  const { status, stdout, stderr, error } = spawnSync(process.execPath,
    ['--input-type=module', '-e', `await import(${JSON.stringify(main)})`], {
      env: {
        ...infrastructureEnv(),
        SERVER_HOST: '127.0.0.1',
        SERVER_PORT: '3001',
        DATABASE_URL: 'postgresql://example:placeholder@127.0.0.1:1/example',
        AUTH_PUBLIC_ORIGIN: 'https://museum.example.test',
        AUTH_MAIL_KEYS: JSON.stringify({ 1: Buffer.alloc(32, 13).toString('base64') }),
        AUTH_MAIL_ACTIVE_KEY_VERSION: '1',
        AUTH_RATE_LIMIT_SECRET: Buffer.alloc(32, 14).toString('base64'),
        AUTH_SMTP_HOST: '127.0.0.1',
        AUTH_SMTP_SECURITY: 'local',
        AUTH_SMTP_FROM: 'museum@example.test',
      },
      timeout: 5_000,
      encoding: 'utf8',
    })
  assert.ifError(error)
  assert.equal(status, 1)
  assert.equal(stdout, '')
  assert.equal(stderr.trim(), 'Auth requires AUTH_TOTP_KEYS and AUTH_TOTP_ACTIVE_KEY_VERSION')
})

test('startup reports the obsolete retention setting without logging its value', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(main)})`], {
    env: { ...infrastructureEnv(), DATABASE_URL: 'invalid-fixture-url',
      AUTH_SECURITY_EVENTS_RETENTION_SECONDS: 'fixture-value-must-not-appear' },
    timeout: 5_000,
    encoding: 'utf8',
  })
  assert.ifError(result.error)
  assert.equal(result.status, 1)
  const warnings = result.stderr.split(/\r?\n/u).filter((line) => line.includes('AUTH_SECURITY_EVENTS_RETENTION_SECONDS'))
  assert.deepEqual(warnings, ['AUTH_SECURITY_EVENTS_RETENTION_SECONDS is ignored; security events are retained for 90 days.'])
  assert.ok(!`${result.stdout}${result.stderr}`.includes('fixture-value-must-not-appear'))
})

async function listenOnLoopback(server: ReturnType<typeof createServer>) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return address.port
}

test('the HTTP process drains an active request after repeated shutdown signals', { timeout: 15_000 }, async (t) => {
  let disconnectDatabase: (() => void) | undefined
  const fakeDatabase = createServer((socket) => {
    disconnectDatabase = () => socket.destroy()
  })
  const connected = once(fakeDatabase, 'connection')
  const dbPort = await listenOnLoopback(fakeDatabase)
  t.after(() => {
    disconnectDatabase?.()
    fakeDatabase.close()
  })

  const portReservation = createServer()
  const httpPort = await listenOnLoopback(portReservation)
  await new Promise<void>((resolve) => portReservation.close(() => resolve()))

  // On Windows, sending signals from another process forcibly terminates Node.
  // IPC delivers the same signal events inside the real server process on every platform.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `${ipcSignals}\nawait import(${JSON.stringify(main)})`], {
    env: {
      ...infrastructureEnv(),
      SERVER_HOST: '127.0.0.1',
      SERVER_PORT: String(httpPort),
      DATABASE_URL: `postgresql://example:placeholder@127.0.0.1:${dbPort}/example?sslmode=disable`,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  const closed = once(child, 'close')
  t.after(() => { if (child.exitCode === null) child.kill() })
  const stdout = child.stdout
  assert.ok(stdout && child.stderr)
  let logs = ''
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
  const listening = new Promise<string>((resolve, reject) => {
    stdout.setEncoding('utf8').on('data', (chunk) => {
      logs += chunk
      if (logs.includes(`Server listening at http://127.0.0.1:${httpPort}`)) {
        resolve(`http://127.0.0.1:${httpPort}`)
      }
    })
    void closed.then(() => reject(new Error('HTTP process closed before listening')), reject)
  })

  const origin = await listening
  assert.equal((await fetch(`${origin}/health/live`)).status, 200)
  const response = fetch(`${origin}/health/ready`)
  const request = Promise.all([connected, response])
  await Promise.race([connected, request])
  child.send(['SIGTERM', 'SIGTERM', 'SIGINT'])
  // Wait until the child has handled the signals before allowing the active request to complete.
  await once(child, 'disconnect')
  disconnectDatabase?.()
  const [, ready] = await request
  assert.equal(ready.status, 503)
  assert.equal(ready.headers.get('connection'), 'close')
  assert.deepEqual(await ready.json(), { status: 'unavailable' })
  assert.deepEqual(await closed, [0, null], stderr.trim())
  assert.ok(logs.includes('database connection closed unexpectedly') || logs.includes('ECONNRESET'))
  assert.ok(!logs.includes('placeholder'))
})

test('a stalled shutdown forces a bounded exit and closes only once', { timeout: 5_000 }, async (t) => {
  const script = `
    import { registerShutdown } from ${JSON.stringify(shutdown)}
    ${ipcSignals}
    registerShutdown(() => {
      console.log('closing')
      return new Promise(() => {})
    }, 150)
    process.send('ready')
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  t.after(() => { if (child.exitCode === null) child.kill() })
  assert.ok(child.stdout && child.stderr)
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
  const closed = once(child, 'close')
  const [status] = await Promise.race([once(child, 'message'), closed])
  assert.equal(status, 'ready')
  child.send(['SIGTERM', 'SIGTERM', 'SIGINT'])
  assert.deepEqual(await closed, [1, null])
  assert.equal(stdout.trim(), 'closing')
  assert.equal(stderr.trim(), 'Server shutdown timed out.')
})
