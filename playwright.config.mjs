import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { defineConfig } from '@playwright/test'

// Playwright 1.66 also captures an accessibility snapshot on failure unless this is set.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1'
process.env.MUSEUM_HTTPS_PORT ??= '3444'
const opencodeTemp = join(tmpdir(), 'opencode')

export default defineConfig({
  testDir: './frontend/e2e',
  workers: 1,
  timeout: 100_000,
  retries: 0,
  preserveOutput: 'never',
  outputDir: join(existsSync(opencodeTemp) ? opencodeTemp : tmpdir(), `museum-e2e-${randomUUID()}`),
  use: {
    baseURL: `https://localhost:${process.env.MUSEUM_HTTPS_PORT}`,
    channel: 'chrome',
    ignoreHTTPSErrors: false,
    actionTimeout: 10_000,
    navigationTimeout: 15_000,
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
})
