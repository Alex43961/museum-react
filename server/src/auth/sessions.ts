import type { Pool, PoolClient } from 'pg'
import type { EnabledAuthConfig } from '../auth-config.js'
import { transaction } from '../db/transaction.js'
import { canonicalIp, createToken, isValidEmail } from './identity.js'
import { PasswordCapacityError, type createPasswords } from './passwords.js'
import type { createAuthRateLimits } from './rate-limits.js'
import { createDenialRecorder, recordSecurityEvent } from './security-events.js'
import type { Role, Session } from './session-authorization.js'

type Account = {
  id: string
  email_key: string
  password_hash: string | null
  display_name: string | null
  role: Role
  blocked_at: Date | null
  email_verified_at: Date | null
}
type SessionRow = Omit<Session, 'user' | 'setupMode'> & { user_id: string }
type CsrfCheck = (session: Session | undefined) => boolean

const sessionColumns = 'id, user_id, state, created_at, last_seen_at, expires_at, mfa_verified_at, revoked_at'

function activeAccount(account: Account | undefined): account is Account & { display_name: string; password_hash: string } {
  return Boolean(account?.email_verified_at && account.password_hash && account.display_name && !account.blocked_at)
}

function sessionContext(row: SessionRow, user: Session['user'], setupMode?: Session['setupMode']): Session {
  return {
    id: row.id, state: row.state, created_at: row.created_at, last_seen_at: row.last_seen_at, expires_at: row.expires_at,
    mfa_verified_at: row.mfa_verified_at, revoked_at: row.revoked_at,
    user, setupMode,
  }
}

export async function revokeUserSessions(client: PoolClient, userId: string, at: Date) {
  const result = await client.query(`update museum.sessions set revoked_at = greatest(created_at, $2::timestamptz)
    where user_id = $1 and revoked_at is null`, [userId, at])
  return result.rowCount ?? 0
}

export function createSessions(pool: Pool, config: EnabledAuthConfig, passwords: ReturnType<typeof createPasswords>,
  limits: ReturnType<typeof createAuthRateLimits>, clock?: () => Date) {
  const pendingSeconds = Math.min(config.mfaPendingSeconds, 300)
  const initialSeconds = Math.min(config.mfaInitialSetupSeconds, 3600)
  const recoverySeconds = Math.min(config.mfaRecoverySessionSeconds, 900)
  const privileged = {
    maxSeconds: Math.min(config.privilegedSession.maxSeconds, 8 * 3600),
    idleSeconds: Math.min(config.privilegedSession.idleSeconds, 1800),
  }
  const recordDenial = createDenialRecorder(pool, config.rateLimitSecret)

  function policyFor(role: Role, state: Session['state'], setupMode?: Session['setupMode']) {
    if (state === 'mfa_pending') return { maxSeconds: pendingSeconds, idleSeconds: pendingSeconds }
    if (state === 'mfa_recovery') {
      const seconds = setupMode === 'initial' ? initialSeconds : recoverySeconds
      return { maxSeconds: seconds, idleSeconds: seconds }
    }
    return role === 'user' ? config.userSession : privileged
  }

  async function hasFactor(client: PoolClient, userId: string) {
    return Boolean((await client.query('select 1 from museum.mfa_totp where user_id = $1', [userId])).rowCount)
  }

  async function setupModeFor(client: PoolClient, userId: string, state: Session['state']) {
    if (state === 'mfa_recovery') return await hasFactor(client, userId) ? 'recovery' as const : 'initial' as const
  }

  async function allowsSessionState(client: PoolClient, role: Role, row: SessionRow, at: Date) {
    if (role === 'user') return row.state === 'authenticated' && !row.mfa_verified_at
    if (row.state !== 'authenticated') return true
    return !!row.mfa_verified_at && row.mfa_verified_at <= at && await hasFactor(client, row.user_id)
  }

  function sessionDeadline(role: Role, row: SessionRow, setupMode?: Session['setupMode']) {
    const { maxSeconds, idleSeconds } = policyFor(role, row.state, setupMode)
    return new Date(Math.min(row.expires_at.getTime(), row.created_at.getTime() + maxSeconds * 1000,
      row.last_seen_at.getTime() + idleSeconds * 1000))
  }

  async function now(client: PoolClient) {
    return clock?.() ?? (await client.query<{ now: Date }>('select clock_timestamp() as now')).rows[0].now
  }

  async function responseClock(client: PoolClient) {
    if (clock) return clock
    const at = await now(client)
    const sampled = performance.now()
    // Keep the database time base through commit without a post-commit query.
    return () => new Date(at.getTime() + performance.now() - sampled)
  }

  async function owner(digest: Buffer | undefined) {
    if (!digest) return undefined
    return (await pool.query<{ user_id: string }>(
      'select user_id from museum.sessions where digest = $1 and revoked_at is null', [digest],
    )).rows[0]?.user_id
  }

  async function lockAccounts(client: PoolClient, ids: string[]) {
    const { rows } = await client.query<Account>(`select id, email_key, password_hash, display_name, role,
      blocked_at, email_verified_at from museum.users where id = any($1::uuid[]) order by id for no key update`, [ids])
    return new Map(rows.map((row) => [row.id, row]))
  }

  async function current(client: PoolClient, account: Account | undefined, digest: Buffer, requestId: string) {
    if (!account) return undefined
    const { rows: [row] } = await client.query<SessionRow>(`select ${sessionColumns} from museum.sessions
      where user_id = $1 and digest = $2 and revoked_at is null for update`, [account.id, digest])
    if (!row) return undefined
    // Session expiry and the caller's Fresh MFA check must use time after the row lock.
    const at = await now(client)
    const usableAccount = activeAccount(account) && await allowsSessionState(client, account.role, row, at) ? account : undefined
    const setupMode = usableAccount && await setupModeFor(client, account.id, row.state)
    const deadline = sessionDeadline(account.role, row, setupMode)
    if (!usableAccount || deadline <= at) {
      await client.query(`update museum.sessions set revoked_at = greatest(created_at, $2::timestamptz)
        where id = $1 and revoked_at is null`, [row.id, at])
      await recordSecurityEvent(client, requestId, { type: 'session_revoked', outcome: 'success',
        actor: account.id, sessionId: row.id, reason: usableAccount ? 'expired' : 'account_state' })
      return undefined
    }
    const session = sessionContext(setupMode ? { ...row, expires_at: deadline } : row,
      { id: account.id, role: account.role, displayName: usableAccount.display_name }, setupMode)
    return { session, at }
  }

  async function revoke(client: PoolClient, userId: string, at: Date, id: string, scope: 'only' | 'others') {
    const result = await client.query(`update museum.sessions set revoked_at = greatest(created_at, $2::timestamptz)
      where user_id = $1 and revoked_at is null and ${scope === 'only' ? 'id = $3' : 'id <> $3'}`, [userId, at, id])
    return result.rowCount ?? 0
  }

  async function issue(client: PoolClient, user: Session['user'], state: Session['state'], at: Date, requestId: string) {
    const token = createToken()
    const setupMode = await setupModeFor(client, user.id, state)
    const lifetime = policyFor(user.role, state, setupMode).maxSeconds
    const { rows: [row] } = await client.query<SessionRow>(`insert into museum.sessions
      (user_id, digest, state, created_at, last_seen_at, expires_at, mfa_verified_at)
      values ($1, $2, $3, $4, $4, $4::timestamptz + $5::int * interval '1 second', $6)
      returning ${sessionColumns}`, [user.id, token.digest, state, at, lifetime,
      state === 'authenticated' && user.role !== 'user' ? at : null])
    await recordSecurityEvent(client, requestId,
      { type: 'session_created', outcome: 'success', actor: user.id, sessionId: row.id })
    return { credential: token.text, lifetime, session: sessionContext(row, user, setupMode) }
  }

  return {
    recordDenial,
    issue,
    now,
    responseClock,

    // The guard already holds the active account lock, including for session mutations.
    async hasEnrollmentSession(client: PoolClient, user: Session['user'], id: string, at: Date) {
      const { rows: [row] } = await client.query<SessionRow>(`select ${sessionColumns} from museum.sessions
        where user_id = $1 and id = $2 and revoked_at is null and state in ('mfa_recovery', 'authenticated')`,
      [user.id, id])
      return Boolean(row && sessionDeadline(user.role, row, await setupModeFor(client, user.id, row.state)) > at &&
        await allowsSessionState(client, user.role, row, at))
    },

    async login(email: string, password: string, ip: string, priorDigest: Buffer | undefined, checkCsrf: CsrfCheck,
      requestId: string) {
      const deny = async <Reason extends 'credentials' | 'rate_limited'>(reason: Reason) => {
        await recordDenial(ip, requestId, { type: 'login', outcome: 'denied', reason })
        return { error: reason } as const
      }
      if (!await limits.loginIp(canonicalIp(ip))) return deny('rate_limited')
      const { rows: [candidate] } = await pool.query<{ id: string | null; email_key: string; password_hash: string | null }>(`
        select account.id, account.password_hash, identity.email_key
        from (select lower(btrim($1)) as email_key) identity
        left join museum.users account using (email_key)`, [isValidEmail(email) ? email : ''])
      if (!await limits.loginAccount(candidate.email_key)) return deny('rate_limited')
      let verified: boolean
      try {
        verified = await passwords.verifyLogin(password, candidate.password_hash)
      } catch (error) {
        if (error instanceof PasswordCapacityError) {
          await recordDenial(ip, requestId, { type: 'login', outcome: 'denied', reason: 'workers_busy' })
        }
        throw error
      }
      if (!verified || !candidate.id) return deny('credentials')
      const userId = candidate.id
      const priorOwner = await owner(priorDigest)
      const result = await transaction(pool, async (client) => {
        const accounts = await lockAccounts(client, priorOwner ? [userId, priorOwner] : [userId])
        const account = accounts.get(userId)
        // Reset and account changes serialize here, after Argon2 releases its worker.
        if (!activeAccount(account) || account.password_hash !== candidate.password_hash ||
            account.email_key !== candidate.email_key) {
          return { error: 'credentials' } as const
        }
        const prior = priorOwner && priorDigest
          ? await current(client, accounts.get(priorOwner), priorDigest, requestId) : undefined
        const previous = prior?.session
        if (!checkCsrf(previous)) {
          return { error: 'csrf' } as const
        }
        const at = prior?.at ?? await now(client)
        if (previous) {
          await revoke(client, previous.user.id, at, previous.id, 'only')
          await recordSecurityEvent(client, requestId, { type: 'session_revoked', outcome: 'success',
            actor: previous.user.id, sessionId: previous.id })
        }
        const state = account.role === 'user' ? 'authenticated' : 'mfa_pending'
        const issued = await issue(client, { id: userId, role: account.role, displayName: account.display_name },
          state, at, requestId)
        await recordSecurityEvent(client, requestId,
          { type: 'login', outcome: 'success', actor: userId, sessionId: issued.session.id })
        return issued
      })
      if (!('error' in result)) return result
      if (result.error === 'credentials') return deny('credentials')
      if (result.error === 'csrf') {
        await recordDenial(ip, requestId, { type: 'authorization_denied', outcome: 'denied', reason: 'csrf' })
      }
      return result
    },

    async withSession<T>(digest: Buffer, requestId: string,
      action: (session: Session, client: PoolClient, at: Date) => Promise<T>, relatedUserId?: string) {
      const userId = await owner(digest)
      if (!userId) return undefined
      return transaction(pool, async (client) => {
        const account = (await lockAccounts(client, relatedUserId ? [userId, relatedUserId] : [userId])).get(userId)
        const active = await current(client, account, digest, requestId)
        return active && action(active.session, client, active.at)
      })
    },

    async touch(client: PoolClient, session: Session, at: Date) {
      if (at > session.last_seen_at) {
        await client.query('update museum.sessions set last_seen_at = $2 where id = $1 and revoked_at is null',
          [session.id, at])
      }
    },

    async list(client: PoolClient, session: Session, at: Date) {
      const { maxSeconds, idleSeconds } = policyFor(session.user.role, 'authenticated')
      const { rows } = await client.query<Pick<SessionRow, 'id' | 'created_at' | 'last_seen_at' | 'expires_at'>>(`
        select id, created_at, last_seen_at, least(expires_at, created_at + $3::int * interval '1 second') as expires_at
        from museum.sessions where user_id = $1 and revoked_at is null and state = 'authenticated'
          and (mfa_verified_at is not null) = $5 and expires_at > $2
          and created_at > $2::timestamptz - $3::int * interval '1 second'
          and last_seen_at > $2::timestamptz - $4::int * interval '1 second'
        order by created_at desc, id`, [session.user.id, at, maxSeconds, idleSeconds, session.user.role !== 'user'])
      return rows.map((row) => ({
        id: row.id, current: session.id === row.id,
        createdAt: row.created_at, lastSeenAt: row.last_seen_at, expiresAt: row.expires_at,
      }))
    },
    revoke,
  }
}
