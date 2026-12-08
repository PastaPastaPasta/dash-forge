// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { BuildCheck } from '@/lib/build-check'

const checkThisBuild = vi.hoisted(() => vi.fn<() => Promise<BuildCheck>>())
vi.mock('@/lib/build-check', () => ({ checkThisBuild }))

const { BuildIntegrityNotice } = await import('./build-integrity-notice')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('BuildIntegrityNotice', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    checkThisBuild.mockReset()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  it('does not contact GitHub automatically on mount', () => {
    act(() => root.render(<BuildIntegrityNotice />))
    expect(checkThisBuild).not.toHaveBeenCalled()
    expect(host.querySelector('[data-testid="build-integrity-check"]')).not.toBeNull()
  })

  it('checks provenance only on explicit click and warns on an unpublished build', async () => {
    checkThisBuild.mockResolvedValueOnce('unpublished')
    act(() => root.render(<BuildIntegrityNotice />))
    const btn = host.querySelector('[data-testid="build-integrity-check"]') as HTMLButtonElement
    await act(async () => {
      btn.click()
    })
    expect(checkThisBuild).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('Unpublished build — verify before unlocking keys.')
  })

  it('shows confirmation when clicked on a published build', async () => {
    checkThisBuild.mockResolvedValueOnce('published')
    act(() => root.render(<BuildIntegrityNotice />))
    const btn = host.querySelector('[data-testid="build-integrity-check"]') as HTMLButtonElement
    await act(async () => {
      btn.click()
    })
    expect(checkThisBuild).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('Published build attestation found on GitHub.')
  })

  it('shows an offline note on unknown and deduplicates rapid double-clicks', async () => {
    let resolveCheck!: (v: BuildCheck) => void
    checkThisBuild.mockImplementationOnce(
      () =>
        new Promise<BuildCheck>((resolve) => {
          resolveCheck = resolve
        }),
    )
    act(() => root.render(<BuildIntegrityNotice />))
    const btn = host.querySelector('[data-testid="build-integrity-check"]') as HTMLButtonElement
    act(() => {
      btn.click()
      btn.click()
    })
    expect(checkThisBuild).toHaveBeenCalledTimes(1)
    await act(async () => {
      resolveCheck('unknown')
    })
    expect(host.textContent).toContain('Could not check build attestation. Try again.')
  })

  it('ignores late check resolution after unmount', async () => {
    let resolveCheck!: (v: BuildCheck) => void
    checkThisBuild.mockImplementationOnce(
      () =>
        new Promise<BuildCheck>((resolve) => {
          resolveCheck = resolve
        }),
    )
    act(() => root.render(<BuildIntegrityNotice />))
    const btn = host.querySelector('[data-testid="build-integrity-check"]') as HTMLButtonElement
    act(() => {
      btn.click()
    })
    act(() => root.unmount())
    await act(async () => {
      resolveCheck('unpublished')
    })
    expect(checkThisBuild).toHaveBeenCalledTimes(1)
  })
})
