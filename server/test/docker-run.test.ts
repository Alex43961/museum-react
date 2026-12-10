import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { recoverDockerRun, withDockerRun } from './docker-run.js'
import type { DockerRun } from './docker-run.js'

const exec = promisify(execFile)
const helper = new URL('./docker-run.js', import.meta.url).href
const cleanupCli = fileURLToPath(new URL('./docker-cleanup.js', import.meta.url))
const registry = new URL('../../.docker-test-runs/', import.meta.url)
type Fixture = Pick<DockerRun, 'id' | 'context' | 'names'> & { container: string }

function runFile(id: string) {
  return new URL(`${id}.json`, registry)
}

async function assertResources(fixture: Fixture, present: boolean) {
  const { context, names, container } = fixture
  const containers = await exec('docker', [
    '--context', context, 'container', 'ls', '--all', '--no-trunc',
    '--filter', `name=^/${names.container}$`, '--format', '{{.ID}}',
  ], { timeout: 8_000 })
  assert.equal(containers.stdout.trim(), present ? container : '')
  const volumes = await exec('docker', [
    '--context', context, 'volume', 'ls', '--filter', `name=${names.volume}`, '--format', '{{.Name}}',
  ], { timeout: 8_000 })
  assert.equal(volumes.stdout.trim().split(/\r?\n/).includes(names.volume), present)
}

function childRun() {
  const script = `
    import { randomBytes } from 'node:crypto'
    import { setTimeout as delay } from 'node:timers/promises'
    import { withDockerRun } from ${JSON.stringify(helper)}
    process.on('message', (signal) => process.emit(signal))
    try {
      await withDockerRun(new AbortController().signal, console.log, async (run, signal) => {
        process.send({ id: run.id })
        const container = await run.createPostgres(randomBytes(32).toString('hex'))
        process.send({ id: run.id, context: run.context, names: run.names, container })
        await delay(90_000, undefined, { signal })
      })
    } catch {
      process.exitCode = 1
    } finally {
      process.disconnect()
    }
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  child.stdout?.resume()
  child.stderr?.resume()
  const closed = once(child, 'close')
  let runId: string | undefined
  const ready = new Promise<Fixture>((resolve, reject) => {
    child.on('message', (message: Fixture | { id: string }) => {
      runId = message.id
      if ('container' in message) resolve(message)
    })
    void closed.then(() => reject(new Error('Docker fixture exited before it was ready.')), reject)
  })
  async function teardown() {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
    if (!runId) return
    try {
      await readFile(runFile(runId))
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
      throw error
    }
    await recoverDockerRun(runId)
  }
  return { child, ready, closed, teardown }
}

test('Docker cleanup runs when a test fails after provisioning', { timeout: 45_000 }, async (t) => {
  let fixture: Fixture | undefined
  await assert.rejects(withDockerRun(t.signal, (message) => t.diagnostic(message), async (run) => {
    fixture = { id: run.id, context: run.context, names: run.names, container: await run.createPostgres(randomBytes(32).toString('hex')) }
    throw new Error('Controlled test failure.')
  }), { message: 'Controlled test failure.' })
  assert.ok(fixture)
  await assertResources(fixture, false)
  await assert.rejects(readFile(runFile(fixture.id)), { code: 'ENOENT' })
})

test('parallel Docker runs stay isolated when one is killed and recovered', { timeout: 90_000 }, async (t) => {
  const active = childRun()
  const interrupted = childRun()
  t.after(active.teardown)
  t.after(interrupted.teardown)
  const [first, second] = await Promise.all([active.ready, interrupted.ready])
  assert.notEqual(first.id, second.id)
  assert.notEqual(first.container, second.container)
  assert.notEqual(first.names.volume, second.names.volume)
  await assert.rejects(recoverDockerRun(first.id), { message: /test process is still active/ })

  assert.ok(interrupted.child.kill('SIGKILL'))
  const [, signal] = await interrupted.closed
  assert.equal(signal, 'SIGKILL')
  await assertResources(second, true)

  const original = await readFile(runFile(second.id), 'utf8')
  const record = JSON.parse(original)
  assert.deepEqual(Object.keys(record).sort(), ['container', 'context', 'endpoint', 'engineId', 'id', 'pid', 'volume'])
  assert.equal(record.container, second.container)
  assert.equal(record.volume, second.names.volume)
  assert.equal(record.context, second.context)
  try {
    // A corrupt record pointing at another live run must not remove either run's resources.
    await writeFile(runFile(second.id), JSON.stringify({ ...record, container: first.container }))
    await assert.rejects(recoverDockerRun(second.id), { message: /ownership does not match/ })
    await Promise.all([assertResources(first, true), assertResources(second, true)])
  } finally {
    // Simulate an interruption before the container ID was persisted.
    await writeFile(runFile(second.id), JSON.stringify({ ...record, container: null }))
  }
  const result = await exec(process.execPath, [cleanupCli, second.id], { timeout: 25_000 })
  assert.equal(result.stdout.trim(), 'Migration test Docker resources cleaned.')
  await assertResources(second, false)
  await assert.rejects(readFile(runFile(second.id)), { code: 'ENOENT' })
  await assertResources(first, true)

  // Windows process.kill(SIGINT/SIGTERM) is forceful, so emit inside the owning process.
  if (process.platform === 'win32') active.child.send('SIGINT')
  else assert.ok(active.child.kill('SIGINT'))
  assert.deepEqual(await active.closed, [1, null])
  await assertResources(first, false)
  await assert.rejects(readFile(runFile(first.id)), { code: 'ENOENT' })
})

test('Docker cleanup also handles SIGTERM', { timeout: 45_000 }, async (t) => {
  const run = childRun()
  t.after(run.teardown)
  const fixture = await run.ready
  if (process.platform === 'win32') run.child.send('SIGTERM')
  else assert.ok(run.child.kill('SIGTERM'))
  assert.deepEqual(await run.closed, [1, null])
  await assertResources(fixture, false)
  await assert.rejects(readFile(runFile(fixture.id)), { code: 'ENOENT' })
})
