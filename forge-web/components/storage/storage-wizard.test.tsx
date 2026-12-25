// @vitest-environment jsdom
/**
 * Storage profile removal uses the in-app confirm dialog and computes `withoutProfile` against
 * the latest config when confirmed, so a profile added by sync while the dialog is open is not
 * overwritten or marked deleted.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { StorageConfig, StorageProfile } from '@/lib/storage'
import { Profiles, StorageWizardView } from './storage-wizard'

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

const profile = (name: string): StorageProfile => ({ name, settings: { kind: 'platform', provider: 'platform' }, secrets: {} })
const makeConfig = (names: readonly string[]): StorageConfig => ({
  version: 1,
  profiles: names.map(profile),
  defaultPolicy: null,
  repoPolicies: {},
  lastTests: {},
})

describe('Profiles removal confirmation', () => {
  it('preserves a profile synced while the confirm dialog is open and never calls window.confirm', async () => {
    const nativeConfirm = vi.spyOn(window, 'confirm')
    const save = vi.fn(async (_next: StorageConfig) => undefined)

    act(() => root.render(<Profiles config={makeConfig(['alpha'])} storable save={save} onEdit={() => undefined} />))
    const removeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Remove alpha"]')!
    await act(async () => removeBtn.click())
    expect(nativeConfirm).not.toHaveBeenCalled()
    expect(host.querySelector('[role="dialog"]')).not.toBeNull()

    // A settings sync adds `beta` while the confirm dialog for `alpha` is still open.
    act(() => root.render(<Profiles config={makeConfig(['alpha', 'beta'])} storable save={save} onEdit={() => undefined} />))

    const confirmBtn = host.querySelector<HTMLButtonElement>('[data-testid="confirm-action"]')!
    await act(async () => confirmBtn.click())

    expect(save).toHaveBeenCalledTimes(1)
    const saved = save.mock.calls[0]![0]
    expect(saved.profiles.map((p) => p.name)).toEqual(['beta'])
  })
})

describe('adding storage on a phone', () => {
  it('folds the providers until asked, on a phone only', () => {
    const config = makeConfig([])
    const storage = { config, save: vi.fn(), loading: false, error: null, storable: true, needsUnlock: false, usable: config, sealed: false, storedSince: async () => false, reload: vi.fn(), discard: vi.fn() }
    act(() => root.render(<StorageWizardView storage={storage} />))
    const tiles = (): string[] => host.querySelector('#storage-providers')!.className.split(' ')
    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="storage-add-on-phone"]')!
    expect(tiles()).toEqual(expect.arrayContaining(['hidden', 'md:grid']))
    expect(toggle.closest('.md\\:hidden')).not.toBeNull()
    act(() => toggle.click())
    expect(tiles()).not.toContain('hidden')
    // Mounted afresh: nothing was opened.
    act(() => root.render(<StorageWizardView key="embedded" storage={storage} embedded />))
    expect(host.querySelector('[data-testid="storage-add-on-phone"]')).toBeNull()
    expect(tiles()).not.toContain('hidden')
  })
})

describe('renaming saved storage', () => {
  it.each([true, false, null])('keeps the previous test (%s) and requires a test after editing the connection', async (ok) => {
    const saved: StorageProfile = {
      name: 'old', settings: { kind: 's3', provider: 'aws', endpoint: 'https://s3.example.org', region: 'us-east-1', bucket: 'bucket', pathStyle: true, publicUrl: 'https://cdn.example.org', prefix: '' },
      secrets: { accessKeyId: 'fixture', secretAccessKey: 'fixture' },
    }
    const config: StorageConfig = { ...makeConfig([]), profiles: [saved], lastTests: ok === null ? {} : { old: { at: 123, ok } } }
    const save = vi.fn(async (_next: StorageConfig) => undefined)
    const storage = { config, save, loading: false, error: null, storable: true, needsUnlock: false, usable: config, sealed: false, storedSince: async () => false, reload: vi.fn(), discard: vi.fn() }
    act(() => root.render(<StorageWizardView storage={storage} />))
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Edit old"]')!.click())
    const set = (field: string, value: string): void => {
      const input = host.querySelector<HTMLInputElement>(`[name="forge-storage-${field}"]`)!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      act(() => input.dispatchEvent(new Event('input', { bubbles: true })))
    }
    const button = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Save profile')!
    set('name', 'new')
    expect(button.disabled).toBe(false)
    if (ok === false) expect(host.textContent).toContain('Some checks failed')
    set('bucket', 'other')
    expect(button.disabled).toBe(true)
    set('bucket', 'bucket')
    await act(async () => button.click())
    expect(save.mock.lastCall?.[0].lastTests).toEqual(ok === null ? {} : { new: { at: 123, ok } })
  })
})
