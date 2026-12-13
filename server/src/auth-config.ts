import { isIP } from 'node:net'
import { isValidEmail } from './auth/identity.js'
import type { SmtpSettings } from './auth/smtp.js'
import { ConfigError, type Environment } from './config.js'

const day = 24 * 60 * 60
export const securityEventsRetentionSeconds = 90 * day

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
  const trustedProxyIp = env.AUTH_TRUSTED_PROXY_IP

  if (userIdle > userMax || privilegedIdle > privilegedMax || mfaFresh > privilegedMax) {
    throw new ConfigError('Session inactivity and MFA freshness must not exceed their maximum session lifetime')
  }
  if (trustedProxyIp !== undefined && (!isIP(trustedProxyIp) || trustedProxyIp.includes('%'))) {
    throw new ConfigError('AUTH_TRUSTED_PROXY_IP must be a single IP address')
  }

  return {
    apiPrefix: '/api/v1',
    publicOrigin: readPublicOrigin(env.AUTH_PUBLIC_ORIGIN),
    trustedProxyIp,
    cookies: { secure: true, httpOnly: true, sameSite: 'lax' } as const,
    emailVerificationSeconds: seconds('EMAIL_VERIFICATION', day),
    passwordResetSeconds: seconds('PASSWORD_RESET', 30 * 60),
    mfaPendingSeconds: seconds('MFA_PENDING', 5 * 60),
    mfaInitialSetupSeconds: seconds('MFA_INITIAL_SETUP', 60 * 60),
    mfaRecoverySessionSeconds: seconds('MFA_RECOVERY_SESSION', 15 * 60),
    mfaFreshSeconds: mfaFresh,
    userSession: { idleSeconds: userIdle, maxSeconds: userMax },
    privilegedSession: { idleSeconds: privilegedIdle, maxSeconds: privilegedMax },
    securityEventsRetentionSeconds,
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

export type EnabledAuthConfig = ReturnType<typeof readAuthConfig> & {
  publicOrigin: string
  mailKeys: NonNullable<ReturnType<typeof readAuthConfig>['mailKeys']>
  totpKeys: NonNullable<ReturnType<typeof readAuthConfig>['totpKeys']>
  rateLimitSecret: Buffer
}

export function readRateLimitSecret(env: Environment) {
  const encoded = env.AUTH_RATE_LIMIT_SECRET
  const secret = Buffer.from(encoded ?? '', 'base64')
  if (secret.length !== 32 || secret.toString('base64') !== encoded) {
    throw new ConfigError('AUTH_RATE_LIMIT_SECRET must be a canonical base64-encoded 32-byte secret')
  }
  return secret
}

export function readAuthMailConfig(env: Environment, config: ReturnType<typeof readAuthConfig>) {
  const {
    AUTH_SMTP_HOST: host, AUTH_SMTP_SECURITY: security, AUTH_SMTP_FROM: from,
    AUTH_SMTP_USER: user, AUTH_SMTP_PASSWORD: pass, AUTH_SMTP_PORT: rawPort,
    AUTH_RATE_LIMIT_SECRET: encodedSecret,
  } = env
  const { publicOrigin, mailKeys, totpKeys } = config
  if ([publicOrigin, mailKeys, totpKeys, host, security, from, user, pass, rawPort, encodedSecret]
    .every((value) => value === undefined)) return
  if (!publicOrigin || !mailKeys) {
    throw new ConfigError('Auth requires AUTH_PUBLIC_ORIGIN and a configured mail keyring')
  }
  if (!totpKeys) {
    throw new ConfigError('Auth requires AUTH_TOTP_KEYS and AUTH_TOTP_ACTIVE_KEY_VERSION')
  }
  const rateLimitSecret = readRateLimitSecret(env)
  const encryptionKeys = [...mailKeys.keys.values(), ...totpKeys.keys.values()]
  if (encryptionKeys.some((key) => key.equals(rateLimitSecret))) {
    throw new ConfigError('AUTH_RATE_LIMIT_SECRET must differ from encryption keys')
  }
  if (!host || (!isIP(host) && (host.length > 253 ||
    !host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(label))))) {
    throw new ConfigError('AUTH_SMTP_HOST must be a hostname or IP address')
  }
  if (security !== 'tls' && security !== 'starttls' && security !== 'local') {
    throw new ConfigError('AUTH_SMTP_SECURITY must be tls, starttls or local')
  }
  if (!from || !isValidEmail(from)) throw new ConfigError('AUTH_SMTP_FROM must be a valid mailbox address')
  const port = positiveInteger(env, 'AUTH_SMTP_PORT', security === 'tls' ? 465 : security === 'starttls' ? 587 : 1025)
  if (port > 65_535) throw new ConfigError('AUTH_SMTP_PORT must be between 1 and 65535')
  if ((user !== undefined || pass !== undefined) && (!user || !pass || /[\r\n\0]/u.test(user))) {
    throw new ConfigError('AUTH_SMTP_USER and AUTH_SMTP_PASSWORD must be configured together')
  }
  if (security === 'local' && (!['127.0.0.1', '::1'].includes(host) || user !== undefined || pass !== undefined)) {
    throw new ConfigError('Local SMTP requires a loopback IP and no credentials')
  }
  const smtp: SmtpSettings = { host, port, security, from, auth: user && pass ? { user, pass } : undefined }
  const auth: EnabledAuthConfig = { ...config, publicOrigin, mailKeys, totpKeys, rateLimitSecret }
  return { auth, smtp }
}
