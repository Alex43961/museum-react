import { createConnection, isIP, type Socket } from 'node:net'
import nodemailer, { type SMTPTransportOptions } from 'nodemailer'
import type { MailDelivery } from './mail-content.js'

export type SmtpSettings = {
  host: string
  port: number
  security: 'tls' | 'starttls' | 'local'
  from: string
  auth?: { user: string; pass: string }
}

export function createSmtpDelivery(settings: SmtpSettings): MailDelivery {
  return {
    async send(message) {
      let socket: Socket | undefined
      let expired = false
      const options: SMTPTransportOptions = {
        host: settings.host,
        port: settings.port,
        secure: settings.security === 'tls',
        requireTLS: settings.security === 'starttls',
        ignoreTLS: settings.security === 'local',
        auth: settings.auth,
        tls: { servername: isIP(settings.host) ? undefined : settings.host },
        connectionTimeout: 5_500,
        greetingTimeout: 5_000,
        socketTimeout: 5_000,
        socketCloseTimeout: 0,
        maxResponseSize: 16_384,
        disableFileAccess: true,
        disableUrlAccess: true,
        getSocket(_options, callback) {
          if (expired) {
            callback(new Error('SMTP deadline exceeded'))
            return
          }
          const connection = createConnection({ host: settings.host, port: settings.port })
          socket = connection
          const failed = (error: Error) => callback(error)
          connection.on('error', () => {})
          connection.once('error', failed)
          connection.once('connect', () => {
            connection.off('error', failed)
            callback(null, { connection })
          })
        },
      }
      const transport = nodemailer.createTransport(options)
      // This deadline also covers DNS, a slow peer, and teardown, and is shorter than the lease.
      let timer: NodeJS.Timeout | undefined
      try {
        const info = await Promise.race([
          transport.sendMail({
            from: { name: 'Історико-краєзнавчий музей', address: settings.from },
            to: { name: '', address: message.to },
            subject: message.subject,
            text: message.text,
            disableFileAccess: true,
            disableUrlAccess: true,
          }),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              expired = true
              reject(new Error('SMTP deadline exceeded'))
              socket?.destroy(new Error('SMTP deadline exceeded'))
            }, 6_000)
          }),
        ])
        if (!info.accepted.length) throw new Error('SMTP did not accept the recipient')
      } finally {
        clearTimeout(timer)
        if (!expired) socket?.destroy()
        transport.close()
      }
    },
  }
}
