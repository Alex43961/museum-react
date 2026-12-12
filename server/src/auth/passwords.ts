import { argon2, randomBytes, timingSafeEqual } from 'node:crypto'

export const passwordMinLength = 15
export const passwordMaxLength = 128
const passwordMaxBytes = 512
const current = { memory: 65_536, passes: 3, parallelism: 1 }
const tagLength = 32

export class PasswordCapacityError extends Error {}

function isValidEncoding(password: string) {
  return Buffer.byteLength(password, 'utf8') <= passwordMaxBytes && !/\p{Cs}/u.test(password)
}

export function isValidPassword(password: string) {
  if (!isValidEncoding(password)) return false
  const length = [...password].length
  return length >= passwordMinLength && length <= passwordMaxLength
}

function decode(value: string) {
  const bytes = Buffer.from(value, 'base64url')
  return bytes.toString('base64url') === value ? bytes : undefined
}

function parseHash(hash: string) {
  if (hash.length > 160) return undefined
  const fields = /^\$argon2id\$museum-v1\$m=(\d{1,5}),t=(\d),p=(\d)\$([A-Za-z0-9_-]{22,43})\$([A-Za-z0-9_-]{43})$/u.exec(hash)
  if (!fields || fields[0] !== hash) return undefined
  const [, m, t, p, encodedSalt, encodedTag] = fields
  const memory = Number(m)
  const passes = Number(t)
  const parallelism = Number(p)
  if (m !== String(memory) || memory < 19_456 || memory > current.memory ||
    passes < 2 || passes > 4 || parallelism < 1 || parallelism > 2 || memory % (4 * parallelism) !== 0) return undefined
  const salt = decode(encodedSalt)
  const tag = decode(encodedTag)
  if (!salt || salt.length < 16 || salt.length > 32 || !tag || tag.length !== tagLength) return undefined
  return { memory, passes, parallelism, salt, tag }
}

export function createPasswords(concurrency = 2, queueLimit = 8) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 ||
    !Number.isSafeInteger(queueLimit) || queueLimit < 0) throw new RangeError('Invalid password worker limits')
  let active = 0
  const waiting: (() => void)[] = []
  const dummy = { ...current, salt: randomBytes(16), tag: randomBytes(tagLength) }

  async function derive(message: string, nonce: Buffer, parameters: typeof current) {
    if (active < concurrency) {
      active += 1
    } else {
      if (waiting.length >= queueLimit) throw new PasswordCapacityError('Password workers are busy')
      await new Promise<void>((resolve) => waiting.push(resolve))
    }
    try {
      return await new Promise<Buffer>((resolve, reject) => {
        argon2('argon2id', { memory: parameters.memory, passes: parameters.passes, parallelism: parameters.parallelism,
          message, nonce, tagLength }, (error, tag) => error ? reject(error) : resolve(tag))
      })
    } finally {
      const next = waiting.shift()
      if (next) next()
      else active -= 1
    }
  }

  return {
    async hash(password: string) {
      if (!isValidPassword(password)) throw new TypeError('Invalid password length or encoding')
      const salt = randomBytes(16)
      const tag = await derive(password, salt, current)
      const { memory, passes, parallelism } = current
      return `$argon2id$museum-v1$m=${memory},t=${passes},p=${parallelism}$${salt.toString('base64url')}$${tag.toString('base64url')}`
    },
    async verify(password: string, hash: string) {
      const parsed = parseHash(hash)
      if (!parsed || !isValidEncoding(password)) return false
      const tag = await derive(password, parsed.salt, parsed)
      return timingSafeEqual(tag, parsed.tag)
    },
    async verifyLogin(password: string, hash: string | null) {
      const parsed = hash === null ? undefined : parseHash(hash)
      const parameters = parsed ?? dummy
      const validEncoding = isValidEncoding(password)
      const tag = await derive(validEncoding ? password : 'invalid password input', parameters.salt, parameters)
      return timingSafeEqual(tag, parameters.tag) && parsed !== undefined && validEncoding
    },
    needsRehash(hash: string) {
      const parsed = parseHash(hash)
      return !parsed || parsed.memory !== current.memory || parsed.passes !== current.passes ||
        parsed.parallelism !== current.parallelism
    },
  }
}
