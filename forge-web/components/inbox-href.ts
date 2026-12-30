import { Bell, CircleDot, GitCommit, GitPullRequest, Globe, MessageSquare, ShieldCheck, Tag, UserPlus } from 'lucide-react'
import { repoHref } from '@/hooks/use-query-param'
import { INVITEE_PARAM } from '@/lib/view/home-invites'
import type { InboxItem } from '@/lib/view/inbox'

/** An inbox row's icon, by what it is about. */
const INBOX_ICON: Readonly<Record<InboxItem['kind'], typeof Bell>> = {
  issue: CircleDot,
  pull: GitPullRequest,
  comment: MessageSquare,
  state: Tag,
  review: ShieldCheck,
  push: GitCommit,
  madePublic: Globe,
  repoPublic: Globe,
}

/** `item`'s icon (a bell for a kind a newer build stored). */
export function inboxIcon(item: Pick<InboxItem, 'kind' | 'access' | 'joins'>): typeof Bell {
  return item.access === true || item.joins === true ? UserPlus : INBOX_ICON[item.kind] ?? Bell
}

/** Settings → Members with `invitee`'s row in view, where I pick the role to add them with. */
export function inviteeHref(addr: { readonly owner: string; readonly name: string; readonly repoId: string }, invitee: string): string {
  return `${repoHref('/repo/settings', addr, { [INVITEE_PARAM]: invitee })}#collaborators`
}

/** Where an inbox item leads: its issue or PR, someone ready to join to where I add them, a repo made public or that added me to its home, pushes to the commits. */
export function inboxHref(item: InboxItem): string {
  const addr = { owner: item.repo.ownerId, name: item.repo.name, repoId: item.repo.id }
  if (item.joins === true) return inviteeHref(addr, item.actor)
  if (item.kind === 'repoPublic') return repoHref('/repo', addr)
  if (!item.target) return repoHref('/repo/commits', addr)
  return repoHref(item.target.kind === 'issue' ? '/repo/issue' : '/repo/pull', addr, { number: String(item.target.number) })
}
