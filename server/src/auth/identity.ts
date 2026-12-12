import { createHash, randomBytes } from 'node:crypto'

export const uuidPattern = '^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$'
const uuid = new RegExp(uuidPattern)
export const isUuid = (value: string) => value.length === 36 && uuid.test(value)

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

// Accepts only addresses already validated with isIP, without IPv6 zone IDs.
export function canonicalIp(ip: string) {
  if (!ip.includes(':')) return ip
  const ipv6 = new URL(`http://[${ip}]`).hostname.slice(1, -1)
  const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/u.exec(ipv6)
  if (!mapped) return ipv6
  const address = Number.parseInt(mapped[1], 16) * 65536 + Number.parseInt(mapped[2], 16)
  return [24, 16, 8, 0].map((shift) => (address >>> shift) & 255).join('.')
}
