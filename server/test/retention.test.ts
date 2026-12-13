import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'
import { createAuthRetention, runRetentionBatch } from '../src/auth/retention.js'
import { applyMigrations } from '../src/db/migrations.js'
import { withDockerRun } from './docker-run.js'
import { createIsolatedPostgres } from './postgres.js'

const day = 86_400_000
const at = new Date('2030-03-01T12:00:00.000Z')
const ago = (days: number, offset = 0) => new Date(at.getTime() - days * day + offset)

test('auth retention uses isolated PostgreSQL', { timeout: 60_000 }, async (t) => {
  await withDockerRun(t.signal, (message) => t.diagnostic(message), async (run, signal) => {
    const { client, databaseUrl, confirmTarget } = await createIsolatedPostgres(run, signal, (message) => t.diagnostic(message))
    const pool = new pg.Pool({ connectionString: databaseUrl, statement_timeout: 2000 })
    try {
      await confirmTarget()
      await applyMigrations(databaseUrl)
      async function account(name: string, updated = ago(0), active = false, blocked = false) {
        const { rows: [row] } = await client.query<{ id: string }>(`insert into museum.users
          (email, created_at, updated_at, display_name, password_hash, email_verified_at, blocked_at)
          values ($1, $2::timestamptz, $2, case when $3 then 'Музей' end, case when $3 then 'test-only-hash' end,
            case when $3 then $2::timestamptz end, case when $4 then $2::timestamptz end) returning id`,
        [`${name}@example.test`, updated, active, blocked])
        return row.id
      }
      async function session(user: string, expires: Date, revoked: Date | null = null) {
        const { rows: [row] } = await client.query<{ id: string }>(`insert into museum.sessions
          (user_id,digest,state,created_at,last_seen_at,expires_at,revoked_at)
          values ($1,$2,'authenticated',$3,$3,$4,$5) returning id`,
        [user, randomBytes(32), ago(100), expires, revoked])
        return row.id
      }
      async function token(user: string, expires: Date) {
        const { rows: [row] } = await client.query<{ id: string }>(`insert into museum.user_tokens
          (user_id,purpose,digest,created_at,expires_at,revoked_at)
          values ($1,'verify_email',$2,$3,$4,$3) returning id`, [user, randomBytes(32), ago(40), expires])
        return row.id
      }
      async function event(target: string, occurred: Date) {
        await client.query(`insert into museum.security_events (event_type,outcome,target_user_id,occurred_at)
          values ('fixture','success',$1,$2)`, [target, occurred])
      }

      await t.test('expiry and retention are inclusive and do not remove linked or live data', async () => {
        const active = await account('active', ago(100), true)
        const enrollmentOwner = await account('setup', ago(100), true)
        const pinnedSession = await session(active, ago(30))
        const expiredSetupSession = await session(enrollmentOwner, ago(0, day))
        const stillLive = await session(active, ago(0, 1))
        await session(active, ago(30, 1))
        await session(active, ago(0, day), ago(30))
        await client.query(`insert into museum.mfa_totp_enrollments
          (user_id,session_id,ciphertext,key_version,created_at,expires_at)
          values ($1,$2,$5,1,$6,$7),($3,$4,$5,1,$6,$8)`,
        [active, pinnedSession, enrollmentOwner, expiredSetupSession, Buffer.alloc(29), ago(1), ago(0, 1), at])
        const { rows: [factor] } = await client.query<{ id: string }>(`insert into museum.mfa_totp
          (user_id,ciphertext,key_version,last_used_step) values ($1,$2,1,1) returning id`, [active, Buffer.alloc(29)])
        await client.query('insert into museum.mfa_recovery_codes (factor_id,digest) values ($1,$2)', [factor.id, randomBytes(32)])
        assert.equal(await runRetentionBatch(pool, 'mfa_totp_enrollments', at), 1)
        assert.equal(await runRetentionBatch(pool, 'sessions', at), 1)
        assert.equal((await client.query('select 1 from museum.sessions where id = any($1::uuid[])', [
          [pinnedSession, stillLive, expiredSetupSession],
        ])).rowCount, 3)
        assert.equal((await client.query('select 1 from museum.mfa_totp where id = $1', [factor.id])).rowCount, 1)
        assert.equal((await client.query('select 1 from museum.mfa_recovery_codes where factor_id = $1', [factor.id])).rowCount, 1)

        const oldMailToken = await token(active, ago(30))
        const recentMailToken = await token(active, ago(30))
        const leasedMailToken = await token(active, ago(30))
        const recentToken = await token(active, ago(30, 1)) // Revocation does not shorten the email verification window.
        const { rows: [{ id: liveToken }] } = await client.query<{ id: string }>(`insert into museum.user_tokens
          (user_id,purpose,digest,created_at,expires_at)
          values ($1,'reset_password',$2,$3,$4) returning id`, [active, randomBytes(32), ago(1), ago(0, 1)])
        await client.query(`insert into museum.mail_outbox (token_id,status,completed_at)
          values ($1,'sent',$3),($2,'discarded',$4)`, [oldMailToken, recentMailToken, ago(30), ago(30, 1)])
        await client.query(`insert into museum.mail_outbox (token_id,ciphertext,key_version,lease_id,lease_expires_at)
          values ($1,$2,1,gen_random_uuid(),$3)`, [leasedMailToken, Buffer.alloc(29), ago(0, 1)])
        assert.equal(await runRetentionBatch(pool, 'user_tokens', at), 0)
        assert.equal(await runRetentionBatch(pool, 'mail_outbox', at), 1)
        assert.equal(await runRetentionBatch(pool, 'user_tokens', at), 1)
        assert.equal((await client.query('select 1 from museum.user_tokens where id = any($1::uuid[])', [
          [recentMailToken, leasedMailToken, recentToken, liveToken],
        ])).rowCount, 4)
        assert.equal((await client.query('select 1 from museum.mail_outbox where lease_id is not null')).rowCount, 1)

        const cutGrant = await account('grant-boundary')
        const recentGrant = await account('grant-recent')
        const liveGrant = await account('grant-live')
        await client.query(`insert into museum.mfa_recovery_grants (user_id,method,created_at,expires_at)
          values ($1,'offline',$4,$5),($2,'offline',$4,$6),($3,'offline',$4,$7)`,
        [cutGrant, recentGrant, liveGrant, ago(100), ago(90), ago(90, 1), ago(0, 1)])
        assert.equal(await runRetentionBatch(pool, 'mfa_recovery_grants', at), 1)
        assert.equal((await client.query('select 1 from museum.mfa_recovery_grants where user_id = any($1::uuid[])', [
          [recentGrant, liveGrant],
        ])).rowCount, 2)
      })

      await t.test('dormant accounts preserve blocks, bootstrap, activity and surviving audit references', async () => {
        const removable = await account('dormant', ago(90))
        const young = await account('newer', ago(90, 1))
        const blocked = await account('blocked', ago(100), false, true)
        const bootstrap = await account('bootstrap-reference', ago(100))
        const audited = await account('audit-target', ago(100))
        const linked = await account('recently-requested-token', ago(100))
        const activated = await account('activated', ago(100), true)
        await client.query('update museum.admin_bootstrap set first_admin_user_id = $1, claimed_at = $2 where id = 1',
          [bootstrap, ago(100)])
        await event(audited, ago(90))
        await event(audited, ago(90, 1))
        await token(linked, ago(0, 1))
        assert.equal(await runRetentionBatch(pool, 'security_events', at), 1)
        assert.equal(await runRetentionBatch(pool, 'users', at), 1)
        assert.equal((await client.query('select 1 from museum.users where id = $1', [removable])).rowCount, 0)
        assert.equal((await client.query('select 1 from museum.users where id = any($1::uuid[])', [
          [young, blocked, bootstrap, audited, linked, activated],
        ])).rowCount, 6)
        assert.equal((await client.query('select 1 from museum.security_events where target_user_id = $1', [audited])).rowCount, 1)
        assert.equal(await runRetentionBatch(pool, 'security_events', ago(0, 1)), 1)
        assert.equal(await runRetentionBatch(pool, 'users', at), 1)
      })

      await t.test('workers serialize, skip locked rows, cap rows per batch and can be rerun', async () => {
        await client.query(`insert into museum.auth_rate_limits (action,key_digest,window_start,expires_at)
          select 'fixture', decode(lpad(i::text,64,'0'),'hex'), $1, $2 from generate_series(1,103) i`, [ago(2), ago(1)])
        await client.query(`insert into museum.auth_rate_limits (action,key_digest,window_start,expires_at)
          values ('retain',$1,$2,$3)`, [randomBytes(32), ago(2), ago(1, 1)])
        await client.query('begin')
        try {
          await client.query('select pg_advisory_xact_lock(613187, 2)')
          assert.equal(await runRetentionBatch(pool, 'auth_rate_limits', at), 0)
        } finally {
          await client.query('rollback')
        }

        const changed = await account('concurrently-activated', ago(100))
        const newlyLinked = await account('concurrently-linked', ago(100))
        await client.query('begin')
        try {
          await client.query(`update museum.users set email_verified_at = $2, display_name = 'Музей', password_hash = 'test-only-hash'
            where id = $1`, [changed, at])
          await token(newlyLinked, ago(0, 1))
          await client.query(`update museum.auth_rate_limits set expires_at = $1
            where action = 'fixture' and key_digest = decode(lpad('1',64,'0'),'hex')`, [ago(0, 1)])
          assert.equal(await runRetentionBatch(pool, 'users', at), 0)
          const removed = await Promise.all(Array.from({ length: 3 }, () => runRetentionBatch(pool, 'auth_rate_limits', at)))
          assert.ok(removed.every((count) => count <= 100))
          assert.ok(removed.includes(100))
          const remainder = await runRetentionBatch(pool, 'auth_rate_limits', at)
          assert.equal(removed.reduce((sum, count) => sum + count, remainder), 102)
          await client.query('commit')
        } finally {
          await client.query('rollback')
        }
        assert.equal(await runRetentionBatch(pool, 'auth_rate_limits', at), 0)
        assert.equal(await runRetentionBatch(pool, 'users', at), 0)
        assert.equal((await client.query('select 1 from museum.auth_rate_limits')).rowCount, 2)
        assert.equal((await client.query('select 1 from museum.users where id = any($1::uuid[])', [
          [changed, newlyLinked],
        ])).rowCount, 2)
      })

      await t.test('periodic worker reports bounded lock waits and stops without waiting for the next pass', async () => {
        const reports: { category: string; reason: string }[] = []
        const worker = createAuthRetention(pool, (report) => reports.push(report))
        await client.query(`insert into museum.security_events (event_type,outcome,occurred_at)
          values ('cleanup_fixture','success',clock_timestamp() - interval '90 days')`)
        await client.query('begin')
        try {
          await client.query('lock table museum.mfa_totp_enrollments in access exclusive mode')
          worker.start()
          let remaining = 1
          for (let attempt = 0; attempt < 100 && remaining; attempt++) {
            await delay(20)
            remaining = (await client.query("select 1 from museum.security_events where event_type = 'cleanup_fixture'")).rowCount ?? 0
          }
          assert.equal(remaining, 0)
          assert.deepEqual(reports[0], {
            category: 'mfa_totp_enrollments', reason: 'lock unavailable or lock wait timed out (55P03)',
          })
        } finally {
          await worker.close()
          await client.query('rollback')
        }
      })
    } finally {
      await Promise.all([pool.end(), client.end()])
    }
  })
})
