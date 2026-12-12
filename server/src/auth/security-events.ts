import { createHmac } from 'node:crypto'
import { isIP } from 'node:net'
import type { Pool, PoolClient } from 'pg'
import { canonicalIp } from './identity.js'

type SecuritySuccess =
  | { type: 'login' | 'session_created' | 'logout' | 'session_revoked'; outcome: 'success';
      actor: string; sessionId: string; reason?: 'expired' | 'account_state' }
  | { type: 'sessions_revoked'; outcome: 'success'; actor: string; count: number;
      reason: 'revoke_others' | 'password_reset' }

type SecurityDenial =
  | { type: 'login'; outcome: 'denied'; reason: 'credentials' | 'rate_limited' | 'workers_busy' }
  | { type: 'authorization_denied'; outcome: 'denied'; actor?: string;
      reason: 'origin' | 'csrf' | 'invalid_session' | 'mfa_required' | 'role' | 'session_not_found' }

async function insertSecurityEvent(db: Pool | PoolClient, requestId: string, event: SecuritySuccess | SecurityDenial) {
  const metadata = {
    ...('reason' in event && { reason: event.reason }),
    ...('sessionId' in event && { sessionId: event.sessionId }),
    ...('count' in event && { count: event.count }),
  }
  await db.query(`insert into museum.security_events (event_type, outcome, actor_user_id, request_id, metadata)
    values ($1, $2, $3, $4, $5)`,
  [event.type, event.outcome, 'actor' in event ? event.actor : null, requestId, metadata])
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
