// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import AppError from './error'

vi.mock('next/link', () => ({ default: 'a' }))
vi.mock('@/lib/view/reconnect', () => ({ scheduleReconnect: () => () => undefined }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => { vi.restoreAllMocks() })

it.each([
  [false, 'Loading chunk 12 failed', "You're offline"],
  [true, 'Loading chunk 12 failed', "Couldn't load this page"],
  [true, 'transport error', "Couldn't load page data"],
  [true, 'unexpected failure', 'Something went wrong'],
] as const)('online=%s, %s', (online, message, title) => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
  const host = document.createElement('div')
  const root = createRoot(host)
  act(() => root.render(<AppError error={new Error(message)} reset={() => undefined} />))
  expect(host.querySelector('h1')?.textContent).toBe(title)
  expect(host.querySelector('main')?.dataset.testid).toBe(online ? 'app-error' : 'app-offline')
  act(() => root.unmount())
})
