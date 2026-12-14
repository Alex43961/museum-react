import { createHash, randomBytes } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { EnabledAuthConfig } from '../auth-config.js'
import { revokeOpenGrants, type createRecoveryGrants } from './recovery-grants.js'
import { recordSecurityEvent } from './security-events.js'
import type { Session } from './session-authorization.js'
import { revokeUserSessions, type createSessions } from './sessions.js'
import { createTotpEnvelope, findTotpStep, newTotpSecret, totpUri } from './totp.js'

type Envelope = { ciphertext: Buffer; key_version: number }
const backupCount = 10
const backupFormat = /^[0-9a-f]{8}(?:-[0-9a-f]{8}){3}$/iu
const backupDigest = (code: string) => createHash('sha256').update(code.toLowerCase()).digest()

async function replaceCodes(client: PoolClient, factorId: string, at: Date) {
  const codes = Array.from({ length: backupCount }, () => {
    const raw = randomBytes(16).toString('hex')
    return `${raw.slice(0, 8)}-${raw.slice(8, 16)}-${raw.slice(16, 24)}-${raw.slice(24)}`
  })
  await client.query('delete from museum.mfa_recovery_codes where factor_id = $1', [factorId])
  await client.query(`insert into museum.mfa_recovery_codes (factor_id, digest, created_at)
    select $1, digest, $2 from unnest($3::bytea[]) as codes(digest)`, [factorId, at, codes.map(backupDigest)])
  return codes
}

export function createMfa(config: EnabledAuthConfig, sessions: ReturnType<typeof createSessions>,
  grants: ReturnType<typeof createRecoveryGrants>) {
  const cipher = createTotpEnvelope(config.totpKeys)

  return {
    async enroll(client: PoolClient, session: Session, at: Date, requestId: string) {
      const userId = session.user.id
      const context = `enrollment:${userId}:${session.id}`
      const { rows: [pending] } = await client.query<Envelope & { session_id: string; expires_at: Date }>(
        `select ciphertext, key_version, session_id, expires_at from museum.mfa_totp_enrollments
         where user_id = $1 and created_at <= $2 and expires_at > $2`, [userId, at])
      if (pending && pending.session_id !== session.id && await sessions.hasEnrollmentSession(client, session.user, pending.session_id, at)) {
        return undefined
      }
      const existing = pending?.session_id === session.id ? pending : undefined
      const secret = existing ? cipher.decrypt(existing.ciphertext, existing.key_version, context) : newTotpSecret()
      try {
        const limit = session.state === 'mfa_recovery' ? session.expires_at.getTime() : at.getTime() + 300_000
        const expiresAt = new Date(Math.min(existing?.expires_at.getTime() ?? limit, session.expires_at.getTime()))
        if (!existing) {
          const { ciphertext, version } = cipher.encrypt(secret, context)
          await client.query(`insert into museum.mfa_totp_enrollments
            (user_id, session_id, ciphertext, key_version, created_at, expires_at) values ($1, $2, $3, $4, $5, $6)
            on conflict (user_id) do update set session_id = excluded.session_id, ciphertext = excluded.ciphertext,
              key_version = excluded.key_version, created_at = excluded.created_at, expires_at = excluded.expires_at`,
          [userId, session.id, ciphertext, version, at, expiresAt])
          await recordSecurityEvent(client, requestId,
            { type: 'mfa_enrollment_started', outcome: 'success', actor: userId, sessionId: session.id })
        }
        const { rows: [account] } = await client.query<{ email: string }>('select email from museum.users where id = $1', [userId])
        return { uri: totpUri(secret, config.publicOrigin, account.email), expiresAt, serverTime: at }
      } finally {
        secret.fill(0)
      }
    },

    async confirm(client: PoolClient, session: Session, requestId: string, code: string) {
      const userId = session.user.id
      const { rows: [row] } = await client.query<Envelope & { created_at: Date; expires_at: Date }>(
        `select ciphertext, key_version, created_at, expires_at
        from museum.mfa_totp_enrollments where user_id = $1 and session_id = $2
        for update`, [userId, session.id])
      if (!row) return undefined
      // The guard holds the account and session locks. Check time after also
      // taking the enrollment lock, since retention can hold or delete that row.
      const at = await sessions.now(client)
      if (at < row.created_at || at >= row.expires_at || at >= session.expires_at) return undefined
      const secret = cipher.decrypt(row.ciphertext, row.key_version, `enrollment:${userId}:${session.id}`)
      try {
        const step = findTotpStep(secret, code, at)
        if (step === undefined) return undefined
        const { ciphertext, version } = cipher.encrypt(secret, `factor:${userId}`)
        // The old factor and its codes remain effective until this transaction commits.
        // Replacing the row gives the new factor its own monotonically increasing counter.
        await client.query('delete from museum.mfa_totp where user_id = $1', [userId])
        const { rows: [factor] } = await client.query<{ id: string }>(`insert into museum.mfa_totp
          (user_id, ciphertext, key_version, confirmed_at, last_used_step) values ($1, $2, $3, $4, $5) returning id`,
        [userId, ciphertext, version, at, step])
        const recoveryCodes = await replaceCodes(client, factor.id, at)
        await client.query('delete from museum.mfa_totp_enrollments where user_id = $1', [userId])
        await revokeOpenGrants(client, userId, at)
        const count = await revokeUserSessions(client, userId, at)
        const issued = await sessions.issue(client, session.user, 'authenticated', at, requestId)
        await recordSecurityEvent(client, requestId,
          { type: 'mfa_confirmed', outcome: 'success', actor: userId, sessionId: issued.session.id, count })
        return { ...issued, recoveryCodes }
      } finally {
        secret.fill(0)
      }
    },

    async verify(client: PoolClient, session: Session, at: Date, requestId: string, code: string) {
      const userId = session.user.id
      const { rows: [factor] } = await client.query<Envelope & { last_used_step: string }>(
        'select ciphertext, key_version, last_used_step from museum.mfa_totp where user_id = $1', [userId])
      if (!factor) return undefined
      const context = `factor:${userId}`
      const secret = cipher.decrypt(factor.ciphertext, factor.key_version, context)
      try {
        const step = findTotpStep(secret, code, at, BigInt(factor.last_used_step))
        if (step === undefined) return undefined
        const { ciphertext, version } = factor.key_version === cipher.activeVersion
          ? { ciphertext: factor.ciphertext, version: factor.key_version } : cipher.encrypt(secret, context)
        const claimed = await client.query(`update museum.mfa_totp set last_used_step = $2, ciphertext = $3, key_version = $4
          where user_id = $1 and last_used_step < $2`, [userId, step, ciphertext, version])
        if (claimed.rowCount !== 1) return undefined
      } finally {
        secret.fill(0)
      }
      if (session.state === 'authenticated') {
        await client.query('update museum.sessions set mfa_verified_at = $2 where id = $1', [session.id, at])
        await recordSecurityEvent(client, requestId,
          { type: 'mfa_reauthenticated', outcome: 'success', actor: userId, sessionId: session.id })
        return { refreshed: true } as const
      }
      await sessions.revoke(client, userId, at, session.id, 'only')
      const issued = await sessions.issue(client, session.user, 'authenticated', at, requestId)
      await recordSecurityEvent(client, requestId,
        { type: 'mfa_verified', outcome: 'success', actor: userId, sessionId: issued.session.id })
      return issued
    },

    async recover(client: PoolClient, session: Session, at: Date, requestId: string, method: 'backup_code' | 'grant', code: string) {
      const { id: userId, role } = session.user
      if (method === 'grant') {
        const requiredMethod = role === 'admin' ? 'offline' : 'identity_verified_by_admin'
        if (!await grants.consume(client, userId, requiredMethod, code, at)) return undefined
      } else {
        if (code.length !== 35 || !backupFormat.test(code)) return undefined
        const consumed = await client.query(`update museum.mfa_recovery_codes as code set consumed_at = $3
          from museum.mfa_totp as factor where factor.user_id = $1 and code.factor_id = factor.id
          and code.digest = $2 and code.consumed_at is null and code.created_at <= $3`, [userId, backupDigest(code), at])
        if (consumed.rowCount !== 1) return undefined
      }
      const count = await revokeUserSessions(client, userId, at)
      const issued = await sessions.issue(client, session.user, 'mfa_recovery', at, requestId)
      await recordSecurityEvent(client, requestId,
        { type: 'mfa_recovery_started', outcome: 'success', actor: userId, sessionId: issued.session.id, reason: method, count })
      return { ...issued, responseClock: await sessions.responseClock(client) }
    },

    async regenerate(client: PoolClient, session: Session, at: Date, requestId: string) {
      const { rows: [factor] } = await client.query<{ id: string }>('select id from museum.mfa_totp where user_id = $1',
        [session.user.id])
      if (!factor) return undefined
      const recoveryCodes = await replaceCodes(client, factor.id, at)
      await recordSecurityEvent(client, requestId,
        { type: 'mfa_codes_replaced', outcome: 'success', actor: session.user.id, sessionId: session.id })
      return { recoveryCodes }
    },
  }
}
