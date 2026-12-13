import type { userRole } from '../db/schema.js'

export type Role = (typeof userRole.enumValues)[number]

export type Session = {
  id: string
  state: 'authenticated' | 'mfa_pending' | 'mfa_recovery'
  created_at: Date
  last_seen_at: Date
  expires_at: Date
  mfa_verified_at: Date | null
  setupMode?: 'initial' | 'recovery'
  revoked_at: Date | null
  user: { id: string; role: Role; displayName: string }
}

export type SessionRequirement = {
  state: Session['state'] | readonly Session['state'][]
  roles?: readonly Role[]
  freshMfaSeconds?: number
}

export const permissions = {
  ownAccount: { state: 'authenticated' },
  comment: { state: 'authenticated' },
  manageContent: { state: 'authenticated', roles: ['editor'] },
  moderateComments: { state: 'authenticated', roles: ['editor'] },
  manageUsers: { state: 'authenticated', roles: ['admin'] },
} as const satisfies Record<string, SessionRequirement>

export function authorizationDenial(session: Session, requirement: SessionRequirement, now = new Date()) {
  const states = typeof requirement.state === 'string' ? [requirement.state] : requirement.state
  if (!states.includes(session.state)) {
    return states.includes('authenticated') ? 'mfa_required' : 'invalid_session'
  }
  if (session.state === 'authenticated' && session.user.role !== 'user' &&
    (!session.mfa_verified_at || session.mfa_verified_at > now)) return 'mfa_required'
  if (requirement.roles && !requirement.roles.includes(session.user.role)) return 'role'
  if (session.state === 'authenticated' && requirement.freshMfaSeconds !== undefined &&
    !hasFreshMfa(session, now, requirement.freshMfaSeconds)) return 'mfa_stale'
}

export function hasFreshMfa(session: Session, now: Date, maxAgeSeconds: number) {
  if (session.state !== 'authenticated' || !session.mfa_verified_at) return false
  const age = now.getTime() - session.mfa_verified_at.getTime()
  return age >= 0 && age < maxAgeSeconds * 1000
}
