import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const registry = new URL('../../.docker-test-runs/', import.meta.url)
const runIdPattern = /^[a-f0-9]{32}$/
const containerIdPattern = /^[a-f0-9]{64}$/
const projectLabel = 'org.museum-react.test-purpose'
const runLabel = 'org.museum-react.test-run'
const purpose = 'postgres-migrations'
const dataPath = '/var/lib/postgresql/data'
// Same pinned image as compose.yaml, without an implicit pull.
const image = 'postgres:17.12-bookworm@sha256:1eff563f6c868b9b433566e9f3cf6e5c79fbd3b95bf70ec7277d376cdbfc50d7'

type Engine = { context: string; endpoint: string; engineId: string }
// An omitted ID means no create was attempted; null means the result has not been recorded.
type RunRecord = Engine & { id: string; pid: number; volume?: string | null; container?: string | null }
type Labels = Record<string, string> | null
type Container = {
  Id: string
  Name: string
  Config: { Image: string; Labels: Labels }
  Mounts: { Type: string; Name: string; Destination: string }[]
  State: { Running: boolean }
}
type Volume = { Name: string; Driver: string; Scope: string; Labels: Labels }

class DockerCommandError extends Error {
  constructor(command: string, readonly rejectedByDaemon: boolean) {
    super(`Docker ${command} failed.`)
  }
}

function registryEntry(id: string) {
  if (!runIdPattern.test(id)) throw new Error('Invalid migration test run ID.')
  return new URL(`${id}.json`, registry)
}

function names(id: string) {
  const container = `museum-react-migrations-${id}`
  return { container, volume: `${container}-data`, role: `museum_react_migrations_${id}` }
}

async function docker(args: string[], context?: string, env = process.env, timeout = 8_000) {
  try {
    const options = context ? ['--context', context] : []
    return (await exec('docker', [...options, ...args], { env, timeout })).stdout.trim()
  } catch (error) {
    // Docker errors can contain arguments or environment from a failed child process.
    const rejected = error instanceof Error && 'stderr' in error && typeof error.stderr === 'string' &&
      error.stderr.trimStart().startsWith('Error response from daemon:')
    throw new DockerCommandError(args.slice(0, 2).join(' '), rejected)
  }
}

function parseDockerInspection<T>(text: string): T {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('Could not read Docker resource metadata.')
  }
}

async function identifyEngine(context: string): Promise<Engine> {
  if (!/^[a-z0-9][a-z0-9_.-]*$/i.test(context)) throw new Error('Invalid Docker context.')
  const endpoint = await docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}', context])
  if (!/^(?:unix:\/\/\/|npipe:\/\/\/\/\.\/pipe\/)[^\r\n]+$/.test(endpoint)) {
    throw new Error('A local Docker engine is required.')
  }
  const engineId = await docker(['info', '--format', '{{.ID}}'], context)
  if (!/^[a-z0-9:-]+$/i.test(engineId)) throw new Error('Could not identify the local Docker engine.')
  return { context, endpoint, engineId }
}

async function saveRecord(record: RunRecord) {
  const file = registryEntry(record.id)
  const temp = new URL(`${record.id}.pending`, registry)
  await writeFile(temp, `${JSON.stringify(record)}\n`, { flush: true, mode: 0o600 })
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temp, file)
      return
    } catch (error) {
      // Windows readers can briefly hold the file open without delete sharing.
      if (process.platform !== 'win32' || attempt === 5 || !(error instanceof Error) ||
        !('code' in error) || (error.code !== 'EPERM' && error.code !== 'EBUSY')) throw error
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)))
    }
  }
}

function isOwner(labels: Labels, id: string) {
  return labels?.[projectLabel] === purpose && labels?.[runLabel] === id
}

async function inspectOwnedContainer(record: RunRecord, id: string): Promise<Container> {
  if (!containerIdPattern.test(id)) throw new Error('Invalid Docker container ID.')
  const format = '{"Id":{{json .Id}},"Name":{{json .Name}},"Config":{"Image":{{json .Config.Image}},' +
    '"Labels":{{json .Config.Labels}}},"Mounts":{{json .Mounts}},"State":{"Running":{{json .State.Running}}}}'
  const container = parseDockerInspection<Container>(
    await docker(['container', 'inspect', '--format', format, id], record.context),
  )
  const expected = names(record.id)
  const [mount] = container.Mounts
  if (container.Id !== id || container.Name !== `/${expected.container}` ||
    container.Config.Image !== image || !isOwner(container.Config.Labels, record.id) ||
    container.Mounts.length !== 1 || mount?.Type !== 'volume' ||
    mount.Name !== expected.volume || mount.Destination !== dataPath ||
    (record.container && record.container !== id)) {
    throw new Error('Container ownership does not match the migration test run.')
  }
  return container
}

async function inspectOwnedVolume(record: RunRecord, name: string) {
  const format = '{"Name":{{json .Name}},"Driver":{{json .Driver}},"Scope":{{json .Scope}},"Labels":{{json .Labels}}}'
  const volume = parseDockerInspection<Volume>(
    await docker(['volume', 'inspect', '--format', format, name], record.context),
  )
  if (volume.Name !== name || name !== names(record.id).volume || volume.Driver !== 'local' ||
    volume.Scope !== 'local' || !isOwner(volume.Labels, record.id) ||
    (record.volume && record.volume !== name)) {
    throw new Error('Volume ownership does not match the migration test run.')
  }
}

async function findContainer(record: RunRecord) {
  const listed = await docker([
    'container', 'ls', '--all', '--no-trunc', '--filter', `name=^/${names(record.id).container}$`, '--format', '{{.ID}}',
  ], record.context)
  if (listed) return inspectOwnedContainer(record, listed)
  if (record.container && await docker([
    'container', 'ls', '--all', '--filter', `id=${record.container}`, '--format', '{{.ID}}',
  ], record.context)) {
    throw new Error('Recorded container no longer has its original name.')
  }
}

async function findVolume(record: RunRecord) {
  const name = names(record.id).volume
  const listed = await docker(['volume', 'ls', '--filter', `name=${name}`, '--format', '{{.Name}}'], record.context)
  if (!listed.split(/\r?\n/).includes(name)) return undefined
  await inspectOwnedVolume(record, name)
  return name
}

async function volumeUsers(record: RunRecord, name: string) {
  const users = await docker([
    'container', 'ls', '--all', '--no-trunc', '--filter', `volume=${name}`, '--format', '{{.ID}}',
  ], record.context)
  return users ? users.split(/\r?\n/) : []
}

async function createResource(record: RunRecord, kind: 'container' | 'volume', create: () => Promise<string>) {
  record[kind] = null
  await saveRecord(record)
  try {
    return await create()
  } catch (error) {
    if (error instanceof DockerCommandError && error.rejectedByDaemon) {
      const found = kind === 'container' ? await findContainer(record) : await findVolume(record)
      if (!found) {
        delete record[kind]
        await saveRecord(record)
      }
    }
    throw error
  }
}

async function cleanup(record: RunRecord) {
  const current = await identifyEngine(record.context)
  if (record.endpoint !== current.endpoint || record.engineId !== current.engineId) {
    throw new Error('Docker engine no longer matches the migration test run.')
  }
  const container = await findContainer(record)
  const volume = await findVolume(record)
  if ((container && record.container === undefined) || (volume && record.volume === undefined) ||
    (container && !volume) || (volume && (await volumeUsers(record, volume)).some((id) => id !== container?.Id))) {
    throw new Error('Unexpected resources or other volume users; cleanup refused.')
  }
  if ((record.container === null && !container) || (record.volume === null && !volume)) {
    // If a create was interrupted, the Docker daemon might still complete it.
    throw new Error('Docker creation was not confirmed. Run the same recovery command again once Docker is idle.')
  }
  if (record.container === null || record.volume === null) {
    if (container) record.container = container.Id
    if (volume) record.volume = volume
    await saveRecord(record)
  }
  if (container) {
    if (container.State.Running) {
      await docker(['container', 'stop', '--time', '5', container.Id], record.context, process.env, 15_000)
    }
    await inspectOwnedContainer(record, container.Id)
    await docker(['container', 'rm', container.Id], record.context)
  }
  if (volume) {
    await inspectOwnedVolume(record, volume)
    if ((await volumeUsers(record, volume)).length) throw new Error('Docker volume is still in use.')
    await docker(['volume', 'rm', volume], record.context)
  }
  await rm(new URL(`${record.id}.pending`, registry), { force: true })
  await unlink(registryEntry(record.id))
}

function assertProcessEnded(pid: number) {
  try {
    process.kill(pid, 0)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return
  }
  throw new Error('The migration test process is still active or its state could not be confirmed.')
}

export async function recoverDockerRun(id: string) {
  let record: RunRecord
  try {
    record = JSON.parse(await readFile(registryEntry(id), 'utf8'))
  } catch {
    throw new Error('Could not read the local migration test record.')
  }
  if (!record || record.id !== id || !Number.isSafeInteger(record.pid) || record.pid <= 0 ||
    typeof record.context !== 'string' || typeof record.endpoint !== 'string' || typeof record.engineId !== 'string' ||
    (record.container != null && (typeof record.container !== 'string' || !containerIdPattern.test(record.container))) ||
    (record.volume != null && record.volume !== names(id).volume)) {
    throw new Error('Invalid migration test record; cleanup refused.')
  }
  assertProcessEnded(record.pid)
  await cleanup(record)
}

export type DockerRun = {
  id: string
  context: string
  names: ReturnType<typeof names>
  createPostgres: (password: string) => Promise<string>
}

export async function withDockerRun(
  testSignal: AbortSignal,
  report: (message: string) => void,
  runTest: (run: DockerRun, signal: AbortSignal) => Promise<void>,
) {
  const interrupt = new AbortController()
  const signal = AbortSignal.any([interrupt.signal, testSignal])
  const onInterrupt = () => interrupt.abort(new Error('Migration test interrupted by SIGINT.'))
  const onTerminate = () => interrupt.abort(new Error('Migration test interrupted by SIGTERM.'))
  process.on('SIGINT', onInterrupt)
  process.on('SIGTERM', onTerminate)
  let record: RunRecord | undefined
  let cleanupError: unknown

  try {
    signal.throwIfAborted()
    const context = await docker(['context', 'show'])
    const engine = await identifyEngine(context)
    const id = randomBytes(16).toString('hex')
    const runNames = names(id)
    const labels = ['--label', `${projectLabel}=${purpose}`, '--label', `${runLabel}=${id}`]
    const pending: RunRecord = { ...engine, id, pid: process.pid }
    await mkdir(registry, { recursive: true, mode: 0o700 })
    await writeFile(registryEntry(id), `${JSON.stringify(pending)}\n`, { flag: 'wx', flush: true, mode: 0o600 })
    record = pending
    report(`Docker migration test run ${id} (${context}).`)

    await runTest({
      id, context, names: runNames,
      async createPostgres(password) {
        signal.throwIfAborted()
        if (pending.volume !== undefined || await findVolume(pending) || await findContainer(pending)) {
          throw new Error('Docker resources already exist for this migration test run.')
        }
        await docker(['image', 'inspect', '--format', '{{.Id}}', image], context)
        signal.throwIfAborted()
        const volume = await createResource(pending, 'volume', () =>
          docker(['volume', 'create', '--driver', 'local', ...labels, runNames.volume], context))
        await inspectOwnedVolume(pending, volume)
        pending.volume = volume
        await saveRecord(pending)
        signal.throwIfAborted()

        const container = await createResource(pending, 'container', () => docker([
          'container', 'create', '--pull=never', '--name', runNames.container, ...labels,
          '--mount', `type=volume,source=${volume},target=${dataPath},volume-nocopy`,
          '--publish', '127.0.0.1::5432', '--env', `POSTGRES_DB=${runNames.role}`,
          '--env', `POSTGRES_USER=${runNames.role}`, '--env', 'POSTGRES_PASSWORD', image,
        ], context, { ...process.env, POSTGRES_PASSWORD: password }, 30_000))
        await inspectOwnedContainer(pending, container)
        pending.container = container
        await saveRecord(pending)
        signal.throwIfAborted()
        return container
      },
    }, signal)
    signal.throwIfAborted()
  } finally {
    try {
      if (record) {
        await cleanup(record)
        report(`Cleaned Docker migration test run ${record.id}.`)
      }
    } catch (error) {
      cleanupError = error
      if (record) {
        report(`Docker cleanup incomplete. Retry with npm run server:test:db:cleanup -- ${record.id}.`)
      }
    } finally {
      process.off('SIGINT', onInterrupt)
      process.off('SIGTERM', onTerminate)
    }
  }
  if (cleanupError) throw cleanupError
  signal.throwIfAborted()
}
