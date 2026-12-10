import { createHash, randomBytes } from 'node:crypto'

const localPart = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/iu
const domainLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu

export function isValidEmail(email: string) {
  if (email.length > 254 || /[^\x21-\x7e]/u.test(email)) return false
  const parts = email.split('@')
  if (parts.length !== 2) return false
  const [local, domain] = parts
  const labels = domain.split('.')
  return local.length <= 64 && localPart.test(local) && labels.length >= 2 && labels.every((part) => domainLabel.test(part))
}

export function tokenDigest(token: string): Buffer | undefined {
  if (token.length !== 43) return undefined
  const bytes = Buffer.from(token, 'base64url')
  if (bytes.length !== 32 || bytes.toString('base64url') !== token) return undefined
  return createHash('sha256').update(bytes).digest()
}

export function createToken() {
  const bytes = randomBytes(32)
  return { text: bytes.toString('base64url'), digest: createHash('sha256').update(bytes).digest() }
}
