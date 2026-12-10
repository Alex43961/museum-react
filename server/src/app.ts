import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import Fastify, { LogController } from 'fastify'
import pg from 'pg'
import { describeDatabaseError } from './db/diagnostics.js'

export function buildApp(databaseUrl: string) {
  const app = Fastify({
    logger: true,
    logController: new LogController({ disableRequestLogging: true }),
  })
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 2000,
    statement_timeout: 2000,
    query_timeout: 3000,
  })
  const db = drizzle(pool)

  let closing = false
  app.addHook('preClose', async () => {
    closing = true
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
