import assert from 'node:assert/strict'
import { test } from 'node:test'
import { localDeadline, timeRemaining } from '../../src/auth/countdown.ts'
import { asSession } from '../../src/auth/api.ts'

test('MFA setup countdown covers the full hour, rounds up while active and stops at zero', () => {
  const deadline = '2026-12-13T16:00:00.000Z'
  const at = Date.parse(deadline)
  assert.equal(timeRemaining(at, at - 3600_000), '60:00')
  assert.equal(timeRemaining(at, at - 900_000), '15:00')
  assert.equal(timeRemaining(at, at - 1), '00:01')
  assert.equal(timeRemaining(at, at), '00:00')
  assert.equal(timeRemaining(at, at + 10_000), '00:00')
  assert.equal(localDeadline(deadline, '2026-12-13T15:00:00.000Z', 1_000_000), 4_600_000)
})

test('a restored limited MFA session keeps the public deadline but does not gain a profile', () => {
  const expiresAt = '2026-12-13T16:00:00.000Z'
  assert.deepEqual(asSession({ state: 'mfa_recovery', expiresAt, setupMode: 'initial', user: { role: 'admin' } }),
    { state: 'mfa_recovery', expiresAt, localExpiresAt: Date.parse(expiresAt), setupMode: 'initial' })
})

test('grant countdown is independent of clock skew and can use a monotonic clock', () => {
  const expiresAt = '2026-12-13T16:00:00.000Z'
  const serverTime = '2026-12-13T15:00:00.000Z'
  for (const offset of [-7_200_000, 7_200_000]) {
    const receivedAt = Date.parse(serverTime) + offset
    const deadline = localDeadline(expiresAt, serverTime, receivedAt)
    assert.equal(deadline - receivedAt, 3600_000)
    assert.equal(timeRemaining(deadline, deadline - 1), '00:01')
    assert.equal(timeRemaining(deadline, deadline), '00:00')
  }
  assert.equal(localDeadline(expiresAt, serverTime, 12), 3600012)
})
