'use client'

/**
 * RepoShellHeader — the repo's header drawn from its address alone, before the Platform SDK has
 * loaded (L-54): the owner and name, and the tabs as plain links. On a slow link the SDK's
 * WebAssembly takes minutes to arrive, and nothing about the repo showed until it had; now the
 * page names the repo, and its tabs are usable, from the first paint.
 *
 * Nothing here is read from Platform, so nothing is claimed: the owner shows as the address gives
 * it (a DPNS name or an id), with no verification mark, and the counts, stars and badges wait for
 * the real header, which replaces this one once the repo is resolved. A `description` is the one
 * the page's last-seen file list was kept with (`cached-root.tsx`), shown beside that list's label.
 */

import Link from 'next/link'
import { usePathname } from '@/hooks/use-route'
import { Code2, GitPullRequest, KanbanSquare, MessageSquare, Tag } from 'lucide-react'
import { activeRepoTab } from '@/components/repo/repo-header'
import { DEFAULT_NETWORK, NETWORKS } from '@/lib/constants'
import { useKnownBoardsDeployed } from '@/hooks/use-board'
import { repoHref, useParam, type RepoAddress } from '@/hooks/use-query-param'
import { cn } from '@/lib/utils'
import { ownerLabel } from '@/lib/page-title'
import { TabStrip } from '@/components/ui/tab-strip'

const TABS = [
  { key: 'code', label: 'Code', path: '/repo', icon: Code2, refAware: true },
  { key: 'issues', label: 'Issues', path: '/repo/issues', icon: MessageSquare, refAware: false },
  { key: 'pulls', label: 'Pull requests', path: '/repo/pulls', icon: GitPullRequest, refAware: false },
  { key: 'releases', label: 'Releases', path: '/repo/releases', icon: Tag, refAware: false },
] as const
const BOARDS_TAB = { key: 'boards', label: 'Boards', path: '/repo/boards', icon: KanbanSquare, refAware: false } as const

export function RepoShellHeader({ addr, description }: { addr: RepoAddress; description?: string }): JSX.Element {
  const current = activeRepoTab(usePathname())
  const refParam = useParam('ref')
  // Boards where this session already read that the network has them (the real header asks), and
  // always on a boards page, so the tab the page is under shows from the first paint.
  const boards = useKnownBoardsDeployed(NETWORKS[DEFAULT_NETWORK].v2?.meta) === true || current === 'boards'
  const tabs = boards ? [...TABS.slice(0, 3), BOARDS_TAB, ...TABS.slice(3)] : TABS
  return (
    <div className="mb-5" data-testid="repo-shell-header">
      {/* The page's h1 while it loads, one line on a phone (L-58, L-60), like the real header. */}
      <h1 className="flex min-w-0 items-center gap-2 text-prose font-normal">
        {/* The owner as the address gives it: an identity id shortened, a DPNS name as written. */}
        <span className="min-w-0 max-w-[45vw] truncate font-mono text-anvil-600 dark:text-anvil-300 sm:max-w-none" title={addr.owner}>
          {ownerLabel(addr.owner.replace(/^@/, ''))}
        </span>
        <span className="text-anvil-300 dark:text-anvil-600" aria-hidden>
          /
        </span>
        <Link href={repoHref('/repo', addr)} className="min-w-0 truncate font-mono font-semibold text-anvil-900 dark:text-anvil-50">
          {addr.name}
        </Link>
      </h1>
      {description ? <p className="mt-2 max-w-3xl text-dense text-anvil-600 dark:text-anvil-300">{description}</p> : null}
      <TabStrip activeKey={current ?? ''} label="Repository" className="mt-4">
        {tabs.map((tab) => {
          const Icon = tab.icon
          const active = tab.key === current
          return (
            <Link
              key={tab.path}
              href={repoHref(tab.path, addr, tab.refAware && refParam ? { ref: refParam } : {})}
              data-repo-tab={tab.key}
              aria-current={active ? 'page' : undefined}
              className={cn(
                'inline-flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-dense coarse:min-h-11',
                active ? 'border-forge-500 text-anvil-900 dark:text-anvil-50' : 'border-transparent text-anvil-600 dark:text-anvil-400',
              )}
            >
              <Icon className="h-3.5 w-3.5" aria-hidden />
              {tab.label}
            </Link>
          )
        })}
      </TabStrip>
    </div>
  )
}
