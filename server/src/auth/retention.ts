import { setTimeout as delay } from 'node:timers/promises'
import type { Pool } from 'pg'
import { securityEventsRetentionSeconds } from '../auth-config.js'
import { describeDatabaseError } from '../db/diagnostics.js'
import { transaction } from '../db/transaction.js'

const day = 86_400
const batchSize = 100
const batchesPerPass = 4
const pollMilliseconds = 60_000
const cutoff = `(coalesce($1::timestamptz, transaction_timestamp()) - $2::int * interval '1 second')`

// Remove dependent rows first. Parents explicitly exclude surviving children.
const rules = {
  mfa_totp_enrollments: { seconds: 0, order: 'expires_at', eligible: `entry.expires_at <= ${cutoff}` },
  sessions: {
    seconds: 30 * day,
    order: 'expires_at',
    eligible: `(entry.expires_at <= ${cutoff} or entry.revoked_at <= ${cutoff})
      and not exists (select 1 from museum.mfa_totp_enrollments setting where setting.session_id = entry.id
        and setting.user_id = entry.user_id)`,
  },
  mail_outbox: {
    seconds: 30 * day,
    order: 'completed_at',
    eligible: `entry.status <> 'pending' and entry.lease_id is null and entry.completed_at <= ${cutoff}`,
  },
  user_tokens: {
    seconds: 30 * day,
    order: 'expires_at',
    eligible: `entry.expires_at <= ${cutoff}
      and not exists (select 1 from museum.mail_outbox mail where mail.token_id = entry.id)`,
  },
  auth_rate_limits: { seconds: day, order: 'expires_at', eligible: `entry.expires_at <= ${cutoff}` },
  mfa_recovery_grants: { seconds: 90 * day, order: 'expires_at', eligible: `entry.expires_at <= ${cutoff}` },
  security_events: { seconds: securityEventsRetentionSeconds, order: 'occurred_at', eligible: `entry.occurred_at <= ${cutoff}` },
  users: {
    seconds: 90 * day,
    order: 'created_at',
    eligible: `entry.role = 'user' and entry.email_verified_at is null and entry.password_hash is null
      and entry.blocked_at is null and entry.updated_at <= ${cutoff}
      and not exists (select 1 from museum.admin_bootstrap boot where boot.first_admin_user_id = entry.id)
      and not exists (select 1 from museum.sessions session where session.user_id = entry.id)
      and not exists (select 1 from museum.user_tokens token where token.user_id = entry.id)
      and not exists (select 1 from museum.mfa_totp factor where factor.user_id = entry.id)
      and not exists (select 1 from museum.mfa_recovery_grants grant_row where grant_row.user_id = entry.id)
      and not exists (select 1 from museum.mfa_recovery_grants grant_row where grant_row.approved_by_user_id = entry.id)
      and not exists (select 1 from museum.security_events event where event.actor_user_id = entry.id)
      and not exists (select 1 from museum.security_events event where event.target_user_id = entry.id)`,
  },
} as const

type Category = keyof typeof rules

export async function runRetentionBatch(pool: Pool, category: Category, at?: Date) {
  const { seconds, order, eligible } = rules[category]
  return transaction(pool, async (client) => {
    await client.query("set local lock_timeout = '100ms'; set local statement_timeout = '1s'")
    const { rows: [lock] } = await client.query<{ acquired: boolean }>('select pg_try_advisory_xact_lock(613187, 2) as acquired')
    if (!lock.acquired) return 0

    const { rows } = await client.query<{ row_id: string }>(`select entry.ctid::text as row_id
      from museum.${category} entry where ${eligible}
      order by entry.${order} limit ${batchSize} for update of entry skip locked`, [at ?? null, seconds])
    if (!rows.length) return 0

    // In a fresh statement snapshot, recheck all FK dependents after locking the
    // parent rows. A new child cannot acquire its FK lock until this batch ends.
    const deleted = await client.query(`delete from museum.${category} entry
      where entry.ctid = any($3::tid[]) and ${eligible}`, [at ?? null, seconds, rows.map(({ row_id }) => row_id)])
    return deleted.rowCount ?? 0
  })
}

export function createAuthRetention(pool: Pool, report: (event: { category: Category; reason: string }) => void) {
  const stop = new AbortController()
  let loop: Promise<void> | undefined

  async function run() {
    while (!stop.signal.aborted) {
      for (const category of Object.keys(rules) as Category[]) {
        try {
          for (let batch = 0; batch < batchesPerPass && !stop.signal.aborted; batch++) {
            if (await runRetentionBatch(pool, category) < batchSize) break
          }
        } catch (error) {
          report({ category, reason: describeDatabaseError(error) })
        }
      }
      await delay(pollMilliseconds, undefined, { signal: stop.signal }).catch(() => {})
    }
  }

  return {
    start() {
      loop ??= run()
    },
    async close() {
      stop.abort()
      await loop
    },
  }
}
