import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { createServer } from 'vite'
import { buildApp } from '../server/dist/src/app.js'
import { readAuthConfig, readAuthMailConfig } from '../server/dist/src/auth-config.js'
import { runOfflineAdmin } from '../server/dist/src/auth/admin-offline.js'
import { createRecoveryGrants } from '../server/dist/src/auth/recovery-grants.js'
import { createSmtpDelivery } from '../server/dist/src/auth/smtp.js'
import { applyMigrations } from '../server/dist/src/db/migrations.js'
import { withDockerRun } from '../server/dist/test/docker-run.js'
import { startLoopbackSmtp } from '../server/dist/test/loopback-smtp.js'
import { createIsolatedPostgres } from '../server/dist/test/postgres.js'

const httpsPort = Number(process.env.MUSEUM_HTTPS_PORT ?? '3443')
if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535) throw new Error('Invalid MUSEUM_HTTPS_PORT.')
export const origin = `https://localhost:${httpsPort}`
const root = fileURLToPath(new URL('..', import.meta.url))
const logStream = new Writable({ write(_chunk, _encoding, done) { done() } })

function tlsPath(name) {
  const path = process.env[name]
  if (!path) throw new Error('Set MUSEUM_HTTPS_CERT and MUSEUM_HTTPS_KEY to a browser-trusted localhost pair before running E2E.')
  return stat(path).then((entry) => {
    if (!entry.isFile()) throw new Error(`${name} must refer to a file.`)
  }, () => { throw new Error(`${name} file is unavailable.`) })
}

function fixtureSettings(port) {
  const key = () => randomBytes(32).toString('base64')
  const env = {
    AUTH_PUBLIC_ORIGIN: origin,
    AUTH_MAIL_KEYS: JSON.stringify({ 1: key() }),
    AUTH_MAIL_ACTIVE_KEY_VERSION: '1',
    AUTH_TOTP_KEYS: JSON.stringify({ 1: key() }),
    AUTH_TOTP_ACTIVE_KEY_VERSION: '1',
    AUTH_RATE_LIMIT_SECRET: key(),
    AUTH_RATE_LOGIN_IP_LIMIT: '100',
    AUTH_RATE_MAIL_IP_LIMIT: '100',
    AUTH_RATE_TOKEN_IP_LIMIT: '100',
    AUTH_RATE_MFA_SESSION_LIMIT: '25',
    AUTH_RATE_MFA_ACCOUNT_LIMIT: '25',
    AUTH_SMTP_SECURITY: 'local',
    AUTH_SMTP_HOST: '127.0.0.1',
    AUTH_SMTP_PORT: String(port),
    AUTH_SMTP_FROM: 'museum@example.test',
  }
  return readAuthMailConfig(env, readAuthConfig(env))
}

export async function withMuseum(use, controlledClock = false, report = () => {}) {
  await Promise.all(['MUSEUM_HTTPS_CERT', 'MUSEUM_HTTPS_KEY'].map(tlsPath))
  await withDockerRun(new AbortController().signal, report, async (run, signal) => {
    const { client, databaseUrl, confirmTarget } = await createIsolatedPostgres(run, signal, report)
    let smtp
    let backend
    let frontend
    let pool
    let viteCache
    const previousPort = process.env.MUSEUM_API_PORT
    let time = Date.now()
    let delayedRead
    let dropStatusResponse = false
    try {
      await confirmTarget()
      await applyMigrations(databaseUrl)
      smtp = await startLoopbackSmtp()
      const { auth, smtp: settings } = fixtureSettings(smtp.port)
      const delivery = createSmtpDelivery(settings)
      const clock = controlledClock ? () => new Date(time) : undefined
      backend = buildApp(databaseUrl, { auth: { config: auth, delivery, clock }, logStream })
      backend.addHook('onSend', async (request, reply, payload) => {
        if (dropStatusResponse && request.method === 'PATCH' && reply.statusCode === 200 &&
          /^\/api\/v1\/admin\/users\/[^/]+\/status$/u.test(request.url)) {
          dropStatusResponse = false
          reply.raw.destroy()
        }
        if (request.method === 'GET' && request.url === '/api/v1/me/sessions' && delayedRead) {
          const current = delayedRead
          current.received(reply.statusCode)
          await current.gate
        }
        return payload
      })
      await backend.listen({ host: '127.0.0.1', port: 0 })
      process.env.MUSEUM_API_PORT = String(backend.server.address().port)
      viteCache = await mkdtemp(join(tmpdir(), 'museum-vite-'))
      frontend = await createServer({ root, cacheDir: viteCache, clearScreen: false, logLevel: 'silent',
        server: { open: false, port: httpsPort } })
      await frontend.listen()
      pool = new pg.Pool({ connectionString: databaseUrl })
      const { rows: [target] } = await client.query(`select current_database() as database,
        system_identifier::text as "systemId" from pg_control_system()`)

      await use({
        smtp,
        now: () => time,
        advance(milliseconds) { time = Math.max(time, Date.now()) + milliseconds },
        dropNextAdminStatusResponse() { dropStatusResponse = true },
        pauseSessionRead() {
          if (delayedRead) throw new Error('A session read is already paused.')
          let received, release
          const sent = new Promise((resolve) => { received = resolve })
          const gate = new Promise((resolve) => { release = resolve })
          delayedRead = { received, release, gate }
          return { sent, release() {
            delayedRead = undefined
            release()
          } }
        },
        async issueAdminGrant(email, operation = 'bootstrap') {
          await confirmTarget()
          const { rows: [account] } = await client.query('select id from museum.users where email = $1', [email])
          if (!account) throw new Error('The E2E account is missing')
          const grants = createRecoveryGrants(auth.rateLimitSecret)
          const result = await runOfflineAdmin(pool, target, operation, account.id, grants, randomUUID())
          time = Math.max(Date.now() + 1000, time)
          return result.grant
        },
      }, signal)
    } finally {
      delayedRead?.release()
      if (previousPort === undefined) delete process.env.MUSEUM_API_PORT
      else process.env.MUSEUM_API_PORT = previousPort
      try {
        await Promise.all([frontend?.close(), backend?.close(), pool?.end(), client.end()])
      } finally {
        try {
          await smtp?.close()
        } finally {
          if (viteCache) await rm(viteCache, { recursive: true })
        }
      }
    }
  })
}
