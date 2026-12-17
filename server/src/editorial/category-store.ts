import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { categories } from '../db/schema.js'
import {
  checkNewSlug, ContentError, encodeCategoryCursor,
  type CategoryCommand, type categoryListInput,
} from './category-input.js'
import { slugCandidates } from './category-slugs.js'

type Category = {
  id: string
  name: string
  slug: string
  description: string | null
  coverMediaId: null
  coverAlt: null
  fallbackArt: (typeof categories.$inferSelect)['fallbackArt']
  visible: boolean
  position: string
  revision: string
  createdAt: Date
  updatedAt: Date
  hasReferences: boolean
}
type CategoryResult = { categoryId: string; revision: string; catalogRevision: string; changed: boolean }
type Receipt = {
  resource_id: string
  http_status: number
  result: CategoryResult | Record<string, never>
}
type AuditAction = 'category_created' | 'category_updated' | 'category_slug_changed' |
  'category_hidden' | 'category_shown' | 'category_reordered' | 'category_deleted'
type Change = {
  category: Category
  action?: AuditAction
  previousSlug?: string
  changedFields?: Array<'slug' | 'name' | 'description' | 'fallbackArt'>
}

// Article links only enter the schema in 7.3–7.4. Deletion is gated until then.
const projection = `id, name, current_slug as slug, description, cover_media_id as "coverMediaId",
  cover_alt as "coverAlt", fallback_art as "fallbackArt", visible, position::text, revision::text,
  created_at as "createdAt", updated_at as "updatedAt", false as "hasReferences"`

function notFound(): never {
  throw new ContentError(404, 'category_not_found')
}

async function catalogRevision(client: PoolClient, lock: 'share' | 'update') {
  const { rows: [catalog] } = await client.query<{ revision: string }>(
    lock === 'share'
      ? 'select revision::text from museum.category_catalog where id = 1 for share'
      : 'select revision::text from museum.category_catalog where id = 1 for update')
  if (!catalog) throw new Error('Missing category catalog')
  return catalog.revision
}

export async function listCategories(client: PoolClient, input: ReturnType<typeof categoryListInput>) {
  // The catalog lock keeps the revision and the page in the same logical snapshot.
  const revision = await catalogRevision(client, 'share')
  if (input.cursor && input.cursor.revision !== revision) {
    throw new ContentError(409, 'catalog_changed', { currentCatalogRevision: revision })
  }
  const { rows } = await client.query<Category>(`
    select ${projection} from museum.categories
    where ($1 = 'all' or visible = ($1 = 'visible'))
      and ($2 = '' or strpos(lower(name), lower($2)) > 0 or strpos(lower(coalesce(description, '')), lower($2)) > 0)
      and ($3::bigint is null or (position, id) > ($3::bigint, $4::uuid))
    order by museum.categories.position, id limit $5`,
  [input.visibility, input.q, input.cursor?.position ?? null, input.cursor?.id ?? null, input.limit + 1])
  const items = rows.slice(0, input.limit)
  const last = items.at(-1)
  const nextCursor = rows.length > input.limit && last
    ? encodeCategoryCursor({ id: last.id, position: last.position, revision }, input.visibility, input.q)
    : null
  return { items, nextCursor, catalogRevision: revision }
}

export async function getCategory(client: PoolClient, id: string, lock = false) {
  const { rows: [category] } = await client.query<Category>(
    `select ${projection} from museum.categories where id = $1${lock ? ' for update' : ''}`, [id])
  return category ?? notFound()
}

async function ensureSlugAvailable(client: PoolClient, slug: string, id: string) {
  checkNewSlug(slug)
  const { rows: [occupied] } = await client.query<{ category_id: string | null }>(
    'select category_id from museum.category_slugs where slug = $1', [slug])
  if (!occupied) return

  const suggestions = slugCandidates(slug)
  const { rows: taken } = await client.query<{ slug: string }>(
    'select slug from museum.category_slugs where slug = any($1::text[])', [suggestions])
  const unavailable = new Set(taken.map((row) => row.slug))
  throw new ContentError(409, occupied.category_id === id ? 'slug_retired' : 'slug_taken',
    { suggestions: suggestions.filter((candidate) => !unavailable.has(candidate)).slice(0, 3) })
}

async function createCategory(client: PoolClient, fields: Extract<CategoryCommand, { operation: 'category_create' }>['parameters']) {
  const id = randomUUID()
  await ensureSlugAvailable(client, fields.slug, id)
  const { rows: [category] } = await client.query<Category>(`
    insert into museum.categories (id, name, current_slug, description, fallback_art, position)
    select $1, $2, $3, $4, $5, coalesce(max(position) + 1, 0) from museum.categories
    returning ${projection}`, [id, fields.name, fields.slug, fields.description, fields.fallbackArt])
  await client.query('insert into museum.category_slugs (slug, category_id) values ($1, $2)', [fields.slug, id])
  return category
}

async function editCategory(client: PoolClient, previous: Category,
  { changes }: Extract<CategoryCommand, { operation: 'category_update' }>['parameters']): Promise<Change> {
  const updated = { ...previous, ...changes }
  const changedFields = (['slug', 'name', 'description', 'fallbackArt'] as const)
    .filter((field) => updated[field] !== previous[field])
  if (changedFields.length === 0) return { category: previous }
  const renamed = changedFields.includes('slug')
  if (renamed) {
    await ensureSlugAvailable(client, updated.slug, previous.id)
    await client.query('update museum.category_slugs set superseded_at = clock_timestamp() where slug = $1', [previous.slug])
    await client.query('insert into museum.category_slugs (slug, category_id) values ($1, $2)', [updated.slug, previous.id])
  }
  const { rows: [category] } = await client.query<Category>(`
    update museum.categories set name = $2, current_slug = $3, description = $4, fallback_art = $5,
      revision = revision + 1, updated_at = clock_timestamp()
    where id = $1 returning ${projection}`,
  [previous.id, updated.name, updated.slug, updated.description, updated.fallbackArt])
  return { category, action: renamed ? 'category_slug_changed' : 'category_updated', changedFields,
    ...(renamed && { previousSlug: previous.slug }) }
}

async function setVisibility(client: PoolClient, previous: Category, visible: boolean): Promise<Change> {
  if (previous.visible === visible) return { category: previous }
  const { rows: [category] } = await client.query<Category>(`
    update museum.categories set visible = $2, revision = revision + 1, updated_at = clock_timestamp()
    where id = $1 returning ${projection}`, [previous.id, visible])
  return { category, action: visible ? 'category_shown' : 'category_hidden' }
}

async function reorderCategories(client: PoolClient, id: string, beforeId: string | null): Promise<Change> {
  const { rows } = await client.query<{ id: string; position: string }>(
    'select id, position::text from museum.categories order by museum.categories.position, id')
  const from = rows.findIndex((row) => row.id === id)
  if (from < 0) return notFound()
  const positions = rows.map((row) => row.position)
  const [moved] = rows.splice(from, 1)
  const to = beforeId === null ? rows.length : rows.findIndex((row) => row.id === beforeId)
  if (to < 0) return notFound()
  if (from === to) return { category: await getCategory(client, id, true) }

  rows.splice(to, 0, moved)
  const changes = rows.slice(Math.min(from, to), Math.max(from, to) + 1)
  const ids = changes.map((row) => row.id)
  const newPositions = positions.slice(Math.min(from, to), Math.max(from, to) + 1)
  await client.query('select id from museum.categories where id = any($1::uuid[]) order by id for update', [ids])
  await client.query(`
    update museum.categories c set position = change.position, revision = revision + 1, updated_at = clock_timestamp()
    from unnest($1::uuid[], $2::bigint[]) as change(id, position) where c.id = change.id`, [ids, newPositions])
  return { category: await getCategory(client, id), action: 'category_reordered' }
}

async function changeCategory(client: PoolClient, command: CategoryCommand, revision: string): Promise<Change> {
  if ('expectedCatalogRevision' in command.expected && command.expected.expectedCatalogRevision !== revision) {
    throw new ContentError(409, 'catalog_changed', { currentCatalogRevision: revision })
  }
  if (command.operation === 'category_create') {
    return { category: await createCategory(client, command.parameters), action: 'category_created' }
  }
  if (command.operation === 'category_reorder') {
    return reorderCategories(client, command.target, command.parameters.beforeId)
  }

  const category = await getCategory(client, command.target, true)
  if (command.expected.expectedRevision !== category.revision) {
    throw new ContentError(409, 'category_revision_conflict', { currentRevision: category.revision, currentCatalogRevision: revision })
  }
  if (command.operation === 'category_update') return editCategory(client, category, command.parameters)
  if (command.operation === 'category_visibility') return setVisibility(client, category, command.parameters.visible)

  await client.query('select slug from museum.category_slugs where category_id = $1 order by slug collate "C" for update', [category.id])
  await client.query('update museum.category_slugs set category_id = null, retired_at = clock_timestamp() where category_id = $1',
    [category.id])
  await client.query('delete from museum.categories where id = $1', [category.id])
  return { category, action: 'category_deleted' }
}

function canonicalJson(value: null | boolean | number | string | object): string {
  if (typeof value === 'string') {
    let encoded = '"'
    for (const char of value) {
      if (char === '"' || char === '\\') encoded += '\\' + char
      else if (char.charCodeAt(0) < 32) encoded += `\\u00${char.charCodeAt(0).toString(16).padStart(2, '0')}`
      else encoded += char
    }
    return encoded + '"'
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  // Command object keys are ASCII identifiers from the validated DTO.
  return `{${Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, item]) => `${canonicalJson(key)}:${canonicalJson(item)}`).join(',')}}`
}

export async function executeCategoryCommand(client: PoolClient, command: CategoryCommand,
  context: { userId: string; expiresAt: Date; requestId: string }): Promise<Receipt> {
  // The session guard already holds the account lock until this transaction commits.
  const { rows: [actor] } = await client.query<{ id: string }>(
    'select id from museum.editor_actors where user_id = $1', [context.userId])
  const hash = createHash('sha256').update(canonicalJson([
    1, command.operation, command.target, command.expected, command.parameters,
  ])).digest()
  if (actor) {
    const { rows: [existing] } = await client.query<Omit<Receipt, 'result'> & {
      result: Partial<CategoryResult>; request_hash: Buffer
    }>(`
      select resource_id, http_status, result, request_hash from museum.editorial_commands
      where actor_id = $1 and operation_id = $2`, [actor.id, command.operationId])
    if (existing) {
      if (!existing.request_hash.equals(hash)) throw new ContentError(409, 'operation_id_conflict')
      const { resource_id, http_status, result } = existing
      if (http_status === 204) return { resource_id, http_status, result: {} }
      const { categoryId, revision, catalogRevision, changed } = result
      if (categoryId !== resource_id || typeof revision !== 'string' || typeof catalogRevision !== 'string' ||
          !/^[1-9][0-9]*$/.test(revision) || !/^[1-9][0-9]*$/.test(catalogRevision) || typeof changed !== 'boolean') {
        throw new Error('Invalid stored category receipt')
      }
      return { resource_id, http_status, result: { categoryId, revision, catalogRevision, changed } }
    }
  }

  let revision = await catalogRevision(client, 'update')
  const { category, action, previousSlug, changedFields } = await changeCategory(client, command, revision)

  const { rows: [{ now }] } = await client.query<{ now: Date }>('select clock_timestamp() as now')
  if (now >= context.expiresAt) throw new ContentError(401, 'authentication_required')
  const actorId = actor?.id ?? randomUUID()
  if (!actor) {
    await client.query("insert into museum.editor_actors (id, user_id, kind) values ($1, $2, 'editor')",
      [actorId, context.userId])
  }
  if (action) {
    const { rows: [catalog] } = await client.query<{ revision: string }>(`
      update museum.category_catalog set revision = revision + 1 where id = 1 returning revision::text`)
    revision = catalog.revision
    const metadata = { revision: category.revision, catalogRevision: revision,
      ...(previousSlug && { previousSlug, slug: category.slug }),
      ...(changedFields && { changedFields }) }
    await client.query(`
      insert into museum.editorial_events (occurred_at, actor_id, operation_id, request_id, action, target_kind, target_id, metadata)
      values ($1, $2, $3, $4, $5, 'category', $6, $7)`,
    [now, actorId, command.operationId, context.requestId, action, category.id, metadata])
  }
  const status = command.operation === 'category_delete' ? 204 : command.operation === 'category_create' ? 201 : 200
  const result: Receipt['result'] = status === 204 ? {} :
    { categoryId: category.id, revision: category.revision, catalogRevision: revision, changed: Boolean(action) }
  await client.query(`
    insert into museum.editorial_commands (actor_id, operation_id, operation, request_hash, resource_id,
      http_status, result, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
  [actorId, command.operationId, command.operation, hash, category.id, status, result, now])
  return { resource_id: category.id, http_status: status, result }
}
