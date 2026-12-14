import { sql } from 'drizzle-orm'
import {
  bigint, check, customType, foreignKey, index, integer, jsonb, pgSchema, primaryKey, text,
  timestamp, unique, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core'

export const museum = pgSchema('museum')

const date = (name: string) => timestamp(name, { withTimezone: true })
const bytes = customType<{ data: Buffer }>({ dataType: () => 'bytea' })

export const userRole = museum.enum('user_role', ['user', 'editor', 'admin'])
export const userTokenPurpose = museum.enum('user_token_purpose', ['verify_email', 'reset_password'])
export const sessionState = museum.enum('session_state', ['mfa_pending', 'mfa_recovery', 'authenticated'])
export const mfaRecoveryMethod = museum.enum('mfa_recovery_method', ['identity_verified_by_admin', 'offline'])
export const mailOutboxStatus = museum.enum('mail_outbox_status', ['pending', 'sent', 'discarded'])

export const users = museum.table('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  email: text('email').notNull(),
  emailKey: text('email_key').notNull().generatedAlwaysAs(() => sql`lower(btrim("email"))`),
  displayName: text('display_name'),
  role: userRole('role').notNull().default('user'),
  passwordHash: text('password_hash'),
  emailVerifiedAt: date('email_verified_at'),
  blockedAt: date('blocked_at'),
  createdAt: date('created_at').notNull().defaultNow(),
  updatedAt: date('updated_at').notNull().defaultNow(),
}, (table) => [
  unique('users_email_key_unique').on(table.emailKey),
  index('users_created_id_idx').on(table.createdAt, table.id),
  check('users_email_length', sql`${table.email} = btrim(${table.email}) and octet_length(${table.email}) between 3 and 254`),
  check('users_email_no_whitespace_or_controls', sql`${table.email} COLLATE "C" !~ U&'[\\0001-\\0020\\007F-\\009F\\00A0\\1680\\2000-\\200A\\2028\\2029\\202F\\205F\\3000\\FEFF]'`),
  check('users_display_name_length', sql`${table.displayName} = btrim(${table.displayName}) and char_length(${table.displayName}) between 1 and 80`),
  check('users_activation_state', sql`
    (${table.emailVerifiedAt} is null and ${table.passwordHash} is null and ${table.role} = 'user')
    or (${table.emailVerifiedAt} is not null and ${table.passwordHash} is not null
      and ${table.passwordHash} <> '' and ${table.displayName} is not null)
  `),
])

export const userTokens = museum.table('user_tokens', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  purpose: userTokenPurpose('purpose').notNull(),
  digest: bytes('digest').notNull(),
  createdAt: date('created_at').notNull().defaultNow(),
  expiresAt: date('expires_at').notNull(),
  consumedAt: date('consumed_at'),
  revokedAt: date('revoked_at'),
}, (table) => [
  unique('user_tokens_digest_unique').on(table.digest),
  index('user_tokens_user_purpose_idx').on(table.userId, table.purpose),
  index('user_tokens_expiry_idx').on(table.expiresAt),
  check('user_tokens_digest_size', sql`octet_length(${table.digest}) = 32`),
  check('user_tokens_lifetime', sql`
    ${table.expiresAt} > ${table.createdAt}
    and (${table.consumedAt} is null or ${table.consumedAt} >= ${table.createdAt} and ${table.consumedAt} < ${table.expiresAt})
    and (${table.revokedAt} is null or ${table.revokedAt} >= ${table.createdAt})
    and (${table.consumedAt} is null or ${table.revokedAt} is null)
  `),
])

export const sessions = museum.table('sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  digest: bytes('digest').notNull(),
  state: sessionState('state').notNull(),
  createdAt: date('created_at').notNull().defaultNow(),
  lastSeenAt: date('last_seen_at').notNull().defaultNow(),
  expiresAt: date('expires_at').notNull(),
  mfaVerifiedAt: date('mfa_verified_at'),
  revokedAt: date('revoked_at'),
}, (table) => [
  unique('sessions_digest_unique').on(table.digest),
  unique('sessions_id_user_unique').on(table.id, table.userId),
  index('sessions_user_active_idx').on(table.userId, table.createdAt).where(sql`${table.revokedAt} is null`),
  index('sessions_user_idx').on(table.userId),
  index('sessions_expiry_idx').on(table.expiresAt),
  check('sessions_digest_size', sql`octet_length(${table.digest}) = 32`),
  check('sessions_lifetime', sql`
    ${table.expiresAt} > ${table.createdAt}
    and ${table.lastSeenAt} >= ${table.createdAt} and ${table.lastSeenAt} < ${table.expiresAt}
    and (${table.revokedAt} is null or ${table.revokedAt} >= ${table.createdAt})
    and (${table.mfaVerifiedAt} is null or
      (${table.state} = 'authenticated' and ${table.mfaVerifiedAt} >= ${table.createdAt}
        and ${table.mfaVerifiedAt} < ${table.expiresAt}))
  `),
])

export const mfaTotp = museum.table('mfa_totp', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  ciphertext: bytes('ciphertext').notNull(),
  keyVersion: integer('key_version').notNull(),
  confirmedAt: date('confirmed_at').notNull().defaultNow(),
  lastUsedStep: bigint('last_used_step', { mode: 'bigint' }).notNull(),
}, (table) => [
  unique('mfa_totp_user_unique').on(table.userId),
  check('mfa_totp_secret_envelope', sql`${table.keyVersion} > 0 and octet_length(${table.ciphertext}) >= 29`),
  check('mfa_totp_step_nonnegative', sql`${table.lastUsedStep} >= 0`),
])

// Pending setup is scoped to a session and does not change the confirmed factor.
export const mfaTotpEnrollments = museum.table('mfa_totp_enrollments', {
  userId: uuid('user_id').primaryKey(),
  sessionId: uuid('session_id').notNull(),
  ciphertext: bytes('ciphertext').notNull(),
  keyVersion: integer('key_version').notNull(),
  createdAt: date('created_at').notNull().defaultNow(),
  expiresAt: date('expires_at').notNull(),
}, (table) => [
  foreignKey({
    name: 'mfa_totp_enrollment_session_user_fk',
    columns: [table.sessionId, table.userId],
    foreignColumns: [sessions.id, sessions.userId],
  }).onDelete('cascade'),
  index('mfa_totp_enrollment_session_idx').on(table.sessionId, table.userId),
  index('mfa_totp_enrollment_expiry_idx').on(table.expiresAt),
  check('mfa_totp_enrollment_envelope', sql`${table.keyVersion} > 0 and octet_length(${table.ciphertext}) >= 29`),
  check('mfa_totp_enrollment_lifetime', sql`${table.expiresAt} > ${table.createdAt}`),
])

export const mfaRecoveryCodes = museum.table('mfa_recovery_codes', {
  factorId: uuid('factor_id').notNull().references(() => mfaTotp.id, { onDelete: 'cascade' }),
  digest: bytes('digest').notNull(),
  createdAt: date('created_at').notNull().defaultNow(),
  consumedAt: date('consumed_at'),
}, (table) => [
  primaryKey({ columns: [table.factorId, table.digest] }),
  check('mfa_recovery_code_digest_size', sql`octet_length(${table.digest}) = 32`),
  check('mfa_recovery_code_consumed_at', sql`${table.consumedAt} >= ${table.createdAt}`),
])

// These grants are server-side decisions after identity verification, not email tokens.
export const mfaRecoveryGrants = museum.table('mfa_recovery_grants', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  approvedByUserId: uuid('approved_by_user_id').references(() => users.id, { onDelete: 'restrict' }),
  method: mfaRecoveryMethod('method').notNull(),
  createdAt: date('created_at').notNull().defaultNow(),
  expiresAt: date('expires_at').notNull(),
  consumedAt: date('consumed_at'),
  revokedAt: date('revoked_at'),
}, (table) => [
  uniqueIndex('mfa_recovery_grants_one_open_idx').on(table.userId)
    .where(sql`${table.consumedAt} is null and ${table.revokedAt} is null`),
  index('mfa_recovery_grants_user_idx').on(table.userId),
  index('mfa_recovery_grants_approver_idx').on(table.approvedByUserId),
  index('mfa_recovery_grants_expiry_idx').on(table.expiresAt),
  check('mfa_recovery_grant_approver', sql`
    (${table.method} = 'offline' and ${table.approvedByUserId} is null)
    or (${table.method} = 'identity_verified_by_admin' and ${table.approvedByUserId} is not null
      and ${table.approvedByUserId} <> ${table.userId})
  `),
  check('mfa_recovery_grant_lifetime', sql`
    ${table.expiresAt} > ${table.createdAt}
    and (${table.consumedAt} is null or ${table.consumedAt} >= ${table.createdAt} and ${table.consumedAt} < ${table.expiresAt})
    and (${table.revokedAt} is null or ${table.revokedAt} >= ${table.createdAt})
    and (${table.consumedAt} is null or ${table.revokedAt} is null)
  `),
])

export const authRateLimits = museum.table('auth_rate_limits', {
  action: text('action').notNull(),
  keyDigest: bytes('key_digest').notNull(),
  windowStart: date('window_start').notNull(),
  expiresAt: date('expires_at').notNull(),
  hits: integer('hits').notNull().default(1),
}, (table) => [
  primaryKey({ columns: [table.action, table.keyDigest, table.windowStart] }),
  index('auth_rate_limits_expiry_idx').on(table.expiresAt),
  check('auth_rate_limits_values', sql`
    char_length(${table.action}) between 1 and 80 and octet_length(${table.keyDigest}) = 32
    and ${table.hits} > 0 and ${table.expiresAt} > ${table.windowStart}
  `),
])

export const securityEvents = museum.table('security_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  eventType: text('event_type').notNull(),
  outcome: text('outcome', { enum: ['success', 'denied', 'failure'] }).notNull(),
  actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  targetUserId: uuid('target_user_id').references(() => users.id, { onDelete: 'set null' }),
  requestId: text('request_id'),
  metadata: jsonb('metadata').$type<Record<string, string | number | boolean | null>>().notNull().default({}),
  occurredAt: date('occurred_at').notNull().defaultNow(),
}, (table) => [
  index('security_events_time_idx').on(table.occurredAt, table.id),
  index('security_events_target_time_idx').on(table.targetUserId, table.occurredAt),
  index('security_events_actor_idx').on(table.actorUserId),
  check('security_events_type_length', sql`char_length(${table.eventType}) between 1 and 80`),
  check('security_events_outcome', sql`${table.outcome} in ('success', 'denied', 'failure')`),
  check('security_events_metadata', sql`jsonb_typeof(${table.metadata}) = 'object'`),
])

export const mailOutbox = museum.table('mail_outbox', {
  id: uuid('id').defaultRandom().primaryKey(),
  tokenId: uuid('token_id').notNull().references(() => userTokens.id, { onDelete: 'cascade' }),
  status: mailOutboxStatus('status').notNull().default('pending'),
  ciphertext: bytes('ciphertext'),
  keyVersion: integer('key_version'),
  attemptCount: integer('attempt_count').notNull().default(0),
  createdAt: date('created_at').notNull().defaultNow(),
  nextAttemptAt: date('next_attempt_at').notNull().defaultNow(),
  leaseId: uuid('lease_id'),
  leaseExpiresAt: date('lease_expires_at'),
  completedAt: date('completed_at'),
}, (table) => [
  unique('mail_outbox_token_unique').on(table.tokenId),
  index('mail_outbox_pending_idx').on(table.nextAttemptAt, table.id).where(sql`${table.status} = 'pending'`),
  index('mail_outbox_completed_idx').on(table.completedAt)
    .where(sql`${table.status} <> 'pending' and ${table.leaseId} is null`),
  check('mail_outbox_state', sql`
    (${table.status} = 'pending' and ${table.completedAt} is null and ${table.ciphertext} is not null
      and ${table.keyVersion} is not null and ${table.keyVersion} > 0 and octet_length(${table.ciphertext}) >= 29)
    or (${table.status} <> 'pending' and ${table.completedAt} is not null
      and ${table.ciphertext} is null and ${table.keyVersion} is null and ${table.leaseId} is null)
  `),
  check('mail_outbox_lease', sql`(${table.leaseId} is null) = (${table.leaseExpiresAt} is null)`),
  check('mail_outbox_attempts_nonnegative', sql`${table.attemptCount} >= 0`),
])

export const adminBootstrap = museum.table('admin_bootstrap', {
  id: integer('id').primaryKey(),
  // Kept as a historical identifier even if the original administrator is removed later.
  firstAdminUserId: uuid('first_admin_user_id'),
  claimedAt: date('claimed_at'),
  protectedAt: date('protected_at'),
  revision: bigint('revision', { mode: 'bigint' }).notNull().default(sql`0`),
}, (table) => [
  check('admin_bootstrap_singleton', sql`${table.id} = 1`),
  check('admin_bootstrap_claim', sql`(${table.firstAdminUserId} is null) = (${table.claimedAt} is null)`),
])
