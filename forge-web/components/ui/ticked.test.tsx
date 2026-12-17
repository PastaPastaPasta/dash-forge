// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { Ticked } from './ticked'

function render(text: string): HTMLDivElement {
  const host = document.createElement('div')
  host.innerHTML = renderToStaticMarkup(<Ticked text={text} />)
  return host
}

describe('Ticked', () => {
  it.each([
    ['Plain text', 'Plain text', []],
    ['Unmatched `tick', 'Unmatched `tick', []],
    ['``', '``', []],
    ['`one``two`', 'onetwo', ['one', 'two']],
    ['```code```', '``code``', ['code']],
  ] as const)('renders %s', (input, text, code) => {
    const host = render(input)
    expect(host.textContent).toBe(text)
    expect([...host.querySelectorAll('code')].map((c) => c.textContent)).toEqual(code)
  })

  it('renders markup literally inside and outside code spans', () => {
    const host = render('<b>plain</b> `<img src=x>`')
    expect(host.textContent).toBe('<b>plain</b> <img src=x>')
    expect(host.querySelector('code')?.textContent).toBe('<img src=x>')
    expect(host.querySelector('b, img')).toBeNull()
  })
})
