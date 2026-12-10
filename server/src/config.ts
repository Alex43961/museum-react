import { isIP } from 'node:net'

export type Environment = Readonly<Record<string, string | undefined>>

export class ConfigError extends Error {}

export function readDatabaseUrl(env: Environment): string {
  if (env.DATABASE_URL === undefined) {
    return localDatabaseUrl(
      env.MUSEUM_DEV_DB_PASSWORD,
      'MUSEUM_DEV_DB_PASSWORD',
      'museum_react_dev',
      55432,
    )
  }

  try {
    const url = new URL(env.DATABASE_URL)
    const database = decodeURIComponent(url.pathname.slice(1))
    const supportedProtocol = url.protocol === 'postgres:' || url.protocol === 'postgresql:'
    if (
      env.DATABASE_URL.trim() === env.DATABASE_URL &&
      supportedProtocol &&
      url.hostname &&
      decodeURIComponent(url.username) &&
      decodeURIComponent(url.password) &&
      database &&
      !database.includes('/') &&
      !url.hash &&
      (!url.port || (Number(url.port) >= 1 && Number(url.port) <= 65535))
    ) {
      return env.DATABASE_URL
    }
  } catch {
    // Do not log URLs or parsing errors that may contain credentials.
  }

  throw new ConfigError('DATABASE_URL must be a valid PostgreSQL URL with user, password and database')
}

function localDatabaseUrl(
  password: string | undefined,
  variable: string,
  database: string,
  port: number,
): string {
  if (!password?.trim()) throw new ConfigError(`${variable} is required`)

  return `postgresql://${database}:${encodeURIComponent(password)}@127.0.0.1:${port}/${database}`
}

export function readServerConfig(env: Environment) {
  const host = env.SERVER_HOST ?? '127.0.0.1'
  const rawPort = env.SERVER_PORT ?? '3001'
  const port = Number(rawPort)

  const hostname = host.endsWith('.') ? host.slice(0, -1) : host
  const validHostname = hostname.length <= 253 &&
    !/^[\d.]+$/.test(hostname) &&
    hostname.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  if (host !== host.trim() || (!isIP(host) && !validHostname)) {
    throw new ConfigError('SERVER_HOST must be a hostname or IP address')
  }
  if (!rawPort || /\D/.test(rawPort) || port < 1 || port > 65535) {
    throw new ConfigError('SERVER_PORT must be an integer from 1 through 65535')
  }

  return { host, port, databaseUrl: readDatabaseUrl(env) }
}
