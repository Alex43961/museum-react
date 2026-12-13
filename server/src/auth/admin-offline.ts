import type { Pool } from 'pg'
import { transaction } from '../db/transaction.js'
import { revokeOpenGrants, type createRecoveryGrants } from './recovery-grants.js'
import { recordSecurityEvent } from './security-events.js'
import type { Role } from './session-authorization.js'

type Target = { database: string; systemId: string }
export type OfflineOperation = 'bootstrap' | 'grant-recovery'

export class OfflineAdminError extends Error {}

export async function runOfflineAdmin(pool: Pool, expected: Target, operation: OfflineOperation, userId: string,
  grants: ReturnType<typeof createRecoveryGrants>, requestId: string) {
  return transaction(pool, async (client) => {
    const { rows: [target] } = await client.query<Target>(`select current_database() as database,
      system_identifier::text as "systemId" from pg_control_system()`)
    if (target?.database !== expected.database || target.systemId !== expected.systemId) {
      throw new OfflineAdminError('Target database or cluster does not match the confirmation.')
    }

    // Acquire the account lock before the singleton, as the deferred protection trigger does.
    const { rows: [account] } = await client.query<{ role: Role; active: boolean }>(`select role,
      (email_verified_at is not null and password_hash is not null and display_name is not null
        and blocked_at is null) as active
      from museum.users where id = $1 for no key update`, [userId])
    if (!account?.active) throw new OfflineAdminError('The target must be an active, verified account.')
    if (operation === 'bootstrap') {
      const { rows: [bootstrap] } = await client.query<{ claimed_at: Date | null; protected_at: Date | null }>(
        'select claimed_at, protected_at from museum.admin_bootstrap where id = 1 for no key update')
      if (!bootstrap || bootstrap.claimed_at || bootstrap.protected_at ||
        (await client.query("select 1 from museum.users where role = 'admin' limit 1")).rowCount) {
        throw new OfflineAdminError('Administrator bootstrap is already claimed or unavailable.')
      }
    } else if (account.role !== 'admin') {
      throw new OfflineAdminError('Offline recovery is only available for administrators.')
    }

    const { rows: [{ now: at }] } = await client.query<{ now: Date }>('select clock_timestamp() as now')
    if (operation === 'bootstrap') {
      await client.query("update museum.users set role = 'admin', updated_at = $2 where id = $1", [userId, at])
      await client.query('update museum.admin_bootstrap set first_admin_user_id = $1, claimed_at = $2 where id = 1', [userId, at])
      await revokeOpenGrants(client, userId, at)
    }

    const grant = await grants.issue(client, userId.toLowerCase(), null, at, requestId)
    if (!grant) throw new OfflineAdminError('An unexpired recovery grant already exists.')
    if (operation === 'bootstrap') {
      await recordSecurityEvent(client, requestId,
        { type: 'admin_bootstrap', outcome: 'success', actor: null, target: userId, count: grant.revoked })
    }
    return { grant: grant.grant, expiresAt: grant.expiresAt, revoked: grant.revoked }
  })
}
