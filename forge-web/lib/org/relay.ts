import { isPublicHttpsUrl } from '../net'

const MAX_PAGE_BYTES = 4 * 1024 * 1024
const MAX_MESSAGES = 10_000
const MAX_ERROR_BYTES = 8 * 1024

const base = (relay: string, room: string): string => `${relay.replace(/\/$/, '')}/v1/rooms/${encodeURIComponent(room)}/messages`

async function readBoundedText(response: Response, maxBytes: number, truncate: boolean): Promise<string> {
  const rawLen = response.headers.get('content-length')
  if (!truncate && rawLen !== null) {
    const declared = Number(rawLen)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`the relay sent a response larger than ${maxBytes} bytes`)
    }
  }
  const reader = response.body?.getReader()
  if (!reader) {
    const text = await response.text()
    const bytes = new TextEncoder().encode(text).byteLength
    if (bytes > maxBytes) {
      if (truncate) return text.slice(0, maxBytes)
      throw new Error(`the relay sent a response larger than ${maxBytes} bytes`)
    }
    return text
  }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (total + value.byteLength > maxBytes) {
        if (truncate) {
          const remain = maxBytes - total
          if (remain > 0) chunks.push(value.subarray(0, remain))
          await reader.cancel().catch(() => undefined)
          break
        }
        await reader.cancel().catch(() => undefined)
        throw new Error(`the relay sent a response larger than ${maxBytes} bytes`)
      }
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0))
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.byteLength
  }
  return new TextDecoder().decode(merged)
}

async function call(url: string, init?: RequestInit, maxBytes = MAX_PAGE_BYTES): Promise<unknown> {
  const response = await fetch(url, {
    ...init,
    cache: 'no-store',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
  })
  if (!response.ok) {
    const text = await readBoundedText(response, MAX_ERROR_BYTES, true)
    throw new Error(`the relay answered ${response.status}: ${text.slice(0, 200)}`)
  }
  const text = await readBoundedText(response, maxBytes, false)
  return JSON.parse(text) as unknown
}

interface Page {
  readonly messages?: readonly { readonly envelope?: unknown }[]
  readonly next?: unknown
  readonly more?: unknown
}

export interface RoomLog {
  readonly messages: unknown[]
  readonly cursor: number
}

export interface PullRoomLimits {
  readonly maxPageBytes?: number
  readonly maxMessages?: number
}

export async function pullRoom(relay: string, room: string, from: RoomLog = { messages: [], cursor: 0 }, limits?: PullRoomLimits): Promise<RoomLog> {
  if (!isPublicHttpsUrl(relay)) throw new Error('the relay URL must be a public https address')
  const parsed = new URL(relay)
  if (parsed.search !== '' || parsed.hash !== '') throw new Error('the relay URL must not have a query or fragment')
  const maxPageBytes = limits?.maxPageBytes ?? MAX_PAGE_BYTES
  const maxMessages = limits?.maxMessages ?? MAX_MESSAGES
  const messages = [...from.messages]
  let after = from.cursor
  for (let pages = 0; pages < 200; pages++) {
    const page = (await call(`${base(relay, room)}?after=${after}`, undefined, maxPageBytes)) as Page
    for (const m of page.messages ?? []) {
      if (m && m.envelope !== undefined) {
        if (messages.length >= maxMessages) throw new Error(`the relay returned more than ${maxMessages} messages`)
        messages.push(m.envelope)
      }
    }
    const next = page.next
    if (typeof next !== 'number' || !Number.isSafeInteger(next) || next <= after) break
    after = next
    if (!page.more) break
  }
  return { messages, cursor: after }
}
