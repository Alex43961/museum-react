import type { Pool } from 'pg'
import type { readAuthConfig } from '../auth-config.js'
import { transaction } from '../db/transaction.js'
import { createToken } from './identity.js'
import type { createMailContent, TokenPurpose } from './mail-content.js'
import type { createPasswords } from './passwords.js'
import { recordSecurityEvent } from './security-events.js'

type Account = { id: string; blocked_at: Date | null; email_verified_at: Date | null }
type IssuePurpose = 'register' | 'resend' | 'reset'
const maxLiveTokens = 3

export function createAccounts(
  pool: Pool,
  config: ReturnType<typeof readAuthConfig>,
  mail: ReturnType<typeof createMailContent>,
  passwords: ReturnType<typeof createPasswords>,
) {
  return {
    async issue(email: string, action: IssuePurpose) {
      const purpose: TokenPurpose = action === 'reset' ? 'reset_password' : 'verify_email'
      const lifetime = action === 'reset' ? config.passwordResetSeconds : config.emailVerificationSeconds

      await transaction(pool, async (client) => {
        const lockAccount = async () => (await client.query<Account>(`
          select id, blocked_at, email_verified_at from museum.users
          where email_key = lower(btrim($1)) for update
        `, [email])).rows[0]
        let user = await lockAccount()
        if (!user && action === 'register') {
          // A cleanup may have removed a dormant account just before the lock.
          await client.query(`insert into museum.users (email) values ($1)
            on conflict (email_key) do nothing`, [email])
          user = await lockAccount()
        }
        if (!user || user.blocked_at || Boolean(user.email_verified_at) !== (purpose === 'reset_password')) return

        // Revoked verification tokens still anchor the original window.
        const window = await client.query<{ count: number; deadline: string | null }>(`
          select (count(*) filter (where consumed_at is null and revoked_at is null))::int as count,
            max(expires_at)::text as deadline
          from museum.user_tokens
          where user_id = $1 and purpose = $2 and expires_at > statement_timestamp()
        `, [user.id, purpose])
        const { count, deadline } = window.rows[0]
        if (count >= maxLiveTokens || (action === 'resend' && !deadline)) return

        const token = createToken()
        const inserted = await client.query<{ id: string }>(`
          insert into museum.user_tokens (user_id, purpose, digest, created_at, expires_at)
          select $1, $2, $3, statement_timestamp(), coalesce($5::timestamptz,
            statement_timestamp() + $4::int * interval '1 second')
          where $5::timestamptz is null or $5::timestamptz > statement_timestamp()
          returning id
        `, [user.id, purpose, token.digest, lifetime, purpose === 'verify_email' ? deadline : null])
        if (!inserted.rows[0]) return
        const tokenId = inserted.rows[0].id
        const { ciphertext, keyVersion } = mail.encrypt(token.text, tokenId)
        await client.query('insert into museum.mail_outbox (token_id, ciphertext, key_version) values ($1, $2, $3)',
          [tokenId, ciphertext, keyVersion])
      })
    },

    async changePassword(purpose: TokenPurpose, digest: Buffer, password: string, requestId: string, displayName?: string) {
      const found = await pool.query<{ user_id: string }>(`
        select token.user_id from museum.user_tokens token join museum.users account on account.id = token.user_id
        where token.digest = $1 and token.purpose = $2 and token.consumed_at is null and token.revoked_at is null
          and token.expires_at > statement_timestamp() and account.blocked_at is null
          and (account.email_verified_at is not null) = ($2 = 'reset_password')
      `, [digest, purpose])
      const userId = found.rows[0]?.user_id
      if (!userId) return false
      // Expensive work must not hold a database connection or serialize account writes.
      const hash = await passwords.hash(password)
      return transaction(pool, async (client) => {
        const found = await client.query<Account>(`
          select id, blocked_at, email_verified_at from museum.users where id = $1 for update
        `, [userId])
        const user = found.rows[0]
        if (!user || user.blocked_at || Boolean(user.email_verified_at) !== (purpose === 'reset_password')) return false

        const claimed = await client.query(`
          update museum.user_tokens set consumed_at = statement_timestamp()
          where digest = $1 and purpose = $2 and user_id = $3 and consumed_at is null
            and revoked_at is null and expires_at > statement_timestamp()
        `, [digest, purpose, userId])
        if (claimed.rowCount !== 1) return false

        if (purpose === 'verify_email') {
          await client.query(`
            update museum.users set password_hash = $2, display_name = $3,
              email_verified_at = statement_timestamp(), updated_at = statement_timestamp() where id = $1
          `, [userId, hash, displayName])
        } else {
          await client.query('update museum.users set password_hash = $2, updated_at = statement_timestamp() where id = $1',
            [userId, hash])
          const revoked = await client.query(`update museum.sessions
            set revoked_at = greatest(created_at, statement_timestamp()) where user_id = $1 and revoked_at is null`, [userId])
          await recordSecurityEvent(client, requestId, { type: 'sessions_revoked', outcome: 'success',
            actor: userId, reason: 'password_reset', count: revoked.rowCount ?? 0 })
        }
        await client.query(`
          update museum.user_tokens set revoked_at = statement_timestamp()
          where user_id = $1 and purpose = $2 and consumed_at is null and revoked_at is null
        `, [userId, purpose])
        return true
      })
    },
  }
}
