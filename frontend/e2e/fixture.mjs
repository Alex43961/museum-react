import { test as base } from '@playwright/test'
import { withMuseum } from '../museum.mjs'

export const test = base.extend({
  museum: [async ({ browserName }, use) => {
    if (browserName !== 'chromium') throw new Error('The museum E2E fixture requires Chrome.')
    await withMuseum(use, true)
  }, { scope: 'worker', timeout: 90_000 }],
})
