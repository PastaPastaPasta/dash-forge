// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useUiStore } from '@/hooks/use-ui-store'
import LoginPage from './page'

const session = vi.hoisted(() => ({ identity: null as string | null, resuming: true }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => session }))
vi.mock('@/components/app-shell', () => ({ AppShell: ({ children }: { children: ReactNode }) => <>{children}</> }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it.each([true, false])('waits for resume before choosing whether to open the sheet (kept session: %s)', (kept) => {
  const host = document.createElement('div')
  const root = createRoot(host)
  session.identity = null
  session.resuming = true
  act(() => root.render(<LoginPage />))
  expect(useUiStore.getState().loginOpen).toBe(false)
  session.identity = kept ? '9r27eDsuXEqoMNymW1A2MKFrpBhzSkepVKwXrGzq9dUD' : null
  session.resuming = false
  act(() => root.render(<LoginPage />))
  expect(useUiStore.getState().loginOpen).toBe(!kept)
  if (!kept) {
    const reopen = host.querySelector('button')!
    expect(reopen.closest('[hidden]')).not.toBeNull()
    act(() => useUiStore.getState().closeLogin())
    expect(reopen.closest('[hidden]')).toBeNull()
    expect(reopen.textContent).toBe('Open sign-in')
    act(() => reopen.click())
    expect(useUiStore.getState().loginOpen).toBe(true)
    expect(host.querySelector('button')).toBe(reopen)
    expect(reopen.closest('[hidden]')).not.toBeNull()
  }
  if (kept) expect(host.querySelector('a')?.getAttribute('href')).toMatch(/^\/explore\/?$/)
  act(() => root.unmount())
  useUiStore.getState().closeLogin()
})
