import { recoverDockerRun } from './docker-run.js'

try {
  if (process.argv.length !== 3) throw new Error('Usage: npm run server:test:db:cleanup -- <run-id>')
  await recoverDockerRun(process.argv[2])
  console.log('Migration test Docker resources cleaned.')
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Migration test Docker cleanup failed.')
  process.exitCode = 1
}
