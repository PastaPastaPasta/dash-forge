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

import type { ReactNode } from 'react'
import Link from 'next/link'
import { usePathname } from '@/hooks/use-route'
import { Code2, GitPullRequest, KanbanSquare, MessageSquare, Tag } from 'lucide-react'
import { activeRepoTab, showsBoardsTab, TabLabel } from '@/components/repo/repo-header'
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
const TABS_WITH_BOARDS = [...TABS.slice(0, 3), BOARDS_TAB, ...TABS.slice(3)]

const TAB_CLASS = 'inline-flex shrink-0 items-center justify-center gap-1 border-b-2 px-1.5 py-2 text-dense sm:gap-1.5 sm:px-3 coarse:min-h-11 coarse:min-w-11'
const tabClass = (active: boolean): string =>
  cn(TAB_CLASS, active ? 'border-forge-500 text-anvil-900 dark:text-anvil-50' : 'border-transparent text-anvil-600 dark:text-anvil-400')

/** The page's h1 while it loads, one line on a phone (L-58, L-60), like the real header. */
function ShellTitle({ owner, ownerTitle, children }: { owner: ReactNode; ownerTitle?: string; children: ReactNode }): JSX.Element {
  return (
    <h1 className="flex min-w-0 items-center gap-2 text-prose font-normal">
      {/* The owner as the address gives it: an identity id shortened, a DPNS name as written. */}
      <span className="min-w-0 max-w-[45vw] truncate font-mono text-anvil-600 dark:text-anvil-300 sm:max-w-none" title={ownerTitle}>
        {owner}
      </span>
      <span className="text-anvil-300 dark:text-anvil-600" aria-hidden>
        /
      </span>
      {children}
    </h1>
  )
}
const NAME_CLASS = 'min-w-0 truncate font-mono font-semibold text-anvil-900 dark:text-anvil-50'

export function RepoShellHeader({ addr, description }: { addr: RepoAddress; description?: string }): JSX.Element {
  const current = activeRepoTab(usePathname())
  const refParam = useParam('ref')
  // Boards as this session already read the network has them (the real header asks).
  const boards = showsBoardsTab(useKnownBoardsDeployed(NETWORKS[DEFAULT_NETWORK].v2?.meta), current)
  const tabs = boards ? TABS_WITH_BOARDS : TABS
  return (
    <div className="mb-5" data-testid="repo-shell-header">
      <ShellTitle owner={ownerLabel(addr.owner.replace(/^@/, ''))} ownerTitle={addr.owner}>
        <Link href={repoHref('/repo', addr)} className={NAME_CLASS}>
          {addr.name}
        </Link>
      </ShellTitle>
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
              className={tabClass(active)}
            >
              <Icon className="hidden h-3.5 w-3.5 sm:inline" aria-hidden />
              <TabLabel label={tab.label} />
            </Link>
          )
        })}
      </TabStrip>
    </div>
  )
}

/**
 * The same header in the exported page, before React has the address: `owner` and `name` are filled
 * in by an inline script (`static-repo-names.tsx`), and the tabs are plain text until they can link.
 */
export function StaticRepoShellHeader({ owner, name }: { owner: ReactNode; name: ReactNode }): JSX.Element {
  const current = activeRepoTab(usePathname())
  const tabs = current === 'boards' ? TABS_WITH_BOARDS : TABS
  return (
    <div className="mb-5">
      <ShellTitle owner={owner}>
        <span className={NAME_CLASS}>{name}</span>
      </ShellTitle>
      <div className="mt-4 flex gap-1 overflow-hidden border-b border-anvil-200 dark:border-anvil-800">
        {tabs.map(({ key, label, icon: Icon }) => (
          <span key={key} className={tabClass(key === current)}>
            <Icon className="hidden h-3.5 w-3.5 sm:inline" aria-hidden />
            <TabLabel label={label} />
          </span>
        ))}
      </div>
    </div>
  )
}
