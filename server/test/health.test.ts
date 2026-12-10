import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { test } from 'node:test'
import { buildApp } from '../src/app.js'
import { describeDatabaseError } from '../src/db/diagnostics.js'

test('database diagnostics unwrap known errors without exposing raw messages or codes', () => {
  const driverError = Object.assign(new Error('secret-password'), { code: '28P01' })
  const wrapped = new Error('postgresql://user:secret-password@localhost/db', { cause: driverError })
  assert.equal(describeDatabaseError(wrapped), 'authentication failed (28P01)')
  assert.equal(describeDatabaseError(Object.assign(new Error('secret-password'), { code: 'secret-code' })),
    'unclassified error')
})

test('liveness never opens a DB connection and readiness reports an unavailable DB', async (t) => {
  let connections = 0
  const unavailableDatabase = createServer((socket) => {
    connections += 1
    socket.destroy()
  })
  t.after(() => new Promise<void>((resolve, reject) => {
    unavailableDatabase.close((error) => error ? reject(error) : resolve())
  }))
  unavailableDatabase.listen(0, '127.0.0.1')
  await once(unavailableDatabase, 'listening')
  const address = unavailableDatabase.address()
  assert.ok(address && typeof address !== 'string')

  const app = buildApp(`postgresql://example:placeholder@127.0.0.1:${address.port}/example`)
  t.after(() => app.close())

  const live = await app.inject('/health/live')
  assert.equal(live.statusCode, 200)
  assert.equal(live.headers['cache-control'], 'no-store')
  assert.deepEqual(live.json(), { status: 'ok' })
  assert.equal(connections, 0)

  const ready = await app.inject('/health/ready')
  assert.equal(ready.statusCode, 503)
  assert.equal(ready.headers['cache-control'], 'no-store')
  assert.deepEqual(ready.json(), { status: 'unavailable' })
  assert.equal(connections, 1)

  assert.equal((await app.inject('/health/live')).statusCode, 200)
  assert.equal(connections, 1)
})
