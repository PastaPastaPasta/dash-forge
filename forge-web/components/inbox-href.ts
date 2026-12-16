import { repoHref } from '@/hooks/use-query-param'
import type { InboxItem } from '@/lib/view/inbox'

/** Where an inbox item leads: its issue or PR, a repo made public to its home, pushes to the commits. */
export function inboxHref(item: InboxItem): string {
  const addr = { owner: item.repo.ownerId, name: item.repo.name, repoId: item.repo.id }
  if (item.kind === 'repoPublic') return repoHref('/repo', addr)
  if (!item.target) return repoHref('/repo/commits', addr)
  return repoHref(item.target.kind === 'issue' ? '/repo/issue' : '/repo/pull', addr, { number: String(item.target.number) })
}
