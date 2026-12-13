import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import type { EnabledAuthConfig } from '../auth-config.js'
import type { createCsrf } from './csrf.js'
import { bodySchema } from './http.js'
import { isUuid, uuidPattern } from './identity.js'
import { revokeOpenGrants, type createRecoveryGrants } from './recovery-grants.js'
import { recordSecurityEvent } from './security-events.js'
import { permissions, type Role, type Session } from './session-authorization.js'
import { sendDenial, type createSessionGuard } from './session-guard.js'
import { revokeUserSessions } from './sessions.js'

type Params = { id: string }
type UserView = {
  id: string; email: string; displayName: string | null; role: Role
  emailVerifiedAt: Date | null; blockedAt: Date | null; createdAt: Date
}

const userFields = `id, email, display_name as "displayName", role, email_verified_at as "emailVerifiedAt",
  blocked_at as "blockedAt", created_at as "createdAt"`
const params = { type: 'object', required: ['id'],
  properties: { id: { type: 'string', minLength: 36, maxLength: 36, pattern: uuidPattern } } }
const empty = { schema: { ...bodySchema({}), params }, bodyLimit: 1024 }
const grantIdSchema = { type: 'string', minLength: 36, maxLength: 36, pattern: uuidPattern }
const grantPath = '/admin/users/:id/mfa/recovery-grants'

function recoveryDenial(target: UserView, session: Session) {
  if (target.id === session.user.id) return { error: 'self_change_forbidden' } as const
  if (target.blockedAt) return { error: 'account_blocked' } as const
  if (target.role !== 'editor' || !target.emailVerifiedAt) return { error: 'recovery_not_allowed' } as const
}

export function registerAdminRoutes(app: FastifyInstance, config: EnabledAuthConfig, csrf: ReturnType<typeof createCsrf>,
  guard: ReturnType<typeof createSessionGuard>, grants: ReturnType<typeof createRecoveryGrants>) {
  const requirement = permissions.manageUsers
  const fresh = { ...requirement, freshMfaSeconds: Math.min(config.mfaFreshSeconds, 300) }

  async function change<T>(request: FastifyRequest<{ Params: Params }>, reply: FastifyReply,
    action: (client: PoolClient, session: Session, target: UserView, at: Date) => Promise<T>) {
    const targetId = request.params.id.toLowerCase()
    try {
      const result = await guard(request, { mutation: true, requirement: fresh, relatedUserId: targetId },
        async (session, client, at) => {
          const { rows: [target] } = await client.query<UserView>(
            `select ${userFields} from museum.users where id = $1`, [targetId])
          return target ? { value: await action(client, session, target, at) } : { missing: true } as const
        })
      if (result.denied) return sendDenial(reply, result.denied)
      if (result.value.missing) return reply.code(404).send({ code: 'user_not_found' })
      return result.value.value
    } catch (error) {
      if (error instanceof Error && 'constraint' in error && error.constraint === 'last_active_admin') {
        return reply.code(409).send({ code: 'last_active_admin' })
      }
      throw error
    }
  }

  async function revokeAccess(client: PoolClient, target: UserView, at: Date, losesAdminAccess: boolean) {
    await revokeOpenGrants(client, target.id, at, losesAdminAccess)
    await client.query('delete from museum.mfa_totp_enrollments where user_id = $1', [target.id])
    return revokeUserSessions(client, target.id, at)
  }

  app.get<{ Querystring: { limit?: string; after?: string } }>('/admin/users', async (request, reply) => {
    const { limit = '25', after } = request.query
    const result = await guard(request, { requirement }, async (_session, client) => {
      if (typeof limit !== 'string' || !/^(?:[1-9]|[1-4]\d|50)$/u.test(limit) ||
        (after !== undefined && (typeof after !== 'string' || !isUuid(after)))) return undefined
      const size = Number(limit)
      const { rows } = await client.query<UserView>(`select ${userFields} from museum.users
        where $1::uuid is null or id > $1::uuid order by id limit $2`, [after ?? null, size + 1])
      const users = rows.slice(0, size)
      return { users, next: rows.length > size ? users[users.length - 1].id : null }
    })
    if (result.denied) return sendDenial(reply, result.denied)
    return result.value ?? reply.code(400).send({ code: 'invalid_input' })
  })

  app.get<{ Params: Params }>('/admin/users/:id', { schema: { params } }, async (request, reply) => {
    const result = await guard(request, { requirement }, async (_session, client, at) => {
      const { rows: [user] } = await client.query<UserView>(
        `select ${userFields} from museum.users where id = $1`, [request.params.id])
      if (!user) return undefined
      const { rows: [grant] } = user.role === 'editor' && user.emailVerifiedAt && !user.blockedAt
        ? await client.query<{ id: string; expiresAt: Date }>(`select id, expires_at as "expiresAt"
          from museum.mfa_recovery_grants where user_id = $1 and method = 'identity_verified_by_admin'
          and consumed_at is null and revoked_at is null and created_at <= $2 and expires_at > $2`, [user.id, at])
        : { rows: [] }
      return { user, recoveryGrant: grant ? { ...grant, serverTime: at } : null }
    })
    if (result.denied) return sendDenial(reply, result.denied)
    return result.value ?? reply.code(404).send({ code: 'user_not_found' })
  })

  app.patch<{ Params: Params; Body: { role: Role } }>('/admin/users/:id/role', {
    schema: { ...bodySchema({ role: { enum: ['user', 'editor', 'admin'] } }), params }, bodyLimit: 1024,
  }, async (request, reply) => {
    const role = request.body.role
    const result = await change(request, reply, async (client, session, target, at) => {
      if (target.id === session.user.id) return { error: 'self_change_forbidden' } as const
      if (target.blockedAt) return { error: 'account_blocked' } as const
      if (!target.emailVerifiedAt && role !== 'user') return { error: 'account_not_activated' } as const
      if (target.role === role) return { revoked: 0 }
      await client.query('update museum.users set role = $2, updated_at = $3 where id = $1', [target.id, role, at])
      const revoked = await revokeAccess(client, target, at, target.role === 'admin')
      await recordSecurityEvent(client, request.id,
        { type: 'user_role_changed', outcome: 'success', actor: session.user.id, target: target.id, count: revoked, role })
      return { revoked }
    })
    if ('error' in result) return reply.code(result.error === 'self_change_forbidden' ? 403 : 409).send({ code: result.error })
    return result
  })

  app.patch<{ Params: Params; Body: { blocked: boolean } }>('/admin/users/:id/status', {
    schema: { ...bodySchema({ blocked: { type: 'boolean' } }), params }, bodyLimit: 1024,
  }, async (request, reply) => {
    const { blocked } = request.body
    const result = await change(request, reply, async (client, session, target, at) => {
      if (target.id === session.user.id && blocked) return { error: 'self_change_forbidden' } as const
      if (Boolean(target.blockedAt) === blocked) return { revoked: 0 }
      await client.query('update museum.users set blocked_at = $2, updated_at = $3 where id = $1',
        [target.id, blocked ? at : null, at])
      const revoked = await revokeAccess(client, target, at, blocked && target.role === 'admin')
      if (blocked) {
        await client.query(`update museum.user_tokens set revoked_at = greatest(created_at, $2::timestamptz)
          where user_id = $1 and consumed_at is null and revoked_at is null`, [target.id, at])
      }
      await recordSecurityEvent(client, request.id, {
        type: blocked ? 'user_blocked' : 'user_unblocked', outcome: 'success',
        actor: session.user.id, target: target.id, count: revoked,
      })
      return { revoked }
    })
    if ('error' in result) return reply.code(403).send({ code: result.error })
    return result
  })

  app.post<{ Params: Params }>('/admin/users/:id/sessions/revoke', empty, async (request, reply) => {
    const result = await change(request, reply, async (client, session, target, at) => {
      const revoked = await revokeUserSessions(client, target.id, at)
      if (revoked) {
        await recordSecurityEvent(client, request.id, { type: 'admin_sessions_revoked', outcome: 'success',
          actor: session.user.id, target: target.id, count: revoked })
      }
      return { revoked, self: session.user.id === target.id }
    })
    if (!('revoked' in result)) return result
    return { revoked: result.revoked, ...(result.self && { csrfToken: csrf.logout(reply) }) }
  })

  app.post<{ Params: Params; Body: { identityVerified: true } }>(grantPath, {
    schema: { ...bodySchema({ identityVerified: { const: true } }), params }, bodyLimit: 1024,
  }, async (request, reply) => {
    const result = await change(request, reply, async (client, session, target, at) => {
      const denial = recoveryDenial(target, session)
      if (denial) return denial
      const grant = await grants.issue(client, target.id, session.user.id, at, request.id)
      return grant ?? { error: 'recovery_grant_exists' } as const
    })
    if ('error' in result) return reply.code(result.error === 'self_change_forbidden' ? 403 : 409).send({ code: result.error })
    return result
  })

  for (const replace of [false, true]) {
    app.post<{ Params: Params; Body: { grantId: string; identityVerified?: true } }>(`${grantPath}/${replace ? 'replace' : 'revoke'}`, {
      schema: { ...bodySchema(replace ? { grantId: grantIdSchema, identityVerified: { const: true } } : { grantId: grantIdSchema }), params },
      bodyLimit: 1024,
    }, async (request, reply) => {
      const result = await change(request, reply, async (client, session, target, at) => {
        const denial = recoveryDenial(target, session)
        if (denial) return denial
        const revoked = await grants.revoke(client, target.id, request.body.grantId, session.user.id, at, request.id)
        if (!revoked) return { error: 'recovery_grant_changed' } as const
        if (!replace) return { revoked: true }
        const grant = await grants.issue(client, target.id, session.user.id, at, request.id)
        if (!grant) throw new Error('Recovery grant replacement conflict')
        return grant
      })
      if ('error' in result) return reply.code(result.error === 'self_change_forbidden' ? 403 : 409).send({ code: result.error })
      return result
    })
  }
}
