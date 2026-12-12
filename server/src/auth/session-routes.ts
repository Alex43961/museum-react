import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import type { EnabledAuthConfig } from '../auth-config.js'
import { createCsrf } from './csrf.js'
import { bodySchema, configureAuthHttp } from './http.js'
import { recordSecurityEvent } from './security-events.js'
import { authorizationDenial, type Session, type SessionRequirement } from './session-authorization.js'
import type { createSessions } from './sessions.js'

type Sessions = ReturnType<typeof createSessions>
type Csrf = ReturnType<typeof createCsrf>
const emptyBody = { schema: bodySchema({}), bodyLimit: 1024 }
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu

function identity(session: Session) {
  return session.state === 'authenticated' ? { state: session.state, user: session.user } : { state: session.state }
}

// Complete the guarded work before sending a response, so a failed commit cannot report success.
export function createSessionGuard(sessions: Sessions, csrf: Csrf) {
  return async function guard<T>(request: FastifyRequest,
    options: { requirement?: SessionRequirement; mutation?: boolean },
    action: (session: Session, client: PoolClient, at: Date) => Promise<T>) {
    const context = csrf.fromRequest(request)
    const result = context.digest && await sessions.withSession(context.digest, request.id, async (session, client, at) => {
      const reason = options.mutation && !context.check(session) ? 'csrf' :
        options.requirement && authorizationDenial(session, options.requirement)
      if (reason) return { denied: reason, actor: session.user.id } as const
      await sessions.touch(client, session, at)
      return { value: await action(session, client, at) }
    })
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

function sendDenial(reply: FastifyReply, reason: 'invalid_session' | 'csrf' | 'mfa_required' | 'role') {
  if (reason === 'invalid_session') return reply.code(401).send({ code: 'authentication_required' })
  if (reason === 'csrf') return reply.code(403).send({ code: 'csrf_denied' })
  return reply.code(403).send({ code: reason === 'role' ? 'forbidden' : reason })
}

export function registerSessionRoutes(app: FastifyInstance, config: EnabledAuthConfig, sessions: Sessions) {
  const csrf = createCsrf(config)
  const guard = createSessionGuard(sessions, csrf)
  const full = { requirement: { state: 'authenticated' } } as const
  const mutation = { ...full, mutation: true }
  const originDenied = (request: FastifyRequest) => sessions.recordDenial(request.ip, request.id,
    { type: 'authorization_denied', outcome: 'denied', reason: 'origin' })
  app.register(async (auth) => {
    configureAuthHttp(auth, config.publicOrigin, originDenied)

    auth.get('/auth/csrf', async (request, reply) => {
      if (request.headers.origin !== undefined && request.headers.origin !== config.publicOrigin) {
        await originDenied(request)
        return reply.code(403).send({ code: 'request_origin_denied' })
      }
      const context = csrf.fromRequest(request)
      const session = context.digest
        ? await sessions.withSession(context.digest, request.id, async (session) => session) : undefined
      if (!session && context.presented) {
        await sessions.recordDenial(request.ip, request.id,
          { type: 'authorization_denied', outcome: 'denied', reason: 'invalid_session' })
      }
      const recover = request.method === 'GET' && request.headers['x-museum-recover-session'] === '1'
      return { csrfToken: context.issue(reply, session, recover) }
    })

    auth.get('/auth/me', async (request, reply) => {
      const result = await guard(request, {}, async (session) => identity(session))
      return result.denied ? sendDenial(reply, result.denied) : result.value
    })

    auth.post<{ Body: { email: string; password: string } }>('/auth/login', {
      schema: bodySchema({ email: { type: 'string' }, password: { type: 'string' } }),
      bodyLimit: 4096,
    }, async (request, reply) => {
      const context = csrf.fromRequest(request)
      const session = context.digest
        ? await sessions.withSession(context.digest, request.id, async (session) => session) : undefined
      if (!context.check(session)) {
        await sessions.recordDenial(request.ip, request.id,
          { type: 'authorization_denied', outcome: 'denied', reason: 'csrf' })
        return sendDenial(reply, 'csrf')
      }
      const { email, password } = request.body
      const result = await sessions.login(email, password, request.ip, context.digest, context.check, request.id)
      if (result.error === 'rate_limited') {
        return reply.header('Retry-After', config.rateLimits.windowSeconds).code(429).send({ code: 'rate_limited' })
      }
      if (result.error === 'credentials') return reply.code(401).send({ code: 'invalid_credentials' })
      if (result.error === 'csrf') return sendDenial(reply, 'csrf')
      return { ...identity(result.session), csrfToken: csrf.login(reply, result.session, result.credential, result.lifetime) }
    })

    auth.post('/auth/logout', emptyBody, async (request, reply) => {
      const result = await guard(request, { mutation: true }, async (session, client, at) => {
        await sessions.revoke(client, session.user.id, at, session.id, 'only')
        await recordSecurityEvent(client, request.id,
          { type: 'logout', outcome: 'success', actor: session.user.id, sessionId: session.id })
      })
      return result.denied ? sendDenial(reply, result.denied) : { csrfToken: csrf.logout(reply) }
    })

    auth.get('/me/sessions', async (request, reply) => {
      const result = await guard(request, full, (session, client, at) => sessions.list(client, session, at))
      return result.denied ? sendDenial(reply, result.denied) : { sessions: result.value }
    })

    auth.delete<{ Params: { id: string } }>('/me/sessions/:id', { bodyLimit: 1024 }, async (request, reply) => {
      const { id } = request.params
      const result = await guard(request, mutation, async (session, client, at) => {
        const revoked = id.length === 36 && uuid.test(id) && await sessions.revoke(client, session.user.id, at, id, 'only')
        if (!revoked) return { found: false, actor: session.user.id } as const
        await recordSecurityEvent(client, request.id,
          { type: 'session_revoked', outcome: 'success', actor: session.user.id, sessionId: id.toLowerCase() })
        return { found: true, current: session.id === id.toLowerCase() } as const
      })
      if (result.denied) return sendDenial(reply, result.denied)
      if (!result.value.found) {
        await sessions.recordDenial(request.ip, request.id, { type: 'authorization_denied', outcome: 'denied',
          actor: result.value.actor, reason: 'session_not_found' })
        return reply.code(404).send({ code: 'session_not_found' })
      }
      if (result.value.current) csrf.logout(reply)
      return reply.code(204).send()
    })

    auth.post('/me/sessions/revoke-others', emptyBody, async (request, reply) => {
      const result = await guard(request, mutation, async (session, client, at) => {
        const count = await sessions.revoke(client, session.user.id, at, session.id, 'others')
        if (count) {
          await recordSecurityEvent(client, request.id, {
            type: 'sessions_revoked', outcome: 'success', actor: session.user.id, count, reason: 'revoke_others',
          })
        }
        return count
      })
      return result.denied ? sendDenial(reply, result.denied) : { revoked: result.value }
    })
  }, { prefix: config.apiPrefix })
}
