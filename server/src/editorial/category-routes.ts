import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { EnabledAuthConfig } from '../auth-config.js'
import { createCsrf } from '../auth/csrf.js'
import { configureAuthHttp } from '../auth/http.js'
import { permissions } from '../auth/session-authorization.js'
import { createSessionGuard, sendDenial } from '../auth/session-guard.js'
import type { createSessions } from '../auth/sessions.js'
import { describeDatabaseError } from '../db/diagnostics.js'
import {
  categoryId, categoryListInput, ContentError, createInput, deleteInput, reorderInput, updateInput,
  visibilityInput, type CategoryCommand,
} from './category-input.js'
import { executeCategoryCommand, getCategory, listCategories } from './category-store.js'
import { createCategoryLimits } from './category-limits.js'

type CategoryRequest = FastifyRequest<{ Params: { id: string } }>

export function registerCategoryRoutes(app: FastifyInstance, config: EnabledAuthConfig,
  sessions: ReturnType<typeof createSessions>, allowDeletingUnlinkedCategories: boolean) {
  const guard = createSessionGuard(sessions, createCsrf(config))
  const requirement = { requirement: permissions.manageContent }
  const json = { bodyLimit: 32 * 1024 }
  const limit = createCategoryLimits()

  function sendError(request: FastifyRequest, reply: FastifyReply, error: unknown) {
    if (error instanceof ContentError) {
      if (error.retryAfter !== undefined) reply.header('Retry-After', String(error.retryAfter))
      return reply.code(error.status).send({ code: error.code, ...(error.details && { details: error.details }) })
    }
    request.log.warn({ reason: describeDatabaseError(error) }, 'Category request could not be completed')
    return reply.header('Retry-After', '1').code(503).send({ code: 'content_unavailable' })
  }

  async function mutate(request: FastifyRequest, reply: FastifyReply, parse: () => CategoryCommand) {
    try {
      // The parser runs before acquiring a session or catalog lock. It does not read any resource.
      const command = parse()
      const result = await guard(request, { ...requirement, mutation: true }, async (session, client) => {
        limit(session.user.id, 'write')
        if (command.operation === 'category_delete' && !allowDeletingUnlinkedCategories) {
          throw new ContentError(503, 'content_unavailable')
        }
        await client.query("set local lock_timeout = '1s'")
        return executeCategoryCommand(client, command, {
          userId: session.user.id,
          expiresAt: new Date(Math.min(session.expires_at.getTime(),
            session.created_at.getTime() + Math.min(config.privilegedSession.maxSeconds, 8 * 3600) * 1000)),
          requestId: request.id,
        })
      })
      if (result.denied) return sendDenial(reply, result.denied)
      const receipt = result.value
      if (receipt.http_status === 204) return reply.code(204).send()
      if (receipt.http_status === 201) {
        reply.header('Location', `${config.apiPrefix}/editor/categories/${receipt.resource_id}`)
      }
      return reply.code(receipt.http_status).send(receipt.result)
    } catch (error) {
      return sendError(request, reply, error)
    }
  }

  app.register(async (editor) => {
    configureAuthHttp(editor, config.publicOrigin, (request) => sessions.recordDenial(request.ip, request.id,
      { type: 'authorization_denied', outcome: 'denied', reason: 'origin' }))

    editor.get('/', async (request, reply) => {
      try {
        const query = categoryListInput(request.query)
        const result = await guard(request, requirement, async (session, client) => {
          limit(session.user.id, query.q ? 'search' : 'read')
          return listCategories(client, query)
        })
        return result.denied ? sendDenial(reply, result.denied) : result.value
      } catch (error) {
        return sendError(request, reply, error)
      }
    })

    editor.get('/:id', async (request: CategoryRequest, reply) => {
      try {
        const id = categoryId(request.params.id)
        const result = await guard(request, requirement, async (session, client) => {
          limit(session.user.id, 'read')
          return getCategory(client, id)
        })
        return result.denied ? sendDenial(reply, result.denied) : result.value
      } catch (error) {
        return sendError(request, reply, error)
      }
    })

    editor.post('/', json, (request, reply) => mutate(request, reply, () => createInput(request.body)))
    editor.post('/reorder', json, (request, reply) => mutate(request, reply, () => reorderInput(request.body)))
    editor.patch('/:id', json, (request: CategoryRequest, reply) =>
      mutate(request, reply, () => updateInput(categoryId(request.params.id), request.body)))
    editor.patch('/:id/visibility', json, (request: CategoryRequest, reply) =>
      mutate(request, reply, () => visibilityInput(categoryId(request.params.id), request.body)))
    editor.delete<{ Params: { id: string } }>('/:id', {
      onRequest: async (request, reply) => {
        // Reject a body before Fastify chooses a content-type parser, including chunked uploads.
        if (request.headers['transfer-encoding'] !== undefined || Number(request.headers['content-length'] ?? 0) !== 0) {
          return reply.code(400).send({ code: 'invalid_input' })
        }
      },
    }, (request: CategoryRequest, reply) => mutate(request, reply, () => deleteInput(categoryId(request.params.id), request.query)))
  }, { prefix: `${config.apiPrefix}/editor/categories` })
}
