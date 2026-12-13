export function localDeadline(expiresAt: string, serverTime?: string, receivedAt = Date.now()) {
  const serverNow = serverTime === undefined ? NaN : Date.parse(serverTime)
  const expires = Date.parse(expiresAt)
  return Number.isFinite(serverNow) ? receivedAt + (expires - serverNow) : expires
}

export function timeRemaining(expiresAt: number, now: number) {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000))
  const minutes = Math.floor(seconds / 60).toString().padStart(2, '0')
  return `${minutes}:${(seconds % 60).toString().padStart(2, '0')}`
}
