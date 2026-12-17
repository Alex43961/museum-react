import { isIP } from 'node:net'
import type { Writable } from 'node:stream'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import Fastify, { LogController } from 'fastify'
import pg from 'pg'
import { createAccounts } from './auth/accounts.js'
import { canonicalIp } from './auth/identity.js'
import { createMailContent, type MailDelivery } from './auth/mail-content.js'
import { createMailOutbox } from './auth/outbox.js'
import { createPasswords } from './auth/passwords.js'
import { createAuthRateLimits } from './auth/rate-limits.js'
import { createAuthRetention } from './auth/retention.js'
import { registerAuthRoutes } from './auth/routes.js'
import { registerSessionRoutes } from './auth/session-routes.js'
import { createSessions } from './auth/sessions.js'
import type { EnabledAuthConfig } from './auth-config.js'
import { describeDatabaseError } from './db/diagnostics.js'
import { registerCategoryRoutes } from './editorial/category-routes.js'

export function buildApp(databaseUrl: string, options: {
  auth?: { config: EnabledAuthConfig; delivery: MailDelivery; clock?: () => Date }
  logStream?: Writable
  // Stage 7.2 checks deletion only on isolated databases without article links.
  allowDeletingUnlinkedCategories?: boolean
} = {}) {
  const proxy = options.auth?.config.trustedProxyIp
  const trustedPeer = proxy && canonicalIp(proxy)
  const app = Fastify({
    logger: options.logStream ? { stream: options.logStream } : true,
    logController: new LogController({ disableRequestLogging: true }),
    requestIdHeader: false,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
    trustProxy: trustedPeer
      ? (address, hop) => hop === 0 && Boolean(isIP(address)) && !address.includes('%') && canonicalIp(address) === trustedPeer
      : false,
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
    const passwords = createPasswords()
    const limits = createAuthRateLimits(pool, config.rateLimits, config.rateLimitSecret)
    registerAuthRoutes(app, {
      prefix: config.apiPrefix,
      origin: config.publicOrigin,
      accounts: createAccounts(pool, config, mail, passwords),
      limits,
      windowSeconds: config.rateLimits.windowSeconds,
    })
    const sessions = createSessions(pool, config, passwords, limits, auth.clock)
    registerSessionRoutes(app, config, sessions, limits)
    registerCategoryRoutes(app, config, sessions, options.allowDeletingUnlinkedCategories === true)
    return createMailOutbox(pool, mail, delivery, (event) => {
      if (event.state === 'sent') app.log.info(event, 'Auth mail queue')
      else app.log.warn(event, 'Auth mail queue')
    })
  })()
  const retention = auth && createAuthRetention(pool, (event) => app.log.warn(event, 'Auth retention batch failed'))
  app.addHook('onListen', async () => {
    outbox?.start()
    retention?.start()
  })

  let closing = false
  app.addHook('preClose', async () => {
    closing = true
    await Promise.all([outbox?.close(), retention?.close()])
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
