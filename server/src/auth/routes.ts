import { isIP } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import type { FastifyInstance } from 'fastify'
import type { createAccounts } from './accounts.js'
import { isValidEmail, tokenDigest } from './identity.js'
import { authLanding, landingCsp } from './landing.js'
import { isValidPassword, PasswordCapacityError, passwordMaxLength, passwordMinLength } from './passwords.js'
import type { createAuthRateLimits } from './rate-limits.js'

const email = { type: 'string', minLength: 3, maxLength: 254 }
const token = { type: 'string', minLength: 43, maxLength: 43 }
const password = { type: 'string', minLength: passwordMinLength, maxLength: passwordMaxLength }
const displayName = { type: 'string', minLength: 1, maxLength: 80 }

function schema(properties: Record<string, object>) {
  return { body: { type: 'object', additionalProperties: false, required: Object.keys(properties), properties } }
}

export function registerAuthRoutes(app: FastifyInstance, options: {
  prefix: string
  origin: string
  accounts: ReturnType<typeof createAccounts>
  limits: ReturnType<typeof createAuthRateLimits>
  windowSeconds: number
}) {
  const { prefix, origin, accounts, limits, windowSeconds } = options
  app.register(async (auth) => {
    auth.addHook('onRequest', async (request, reply) => {
      reply.header('Cache-Control', 'no-store')
      reply.header('Referrer-Policy', 'no-referrer')
      if (request.method !== 'POST') return
      // A form cannot attach the required non-simple header. No cross-origin CORS is enabled.
      if (request.headers.origin !== origin || request.headers['x-museum-request'] !== '1') {
        return reply.code(403).send({ code: 'request_origin_denied' })
      }
      if (!isIP(request.ip) || request.ip.includes('%')) return reply.code(400).send({ code: 'invalid_input' })
      if (request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
        return reply.code(415).send({ code: 'unsupported_media_type' })
      }
    })

    auth.setErrorHandler((error, _request, reply) => {
      if (error instanceof PasswordCapacityError) {
        return reply.header('Retry-After', '1').code(503).send({ code: 'password_workers_busy' })
      }
      const status = error instanceof Error && 'statusCode' in error ? error.statusCode : undefined
      if (status === 413) return reply.code(413).send({ code: 'request_too_large' })
      if (status === 400) return reply.code(400).send({ code: 'invalid_input' })
      auth.log.warn('Auth request could not be completed')
      return reply.code(503).send({ code: 'auth_unavailable' })
    })

    for (const [path, action] of [
      ['/auth/register', 'register'], ['/auth/email/resend', 'resend'], ['/auth/password/forgot', 'reset'],
    ] as const) {
      auth.post<{ Body: { email: string } }>(path, { schema: schema({ email }), bodyLimit: 2048 }, async (request, reply) => {
        const started = performance.now()
        if (!await limits.mailIp(request.ip)) {
          return reply.header('Retry-After', windowSeconds).code(429).send({ code: 'rate_limited' })
        }
        const { email } = request.body
        if (!isValidEmail(email)) return reply.code(400).send({ code: 'invalid_input' })
        if (await limits.mailAddress(email, action === 'reset')) await accounts.issue(email, action)
        // Normalize the common fast paths without holding a transaction open.
        await delay(Math.max(0, 125 - (performance.now() - started)))
        return reply.code(202).send({ status: 'accepted' })
      })
    }

    for (const [path, purpose] of [
      ['/auth/email/confirm', 'verify_email'], ['/auth/password/reset', 'reset_password'],
    ] as const) {
      const verify = purpose === 'verify_email'
      auth.get(path, async (_request, reply) => reply.header('Content-Security-Policy', landingCsp)
        .header('X-Content-Type-Options', 'nosniff').type('text/html; charset=utf-8').send(authLanding(verify)))
      auth.post<{ Body: { token: string; password: string; displayName?: string } }>(path, {
        schema: schema(verify ? { token, password, displayName } : { token, password }),
        bodyLimit: 4096,
      }, async (request, reply) => {
        if (!await limits.tokenIp(request.ip)) {
          return reply.header('Retry-After', windowSeconds).code(429).send({ code: 'rate_limited' })
        }
        const { token, password } = request.body
        const name = request.body.displayName?.trim()
        if (!isValidPassword(password) || (verify && (!name || /[\p{Cc}\p{Cs}]/u.test(name)))) {
          return reply.code(400).send({ code: 'invalid_input' })
        }
        const digest = tokenDigest(token)
        if (!digest || !await accounts.changePassword(purpose, digest, password, name)) {
          return reply.code(400).send({ code: 'invalid_token' })
        }
        return reply.code(204).send()
      })
    }
  }, { prefix })
}
