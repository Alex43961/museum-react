import { createHmac } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { readAuthConfig } from '../auth-config.js'

export function createAuthRateLimits(pool: Pool, rates: ReturnType<typeof readAuthConfig>['rateLimits'], secret: Buffer) {
  const rateKey = createHmac('sha256', secret).update('museum:auth-rate-limits:v1').digest()

  async function hit(action: string, value: string, limit: number, db: Pool | PoolClient = pool) {
    const digest = createHmac('sha256', rateKey).update(value).digest()
    const result = await db.query(`
      insert into museum.auth_rate_limits as counter (action, key_digest, window_start, expires_at)
      select $1, $2, starts_at, starts_at + duration
      from (select date_bin($3::int * interval '1 second', statement_timestamp(), 'epoch') as starts_at,
        $3::int * interval '1 second' as duration) window_bounds
      on conflict (action, key_digest, window_start) do update set hits = counter.hits + 1
      where counter.hits < $4
      returning hits
    `, [action, digest, rates.windowSeconds, limit])
    return result.rowCount === 1
  }

  return {
    async mfa(client: PoolClient, userId: string, sessionId: string) {
      return await hit('mfa:account', userId, rates.mfaPerAccount, client) &&
        await hit('mfa:session', sessionId, rates.mfaPerSession, client)
    },
    loginIp: (ip: string) => hit('login:ip', ip, rates.loginPerIp),
    loginAccount: (emailKey: string) => hit('login:account', emailKey, rates.loginPerAccount),
    mailIp: (ip: string) => hit('mail:ip', ip, rates.mailPerIp),
    mailAddress: (address: string, recovery: boolean) =>
      hit(recovery ? 'mail:reset:address' : 'mail:verify:address', address.toLowerCase(), rates.mailPerAddress),
    tokenIp: (ip: string) => hit('token:ip', ip, rates.tokenPerIp),
  }
}
