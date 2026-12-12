import type { FastifyReply, FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import type { createCsrf } from './csrf.js'
import { authorizationDenial, type Session, type SessionRequirement } from './session-authorization.js'
import type { createSessions } from './sessions.js'

// Complete the guarded work before sending a response, so a failed commit cannot report success.
export function createSessionGuard(sessions: ReturnType<typeof createSessions>, csrf: ReturnType<typeof createCsrf>) {
  return async function guard<T>(request: FastifyRequest,
    options: { requirement?: SessionRequirement; mutation?: boolean; relatedUserId?: string },
    action: (session: Session, client: PoolClient, at: Date) => Promise<T>) {
    const context = csrf.fromRequest(request)
    const result = context.digest && await sessions.withSession(context.digest, request.id, async (session, client, at) => {
      const reason = options.mutation && !context.check(session) ? 'csrf' :
        options.requirement && authorizationDenial(session, options.requirement, at)
      if (reason) return { denied: reason, actor: session.user.id } as const
      await sessions.touch(client, session, at)
      return { value: await action(session, client, at) }
    }, options.relatedUserId)
    if (!result) {
      if (context.presented) {
        await sessions.recordDenial(request.ip, request.id,
          { type: 'authorization_denied', outcome: 'denied', reason: 'invalid_session' })
      }
      return { denied: 'invalid_session' } as const
    }
    if (result.denied) {
      await sessions.recordDenial(request.ip, request.id,
        { type: 'authorization_denied', outcome: 'denied', actor: result.actor, reason: result.denied })
    }
    return result
  }
}

export function sendDenial(reply: FastifyReply, reason: 'invalid_session' | 'csrf' | 'mfa_required' | 'mfa_stale' | 'role') {
  if (reason === 'invalid_session') return reply.code(401).send({ code: 'authentication_required' })
  if (reason === 'csrf') return reply.code(403).send({ code: 'csrf_denied' })
  return reply.code(403).send({ code: reason === 'role' ? 'forbidden' : reason })
}
