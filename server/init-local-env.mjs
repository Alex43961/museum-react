import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'

const target = new URL('.env.postgres.local', import.meta.url)
const devPassword = randomBytes(32).toString('hex')
const testPassword = randomBytes(32).toString('hex')

try {
  writeFileSync(
    target,
    `MUSEUM_DEV_DB_PASSWORD=${devPassword}\nMUSEUM_TEST_DB_PASSWORD=${testPassword}\n`,
    { flag: 'wx', mode: 0o600 },
  )
  console.log('Created server/.env.postgres.local')
} catch (error) {
  if (error.code !== 'EEXIST') throw error
  console.log('server/.env.postgres.local already exists')
}
