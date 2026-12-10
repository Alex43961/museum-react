import { ConfigError, readDatabaseUrl } from '../config.js'
import { applyMigrations, MigrationError } from './migrations.js'

try {
  await applyMigrations(readDatabaseUrl(process.env))
  console.log('Database migrations are up to date.')
} catch (error) {
  console.error(error instanceof ConfigError || error instanceof MigrationError
    ? error.message
    : 'Database migration failed unexpectedly.')
  process.exitCode = 1
}
