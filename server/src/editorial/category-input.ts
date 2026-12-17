import { createHash } from 'node:crypto'
import { isUuid } from '../auth/identity.js'
import { isReservedSlug, suggestSlug } from './category-slugs.js'

export class ContentError extends Error {
  constructor(readonly status: number, readonly code: string, readonly details?: object, readonly retryAfter?: number) {
    super(code)
  }
}

type FallbackArt = 'museum' | 'vessel' | 'document' | 'album' | null
type CategoryFields = {
  name: string
  slug: string
  description: string | null
  coverMediaId: null
  coverAlt: null
  fallbackArt: FallbackArt
}
type Revision = { expectedRevision: string }
type CatalogRevision = { expectedCatalogRevision: string }
type Operation =
  | { operation: 'category_create'; target: null; expected: CatalogRevision; parameters: CategoryFields }
  | { operation: 'category_update'; target: string; expected: Revision; parameters: { changes: Partial<CategoryFields> } }
  | { operation: 'category_visibility'; target: string; expected: Revision; parameters: { visible: boolean } }
  | { operation: 'category_reorder'; target: string; expected: CatalogRevision; parameters: { beforeId: string | null } }
  | { operation: 'category_delete'; target: string; expected: Revision; parameters: Record<string, never> }

export type CategoryCommand = Operation & { operationId: string }
type Input = Record<string, unknown>
const fields = ['name', 'slug', 'description', 'coverMediaId', 'coverAlt', 'fallbackArt']
const segmenter = new Intl.Segmenter('uk', { granularity: 'grapheme' })
const validSlug = /^[a-z0-9]+(-[a-z0-9]+)*$/

function invalid(): never {
  throw new ContentError(400, 'invalid_input')
}

function invalidField(field: string): never {
  throw new ContentError(422, 'validation_failed', { field })
}

function input(value: unknown, allowed: string[], required: string[] = allowed): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  const record = value as Input
  if (Object.keys(record).some((key) => !allowed.includes(key)) ||
      required.some((key) => !Object.hasOwn(record, key))) return invalid()
  return record
}

export function categoryId(value: unknown) {
  if (typeof value !== 'string' || !isUuid(value)) return invalid()
  return value.toLowerCase()
}

function operationId(value: unknown) {
  const id = categoryId(value)
  if (id[14] !== '4' || !'89ab'.includes(id[19])) return invalid()
  return id
}

function bigintString(value: unknown, allowZero = false) {
  if (typeof value !== 'string' || value.trim() !== value || !/^(0|[1-9][0-9]{0,18})$/.test(value) ||
      (!allowZero && value === '0') || BigInt(value) > 9223372036854775807n) return invalid()
  return value
}

function normalizeText(value: unknown, field: string, limit: number, singleLine: boolean, reject = invalidField) {
  if (typeof value !== 'string') return invalid()
  if (/\p{Cs}|\p{Bidi_Control}/u.test(value) ||
      /\p{Cc}/u.test(singleLine ? value : value.replaceAll(/\r\n|\n/g, '')) ||
      (singleLine && /[\u2028\u2029]/u.test(value))) return reject(field)
  const text = value.normalize('NFC').trim()
  let length = 0
  const segments = segmenter.segment(text)[Symbol.iterator]()
  while (!segments.next().done) {
    if (++length > limit) return reject(field)
  }
  return text
}

function name(value: unknown) {
  return normalizeText(value, 'name', 120, true) || invalidField('name')
}

function slug(value: unknown, categoryName?: string) {
  if (typeof value !== 'string') return invalid()
  if (value.length > 100 || !validSlug.test(value) || value.trim() !== value) {
    const suggestion = categoryName && suggestSlug(categoryName)
    throw new ContentError(422, 'validation_failed', { field: 'slug', ...(suggestion && { suggestion }) })
  }
  return value
}

export function checkNewSlug(value: string) {
  if (isReservedSlug(value)) invalidField('slug')
}

function description(value: unknown) {
  return value === null ? null : normalizeText(value, 'description', 500, false) || null
}

function cover(value: unknown) {
  if (value !== null) throw new ContentError(422, 'media_not_enabled')
  return null
}

function fallback(value: unknown): FallbackArt {
  if (value === null || value === 'museum' || value === 'vessel' || value === 'document' || value === 'album') return value
  return invalidField('fallbackArt')
}

export function createInput(value: unknown): CategoryCommand {
  const body = input(value, ['operationId', 'expectedCatalogRevision', ...fields],
    ['operationId', 'expectedCatalogRevision', ...fields.slice(0, -1)])
  const categoryName = name(body.name)
  return {
    operation: 'category_create', operationId: operationId(body.operationId), target: null,
    expected: { expectedCatalogRevision: bigintString(body.expectedCatalogRevision) },
    parameters: {
      name: categoryName, slug: slug(body.slug, categoryName), description: description(body.description),
      coverMediaId: cover(body.coverMediaId), coverAlt: cover(body.coverAlt),
      fallbackArt: body.fallbackArt === undefined ? 'museum' : fallback(body.fallbackArt),
    },
  }
}

export function updateInput(id: string, value: unknown): CategoryCommand {
  const body = input(value, ['operationId', 'expectedRevision', 'changes'])
  const changes = input(body.changes, fields, [])
  const categoryName = 'name' in changes ? name(changes.name) : undefined
  return {
    operation: 'category_update', operationId: operationId(body.operationId), target: id,
    expected: { expectedRevision: bigintString(body.expectedRevision) },
    parameters: {
      changes: {
        ...(categoryName !== undefined && { name: categoryName }),
        ...('slug' in changes && { slug: slug(changes.slug, categoryName) }),
        ...('description' in changes && { description: description(changes.description) }),
        ...('coverMediaId' in changes && { coverMediaId: cover(changes.coverMediaId) }),
        ...('coverAlt' in changes && { coverAlt: cover(changes.coverAlt) }),
        ...('fallbackArt' in changes && { fallbackArt: fallback(changes.fallbackArt) }),
      },
    },
  }
}

export function visibilityInput(id: string, value: unknown): CategoryCommand {
  const body = input(value, ['operationId', 'expectedRevision', 'visible'])
  if (typeof body.visible !== 'boolean') return invalid()
  return {
    operation: 'category_visibility', operationId: operationId(body.operationId), target: id,
    expected: { expectedRevision: bigintString(body.expectedRevision) }, parameters: { visible: body.visible },
  }
}

export function reorderInput(value: unknown): CategoryCommand {
  const body = input(value, ['operationId', 'expectedCatalogRevision', 'categoryId', 'beforeId'])
  const id = categoryId(body.categoryId)
  const beforeId = body.beforeId === null ? null : categoryId(body.beforeId)
  if (id === beforeId) return invalidField('beforeId')
  return {
    operation: 'category_reorder', operationId: operationId(body.operationId), target: id,
    expected: { expectedCatalogRevision: bigintString(body.expectedCatalogRevision) }, parameters: { beforeId },
  }
}

export function deleteInput(id: string, value: unknown): CategoryCommand {
  const query = input(value, ['operationId', 'expectedRevision'])
  return {
    operation: 'category_delete', operationId: operationId(query.operationId), target: id,
    expected: { expectedRevision: bigintString(query.expectedRevision) }, parameters: {},
  }
}

type Visibility = 'all' | 'visible' | 'hidden'
type Cursor = { revision: string; position: string; id: string }

export function encodeCategoryCursor(cursor: Cursor, visibility: Visibility, q: string) {
  const filter = createHash('sha256').update(JSON.stringify([visibility, q])).digest('base64url')
  return Buffer.from(JSON.stringify([1, cursor.revision, cursor.position, cursor.id, filter])).toString('base64url')
}

export function categoryListInput(value: unknown) {
  const query = input(value, ['visibility', 'q', 'cursor', 'limit'], [])
  const visibility = query.visibility ?? 'all'
  if (visibility !== 'all' && visibility !== 'visible' && visibility !== 'hidden') return invalid()
  const q = query.q === undefined ? '' : normalizeText(query.q, 'q', 100, true, invalid)
  const limit = query.limit ?? '20'
  if (typeof limit !== 'string' || limit.trim() !== limit || !/^([1-9]|[1-4][0-9]|50)$/.test(limit)) return invalid()
  let cursor: Cursor | null = null
  if (query.cursor !== undefined) {
    if (typeof query.cursor !== 'string' || query.cursor.length > 256 ||
        !/^[A-Za-z0-9_-]+$/.test(query.cursor)) return invalid()
    let decoded: unknown
    try {
      decoded = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'))
    } catch {
      return invalid()
    }
    if (!Array.isArray(decoded) || decoded.length !== 5 || decoded[0] !== 1) return invalid()
    cursor = { revision: bigintString(decoded[1]), position: bigintString(decoded[2], true), id: categoryId(decoded[3]) }
    if (encodeCategoryCursor(cursor, visibility, q) !== query.cursor) return invalid()
  }
  const filter: Visibility = visibility
  return { visibility: filter, q, limit: Number(limit), cursor }
}
