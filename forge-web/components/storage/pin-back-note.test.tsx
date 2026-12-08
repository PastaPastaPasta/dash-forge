// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { StorageConfigState } from '@/hooks/use-storage-config'

vi.mock('next/link', () => ({ default: (props: React.ComponentProps<'a'>) => <a {...props} /> }))
import { PinBackNote } from './pin-back-note'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PUBLIC = { name: 'r2', settings: { kind: 's3', bucket: 'b', region: 'auto', endpoint: 'https://acct.r2.cloudflarestorage.com', publicUrl: 'https://cdn.example', prefix: '' }, secrets: { accessKeyId: 'a', secretAccessKey: 's' } }
const storage = (profiles: unknown[]) => ({ config: { profiles, defaultPolicy: null } }) as unknown as StorageConfigState
let host: HTMLDivElement; let root: Root
beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host) })
afterEach(() => { act(() => root.unmount()); host.remove() })
const render = async (url: string, profiles: unknown[]) => {
  history.replaceState(null, '', url)
  act(() => root.unmount()); root = createRoot(host)
  await act(async () => root.render(<PinBackNote storage={storage(profiles)} />))
}

describe('PinBackNote', () => {
  it('offers the way back to pinning once a profile others can read is saved', async () => {
    await render(`/settings/storage/?next=${encodeURIComponent('/owner/repo?repo=r#pin')}`, [PUBLIC])
    const back = host.querySelector('a')
    expect(back?.textContent).toBe('Back to pinning')
    expect(back?.getAttribute('href')).toBe('/owner/repo?repo=r#pin')
  })

  it('says why you are here before such a profile exists', async () => {
    await render(`/settings/storage/?next=${encodeURIComponent('/repo/?owner=o&name=tools#pin')}`, [])
    expect(host.querySelector('[data-testid="pin-why"]')?.textContent).toBe("Set up storage others can read to pin tools. Once it is saved, a button here takes you back.")
    expect(host.querySelector('a')).toBeNull()
    await render(`/settings/storage/?next=${encodeURIComponent('/owner/repo?repo=r#pin')}`, [])
    expect(host.textContent).toBe("Set up storage others can read to pin this repo. Once it is saved, a button here takes you back.")
  })

  it('says nothing while your storage settings are still opening', async () => {
    history.replaceState(null, '', `/settings/storage/?next=${encodeURIComponent('/repo/?owner=o&name=tools#pin')}`)
    act(() => root.unmount()); root = createRoot(host)
    await act(async () => root.render(<PinBackNote storage={{ config: null, loading: true } as unknown as StorageConfigState} />))
    expect(host.textContent).toBe('')
  })

  it('keeps the note while a save reloads the settings', async () => {
    history.replaceState(null, '', `/settings/storage/?next=${encodeURIComponent('/repo/?owner=o&name=tools#pin')}`)
    act(() => root.unmount()); root = createRoot(host)
    await act(async () => root.render(<PinBackNote storage={{ config: { profiles: [PUBLIC] }, loading: true } as unknown as StorageConfigState} />))
    expect(host.querySelector('a')?.textContent).toBe('Back to pinning')
  })

  it('stays hidden for other arrivals', async () => {
    await render(`/settings/storage/?next=${encodeURIComponent('/org/?id=Org1')}#sync`, [PUBLIC])
    expect(host.textContent).toBe('')
  })
})
