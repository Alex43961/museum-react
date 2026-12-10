import { access } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { describeDatabaseError } from './diagnostics.js'

const migrationsUrl = new URL('../../migrations/', import.meta.url)
const migrationsFolder = fileURLToPath(migrationsUrl)

export class MigrationError extends Error {}

export async function applyMigrations(databaseUrl: string): Promise<void> {
  try {
    await access(new URL('meta/_journal.json', migrationsUrl))
  } catch (error) {
    throw new MigrationError(`Cannot access migration journal in the server build: ${describeDatabaseError(error)}.`)
  }

  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 2000 })
  let phase = 'connect to PostgreSQL'

  try {
    await client.connect()
    // The session lock serializes migration runs on the same database.
    phase = 'acquire the migration lock'
    await client.query("SET lock_timeout = '15s'")
    await client.query('SELECT pg_advisory_lock(613187, 1)')
    phase = 'read and apply migration files'
    await migrate(drizzle(client), { migrationsFolder })
  } catch (error) {
    await client.end().catch(() => {})
    throw new MigrationError(`Could not ${phase}: ${describeDatabaseError(error)}.`)
  }

  try {
    await client.end()
  } catch (error) {
    throw new MigrationError(`Migrations completed, but disconnecting from PostgreSQL failed: ${describeDatabaseError(error)}.`)
  }
}
