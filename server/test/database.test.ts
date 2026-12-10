import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { buildApp } from '../src/app.js'
import { withDockerRun } from './docker-run.js'
import { createIsolatedPostgres } from './postgres.js'

const migrationCli = fileURLToPath(new URL('../src/db/migrate.js', import.meta.url))
const migrationAssets = new URL('../migrations/', import.meta.url)

async function runMigration(databaseUrl: string, signal: AbortSignal) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^PG|^DATABASE_URL$|^NODE_OPTIONS$/i.test(key)))
  const child = spawn(process.execPath, [migrationCli], {
    cwd: fileURLToPath(new URL('.', import.meta.url)),
    env: { ...env, DATABASE_URL: databaseUrl },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 25_000,
    signal,
  })
  let stdout = ''
  let stderr = ''
  let launchFailed = false
  child.once('error', () => { launchFailed = true })
  child.stdout.setEncoding('utf8').on('data', (text) => { stdout += text })
  child.stderr.setEncoding('utf8').on('data', (text) => { stderr += text })
  const code = await new Promise<number | null>((resolve) => child.once('close', resolve))
  signal.throwIfAborted()
  if (launchFailed) throw new Error('Could not launch the migration CLI.')
  return { code, stdout: stdout.trim(), stderr: stderr.trim() }
}

async function expectedMigrationHistory() {
  const journal = JSON.parse(await readFile(new URL('meta/_journal.json', migrationAssets), 'utf8'))
  return Promise.all(journal.entries.map(async (entry: { tag: string; when: number }) => ({
    hash: createHash('sha256').update(await readFile(new URL(`${entry.tag}.sql`, migrationAssets))).digest('hex'),
    created_at: String(entry.when),
  })))
}

async function verifyMigrations(
  { client, databaseUrl, confirmTarget }: Awaited<ReturnType<typeof createIsolatedPostgres>>,
  app: ReturnType<typeof buildApp>,
  signal: AbortSignal,
) {
  assert.equal((await app.inject('/health/live')).statusCode, 200)

  const schemas = "select nspname from pg_namespace where nspname in ('museum', 'drizzle') order by nspname"
  assert.deepEqual((await client.query(schemas)).rows, [], 'both schemas must be absent before migrating')
  assert.equal((await app.inject('/health/ready')).statusCode, 200, 'readiness currently checks connectivity')

  const expected = await expectedMigrationHistory()
  assert.ok(expected.length > 0)
  await confirmTarget()
  // Hold the same advisory lock until both CLI processes are queued, while all migrations are still pending.
  await client.query('select pg_advisory_lock(613187, 1)')
  const runs = Promise.allSettled([runMigration(databaseUrl, signal), runMigration(databaseUrl, signal)])
  try {
    const deadline = Date.now() + 10_000
    let waiting = 0
    while (waiting < 2 && Date.now() < deadline) {
      const result = await client.query(`
        select count(distinct pid)::int as waiting from pg_locks
        where locktype = 'advisory' and not granted
          and database = (select oid from pg_database where datname = current_database())
          and classid = 613187 and objid = 1 and objsubid = 2
      `)
      waiting = result.rows[0].waiting
      if (waiting < 2) await delay(50, undefined, { signal })
    }
    assert.equal(waiting, 2, 'both processes must be waiting for the migration lock')
    assert.deepEqual((await client.query(schemas)).rows, [], 'migrations must still be pending')
  } finally {
    try {
      await client.query('select pg_advisory_unlock(613187, 1)')
    } finally {
      await runs
    }
  }
  for (const result of await runs) {
    assert.ok(result.status === 'fulfilled' && result.value.code === 0 &&
      result.value.stdout === 'Database migrations are up to date.' && result.value.stderr === '',
    'parallel migration CLI must exit successfully')
  }

  assert.deepEqual((await client.query(schemas)).rows, [{ nspname: 'drizzle' }, { nspname: 'museum' }])
  const history = 'select hash, created_at from drizzle.__drizzle_migrations order by id'
  assert.deepEqual((await client.query(history)).rows, expected)
  await confirmTarget()
  assert.equal((await runMigration(databaseUrl, signal)).code, 0)
  assert.deepEqual((await client.query(history)).rows, expected, 're-running must not add history rows')

  await confirmTarget()
  const wrongPassword = new URL(databaseUrl)
  wrongPassword.password = 'deliberately-invalid-password'
  const failure = await runMigration(wrongPassword.href, signal)
  assert.equal(failure.code, 1)
  assert.ok(failure.stderr === 'Could not connect to PostgreSQL: authentication failed (28P01).',
    'authentication error must include only the safe phase and reason')
  assert.ok(failure.stdout === '', 'failed migration must not emit unexpected output')

  await confirmTarget()
  await client.query('select pg_advisory_lock(613187, 1)')
  try {
    const blocked = await runMigration(databaseUrl, signal)
    assert.equal(blocked.code, 1)
    assert.ok(blocked.stderr === 'Could not acquire the migration lock: lock unavailable or lock wait timed out (55P03).',
      'lock timeout must identify the migration phase without logging a raw error')
    assert.ok(blocked.stdout === '', 'blocked migration must not emit unexpected output')
  } finally {
    await client.query('select pg_advisory_unlock(613187, 1)')
  }

  await confirmTarget()
  const readiness = await app.inject('/health/ready')
  assert.equal(readiness.statusCode, 200)
  assert.equal(readiness.headers['cache-control'], 'no-store')
  assert.deepEqual(readiness.json(), { status: 'ready' })
}

test('clean PostgreSQL applies pending migrations exactly once under parallel CLI starts', { timeout: 150_000 }, async (t) => {
  const report = (message: string) => t.diagnostic(message)
  await withDockerRun(t.signal, report, async (run, signal) => {
    const postgres = await createIsolatedPostgres(run, signal, report)
    try {
      const app = buildApp(postgres.databaseUrl)
      try {
        await verifyMigrations(postgres, app, signal)
      } finally {
        await app.close()
      }
    } finally {
      await postgres.client.end()
    }
  })
})
