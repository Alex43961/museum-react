import assert from 'node:assert/strict'
import pg from 'pg'
import type { createIsolatedPostgres } from './postgres.js'

export async function verifyAuthSchema({
  client, confirmTarget, databaseUrl,
}: Awaited<ReturnType<typeof createIsolatedPostgres>>) {
  await confirmTarget()
  const bootstrap = 'select id, first_admin_user_id, claimed_at, protected_at from museum.admin_bootstrap'
  assert.deepEqual((await client.query(bootstrap)).rows, [
    { id: 1, first_admin_user_id: null, claimed_at: null, protected_at: null },
  ])
  await assert.rejects(client.query('insert into museum.admin_bootstrap (id) values (2)'), {
    constraint: 'admin_bootstrap_singleton',
  })

  const firstAdmin = await client.query<{ id: string }>(`
    insert into museum.users (email, display_name, role, email_verified_at, password_hash)
    values ('one@example.test', 'One', 'admin', now(), 'test-fixture')
    returning id
  `)
  const first = firstAdmin.rows[0].id
  assert.equal((await client.query(bootstrap)).rows[0].protected_at, null)
  await assert.rejects(client.query('update museum.admin_bootstrap set first_admin_user_id = $1', [first]), {
    constraint: 'admin_bootstrap_claim',
  })
  await client.query('update museum.admin_bootstrap set first_admin_user_id = $1, claimed_at = now()', [first])

  const secondAdmin = await client.query<{ id: string }>(`
    insert into museum.users (email, display_name, role, email_verified_at, password_hash)
    values ('two@example.test', 'Two', 'admin', now(), 'test-fixture')
    returning id
  `)
  const second = secondAdmin.rows[0].id
  await assert.rejects(client.query(`insert into museum.users (email) values ('ONE@example.test')`), { code: '23505' })
  for (const email of [
    'one@example.test\t', 'one@\nexample.test', 'one@exa mple.test', 'one@example.test\u007F',
    'one@example.test\u0085', 'one@example.test\u00A0', 'one@example.test\u2003',
    'one@example.test\u2028', 'one@example.test\u3000', 'one@example.test\uFEFF',
  ]) {
    await assert.rejects(client.query('insert into museum.users (email) values ($1)', [email]), {
      constraint: 'users_email_no_whitespace_or_controls',
    })
  }
  const distinct = await client.query(`insert into museum.users (email) values
    ('One+archive@example.test'), ('o.ne@example.test') returning email_key`)
  assert.deepEqual(distinct.rows.map((row) => row.email_key).sort(), ['o.ne@example.test', 'one+archive@example.test'])

  const ciphertext = Buffer.alloc(32)
  const factors = await client.query<{ id: string }>(`
    insert into museum.mfa_totp (user_id, ciphertext, key_version, last_used_step)
    values ($1, $3, 1, 10), ($2, $3, 1, 10)
    returning id
  `, [first, second, ciphertext])
  assert.equal(factors.rowCount, 2)
  const claimed = (await client.query(bootstrap)).rows[0]
  assert.equal(claimed.first_admin_user_id, first)
  assert.ok(claimed.claimed_at instanceof Date)
  assert.ok(claimed.protected_at instanceof Date)

  const session = await client.query<{ id: string }>(`
    insert into museum.sessions (user_id, digest, state, expires_at)
    values ($1, $2, 'mfa_recovery', now() + interval '5 minutes') returning id
  `, [first, Buffer.alloc(32, 1)])
  await assert.rejects(client.query('update museum.sessions set mfa_verified_at = now() where id = $1', [session.rows[0].id]),
    { constraint: 'sessions_lifetime' })
  await assert.rejects(client.query(`
    insert into museum.mfa_totp_enrollments (user_id, session_id, ciphertext, key_version, expires_at)
    values ($1, $2, $3, 2, now() + interval '5 minutes')
  `, [second, session.rows[0].id, ciphertext]), { code: '23503' })
  await client.query(`
    insert into museum.mfa_totp_enrollments (user_id, session_id, ciphertext, key_version, expires_at)
    values ($1, $2, $3, 2, now() + interval '5 minutes')
  `, [first, session.rows[0].id, ciphertext])
  assert.equal((await client.query('select key_version from museum.mfa_totp where user_id = $1', [first])).rows[0].key_version, 1)
  const sessionId = session.rows[0].id
  const revokeSession = 'update museum.sessions set revoked_at = now() where id = $1 and revoked_at is null returning revoked_at'
  const revoked = await client.query(revokeSession, [sessionId])
  assert.equal(revoked.rowCount, 1)
  assert.ok(revoked.rows[0].revoked_at instanceof Date)
  assert.equal((await client.query(revokeSession, [sessionId])).rowCount, 0)
  await client.query('update museum.sessions set revoked_at = revoked_at where id = $1', [sessionId])
  for (const value of ['null', "revoked_at + interval '1 second'"]) {
    await assert.rejects(client.query(`update museum.sessions set revoked_at = ${value} where id = $1`, [sessionId]), {
      constraint: 'sessions_revocation_terminal',
    })
  }
  assert.deepEqual((await client.query('select revoked_at from museum.sessions where id = $1', [sessionId])).rows, revoked.rows)

  const tokenDigest = Buffer.alloc(32, 2)
  const token = await client.query<{ id: string }>(`
    insert into museum.user_tokens (user_id, purpose, digest, expires_at)
    values ($1, 'reset_password', $2, now() + interval '30 minutes')
    returning id
  `, [first, tokenDigest])
  const tokenId = token.rows[0].id
  const enqueue = 'insert into museum.mail_outbox (token_id, ciphertext, key_version) values ($1, $2, 1)'
  await assert.rejects(client.query(enqueue, [tokenId, Buffer.alloc(28)]), { constraint: 'mail_outbox_state' })
  await client.query(enqueue, [tokenId, ciphertext])
  await assert.rejects(client.query(enqueue, [tokenId, ciphertext]), { constraint: 'mail_outbox_token_unique' })
  await assert.rejects(client.query('update museum.mail_outbox set lease_id = gen_random_uuid() where token_id = $1', [tokenId]), {
    constraint: 'mail_outbox_lease',
  })
  await assert.rejects(client.query("update museum.mail_outbox set status = 'sent', completed_at = now() where token_id = $1", [tokenId]), {
    constraint: 'mail_outbox_state',
  })
  assert.equal((await client.query(`
    update museum.mail_outbox set status = 'sent', completed_at = now(), ciphertext = null, key_version = null
    where token_id = $1
  `, [tokenId])).rowCount, 1)
  const factorId = factors.rows[0].id
  const recoveryDigest = Buffer.alloc(32, 3)
  await client.query('insert into museum.mfa_recovery_codes (factor_id, digest) values ($1, $2)', [factorId, recoveryDigest])

  const peer = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 2_000, query_timeout: 3_000 })
  await peer.connect()
  try {
    const identitySql = 'select current_database(), current_user, system_identifier::text from pg_control_system()'
    assert.deepEqual((await peer.query(identitySql)).rows, (await client.query(identitySql)).rows)

    const consumeToken = `update museum.user_tokens set consumed_at = now()
      where digest = $1 and purpose = 'reset_password' and consumed_at is null and revoked_at is null and expires_at > now()`
    const consumeCode = `update museum.mfa_recovery_codes set consumed_at = now()
      where digest = $1 and factor_id = $2 and consumed_at is null`
    const consumeTotp = 'update museum.mfa_totp set last_used_step = 11 where id = $1 and last_used_step < 11'
    for (const [sql, values] of [
      [consumeToken, [tokenDigest]],
      [consumeCode, [recoveryDigest, factorId]],
      [consumeTotp, [factorId]],
    ] as const) {
      const results = await Promise.all([client.query(sql, [...values]), peer.query(sql, [...values])])
      assert.deepEqual(results.map((result) => result.rowCount).sort(), [0, 1])
    }
    await assert.rejects(client.query('update museum.user_tokens set consumed_at = null where digest = $1', [tokenDigest]),
      { code: '23514' })
    await assert.rejects(client.query('update museum.mfa_recovery_codes set consumed_at = null where factor_id = $1 and digest = $2',
      [factorId, recoveryDigest]), { code: '23514' })
    for (const step of [11, 10]) {
      await assert.rejects(client.query('update museum.mfa_totp set last_used_step = $2 where id = $1', [factorId, step]),
        { code: '23514', message: 'TOTP time step must advance' })
    }

    await Promise.all([client.query('begin'), peer.query('begin')])
    // Both statements succeed against distinct rows; one of the commits must fail.
    await Promise.all([
      client.query('update museum.users set blocked_at = now() where id = $1', [first]),
      peer.query("update museum.users set role = 'user' where id = $1", [second]),
    ])
    const commits = await Promise.allSettled([client.query('commit'), peer.query('commit')])
    assert.equal(commits.filter((result) => result.status === 'fulfilled').length, 1)
    const rejected = commits.find((result) => result.status === 'rejected')
    assert.equal(rejected?.reason?.constraint, 'last_active_admin')

    const active = await client.query<{ id: string }>("select id from museum.users where role = 'admin' and blocked_at is null")
    assert.equal(active.rowCount, 1)
    const adminId = active.rows[0].id
    await assert.rejects(client.query('delete from museum.users where id = $1', [adminId]),
      { constraint: 'last_active_admin' })
    await assert.rejects(client.query('delete from museum.mfa_totp where user_id = $1', [adminId]),
      { constraint: 'last_active_admin' })

    await assert.rejects(client.query(`
      insert into museum.mfa_recovery_grants (user_id, approved_by_user_id, method, expires_at)
      values ($1, $1, 'identity_verified_by_admin', now() + interval '5 minutes')
    `, [adminId]), { constraint: 'mfa_recovery_grant_approver' })
    const offlineGrant = `
      insert into museum.mfa_recovery_grants (user_id, method, expires_at)
      values ($1, 'offline', now() + interval '5 minutes') returning id
    `
    const grant = await client.query<{ id: string }>(offlineGrant, [adminId])
    await assert.rejects(client.query(offlineGrant, [adminId]), { constraint: 'mfa_recovery_grants_one_open_idx' })
    const grantId = grant.rows[0].id

    await client.query('begin')
    try {
      const consumed = await client.query(`
        update museum.mfa_recovery_grants set consumed_at = now()
        where id = $1 and consumed_at is null and revoked_at is null and expires_at > now()
      `, [grantId])
      assert.equal(consumed.rowCount, 1)
      await client.query('delete from museum.mfa_totp where user_id = $1', [adminId])
      await client.query(`insert into museum.mfa_totp (user_id, ciphertext, key_version, last_used_step)
        values ($1, $2, 2, 20)`, [adminId, ciphertext])
      await client.query('commit')
    } catch (error) {
      await client.query('rollback')
      throw error
    }
    assert.deepEqual((await client.query('select key_version from museum.mfa_totp where user_id = $1', [adminId])).rows,
      [{ key_version: 2 }])
    await assert.rejects(client.query('update museum.mfa_recovery_grants set consumed_at = null where id = $1', [grantId]),
      { code: '23514' })
    await client.query(offlineGrant, [adminId])
  } finally {
    await peer.end()
  }
}
