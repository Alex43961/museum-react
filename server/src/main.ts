import { buildApp } from './app.js'
import { createSmtpDelivery } from './auth/smtp.js'
import { readAuthConfig, readAuthMailConfig } from './auth-config.js'
import { ConfigError, readServerConfig } from './config.js'
import { registerShutdown } from './shutdown.js'

async function start() {
  const { databaseUrl, ...address } = readServerConfig(process.env)
  const mail = readAuthMailConfig(process.env, readAuthConfig(process.env))
  const app = buildApp(databaseUrl, {
    auth: mail && { config: mail.auth, delivery: createSmtpDelivery(mail.smtp) },
  })
  const stop = registerShutdown(() => app.close())

  try {
    await app.listen(address)
  } catch {
    console.error('HTTP server could not start.')
    process.exitCode = 1
    await stop()
  }
}

try {
  await start()
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : 'Server initialization failed.')
  process.exitCode = 1
}
