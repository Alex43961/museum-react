import type { Writable } from 'node:stream'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import Fastify, { LogController } from 'fastify'
import pg from 'pg'
import { createAccounts } from './auth/accounts.js'
import { createMailContent, type MailDelivery } from './auth/mail-content.js'
import { createMailOutbox } from './auth/outbox.js'
import { createPasswords } from './auth/passwords.js'
import { createAuthRateLimits } from './auth/rate-limits.js'
import { registerAuthRoutes } from './auth/routes.js'
import type { EnabledAuthConfig } from './auth-config.js'
import { describeDatabaseError } from './db/diagnostics.js'

export function buildApp(databaseUrl: string, options: {
  auth?: { config: EnabledAuthConfig; delivery: MailDelivery }
  logStream?: Writable
} = {}) {
  const app = Fastify({
    logger: options.logStream ? { stream: options.logStream } : true,
    logController: new LogController({ disableRequestLogging: true }),
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
    trustProxy: options.auth?.config.trustedProxyIp ?? false,
  })
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 2000,
    statement_timeout: 2000,
    query_timeout: 3000,
  })
  const db = drizzle(pool)
  const auth = options.auth
  const outbox = auth && (() => {
    const { config, delivery } = auth
    const mail = createMailContent(config.mailKeys, config.publicOrigin, config.apiPrefix)
    registerAuthRoutes(app, {
      prefix: config.apiPrefix,
      origin: config.publicOrigin,
      accounts: createAccounts(pool, config, mail, createPasswords()),
      limits: createAuthRateLimits(pool, config.rateLimits, config.rateLimitSecret),
      windowSeconds: config.rateLimits.windowSeconds,
    })
    return createMailOutbox(pool, mail, delivery, (event) => {
      if (event.state === 'sent') app.log.info(event, 'Auth mail queue')
      else app.log.warn(event, 'Auth mail queue')
    })
  })()
  app.addHook('onListen', async () => { outbox?.start() })

  let closing = false
  app.addHook('preClose', async () => {
    closing = true
    await outbox?.close()
  })
  app.addHook('onSend', async (_request, reply) => {
    // Let active responses finish without leaving their keep-alive sockets open.
    if (closing) reply.header('Connection', 'close')
  })
  pool.on('error', (error) => {
    app.log.warn({ reason: describeDatabaseError(error) }, 'An idle database connection failed')
  })
  app.addHook('onClose', async () => {
    await pool.end()
  })

  app.get('/health/live', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return { status: 'ok' }
  })
  app.get('/health/ready', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
    try {
      await db.execute(sql`select 1`)
      return { status: 'ready' }
    } catch (error) {
      app.log.warn({ reason: describeDatabaseError(error) }, 'Database readiness check failed')
      return reply.code(503).send({ status: 'unavailable' })
    }
  })

  return app
}
