import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { readAuthConfig } from '../auth-config.js'
import { tokenDigest } from './identity.js'

export type MailKeys = NonNullable<ReturnType<typeof readAuthConfig>['mailKeys']>
export type TokenPurpose = 'verify_email' | 'reset_password'
export type MailMessage = { to: string; subject: string; text: string }
export type MailDelivery = { send(message: MailMessage): Promise<void>; close?(): void }

const nonceLength = 12
const tagLength = 16

export function createMailContent(keys: MailKeys, origin: string, apiPrefix: string) {
  return {
    encrypt(token: string, tokenId: string) {
      const keyVersion = keys.activeVersion
      const key = keys.keys.get(keyVersion)
      if (!key) throw new Error('Missing active mail encryption key')
      const nonce = randomBytes(nonceLength)
      const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: tagLength })
      cipher.setAAD(Buffer.from(`museum-mail-v1:${tokenId}:${keyVersion}`))
      const payload = Buffer.concat([cipher.update(token, 'ascii'), cipher.final()])
      return { keyVersion, ciphertext: Buffer.concat([nonce, cipher.getAuthTag(), payload]) }
    },
    message(to: string, purpose: TokenPurpose, tokenId: string, ciphertext: Buffer, keyVersion: number): MailMessage {
      const key = keys.keys.get(keyVersion)
      if (!key || ciphertext.length !== nonceLength + tagLength + 43) throw new Error('Invalid mail envelope')
      const decipher = createDecipheriv('aes-256-gcm', key, ciphertext.subarray(0, nonceLength), { authTagLength: tagLength })
      decipher.setAAD(Buffer.from(`museum-mail-v1:${tokenId}:${keyVersion}`))
      decipher.setAuthTag(ciphertext.subarray(nonceLength, nonceLength + tagLength))
      const token = Buffer.concat([decipher.update(ciphertext.subarray(nonceLength + tagLength)), decipher.final()]).toString('ascii')
      if (!tokenDigest(token)) throw new Error('Invalid mail payload')
      const verify = purpose === 'verify_email'
      const route = verify ? '/auth/email/confirm' : '/auth/password/reset'
      const url = new URL(`${apiPrefix}${route}`, origin)
      url.hash = `token=${token}`
      const subject = verify ? 'Підтвердьте електронну пошту' : 'Відновлення пароля'
      const instruction = verify
        ? 'Перейдіть за посиланням, щоб підтвердити електронну пошту та встановити пароль:'
        : 'Перейдіть за посиланням, щоб встановити новий пароль:'
      return { to, subject, text: `${instruction}\n\n${url.href}\n\nЯкщо ви не надсилали запит, проігноруйте цей лист.` }
    },
  }
}
