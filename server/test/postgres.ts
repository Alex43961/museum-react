import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import pg from 'pg'
import type { DockerRun } from './docker-run.js'

const exec = promisify(execFile)
const identitySql = 'select current_database(), current_user, system_identifier::text from pg_control_system()'

export async function createIsolatedPostgres(run: DockerRun, signal: AbortSignal, report: (message: string) => void) {
  const { container: name, role } = run.names
  const password = randomBytes(32).toString('hex')

  async function docker(args: string[], env = process.env) {
    try {
      return (await exec('docker', ['--context', run.context, ...args], { env, timeout: 5_000 })).stdout.trim()
    } catch {
      throw new Error(`Docker ${args[0]} failed for ${name}. Check the local engine and pinned PostgreSQL image.`)
    }
  }

  const id = await run.createPostgres(password)
  await docker(['start', id])

  async function inspectPort() {
    signal.throwIfAborted()
    const identity = await docker(['inspect', '--format', '{{.Id}} {{.Name}}', id])
    assert.equal(identity, `${id} /${name}`)
    const ports = JSON.parse(await docker(['inspect', '--format', '{{json .NetworkSettings.Ports}}', id]))
    const bindings = ports?.['5432/tcp']
    assert.equal(bindings?.length, 1)
    const [binding] = bindings
    assert.equal(binding.HostIp, '127.0.0.1')
    const port = Number(binding.HostPort)
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535 && port !== 55432 && port !== 55433)
    return port
  }

  const port = await inspectPort()
  const deadline = Date.now() + 45_000
  let inContainer: string | undefined
  while (inContainer === undefined && Date.now() < deadline) {
    signal.throwIfAborted()
    try {
      inContainer = await docker([
        'exec', '--env', 'PGPASSWORD', '--env', 'PGCONNECT_TIMEOUT=2', id,
        'psql', '-XAt', '-w', '-h', '127.0.0.1', '-U', role, '-d', role, '-c', identitySql,
      ], { ...process.env, PGPASSWORD: password })
    } catch {
      await delay(250, undefined, { signal })
    }
  }
  assert.ok(inContainer, `PostgreSQL did not become ready in ${name}`)
  const [database, user, cluster] = inContainer.split('|')
  assert.equal(database, role)
  assert.equal(user, role)
  assert.match(cluster, /^\d+$/)

  const databaseUrl = `postgresql://${role}:${password}@127.0.0.1:${port}/${role}?sslmode=disable`
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 2_000, query_timeout: 3_000 })

  async function confirmTarget() {
    assert.equal(await inspectPort(), port)
    const identity = await client.query({ text: identitySql, rowMode: 'array' })
    assert.deepEqual(identity.rows, [[role, role, cluster]])
  }

  try {
    await client.connect()
    await confirmTarget()
  } catch {
    await client.end().catch(() => {})
    throw new Error(`Could not independently confirm the PostgreSQL target in ${name}.`)
  }
  report(`Confirmed ${name}: database and user ${role}, loopback port ${port}.`)
  return { client, confirmTarget, databaseUrl }
}
