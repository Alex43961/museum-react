import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildApp } from '../src/app.js'
import { applyMigrations, MigrationError } from '../src/db/migrations.js'
import { verifyAuthSchema } from './auth-schema.js'
import { withDockerRun } from './docker-run.js'
import { createIsolatedPostgres } from './postgres.js'

const migrationCli = fileURLToPath(new URL('../src/db/migrate.js', import.meta.url))
const migrationAssets = new URL('../migrations/', import.meta.url)
const history = 'select hash, created_at from drizzle.__drizzle_migrations order by id'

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
        await t.test('auth schema enforces role and one-time credential invariants', async () => {
          await verifyAuthSchema(postgres)
        })
      } finally {
        await app.close()
      }
    } finally {
      await postgres.client.end()
    }
  })
})

test('upgrading from 0000 preserves data and a failed batch rolls back schema and history', { timeout: 90_000 }, async (t) => {
  const report = (message: string) => t.diagnostic(message)
  await withDockerRun(t.signal, report, async (run, signal) => {
    const { client, databaseUrl, confirmTarget } = await createIsolatedPostgres(run, signal, report)
    try {
      const directory = await mkdtemp(join(tmpdir(), 'museum-migration-test-'))
      try {
        const assets = new URL('./', pathToFileURL(join(directory, '_')))
        const journalPath = new URL('meta/_journal.json', assets)
        const journal = JSON.parse(await readFile(new URL('meta/_journal.json', migrationAssets), 'utf8'))
        assert.equal(journal.entries[1]?.tag, '0001_auth_schema')
        await mkdir(new URL('meta/', assets))
        for (const { tag } of journal.entries) {
          await copyFile(new URL(`${tag}.sql`, migrationAssets), new URL(`${tag}.sql`, assets))
        }
        const expected = await expectedMigrationHistory()
        await writeFile(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, 1) }))
        await confirmTarget()
        await applyMigrations(databaseUrl, assets)
        assert.deepEqual((await client.query(history)).rows, expected.slice(0, 1))

        await client.query('create table museum.migration_fixture (id integer primary key, note text not null)')
        await client.query("insert into museum.migration_fixture values (1, 'preserve this row')")
        const readFixture = 'select id, note from museum.migration_fixture'
        const existingRows = (await client.query(readFixture)).rows

        const last = journal.entries.at(-1)
        const broken = { ...last, idx: last.idx + 1, when: last.when + 1, tag: 'test_failure' }
        await writeFile(new URL(`${broken.tag}.sql`, assets), `
          create table museum.rollback_fixture (id integer);
          --> statement-breakpoint
          insert into museum.missing_fixture values (1);
        `)
        await writeFile(journalPath, JSON.stringify({ ...journal, entries: [...journal.entries, broken] }))
        await assert.rejects(applyMigrations(databaseUrl, assets), (error) =>
          error instanceof MigrationError &&
          error.message === 'Could not read and apply migration files: relation does not exist (42P01).')
        const schemaObjects = `select to_regclass('museum.users') as users,
          to_regclass('museum.rollback_fixture') as rollback_fixture,
          to_regprocedure('museum.keep_session_revocation()') as revocation_function`
        assert.deepEqual((await client.query(schemaObjects)).rows, [
          { users: null, rollback_fixture: null, revocation_function: null },
        ])
        assert.deepEqual((await client.query(history)).rows, expected.slice(0, 1))
        assert.deepEqual((await client.query(readFixture)).rows, existingRows)

        await writeFile(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, 2) }))
        await applyMigrations(databaseUrl, assets)
        assert.deepEqual((await client.query(history)).rows, expected.slice(0, 2))
        await client.query(`insert into museum.users (email) values ('migration-fixture@example.test')`)

        await writeFile(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, 3) }))
        await applyMigrations(databaseUrl, assets)
        assert.deepEqual((await client.query(history)).rows, expected.slice(0, 3))
        await client.query(`insert into museum.users (email, display_name, password_hash, email_verified_at)
          values ('category-upgrade@example.test', 'Upgrade fixture', 'fixture', now())`)
        await client.query(`insert into museum.sessions (user_id, digest, state, created_at, last_seen_at, expires_at)
          select id, decode(repeat('ab', 32), 'hex'), 'authenticated', now(), now(), now() + interval '1 hour'
          from museum.users where email = 'category-upgrade@example.test'`)
        const fixture = `select u.id as user_id, u.email, u.role, s.id as session_id, s.digest, s.state, s.expires_at
          from museum.users u join museum.sessions s on s.user_id = u.id where u.email = 'category-upgrade@example.test'`
        const authorizationBefore = (await client.query(fixture)).rows
        await writeFile(journalPath, JSON.stringify(journal))
        await confirmTarget()
        await applyMigrations(databaseUrl, assets)
        assert.deepEqual((await client.query(history)).rows, expected)
        assert.deepEqual((await client.query(readFixture)).rows, existingRows)
        assert.deepEqual((await client.query("select email from museum.users where email = 'migration-fixture@example.test'")).rows,
          [{ email: 'migration-fixture@example.test' }])
        assert.equal(authorizationBefore.length, 1)
        assert.deepEqual((await client.query(fixture)).rows, authorizationBefore)
        assert.equal((await client.query('select id from museum.categories')).rowCount, 4)
        assert.deepEqual((await client.query(`select to_regclass('museum.mail_outbox_completed_idx') is not null as mail,
          to_regclass('museum.sessions_user_idx') is not null as sessions`)).rows, [{ mail: true, sessions: true }])
        assert.deepEqual((await client.query('select id from museum.admin_bootstrap')).rows, [{ id: 1 }])
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    } finally {
      await client.end()
    }
  })
})
