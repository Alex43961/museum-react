import { createInterface } from 'node:readline'
import { origin, withMuseum } from './museum.mjs'

const fixtureAddress = /^[a-z0-9][a-z0-9.+_-]*@example\.test$/iu
const mailPath = new RegExp(`${origin}/api/v1/auth/(?:email/confirm|password/reset)#token=[A-Za-z0-9_-]{43}`, 'u')

try {
  await withMuseum(async ({ smtp, issueAdminGrant }, signal) => {
    const terminal = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) })
    const close = () => terminal.close()
    signal.addEventListener('abort', close, { once: true })
    terminal.on('SIGINT', close)
    const commands = 'mail <email@example.test> | bootstrap <email@example.test> | grant-recovery <email@example.test> | quit'
    console.log(`Isolated museum is available at ${origin}\n${commands}`)
    try {
      for await (const line of terminal) {
        const [command, email, extra] = line.trim().split(/\s+/u)
        if (command === 'quit' && !email) break
        if (!['mail', 'bootstrap', 'grant-recovery'].includes(command) || !email || extra || !fixtureAddress.test(email)) {
          console.log(commands)
          continue
        }
        if (command === 'mail') {
          const link = smtp.take(email)?.match(mailPath)?.[0]
          console.log(link ?? 'No test link yet. If you just requested one, try again shortly.')
        } else {
          try {
            const grant = await issueAdminGrant(email, command)
            console.log(`Single-use grant for the selected test account: ${grant}`)
          } catch {
            console.log('Operation declined. Check the confirmed test address, administrator role, and whether an unused grant is still valid.')
          }
        }
      }
    } finally {
      signal.removeEventListener('abort', close)
      terminal.close()
    }
  }, false, (message) => console.log(message))
} catch {
  console.error('The isolated stand did not start or was interrupted. Check TLS paths, Docker and port 3443.')
  process.exitCode = 1
}
