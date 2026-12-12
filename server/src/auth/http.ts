import { isIP } from 'node:net'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { PasswordCapacityError } from './passwords.js'

export function configureAuthHttp(app: FastifyInstance, origin: string, onOriginDenied?: (request: FastifyRequest) => Promise<void>) {
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    reply.header('Referrer-Policy', 'no-referrer')
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return
    // A form cannot attach the required non-simple header. No cross-origin CORS is enabled.
    if (request.headers.origin !== origin || request.headers['x-museum-request'] !== '1') {
      await onOriginDenied?.(request)
      return reply.code(403).send({ code: 'request_origin_denied' })
    }
    if (!isIP(request.ip) || request.ip.includes('%')) return reply.code(400).send({ code: 'invalid_input' })
    if (request.method !== 'DELETE' &&
        request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      return reply.code(415).send({ code: 'unsupported_media_type' })
    }
  })
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof PasswordCapacityError) {
      return reply.header('Retry-After', '1').code(503).send({ code: 'password_workers_busy' })
    }
    const status = error instanceof Error && 'statusCode' in error ? error.statusCode : undefined
    if (status === 413) return reply.code(413).send({ code: 'request_too_large' })
    if (status === 415) return reply.code(415).send({ code: 'unsupported_media_type' })
    if (status === 400) return reply.code(400).send({ code: 'invalid_input' })
    app.log.warn('Auth request could not be completed')
    return reply.code(503).send({ code: 'auth_unavailable' })
  })
}

export function bodySchema(properties: Record<string, object>) {
  return { body: { type: 'object', additionalProperties: false, required: Object.keys(properties), properties } }
}
