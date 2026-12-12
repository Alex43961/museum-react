import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { readRateLimitSecret } from '../auth-config.js'
import { readDatabaseUrl } from '../config.js'
import { OfflineAdminError, runOfflineAdmin } from './admin-offline.js'
import { isUuid } from './identity.js'
import { createRecoveryGrants } from './recovery-grants.js'

const [operation, database, systemId, userId, verified, ...rest] = process.argv.slice(2)
if ((operation !== 'bootstrap' && operation !== 'grant-recovery') || !database || !systemId ||
  !/^\d{1,20}$/u.test(systemId) || !userId || !isUuid(userId) || verified !== '--identity-verified' || rest.length ||
  !process.env.DATABASE_URL) {
  console.error('Usage: npm run server:admin -- bootstrap|grant-recovery EXPECTED_DB EXPECTED_CLUSTER_ID USER_UUID --identity-verified')
  console.error('An explicit DATABASE_URL is required.')
  process.exitCode = 1
} else {
  let pool: pg.Pool | undefined
  try {
    const grants = createRecoveryGrants(readRateLimitSecret(process.env))
    pool = new pg.Pool({ connectionString: readDatabaseUrl(process.env), connectionTimeoutMillis: 2000, statement_timeout: 2000 })
    pool.on('error', () => console.error('Offline administrator connection failed.'))
    const result = await runOfflineAdmin(pool, { database, systemId }, operation, userId, grants, randomUUID())
    // This is the command's one-time output, intended for supervised handoff.
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } catch (error) {
    console.error(error instanceof OfflineAdminError ? error.message : 'Offline administrator operation failed.')
    process.exitCode = 1
  } finally {
    await pool?.end()
  }
}
