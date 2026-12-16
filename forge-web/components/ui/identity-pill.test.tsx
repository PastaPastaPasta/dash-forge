// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { IdentityPill } from './identity-pill'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ID = 'E6XMocAWp4pcgZicQrGR7DYuWu3VWg74eAV1tw6mPH7Z'
let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

it('cuts a long name off on one line by default, beside the short id', () => {
  act(() => root.render(<IdentityPill identityId={ID} name="w18contrib.dash" />))
  expect(host.querySelector('[data-name]')!.className).toContain('truncate')
  expect(host.querySelector('[data-testid="identity-id"]')).not.toBeNull()
})

it('nameOnly + wrap: the whole name wraps, no short id, the full id in its title', () => {
  act(() => root.render(<IdentityPill identityId={ID} name="w18contrib.dash" nameOnly wrap />))
  const name = host.querySelector('[data-name]')!
  expect(name.className).not.toContain('truncate')
  expect(name.getAttribute('title')).toBe(`w18contrib.dash · ${ID}`)
  expect(host.querySelector('[data-testid="identity-id"]')).toBeNull()
  expect((host.firstElementChild as HTMLElement).className).toContain('whitespace-normal')
})

it('nameOnly with no name yet still shows the short id', () => {
  act(() => root.render(<IdentityPill identityId={ID} nameOnly />))
  expect(host.querySelector('[data-testid="identity-id"]')).not.toBeNull()
})
