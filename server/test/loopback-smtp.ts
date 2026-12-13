import { createServer, type Socket } from 'node:net'

const maxBytes = 64 * 1024

function textBody(message: string) {
  const separator = message.indexOf('\r\n\r\n')
  if (separator < 0) return ''
  const headers = message.slice(0, separator)
  const body = message.slice(separator + 4)
  const encoding = /^Content-Transfer-Encoding:\s*(\S+)/imu.exec(headers)?.[1].toLowerCase()
  if (encoding === 'base64') return Buffer.from(body, 'base64').toString('utf8')
  if (encoding !== 'quoted-printable') return body
  return Buffer.from(body.replace(/=\r\n/gu, '').replace(/=([\dA-F]{2})/giu, (_, code: string) =>
    String.fromCharCode(Number.parseInt(code, 16))), 'latin1').toString('utf8')
}

// Test-only SMTP sink: one local recipient per message, with no relay or storage.
export async function startLoopbackSmtp() {
  const messages = new Map<string, string[]>()
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    socket.setTimeout(10_000, () => socket.destroy())
    socket.setEncoding('utf8')
    let buffered = ''
    let receiving = false
    let hasSender = false
    let recipient: string | undefined
    let message = ''

    function lineReceived(line: string) {
      if (receiving) {
        if (line !== '.') {
          message += `${line.startsWith('..') ? line.slice(1) : line}\r\n`
          return
        }
        if (recipient) {
          const inbox = messages.get(recipient) ?? []
          inbox.push(textBody(message))
          if (inbox.length > 8) inbox.shift()
          messages.set(recipient, inbox)
        }
        receiving = false
        message = ''
        hasSender = false
        recipient = undefined
        socket.write('250 Accepted for testing\r\n')
        return
      }
      if (/^(?:EHLO|HELO) /iu.test(line)) socket.write('250 localhost\r\n')
      else if (/^MAIL FROM:<[^<>]*>$/iu.test(line)) {
        hasSender = true
        recipient = undefined
        socket.write('250 Sender accepted\r\n')
      } else if (/^RCPT TO:</iu.test(line) && hasSender && !recipient) {
        recipient = /^RCPT TO:<([\w.+-]+@example\.test)>$/iu.exec(line)?.[1].toLowerCase()
        socket.write(recipient ? '250 Recipient accepted\r\n' : '550 A fixture recipient is required\r\n')
      } else if (/^DATA$/iu.test(line) && recipient) {
        receiving = true
        socket.write('354 End with a single dot\r\n')
      } else if (/^QUIT$/iu.test(line)) socket.end('221 Closing\r\n')
      else socket.write('503 Unexpected command\r\n')
    }

    socket.write('220 localhost test SMTP\r\n')
    socket.on('data', (chunk: string) => {
      buffered += chunk
      let end: number
      while ((end = buffered.indexOf('\r\n')) !== -1) {
        if (Buffer.byteLength(message) + Buffer.byteLength(buffered) > maxBytes) {
          socket.destroy()
          return
        }
        const line = buffered.slice(0, end)
        buffered = buffered.slice(end + 2)
        lineReceived(line)
      }
      if (Buffer.byteLength(message) + Buffer.byteLength(buffered) > maxBytes) socket.destroy()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('SMTP fixture address unavailable')
  return {
    port: address.port,
    take(recipient: string) { return messages.get(recipient.toLowerCase())?.shift() },
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
      messages.clear()
    },
  }
}
