import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSmtpDelivery } from '../src/auth/smtp.js'
import { startLoopbackSmtp } from './loopback-smtp.js'

test('temporary loopback SMTP captures fixture mail from the real delivery adapter and rejects other addresses', async () => {
  const smtp = await startLoopbackSmtp()
  try {
    const delivery = createSmtpDelivery({
      host: '127.0.0.1', port: smtp.port, security: 'local', from: 'museum@example.test',
    })
    const fixture = {
      to: 'fixture@example.test', subject: 'Тест',
      text: 'Підтвердження\r\nhttps://localhost:3443/api/v1/auth/email/confirm#token=fixture\r\n.Тест',
    }
    await delivery.send(fixture)
    assert.equal(smtp.take(fixture.to)?.trimEnd(), fixture.text)
    assert.equal(smtp.take(fixture.to), undefined)
    await assert.rejects(delivery.send({ ...fixture, to: 'fixture@outside.invalid' }))
  } finally {
    await smtp.close()
  }
})
