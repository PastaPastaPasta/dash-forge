import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'

import { FIXTURE, growVectors } from '../../../tools/org-vectors/grow/vectors'

const update = process.env['UPDATE_VECTORS'] === '1'

let built: Record<string, unknown>

beforeAll(async () => {
  const evo = await import('@dashevo/evo-sdk')
  built = JSON.parse(JSON.stringify(await growVectors(await evo.EvoSDK.getLatestVersionNumber()))) as Record<string, unknown>
  if (update) writeFileSync(FIXTURE, `${JSON.stringify(built, null, 1)}\n`)
}, 120_000)

describe('grow-v1.json (organizations made and grown in Forge)', () => {
  it('is what forge-web builds today, byte for byte', () => {
    expect(existsSync(FIXTURE)).toBe(true)
    const want = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, unknown>
    for (const key of Object.keys(want)) expect(built[key], key).toEqual(want[key])
    expect(Object.keys(built).sort()).toEqual(Object.keys(want).sort())
  })
})
