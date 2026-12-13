import { createHmac, timingSafeEqual } from 'node:crypto'
import type { PoolClient } from 'pg'
import { isUuid } from './identity.js'
import { recordSecurityEvent } from './security-events.js'
import { revokeUserSessions } from './sessions.js'

const lifetimeMs = 60 * 60_000

type Method = 'offline' | 'identity_verified_by_admin'
type Grant = { id: string; expires_at: Date; method: Method }

export async function revokeOpenGrants(client: PoolClient, userId: string, at: Date, includeIssued = false) {
  await client.query(`update museum.mfa_recovery_grants set revoked_at = greatest(created_at, $2::timestamptz)
    where (user_id = $1 or ($3::boolean and approved_by_user_id = $1))
    and consumed_at is null and revoked_at is null`, [userId, at, includeIssued])
}

export function createRecoveryGrants(secret: Buffer) {
  const key = createHmac('sha256', secret).update('museum:mfa-recovery-grant:v1').digest()
  const sign = (grant: Grant, userId: string) => createHmac('sha256', key)
    .update(`${grant.id}:${userId}:${grant.method}:${grant.expires_at.toISOString()}`).digest('base64url')

  return {
    // The caller holds the target account lock; HTTP callers also hold the approver lock.
    async issue(client: PoolClient, userId: string, approver: string | null, at: Date, requestId: string) {
      if (approver === userId) return undefined
      const method: Method = approver ? 'identity_verified_by_admin' : 'offline'
      await client.query(`update museum.mfa_recovery_grants set revoked_at = $2
        where user_id = $1 and consumed_at is null and revoked_at is null and expires_at <= $2`, [userId, at])
      const { rows: [grant] } = await client.query<Grant>(`insert into museum.mfa_recovery_grants
        (user_id, approved_by_user_id, method, created_at, expires_at) values ($1, $2, $3, $4, $5)
        on conflict (user_id) where consumed_at is null and revoked_at is null do nothing
        returning id, expires_at, method`, [userId, approver, method, at, new Date(at.getTime() + lifetimeMs)])
      if (!grant) return undefined
      const count = await revokeUserSessions(client, userId, at)
      await recordSecurityEvent(client, requestId,
        { type: 'mfa_grant_issued', outcome: 'success', reason: method, actor: approver, target: userId, grantId: grant.id, count })
      return { id: grant.id, grant: `${grant.id}.${sign(grant, userId)}`, expiresAt: grant.expires_at, serverTime: at, revoked: count }
    },

    async revoke(client: PoolClient, userId: string, grantId: string, approver: string, at: Date, requestId: string) {
      const result = await client.query(`update museum.mfa_recovery_grants set revoked_at = $3
        where user_id = $1 and id = $2 and method = 'identity_verified_by_admin'
        and consumed_at is null and revoked_at is null and created_at <= $3 and expires_at > $3`, [userId, grantId, at])
      if (result.rowCount !== 1) return false
      await recordSecurityEvent(client, requestId, {
        type: 'mfa_grant_revoked', outcome: 'success', actor: approver, target: userId, grantId,
      })
      return true
    },

    async consume(client: PoolClient, userId: string, method: Method, code: string, at: Date) {
      if (code.length !== 80 || code[36] !== '.' || !isUuid(code.slice(0, 36))) return false
      const signature = code.slice(37)
      if (!/^[A-Za-z0-9_-]{43}$/u.test(signature)) return false
      const { rows: [grant] } = await client.query<Grant>(`select id, expires_at, method from museum.mfa_recovery_grants
        where id = $1 and user_id = $2 and method = $3 and consumed_at is null and revoked_at is null
        and created_at <= $4 and expires_at > $4 for update`, [code.slice(0, 36), userId, method, at])
      if (!grant || !timingSafeEqual(Buffer.from(signature), Buffer.from(sign(grant, userId)))) return false
      const result = await client.query('update museum.mfa_recovery_grants set consumed_at = $2 where id = $1 and consumed_at is null',
        [grant.id, at])
      return result.rowCount === 1
    },
  }
}
