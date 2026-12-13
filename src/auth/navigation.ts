import type { Role, Session } from './api.ts'

export function sessionHome(session: Session) {
  if (session.state === 'mfa_pending' || session.state === 'mfa_recovery') return '/mfa'
  return '/account'
}

export function roleAllows(actual: Role, required?: Role) {
  return required === undefined || actual === required
}

export function protectedAccess(session: Session | { state: 'loading' | 'unavailable' | 'guest' }, role?: Role) {
  if (session.state !== 'authenticated') return session.state
  return roleAllows(session.user.role, role) ? 'allowed' : 'forbidden'
}
