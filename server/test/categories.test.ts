import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { Readable, Writable } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { PoolClient, Client } from 'pg'
import { buildApp } from '../src/app.js'
import { readAuthConfig, type EnabledAuthConfig } from '../src/auth-config.js'
import { createToken } from '../src/auth/identity.js'
import type { Role } from '../src/auth/session-authorization.js'
import { applyMigrations } from '../src/db/migrations.js'
import { createCategoryLimits } from '../src/editorial/category-limits.js'
import { slugCandidates, suggestSlug } from '../src/editorial/category-slugs.js'
import { withDockerRun } from './docker-run.js'
import { createIsolatedPostgres } from './postgres.js'

const path = '/api/v1/editor/categories'
const origin = 'https://museum.example.test'
type App = ReturnType<typeof buildApp>
type Response = Awaited<ReturnType<App['inject']>>
type Context = { userId: string; sessionId: string; cookie: string; csrf: string }

function status(response: Response, expected: number, code?: string) {
  assert.equal(response.statusCode, expected, response.body)
  assert.equal(response.headers['cache-control'], 'no-store')
  if (code) assert.equal(response.json().code, code)
}

function get(app: App, suffix = '', context?: Context) {
  return app.inject({ url: `${path}${suffix}`, headers: context ? { cookie: context.cookie } : {} })
}

function mutate(app: App, context: Context, method: 'POST' | 'PATCH' | 'DELETE', suffix: string,
  payload?: object | string | Readable, headers: Record<string, string> = {}) {
  return app.inject({ method, url: `${path}${suffix}`, payload,
    headers: { origin, 'x-museum-request': '1', 'x-csrf-token': context.csrf, cookie: context.cookie,
      ...(payload !== undefined && { 'content-type': 'application/json' }), ...headers } })
}

async function session(client: Client, app: App, role: Role, pending = false, existingUser?: string): Promise<Context> {
  const userId = existingUser ?? randomUUID()
  if (!existingUser) {
    await client.query(`insert into museum.users (id, email, display_name, password_hash, email_verified_at, role)
      values ($1, $2, 'Fixture', 'fixture', now(), $3)`, [userId, `${userId}@example.test`, role])
    if (role !== 'user') {
      await client.query(`insert into museum.mfa_totp (user_id, ciphertext, key_version, last_used_step)
        values ($1, $2, 1, 0)`, [userId, randomBytes(29)])
    }
  }
  const sessionId = randomUUID()
  const token = createToken()
  await client.query(`insert into museum.sessions (id, user_id, digest, state, created_at, last_seen_at, expires_at, mfa_verified_at)
    values ($1, $2, $3, $4, now(), now(), now() + interval '4 minutes', case when $5 then now() end)`,
  [sessionId, userId, token.digest, pending ? 'mfa_pending' : 'authenticated', !pending && role !== 'user'])
  const cookie = `__Host-museum-session=${token.text}`
  const result = await app.inject({ url: '/api/v1/auth/csrf', headers: { cookie } })
  assert.equal(result.statusCode, 200)
  return { userId, sessionId, cookie, csrf: result.json().csrfToken }
}

const create = (revision: string, slug: string, fields: Record<string, unknown> = {}) => ({
  operationId: randomUUID(), expectedCatalogRevision: revision, name: 'Нова рубрика', slug,
  description: null, coverAlt: null, coverMediaId: null, ...fields,
})

async function revision(app: App, context: Context) {
  const result = await get(app, '', context)
  status(result, 200)
  return result.json().catalogRevision as string
}

function code(value: string) {
  return (error: unknown) => error instanceof Error && 'code' in error && error.code === value
}

async function rollback(client: Client | PoolClient, work: () => Promise<void>) {
  await client.query('begin')
  try {
    await work()
  } finally {
    await client.query('rollback')
  }
}

test('category slug suggestions follow the Ukrainian transliteration table', () => {
  const letters = 'абвгґдеєжзиіїйклмнопрстуфхцчшщьюя'.split('')
  const initial = 'a b v h g d e ye zh z y i yi y k l m n o p r s t u f kh ts ch sh shch - yu ya'.split(' ')
  const internal = 'a b v h g d e ie zh z y i i i k l m n o p r s t u f kh ts ch sh shch - iu ia'.split(' ')
  assert.equal(letters.length, 33)
  for (const [index, letter] of letters.entries()) {
    for (const char of [letter, letter.toUpperCase()]) {
      assert.equal(suggestSlug(`${char}a`), (initial[index] === '-' ? '' : initial[index]) + 'a')
      assert.equal(suggestSlug(`a${char}`), 'a' + (internal[index] === '-' ? '' : internal[index]))
    }
  }
  assert.equal(suggestSlug('ЗГ зг з’г зʼг з\'г'), 'zgh-zgh-zh-zh-zh')
  assert.equal(suggestSlug('...Ї__Ї -- 1ї'), 'yi-yi-1i')
  assert.equal(suggestSlug('І\u0308жак'), 'yizhak')
  assert.equal(suggestSlug('Admin'), '')
  assert.equal(suggestSlug('а'.repeat(99) + ' б'), 'a'.repeat(99))
  const candidates = slugCandidates('a'.repeat(100))
  for (const n of [9, 10, 100]) {
    assert.equal(candidates[n - 2].length, 100)
    assert.ok(candidates[n - 2].endsWith(`-${n}`))
  }
})

test('editorial limits keep distinct search, read and mutation budgets', () => {
  const limit = createCategoryLimits()
  for (let i = 0; i < 60; i++) limit('actor', 'search', 100)
  assert.throws(() => limit('actor', 'search', 100), { code: 'rate_limited', retryAfter: 60 })
  limit('actor', 'read', 100)
  limit('actor', 'write', 100)
  limit('other', 'search', 100)
  limit('actor', 'search', 60_100)
})

test('7.2: category API and database invariants on isolated PostgreSQL', { timeout: 120_000 }, async (t) => {
  const report = (message: string) => t.diagnostic(message)
  await withDockerRun(t.signal, report, async (run, signal) => {
    const { client, databaseUrl, confirmTarget } = await createIsolatedPostgres(run, signal, report)
    const config: EnabledAuthConfig = {
      ...readAuthConfig({}), publicOrigin: origin,
      mailKeys: { activeVersion: 1, keys: new Map([[1, randomBytes(32)]]) },
      totpKeys: { activeVersion: 1, keys: new Map([[1, randomBytes(32)]]) },
      rateLimitSecret: randomBytes(32),
    }
    const logs: string[] = []
    const logStream = new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk)); done() } })
    const auth = { config, delivery: { send: async () => {} } }
    const app = buildApp(databaseUrl, { auth, logStream, allowDeletingUnlinkedCategories: true })
    const standard = buildApp(databaseUrl, { auth, logStream })
    try {
      await confirmTarget()
      await applyMigrations(databaseUrl)
      const editor = await session(client, app, 'editor')
      const other = await session(client, app, 'editor')
      const admin = await session(client, app, 'admin')
      const user = await session(client, app, 'user')
      const pending = await session(client, app, 'editor', true)

      await t.test('seed, manageContent, CSRF, transport and domain limits', async () => {
        status(await get(app), 401, 'authentication_required')
        status(await get(app, '', admin), 403, 'forbidden')
        status(await get(app, '', user), 403, 'forbidden')
        status(await get(app, '', pending), 403, 'mfa_required')
        const seeded = await get(app, '', editor)
        status(seeded, 200)
        assert.deepEqual(seeded.json().items.map((row: { slug: string; fallbackArt: string }) => [row.slug, row.fallbackArt]), [
          ['vulytsiamy-ridnoho-mista', 'museum'], ['istoriia-odnoho-eksponata', 'vessel'],
          ['vydatni-osobystosti', 'document'], ['shcho-mozhe-rozpovisty-fotohrafiia', 'album'],
        ])
        for (const account of [admin, user, pending]) {
          status(await mutate(app, account, 'POST', '', create('1', 'denied')), 403,
            account === pending ? 'mfa_required' : 'forbidden')
        }
        status(await mutate(app, editor, 'POST', '', create('1', 'csrf'), { 'x-csrf-token': '' }), 403, 'csrf_denied')
        status(await mutate(app, editor, 'POST', '', create('1', 'origin'), { origin: 'https://other.example.test' }),
          403, 'request_origin_denied')
        status(await mutate(app, editor, 'POST', '', create('1', 'types', { expectedCatalogRevision: 1 })),
          400, 'invalid_input')
        status(await mutate(app, editor, 'POST', '', create('1', 'admin')), 422, 'validation_failed')
        const manual = await mutate(app, editor, 'POST', '', create('1', 'ВЛАСНИЙ', { name: 'Єдина назва' }))
        status(manual, 422, 'validation_failed')
        assert.deepEqual(manual.json().details, { field: 'slug', suggestion: 'yedyna-nazva' })
        status(await mutate(app, editor, 'POST', '', create('1', 'art', { fallbackArt: 'coin' })), 422, 'validation_failed')
        status(await mutate(app, editor, 'POST', '', create('1', 'media', { coverMediaId: randomUUID() })),
          422, 'media_not_enabled')
        const body = JSON.stringify(create('1', 'large', { description: 'editorial-test-private-value' }))
        const exact = body + ' '.repeat(32768 - Buffer.byteLength(body))
        status(await mutate(app, editor, 'POST', '', exact), 201)
        status(await mutate(app, editor, 'POST', '', exact + ' '), 413, 'request_too_large')
        status(await mutate(app, editor, 'POST', '', Readable.from([exact, ' ']), { 'transfer-encoding': 'chunked' }),
          413, 'request_too_large')
        const id = seeded.json().items[0].id
        const target = `/${id}?operationId=${randomUUID()}&expectedRevision=1`
        status(await mutate(app, editor, 'DELETE', target, {}), 400, 'invalid_input')
        status(await mutate(app, editor, 'DELETE', target, Readable.from(['{}']), { 'transfer-encoding': 'chunked' }),
          400, 'invalid_input')
        status(await mutate(standard, editor, 'DELETE', target), 503, 'content_unavailable')
        status(await get(app, `/${id}`, editor), 200)
        assert.ok(!logs.join('').includes('editorial-test-private-value'))
      })

      await t.test('all five mutations, cursors, normalization, aliases and durable receipts', async () => {
        const page = await get(app, '?limit=1', editor)
        const cursor = page.json().nextCursor
        assert.equal(typeof cursor, 'string')
        status(await get(app, `?cursor=${cursor}&visibility=hidden`, editor), 400, 'invalid_input')
        status(await get(app, '?cursor=broken', editor), 400, 'invalid_input')
        const original = create(await revision(app, editor), 'article-category', { name: '  І\u0308жак  ' })
        const created = await mutate(app, editor, 'POST', '', original)
        status(created, 201)
        const id = created.json().categoryId
        const uri = `/${id}`
        assert.equal(created.headers.location, `${path}${uri}`)
        const first = await get(app, uri, editor)
        assert.equal(first.json().name, 'Їжак')
        assert.equal(first.json().fallbackArt, 'museum')
        status(await get(app, `?cursor=${cursor}`, editor), 409, 'catalog_changed')
        const continuation = await get(app, '?limit=1', editor)
        const next = await get(app, `?limit=1&cursor=${continuation.json().nextCursor}`, editor)
        status(next, 200)
        assert.notEqual(next.json().items[0].id, continuation.json().items[0].id)

        const update = { operationId: randomUUID(), expectedRevision: '1',
          changes: { slug: 'renamed-category', fallbackArt: null, name: "Місто ' ; --" } }
        const updated = await mutate(app, editor, 'PATCH', uri, update)
        status(updated, 200)
        const changed = await get(app, uri, editor)
        assert.equal(changed.json().name, update.changes.name)
        assert.equal(changed.json().fallbackArt, null)
        assert.equal((await get(app, `?q=${encodeURIComponent(update.changes.name)}`, editor)).json().items[0].id, id)
        status(await mutate(app, editor, 'PATCH', uri, { ...update, operationId: randomUUID() }), 409, 'category_revision_conflict')
        const retired = await mutate(app, editor, 'PATCH', uri, {
          operationId: randomUUID(), expectedRevision: '2', changes: { slug: original.slug },
        })
        status(retired, 409, 'slug_retired')
        assert.ok(retired.json().details.suggestions.length > 0)
        status(await get(app, `?cursor=${next.json().nextCursor}`, editor), 409, 'catalog_changed')
        const freshPage = await get(app, '?limit=1', editor)
        const hide = { operationId: randomUUID(), expectedRevision: '2', visible: false }
        const hidden = await mutate(app, editor, 'PATCH', `${uri}/visibility`, hide)
        status(hidden, 200)
        status(await get(app, `?cursor=${freshPage.json().nextCursor}`, editor), 409, 'catalog_changed')
        assert.equal((await get(app, '?visibility=hidden', editor)).json().items[0].id, id)
        const noChange = await mutate(app, editor, 'PATCH', `${uri}/visibility`, {
          ...hide, operationId: randomUUID(), expectedRevision: '3',
        })
        status(noChange, 200)
        assert.equal(noChange.json().changed, false)
        const show = { operationId: randomUUID(), expectedRevision: '3', visible: true }
        const shown = await mutate(app, editor, 'PATCH', `${uri}/visibility`, show)
        status(shown, 200)
        const before = (await get(app, '', editor)).json().items[0].id
        const reorder = { operationId: randomUUID(), expectedCatalogRevision: await revision(app, editor), categoryId: id, beforeId: before }
        const reordered = await mutate(app, editor, 'POST', '/reorder', reorder)
        status(reordered, 200)
        assert.equal((await get(app, '', editor)).json().items[0].id, id)
        status(await mutate(app, editor, 'POST', '/reorder', { ...reorder, operationId: randomUUID() }), 409, 'catalog_changed')
        const unchanged = await mutate(app, editor, 'POST', '/reorder', {
          ...reorder, operationId: randomUUID(), expectedCatalogRevision: await revision(app, editor),
        })
        status(unchanged, 200)
        assert.equal(unchanged.json().changed, false)

        const target = `${uri}?operationId=${randomUUID()}&expectedRevision=${reordered.json().revision}`
        const removed = await mutate(app, editor, 'DELETE', target)
        status(removed, 204)
        assert.equal(removed.body, '')
        status(await get(app, uri, editor), 404, 'category_not_found')
        assert.deepEqual((await client.query(`select slug, category_id is null as retired, superseded_at is not null as replaced
          from museum.category_slugs where slug = any($1) order by slug`, [[original.slug, update.changes.slug]])).rows,
        [{ slug: original.slug, retired: true, replaced: true }, { slug: update.changes.slug, retired: true, replaced: false }])
        status(await mutate(app, editor, 'POST', '', create(await revision(app, editor), original.slug)), 409, 'slug_taken')

        // The original response was not needed to complete a later replay, even in a new session.
        const reopened = await session(client, app, 'editor', false, editor.userId)
        const receipt = await mutate(app, reopened, 'POST', '', { ...original, name: 'Їжак', fallbackArt: 'museum' })
        status(receipt, 201)
        assert.deepEqual(receipt.json(), created.json())
        assert.equal(receipt.headers.location, created.headers.location)
        assert.deepEqual((await mutate(app, reopened, 'PATCH', uri, update)).json(), updated.json())
        assert.deepEqual((await mutate(app, reopened, 'PATCH', `${uri}/visibility`, hide)).json(), hidden.json())
        assert.deepEqual((await mutate(app, reopened, 'PATCH', `${uri}/visibility`, show)).json(), shown.json())
        assert.deepEqual((await mutate(app, reopened, 'POST', '/reorder', reorder)).json(), reordered.json())
        status(await mutate(app, reopened, 'DELETE', target), 204)
        status(await mutate(app, reopened, 'POST', '', { ...original, name: 'Інакше' }), 409, 'operation_id_conflict')
        status(await mutate(app, reopened, 'DELETE', target, undefined, { 'x-csrf-token': '' }), 403, 'csrf_denied')
        assert.deepEqual((await client.query('select action from museum.editorial_events where target_id = $1 order by id', [id])).rows,
          ['category_created', 'category_slug_changed', 'category_hidden', 'category_shown', 'category_reordered',
            'category_deleted'].map((action) => ({ action })))
      })

      await t.test('deferred constraints and immutable history under a non-owner role', async () => {
        await client.query(`create role category_fixture nologin;
          grant usage on schema museum to category_fixture;
          grant select, insert, update, delete on museum.categories, museum.category_slugs, museum.category_catalog,
            museum.editorial_commands, museum.editorial_events, museum.editorial_save_retention to category_fixture`)
        const { rows: [first] } = await client.query<{ id: string; current_slug: string }>(
          'select id, current_slug from museum.categories order by position limit 1')
        for (const [sql, parameters, expected] of [
          ['update museum.categories set current_slug = $2 where id = $1', [first.id, 'unknown-address'], '23503'],
          ['update museum.category_slugs set superseded_at = now() where slug = $1', [first.current_slug], '23514'],
          ['update museum.category_slugs set category_id = null, retired_at = now() where slug = $1', [first.current_slug], '23503'],
          ['update museum.category_slugs set superseded_at = null where slug = $1', ['article-category'], '23514'],
          ['delete from museum.category_slugs where slug = $1', [first.current_slug], '23514'],
          ['update museum.categories set revision = 0 where id = $1', [first.id], '23514'],
          ['delete from museum.category_catalog where id = 1', [], '23514'],
          ['update museum.editorial_commands set request_hash = $1', [Buffer.alloc(31)], '23514'],
          ['update museum.editorial_events set metadata = $1', ['{}'], '23514'],
          ['delete from museum.editorial_events', [], '23514'],
        ] as const) {
          await rollback(client, async () => {
            await client.query('set local role category_fixture')
            await assert.rejects(async () => {
              await client.query(sql, [...parameters])
              await client.query('set constraints all immediate')
            }, code(expected))
          })
        }
        await rollback(client, async () => {
          await client.query('set local role category_fixture')
          const id = randomUUID()
          await client.query(`insert into museum.categories (id, name, current_slug, position)
            values ($1, 'Fixture', 'fixture-category', 99)`, [id])
          await client.query("insert into museum.category_slugs (slug, category_id) values ('fixture-category', $1)", [id])
          await client.query('set constraints all immediate')
        })
      })

      await t.test('catalog lock serializes different editors; account lock serializes the same key', async () => {
        const current = await revision(app, editor)
        const requests = [create(current, 'parallel-one'), create(current, 'parallel-two')]
        let pending: Promise<Response[]> | undefined
        await client.query('begin')
        try {
          await client.query('select id from museum.category_catalog for update')
          pending = Promise.all([mutate(app, editor, 'POST', '', requests[0]), mutate(app, other, 'POST', '', requests[1])])
          let waited = false
          for (let index = 0; index < 60; index++) {
            await client.query('select pg_stat_clear_snapshot()')
            const result = await client.query(`select 1 from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'
                and query like 'select revision::text from museum.category_catalog%'`)
            if (result.rowCount === 2) {
              waited = true
              break
            }
            await delay(10, undefined, { signal })
          }
          assert.ok(waited)
        } finally {
          await client.query('rollback')
          await pending
        }
        assert.ok(pending)
        const concurrent = await pending
        assert.deepEqual(concurrent.map((response) => response.statusCode).sort(), [201, 409])
        status(concurrent.find((response) => response.statusCode === 409)!, 409, 'catalog_changed')
        const once = create(await revision(app, editor), 'parallel-idempotent')
        const [first, second] = await Promise.all([mutate(app, editor, 'POST', '', once), mutate(app, editor, 'POST', '', once)])
        status(first, 201)
        status(second, 201)
        assert.deepEqual(first.json(), second.json())
        assert.equal((await client.query('select id from museum.editorial_events where operation_id = $1', [once.operationId])).rowCount, 1)

        await client.query('update museum.sessions set revoked_at = now() where id = $1', [editor.sessionId])
        status(await mutate(app, editor, 'POST', '', once), 401, 'authentication_required')
        await client.query("update museum.users set role = 'user' where id = $1", [other.userId])
        status(await get(app, '', other), 401, 'authentication_required')
      })

      await t.test('audit failure rolls back category, address, catalog revision and receipt', async () => {
        const account = await session(client, app, 'editor')
        const request = create(await revision(app, account), 'rolled-back')
        await client.query(`create function museum.fixture_fail_editorial_audit() returns trigger language plpgsql as $$
          begin raise exception 'fixture audit failure'; end; $$;
          create trigger fixture_fail_editorial_audit before insert on museum.editorial_events
          for each row execute function museum.fixture_fail_editorial_audit()`)
        try {
          status(await mutate(app, account, 'POST', '', request), 503, 'content_unavailable')
          assert.equal(await revision(app, account), request.expectedCatalogRevision)
          assert.equal((await client.query('select slug from museum.category_slugs where slug = $1', [request.slug])).rowCount, 0)
          assert.equal((await client.query('select operation_id from museum.editorial_commands where operation_id = $1',
            [request.operationId])).rowCount, 0)
        } finally {
          await client.query('drop trigger fixture_fail_editorial_audit on museum.editorial_events')
        }
        status(await mutate(app, account, 'POST', '', request), 201)
      })

      await t.test('category PATCH audits only the names of fields that actually changed', async () => {
        const account = await session(client, app, 'editor')
        const created = await mutate(app, account, 'POST', '', create(await revision(app, account), 'audit-before'))
        status(created, 201)
        const { categoryId, revision: initialRevision } = created.json()
        const uri = `/${categoryId}`
        const events = async (operationId: string) => (await client.query(`
          select action, metadata from museum.editorial_events where operation_id = $1`, [operationId])).rows
        const rename = { operationId: randomUUID(), expectedRevision: initialRevision, changes: {
          slug: 'audit-after', name: '  Нова рубрика  ', description: 'Тестовий опис', fallbackArt: null,
        } }
        const renamed = await mutate(app, account, 'PATCH', uri, rename)
        status(renamed, 200)
        const expected = [{ action: 'category_slug_changed', metadata: {
          revision: renamed.json().revision, catalogRevision: renamed.json().catalogRevision,
          previousSlug: 'audit-before', slug: 'audit-after', changedFields: ['slug', 'description', 'fallbackArt'],
        } }]
        assert.deepEqual(await events(rename.operationId), expected)
        const replay = await mutate(app, account, 'PATCH', uri, rename)
        status(replay, 200)
        assert.deepEqual(replay.json(), renamed.json())
        assert.deepEqual(await events(rename.operationId), expected)

        const update = { operationId: randomUUID(), expectedRevision: renamed.json().revision,
          changes: { name: 'Оновлена рубрика' } }
        const updated = await mutate(app, account, 'PATCH', uri, update)
        status(updated, 200)
        assert.deepEqual(await events(update.operationId), [{ action: 'category_updated', metadata: {
          revision: updated.json().revision, catalogRevision: updated.json().catalogRevision, changedFields: ['name'],
        } }])
        const noOp = { ...update, operationId: randomUUID(), expectedRevision: updated.json().revision }
        const unchanged = await mutate(app, account, 'PATCH', uri, noOp)
        status(unchanged, 200)
        assert.deepEqual(unchanged.json(), { ...updated.json(), changed: false })
        assert.deepEqual(await events(noOp.operationId), [])
      })

      await t.test('category validation distinguishes invalid request shape from invalid field values', async () => {
        const account = await session(client, app, 'editor')
        const { items: [seed], catalogRevision } = (await get(app, '', account)).json()
        const request = create(catalogRevision, 'validation-fixture')
        status(await mutate(app, account, 'POST', '', { ...request, name: null }), 400, 'invalid_input')
        status(await mutate(app, account, 'POST', '', { ...request, name: ' '.repeat(3) }), 422, 'validation_failed')
        status(await mutate(app, account, 'POST', '', { ...request, name: 'а'.repeat(121) }), 422, 'validation_failed')
        status(await mutate(app, account, 'POST', '', { ...request, name: 'Назва\nрубрики' }), 422, 'validation_failed')
        const patch = { operationId: request.operationId, changes: { name: 'Змінена назва' } }
        for (const expectedRevision of [0, '0', '01', '9223372036854775808']) {
          status(await mutate(app, account, 'PATCH', `/${seed.id}`, { ...patch, expectedRevision }), 400, 'invalid_input')
        }
        for (const query of ['?q=%00', '?q=%0A', '?q=%E2%80%AE', `?q=${encodeURIComponent('а'.repeat(101))}`,
          '?q=один&q=два', '?limit=51', '?visibility=other']) {
          status(await get(app, query, account), 400, 'invalid_input')
        }
        status(await get(app, `?q=${encodeURIComponent('а'.repeat(100))}`, account), 200)
        assert.equal(await revision(app, account), catalogRevision)
        assert.equal((await client.query('select 1 from museum.editorial_commands where operation_id = $1',
          [request.operationId])).rowCount, 0)
      })

      await t.test('editorial event target and metadata constraints reject invalid values including NULL', async () => {
        const { rows: [actor] } = await client.query('select id from museum.editor_actors limit 1')
        const target = randomUUID()
        const insert = `insert into museum.editorial_events
          (occurred_at, actor_id, operation_id, request_id, action, target_kind, target_id, metadata)
          values (clock_timestamp(), $1, $2, 'fixture', 'category_created', $3, $4,`
        await rollback(client, async () => {
          for (const [kind, id] of [['article', target], ['category', target], ['catalog', null]]) {
            const { rows: [event] } = await client.query(`${insert} default) returning metadata`,
              [actor.id, randomUUID(), kind, id])
            assert.deepEqual(event.metadata, {})
          }
          await client.query(`${insert} $5)`, [actor.id, randomUUID(), 'category', target, '{"revision":"1"}'])
        })
        for (const [kind, id, metadata, expected] of [
          ['article', null, '{}', '23514'], ['category', null, '{}', '23514'], ['catalog', target, '{}', '23514'],
          ['other', null, '{}', '23514'], ['other', target, '{}', '23514'],
          [null, null, '{}', '23502'], [null, target, '{}', '23502'],
          ['category', target, null, '23502'], ['category', target, 'null', '23514'],
          ['category', target, '[]', '23514'], ['category', target, '"text"', '23514'],
        ] as const) {
          await rollback(client, async () => {
            await assert.rejects(client.query(`${insert} $5)`, [actor.id, randomUUID(), kind, id, metadata]), code(expected))
          })
        }
      })

      await t.test('DELETE framing is checked over HTTP/1.1 before changing a category', async () => {
        const account = await session(client, app, 'editor')
        await app.listen({ host: '127.0.0.1', port: 0 })
        const address = app.server.address()
        assert.ok(address && typeof address === 'object')
        const remove = (uri: string, framing = '', body = '') => new Promise<string>((resolve, reject) => {
          const socket = createConnection({ host: '127.0.0.1', port: address.port }, () => {
            socket.write(`DELETE ${path}${uri} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n` +
              `Origin: ${origin}\r\nX-Museum-Request: 1\r\nX-CSRF-Token: ${account.csrf}\r\nCookie: ${account.cookie}\r\n` +
              `${framing}\r\n${body}`)
          })
          let response = ''
          socket.setEncoding('utf8')
          socket.setTimeout(5000, () => socket.destroy(new Error('DELETE response timed out')))
          socket.on('data', (chunk) => { response += chunk })
          socket.on('error', reject)
          socket.on('end', () => resolve(response))
        })
        for (const [slug, framing] of [['wire-no-length', ''], ['wire-zero-length', 'Content-Length: 0\r\n']]) {
          const created = await mutate(app, account, 'POST', '', create(await revision(app, account), slug))
          status(created, 201)
          const { categoryId, revision: categoryRevision } = created.json()
          const operationId = randomUUID()
          const uri = `/${categoryId}?operationId=${operationId}&expectedRevision=${categoryRevision}`
          if (!framing) {
            const identity = await remove(uri, 'Transfer-Encoding: identity\r\n')
            assert.match(identity, /^HTTP\/1\.1 400 /)
            assert.doesNotMatch(identity, /"code":"invalid_input"/)
            for (const [header, body] of [['Content-Length: 2\r\n', '{}'],
              ['Transfer-Encoding: chunked\r\n', '2\r\n{}\r\n0\r\n\r\n'],
              ['Transfer-Encoding: chunked\r\n', '0\r\n\r\n']]) {
              const response = await remove(uri, header, body)
              assert.match(response, /^HTTP\/1\.1 400 /)
              assert.match(response, /"code":"invalid_input"/)
            }
            status(await get(app, `/${categoryId}`, account), 200)
            assert.equal((await client.query('select 1 from museum.editorial_commands where operation_id = $1',
              [operationId])).rowCount, 0)
          }
          assert.match(await remove(uri, framing), /^HTTP\/1\.1 204 /)
          status(await get(app, `/${categoryId}`, account), 404, 'category_not_found')
        }
      })
    } finally {
      await Promise.all([app.close(), standard.close(), client.end()])
    }
  })
})
