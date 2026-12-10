import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Pool } from 'pg'
import { isValidEmail } from './identity.js'
import type { createMailContent, MailDelivery, TokenPurpose } from './mail-content.js'

const maxAttempts = 5
const leaseSeconds = 60
const pollMilliseconds = 1_000

type Claim = { id: string; attempt_count: number; exhausted: boolean }
type Delivery = { token_id: string; ciphertext: Buffer; key_version: number; purpose: TokenPurpose; email: string }
type Outcome = {
  state: 'sent' | 'discarded' | 'retry_scheduled' | 'lease_lost' | 'processing_failed'
  category: 'none' | 'attempts_exhausted' | 'ineligible' | 'invalid_envelope' | 'smtp_failure' | 'lease_lost' | 'database_failure'
}

export function createMailOutbox(
  pool: Pool, content: ReturnType<typeof createMailContent>, delivery: MailDelivery,
  report: (event: Outcome & { mailId: string | null; attempt: number | null }) => void,
) {
  const stop = new AbortController()
  let loop: Promise<void> | undefined

  function outcome(applied: boolean, state: Outcome['state'], category: Outcome['category']): Outcome {
    return applied ? { state, category } : { state: 'lease_lost', category: 'lease_lost' }
  }

  async function finish(id: string, lease: string, status: 'sent' | 'discarded', category: Outcome['category']) {
    // Only the worker that completes the current lease may revoke its token.
    const result = await pool.query(`
      with finished as (
        update museum.mail_outbox set status = $3, completed_at = statement_timestamp(),
          ciphertext = null, key_version = null, lease_id = null, lease_expires_at = null
        where id = $1 and lease_id = $2 and status = 'pending' and lease_expires_at > clock_timestamp()
        returning token_id, completed_at
      ), revoked as (
        update museum.user_tokens token set revoked_at = finished.completed_at
        from finished
        where $3 = 'discarded' and token.id = finished.token_id
          and token.consumed_at is null and token.revoked_at is null and token.expires_at > clock_timestamp()
      )
      select token_id from finished
    `, [id, lease, status])
    return outcome(result.rowCount === 1, status, category)
  }

  async function processOne() {
    const lease = randomUUID()
    const claimed = await pool.query<Claim>(`
      with candidate as (
        select mail.id, mail.attempt_count from museum.mail_outbox mail
        join museum.user_tokens token on token.id = mail.token_id
        where mail.status = 'pending'
          and (mail.lease_expires_at is null or mail.lease_expires_at <= statement_timestamp())
          and (mail.next_attempt_at <= statement_timestamp() or token.expires_at <= statement_timestamp()
            or token.consumed_at is not null or token.revoked_at is not null)
        order by mail.next_attempt_at, mail.id limit 1 for update of mail skip locked
      )
      update museum.mail_outbox mail set lease_id = $1,
        lease_expires_at = statement_timestamp() + $2::int * interval '1 second',
        attempt_count = case when candidate.attempt_count < $3 then candidate.attempt_count + 1 else candidate.attempt_count end
      from candidate where mail.id = candidate.id
      returning mail.id, mail.attempt_count, (candidate.attempt_count >= $3) as exhausted
    `, [lease, leaseSeconds, maxAttempts])
    const row = claimed.rows[0]
    if (!row) return false
    try {
      const result = await processClaim(row, lease)
      report({ mailId: row.id, attempt: row.attempt_count, ...result })
    } catch {
      report({ mailId: row.id, attempt: row.attempt_count, state: 'processing_failed', category: 'database_failure' })
      return false
    }
    return true
  }

  async function processClaim(row: Claim, lease: string): Promise<Outcome> {
    if (row.exhausted) {
      return finish(row.id, lease, 'discarded', 'attempts_exhausted')
    }

    const eligible = await pool.query<Delivery>(`
      select mail.token_id, mail.ciphertext, mail.key_version, token.purpose, account.email
      from museum.mail_outbox mail join museum.user_tokens token on token.id = mail.token_id
      join museum.users account on account.id = token.user_id
      where mail.id = $1 and mail.lease_id = $2 and mail.lease_expires_at > statement_timestamp()
        and token.expires_at > statement_timestamp() and token.consumed_at is null and token.revoked_at is null
        and account.blocked_at is null
        and (account.email_verified_at is not null) = (token.purpose = 'reset_password')
    `, [row.id, lease])
    const message = eligible.rows[0]
    if (!message || !isValidEmail(message.email)) {
      return finish(row.id, lease, 'discarded', 'ineligible')
    }

    let category: Outcome['category'] = 'invalid_envelope'
    try {
      const decoded = content.message(message.email, message.purpose, message.token_id, message.ciphertext, message.key_version)
      category = 'smtp_failure'
      await delivery.send(decoded)
    } catch {
      if (row.attempt_count >= maxAttempts) {
        return finish(row.id, lease, 'discarded', category)
      }
      const backoffSeconds = 15 * 2 ** (row.attempt_count - 1)
      const retry = await pool.query(`
        update museum.mail_outbox set lease_id = null, lease_expires_at = null,
          next_attempt_at = statement_timestamp() + $3::int * interval '1 second'
        where id = $1 and lease_id = $2 and status = 'pending' and lease_expires_at > clock_timestamp()
      `, [row.id, lease, backoffSeconds])
      return outcome(retry.rowCount === 1, 'retry_scheduled', category)
    }
    return finish(row.id, lease, 'sent', 'none')
  }

  async function run() {
    let nextCleanup = 0
    while (!stop.signal.aborted) {
      try {
        if (Date.now() >= nextCleanup) {
          await pool.query(`
            with expired as (
              select action, key_digest, window_start from museum.auth_rate_limits
              where expires_at <= statement_timestamp() order by expires_at limit 1000 for update skip locked
            )
            delete from museum.auth_rate_limits using expired
            where auth_rate_limits.action = expired.action and auth_rate_limits.key_digest = expired.key_digest
              and auth_rate_limits.window_start = expired.window_start
          `)
          nextCleanup = Date.now() + 60_000
        }
        if (!stop.signal.aborted && await processOne()) continue
      } catch {
        report({ mailId: null, attempt: null, state: 'processing_failed', category: 'database_failure' })
      }
      await delay(pollMilliseconds, undefined, { signal: stop.signal }).catch(() => {})
    }
  }

  return {
    processOne,
    start() {
      loop ??= run()
    },
    async close() {
      stop.abort()
      await loop
      delivery.close?.()
    },
  }
}
