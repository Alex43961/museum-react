import { createHmac } from 'node:crypto'
import { isIP } from 'node:net'
import type { Pool, PoolClient } from 'pg'
import { canonicalIp } from './identity.js'

type SecuritySuccess =
  | { type: 'login' | 'session_created' | 'logout' | 'session_revoked'; outcome: 'success';
      actor: string; sessionId: string; reason?: 'expired' | 'account_state' }
  | { type: 'sessions_revoked'; outcome: 'success'; actor: string; count: number;
       reason: 'revoke_others' | 'password_reset' }
  | { type: 'mfa_enrollment_started' | 'mfa_verified' | 'mfa_reauthenticated' | 'mfa_codes_replaced';
      outcome: 'success'; actor: string; sessionId: string }
  | { type: 'mfa_confirmed'; outcome: 'success'; actor: string; sessionId: string; count: number }
  | { type: 'mfa_recovery_started'; outcome: 'success'; actor: string; sessionId: string; count: number;
      reason: 'backup_code' | 'grant' }
  | { type: 'mfa_grant_issued'; outcome: 'success'; actor: string | null; target: string; count: number;
       reason: 'offline' | 'identity_verified_by_admin'; grantId: string }
  | { type: 'mfa_grant_revoked'; outcome: 'success'; actor: string; target: string; grantId: string }
  | { type: 'admin_bootstrap' | 'user_role_changed' | 'user_blocked' | 'user_unblocked' | 'admin_sessions_revoked';
      outcome: 'success'; actor: string | null; target: string; count: number; role?: 'user' | 'editor' | 'admin' }

type SecurityDenial =
  | { type: 'login'; outcome: 'denied'; reason: 'credentials' | 'rate_limited' | 'workers_busy' }
  | { type: 'authorization_denied'; outcome: 'denied'; actor?: string;
      reason: 'origin' | 'csrf' | 'invalid_session' | 'mfa_required' | 'mfa_stale' | 'role' | 'session_not_found' }
  | { type: 'mfa'; outcome: 'denied'; reason: 'invalid_mfa' | 'rate_limited' }

async function insertSecurityEvent(db: Pool | PoolClient, requestId: string, event: SecuritySuccess | SecurityDenial) {
  const metadata = {
    ...('reason' in event && { reason: event.reason }),
    ...('sessionId' in event && { sessionId: event.sessionId }),
    ...('count' in event && { count: event.count }),
    ...('role' in event && { role: event.role }),
    ...('grantId' in event && { grantId: event.grantId }),
  }
  await db.query(`insert into museum.security_events (event_type, outcome, actor_user_id, target_user_id, request_id, metadata)
    values ($1, $2, $3, $4, $5, $6)`,
  [event.type, event.outcome, 'actor' in event ? event.actor : null, 'target' in event ? event.target : null, requestId, metadata])
}

export function recordSecurityEvent(client: PoolClient, requestId: string, event: SecuritySuccess) {
  return insertSecurityEvent(client, requestId, event)
}

export function createDenialRecorder(pool: Pool, secret: Buffer, now = () => performance.now()) {
  const key = createHmac('sha256', secret).update('museum:security-denials:v1').digest()
  const windows = new Map<SecurityDenial['reason'], { expiresAt: number; addresses: Set<string> }>()

  return async (ip: string, requestId: string, event: SecurityDenial) => {
    if (!isIP(ip) || ip.includes('%')) return
    const at = now()
    let window = windows.get(event.reason)
    if (!window || at >= window.expiresAt) {
      window = { expiresAt: at + 60_000, addresses: new Set<string>() }
      windows.set(event.reason, window)
    }
    const { addresses } = window
    if (addresses.size >= 16) return
    const digest = createHmac('sha256', key).update(canonicalIp(ip)).digest('base64url')
    if (addresses.has(digest)) return
    // Reserve before any await; a failed INSERT still consumes the slot.
    addresses.add(digest)
    await insertSecurityEvent(pool, requestId, event)
  }
}
