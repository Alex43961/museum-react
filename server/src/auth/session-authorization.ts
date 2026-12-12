import type { userRole } from '../db/schema.js'

export type Role = (typeof userRole.enumValues)[number]

export type Session = {
  id: string
  state: 'authenticated' | 'mfa_pending' | 'mfa_recovery'
  created_at: Date
  last_seen_at: Date
  expires_at: Date
  mfa_verified_at: Date | null
  revoked_at: Date | null
  user: { id: string; role: Role; displayName: string }
}

export type SessionRequirement = { state: 'authenticated' | 'mfa_pending'; roles?: readonly Role[] }

export function authorizationDenial(session: Session, requirement: SessionRequirement) {
  if (session.state !== requirement.state) {
    return requirement.state === 'authenticated' ? 'mfa_required' : 'invalid_session'
  }
  if (requirement.roles && !requirement.roles.includes(session.user.role)) return 'role'
}

export function hasFreshMfa(session: Session, now: Date, maxAgeSeconds: number) {
  if (session.state !== 'authenticated' || !session.mfa_verified_at) return false
  const age = now.getTime() - session.mfa_verified_at.getTime()
  return age >= 0 && age < maxAgeSeconds * 1000
}
