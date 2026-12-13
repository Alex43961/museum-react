import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import type { EnabledAuthConfig } from '../auth-config.js'
import type { createCsrf } from './csrf.js'
import { bodySchema } from './http.js'
import { createMfa } from './mfa.js'
import type { createAuthRateLimits } from './rate-limits.js'
import type { createRecoveryGrants } from './recovery-grants.js'
import type { Session, SessionRequirement } from './session-authorization.js'
import { sendDenial, type createSessionGuard } from './session-guard.js'
import type { createSessions } from './sessions.js'

const roles = ['editor', 'admin'] as const
const pending = { state: 'mfa_pending', roles } as const
const full = { state: 'authenticated', roles } as const
const empty = { schema: bodySchema({}), bodyLimit: 1024 }
const codeBody = { schema: bodySchema({ code: { type: 'string', maxLength: 80 } }), bodyLimit: 1024 }

export function registerMfaRoutes(app: FastifyInstance, config: EnabledAuthConfig, sessions: ReturnType<typeof createSessions>,
  csrf: ReturnType<typeof createCsrf>, guard: ReturnType<typeof createSessionGuard>, limits: ReturnType<typeof createAuthRateLimits>,
  grants: ReturnType<typeof createRecoveryGrants>) {
  const mfa = createMfa(config, sessions, grants)
  const freshMfaSeconds = Math.min(config.mfaFreshSeconds, 300)
  const enrollment = { state: ['mfa_recovery', 'authenticated'], roles, freshMfaSeconds } as const
  const fresh = { ...full, freshMfaSeconds }

  function rotated(reply: FastifyReply, issued: Awaited<ReturnType<typeof sessions.issue>>) {
    const { session } = issued
    return {
      state: session.state,
      ...(session.state === 'authenticated' && { user: session.user }),
      ...(session.state === 'mfa_recovery' && {
        expiresAt: session.expires_at, setupMode: session.setupMode, serverTime: session.created_at,
      }),
      csrfToken: csrf.login(reply, session, issued.credential, issued.lifetime),
    }
  }

  async function attempt<T>(request: FastifyRequest, reply: FastifyReply, requirement: SessionRequirement,
    action: (client: PoolClient, session: Session, at: Date) => Promise<T | undefined>,
    send: (value: T) => unknown = (value) => value) {
    const result = await guard(request, { requirement, mutation: true }, async (session, client, at) => {
      if (!await limits.mfa(client, session.user.id, session.id)) return { error: 'rate_limited' } as const
      const value = await action(client, session, at)
      return value === undefined ? { error: 'invalid_mfa' } as const : { value }
    })
    if (result.denied) return sendDenial(reply, result.denied)
    const checked = result.value
    if (!checked.error) return send(checked.value)
    await sessions.recordDenial(request.ip, request.id, { type: 'mfa', outcome: 'denied', reason: checked.error })
    if (checked.error === 'rate_limited') {
      return reply.header('Retry-After', config.rateLimits.windowSeconds).code(429).send({ code: checked.error })
    }
    return reply.code(403).send({ code: checked.error })
  }

  app.post('/auth/mfa/enroll', empty, async (request, reply) => {
    const result = await guard(request, { requirement: enrollment, mutation: true },
      (session, client, at) => mfa.enroll(client, session, at, request.id))
    if (result.denied) return sendDenial(reply, result.denied)
    return result.value ?? reply.code(409).send({ code: 'mfa_enrollment_in_progress' })
  })
  app.post<{ Body: { code: string } }>('/auth/mfa/enroll/confirm', codeBody, (request, reply) =>
    attempt(request, reply, enrollment,
      (client, session, at) => mfa.confirm(client, session, at, request.id, request.body.code),
      (issued) => ({ ...rotated(reply, issued), recoveryCodes: issued.recoveryCodes })))
  app.post<{ Body: { code: string } }>('/auth/mfa/verify', codeBody, (request, reply) =>
    attempt(request, reply, pending,
      (client, session, at) => mfa.verify(client, session, at, request.id, request.body.code),
      (issued) => 'refreshed' in issued ? issued : rotated(reply, issued)))
  app.post<{ Body: { code: string } }>('/auth/mfa/reauth', codeBody, (request, reply) =>
    attempt(request, reply, full,
      (client, session, at) => mfa.verify(client, session, at, request.id, request.body.code),
      () => reply.code(204).send()))

  app.post<{ Body: { code: string; method: 'backup_code' | 'grant' } }>('/auth/mfa/recover', {
    schema: bodySchema({ code: { type: 'string', maxLength: 80 }, method: { enum: ['backup_code', 'grant'] } }),
    bodyLimit: 1024,
  }, (request, reply) => attempt(request, reply, pending,
    (client, session, at) => mfa.recover(client, session, at, request.id, request.body.method, request.body.code),
    (issued) => rotated(reply, issued)))
  app.post('/auth/mfa/recovery-codes/regenerate', empty, (request, reply) =>
    attempt(request, reply, fresh, (client, session, at) => mfa.regenerate(client, session, at, request.id)))
}
