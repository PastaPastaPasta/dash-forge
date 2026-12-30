import { Bell, Globe, UserPlus } from 'lucide-react'
import { describe, expect, it } from 'vitest'

import type { InboxItem } from '@/lib/view/inbox'
import { inboxIcon } from './inbox-href'

describe('inboxIcon', () => {
  it('tells "gave you access" from "made public", and draws a kind only a newer build knows', () => {
    expect(inboxIcon({ kind: 'repoPublic', access: true })).toBe(UserPlus)
    expect(inboxIcon({ kind: 'repoPublic' })).toBe(Globe)
    expect(inboxIcon({ kind: 'later' as InboxItem['kind'] })).toBe(Bell)
  })
})
