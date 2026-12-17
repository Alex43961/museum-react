import { ContentError } from './category-input.js'

const perMinute = { read: 120, search: 60, write: 60 }

// Per-instance limits, independent of login. A full bucket never evicts an active actor.
export function createCategoryLimits() {
  const counters = new Map<string, Record<keyof typeof perMinute, number>>()
  let windowEnd = 0

  return (actorId: string, action: keyof typeof perMinute, at = performance.now()) => {
    if (at >= windowEnd) {
      counters.clear()
      windowEnd = at + 60_000
    }
    let counts = counters.get(actorId)
    const retryAfter = Math.max(1, Math.ceil((windowEnd - at) / 1000))
    if (!counts) {
      if (counters.size >= 1024) throw new ContentError(429, 'rate_limited', undefined, retryAfter)
      counts = { read: 0, search: 0, write: 0 }
      counters.set(actorId, counts)
    }
    if (counts[action] >= perMinute[action]) throw new ContentError(429, 'rate_limited', undefined, retryAfter)
    counts[action]++
  }
}
