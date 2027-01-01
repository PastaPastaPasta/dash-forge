import { test, expect } from '@playwright/test'
import { repoUrl, skipWithoutFixture, waitForRepoResolved } from './helpers'

// needs the read fixture seeded on this network (e2e/network.ts)
skipWithoutFixture()

/**
 * The build splits the SDK by function (`scripts/wasm-split.cjs`): a page waits for the first file, and a
 * function missing from it holds the page while its file downloads. Reading must not get there. When this
 * fails, the recorded profile lacks what a page now runs: record it again (docs/BUILDING.md).
 */
test('sp-1. a first visit reads with the first file of the SDK, and loads the rest once it is quiet', async ({ page }) => {
  const files: string[] = []
  page.on('request', (r) => {
    const file = /\/wasm_sdk_bg\.[0-9a-f]+\.(\d+)\.wasm$/.exec(new URL(r.url()).pathname)
    if (file) files.push(file[1]!)
  })
  await page.goto(repoUrl(), { waitUntil: 'domcontentloaded' })
  await waitForRepoResolved(page)
  expect(files[0]).toBe('0')
  const missed = (): Promise<number> => page.evaluate(() => performance.getEntriesByName('forge:sdk-on-the-spot').length)
  expect(await missed()).toBe(0)
  await expect.poll(() => files.length, { timeout: 60_000 }).toBeGreaterThan(1)
  expect(await missed()).toBe(0)
  // Each file once: none was asked for again on the spot.
  expect(new Set(files).size).toBe(files.length)
})
