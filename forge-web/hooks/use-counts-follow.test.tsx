// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'

const dropped = vi.hoisted(() => ({ n: 0 }))
vi.mock('@/lib/repo', () => ({ invalidateRepoFeed: () => dropped.n++ }))
import type { RepoRef } from '@/lib/repo'
import { useCountsFollow } from './use-stale-when-shown'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const repo = { repoId: 'R' } as RepoRef
function Page({ id, open }: { id: string; open: boolean | null }): null {
  useCountsFollow(repo, id, open)
  return null
}

it('reads the counts again when the thread on the page closes, not when another opens', () => {
  const root = createRoot(document.createElement('div'))
  const show = (id: string, open: boolean | null): number => {
    act(() => root.render(<Page id={id} open={open} />))
    return dropped.n
  }
  expect(show('1', null)).toBe(0)
  expect(show('1', true)).toBe(0)
  expect(show('1', null)).toBe(0)
  expect(show('1', false)).toBe(1)
  expect(show('2', true)).toBe(1)
  act(() => root.unmount())
})
