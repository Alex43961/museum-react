import { createHmac, timingSafeEqual } from 'node:crypto'
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { EnabledAuthConfig } from '../auth-config.js'
import { createToken, tokenDigest } from './identity.js'
import type { Session } from './session-authorization.js'

export const sessionCookie = '__Host-museum-session'
const anonymousCookie = '__Host-museum-csrf'
const anonymousSeconds = 30 * 60

function readCookie(header: string | undefined, name: string) {
  let value: string | undefined
  for (const part of header?.split(';') ?? []) {
    const pair = part.trim()
    if (!pair.startsWith(`${name}=`)) continue
    const candidate = pair.slice(name.length + 1)
    // Only our own canonical opaque format is accepted; duplicate names are ambiguous.
    if (value || !tokenDigest(candidate)) return null
    value = candidate
  }
  return value
}

export function createCsrf(config: EnabledAuthConfig) {
  const key = createHmac('sha256', config.rateLimitSecret).update('museum:csrf:v1').digest()
  const { secure, httpOnly, sameSite } = config.cookies
  const attributes = `Path=/${secure ? '; Secure' : ''}${httpOnly ? '; HttpOnly' : ''}; SameSite=${sameSite[0].toUpperCase()}${sameSite.slice(1)}`

  function setCookie(reply: FastifyReply, name: string, value: string, maxAge: number) {
    reply.header('Set-Cookie', `${name}=${value}; Max-Age=${maxAge}; ${attributes}`)
  }

  function sign(context: string, secret: string) {
    return createHmac('sha256', key).update(context).update('\0').update(secret).digest('base64url')
  }

  function forSession(session: Session, credential: string) {
    return sign(`session:${session.id}:${session.state}:${session.user.role}`, credential)
  }

  function issueAnonymous(reply: FastifyReply, existing?: string) {
    const secret = existing ?? createToken().text
    if (!existing) setCookie(reply, anonymousCookie, secret, anonymousSeconds)
    return sign('anonymous', secret)
  }

  return {
    fromRequest(request: FastifyRequest) {
      const credential = readCookie(request.headers.cookie, sessionCookie)
      const anonymous = readCookie(request.headers.cookie, anonymousCookie)
      return {
        presented: credential !== undefined,
        digest: credential ? tokenDigest(credential) : undefined,
        issue(reply: FastifyReply, session: Session | undefined, recover: boolean) {
          if (session && credential) return forSession(session, credential)
          // Ordinary requests may finish after a concurrent login has set a new cookie.
          if (recover && credential !== undefined) setCookie(reply, sessionCookie, '', 0)
          return issueAnonymous(reply, anonymous ?? undefined)
        },
        check(session: Session | undefined) {
          const actual = request.headers['x-csrf-token']
          if (typeof actual !== 'string' || actual.length !== 43 || !/^[A-Za-z0-9_-]+$/u.test(actual)) return false
          const expected = session && credential ? forSession(session, credential) : anonymous && sign('anonymous', anonymous)
          return Boolean(expected && timingSafeEqual(Buffer.from(actual), Buffer.from(expected)))
        },
      }
    },
    login(reply: FastifyReply, session: Session, credential: string, lifetime: number) {
      setCookie(reply, sessionCookie, credential, lifetime)
      setCookie(reply, anonymousCookie, '', 0)
      return forSession(session, credential)
    },
    logout(reply: FastifyReply) {
      setCookie(reply, sessionCookie, '', 0)
      return issueAnonymous(reply)
    },
  }
}
