import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { EnabledAuthConfig } from '../auth-config.js'

const stepMs = 30_000
const secretSize = 20
const nonceSize = 12
const tagSize = 16
const digits = 6
const base32Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function totpCode(secret: Buffer, step: bigint, width = digits) {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(step)
  const mac = createHmac('sha1', secret).update(counter).digest()
  const offset = mac[mac.length - 1] & 15
  const value = (mac.readUInt32BE(offset) & 0x7fff_ffff) % 10 ** width
  return String(value).padStart(width, '0')
}

export function findTotpStep(secret: Buffer, code: string, at: Date, previous = -1n) {
  if (code.length !== digits || !/^\d+$/u.test(code)) return undefined
  const submitted = Buffer.from(code, 'ascii')
  const current = BigInt(Math.floor(at.getTime() / stepMs))
  for (const step of [current, current - 1n, current + 1n]) {
    if (step >= 0 && timingSafeEqual(submitted, Buffer.from(totpCode(secret, step)))) {
      // Reject a replay even in the unlikely case that adjacent steps produce the same code.
      return step > previous ? step : undefined
    }
  }
}

export function newTotpSecret() {
  return randomBytes(secretSize)
}

export function totpUri(secret: Buffer, origin: string, account: string) {
  let value = 0
  let bits = 0
  let encoded = ''
  for (const byte of secret) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      encoded += base32Alphabet[(value >>> bits) & 31]
    }
  }
  // A 20-byte secret produces exactly 32 Base32 characters.
  const issuer = new URL(origin).hostname
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`
  const parameters = new URLSearchParams({ secret: encoded, issuer, algorithm: 'SHA1', digits: '6', period: '30' })
  return `otpauth://totp/${label}?${parameters}`
}

export function createTotpEnvelope(keys: EnabledAuthConfig['totpKeys']) {
  const aad = (context: string, version: number) => Buffer.from(`museum:totp:v1:${version}:${context}`)
  return {
    activeVersion: keys.activeVersion,
    encrypt(secret: Buffer, context: string) {
      const version = keys.activeVersion
      const key = keys.keys.get(version)
      if (!key) throw new Error('Missing active TOTP key')
      const nonce = randomBytes(nonceSize)
      const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: tagSize })
      cipher.setAAD(aad(context, version))
      const payload = Buffer.concat([cipher.update(secret), cipher.final()])
      return { version, ciphertext: Buffer.concat([nonce, cipher.getAuthTag(), payload]) }
    },
    decrypt(ciphertext: Buffer, version: number, context: string) {
      const key = keys.keys.get(version)
      if (!key || ciphertext.length !== nonceSize + tagSize + secretSize) throw new Error('Invalid TOTP envelope')
      const decipher = createDecipheriv('aes-256-gcm', key, ciphertext.subarray(0, nonceSize), { authTagLength: tagSize })
      decipher.setAAD(aad(context, version))
      decipher.setAuthTag(ciphertext.subarray(nonceSize, nonceSize + tagSize))
      return Buffer.concat([decipher.update(ciphertext.subarray(nonceSize + tagSize)), decipher.final()])
    },
  }
}
