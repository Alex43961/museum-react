import { ConfigError, type Environment } from './config.js'

const day = 24 * 60 * 60

function positiveInteger(env: Environment, name: string, fallback: number): number {
  const raw = env[name]
  if (raw === undefined) return fallback

  const value = Number(raw)
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(value) || value > 2_147_483_647) {
    throw new ConfigError(`${name} must be a positive integer up to 2147483647`)
  }
  return value
}

function readKeyring(env: Environment, prefix: 'AUTH_TOTP' | 'AUTH_MAIL') {
  const ringName = `${prefix}_KEYS`
  const versionName = `${prefix}_ACTIVE_KEY_VERSION`
  const raw = env[ringName]
  if (raw === undefined && env[versionName] === undefined) return undefined
  if (raw === undefined || env[versionName] === undefined) {
    throw new ConfigError(`${ringName} and ${versionName} must be configured together`)
  }

  const version = positiveInteger(env, versionName, 1)
  const keys = new Map<number, Buffer>()
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error()

    for (const [id, encoded] of Object.entries(parsed)) {
      const keyVersion = positiveInteger({ [versionName]: id }, versionName, 1)
      if (typeof encoded !== 'string') throw new Error()
      const key = Buffer.from(encoded, 'base64')
      if (key.length !== 32 || key.toString('base64') !== encoded) throw new Error()
      keys.set(keyVersion, key)
    }
  } catch {
    throw new ConfigError(`${ringName} must map positive integer versions to canonical base64-encoded 32-byte keys`)
  }
  if (!keys.has(version)) throw new ConfigError(`${versionName} is absent from ${ringName}`)
  return { activeVersion: version, keys }
}

function readPublicOrigin(value: string | undefined) {
  if (value === undefined) return undefined
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && (value === url.origin || value === `${url.origin}/`)) return url.origin
  } catch {
    // The input may contain credentials; expose only the allowed form.
  }
  throw new ConfigError('AUTH_PUBLIC_ORIGIN must be an HTTPS origin without credentials, path, query or fragment')
}

export function readAuthConfig(env: Environment) {
  const seconds = (name: string, fallback: number) => positiveInteger(env, `AUTH_${name}_SECONDS`, fallback)
  const limit = (name: string, fallback: number) => positiveInteger(env, `AUTH_RATE_${name}_LIMIT`, fallback)
  const userIdle = seconds('USER_SESSION_IDLE', day)
  const userMax = seconds('USER_SESSION_MAX', 7 * day)
  const privilegedIdle = seconds('PRIVILEGED_SESSION_IDLE', 30 * 60)
  const privilegedMax = seconds('PRIVILEGED_SESSION_MAX', 8 * 60 * 60)
  const mfaFresh = seconds('MFA_FRESH', 5 * 60)

  if (userIdle > userMax || privilegedIdle > privilegedMax || mfaFresh > privilegedMax) {
    throw new ConfigError('Session inactivity and MFA freshness must not exceed their maximum session lifetime')
  }

  return {
    apiPrefix: '/api/v1',
    publicOrigin: readPublicOrigin(env.AUTH_PUBLIC_ORIGIN),
    cookies: { secure: true, httpOnly: true, sameSite: 'lax' } as const,
    emailVerificationSeconds: seconds('EMAIL_VERIFICATION', day),
    passwordResetSeconds: seconds('PASSWORD_RESET', 30 * 60),
    mfaPendingSeconds: seconds('MFA_PENDING', 5 * 60),
    mfaRecoverySessionSeconds: seconds('MFA_RECOVERY_SESSION', 5 * 60),
    mfaFreshSeconds: mfaFresh,
    userSession: { idleSeconds: userIdle, maxSeconds: userMax },
    privilegedSession: { idleSeconds: privilegedIdle, maxSeconds: privilegedMax },
    securityEventsRetentionSeconds: seconds('SECURITY_EVENTS_RETENTION', 90 * day),
    rateLimits: {
      windowSeconds: seconds('RATE_WINDOW', 15 * 60),
      loginPerAccount: limit('LOGIN_ACCOUNT', 5),
      loginPerIp: limit('LOGIN_IP', 60),
      mailPerAddress: limit('MAIL_ADDRESS', 3),
      mailPerIp: limit('MAIL_IP', 20),
      tokenPerIp: limit('TOKEN_IP', 30),
      mfaPerSession: limit('MFA_SESSION', 5),
      mfaPerAccount: limit('MFA_ACCOUNT', 10),
    },
    totpKeys: readKeyring(env, 'AUTH_TOTP'),
    mailKeys: readKeyring(env, 'AUTH_MAIL'),
  }
}
