'use client'

/**
 * PullMerge — the merge panel wired to a PR: both repos' readers (the base, and the fork the
 * head lives in), the base branch's tip, and the repo's protected patterns.
 */

import { useCallback, useMemo, useRef, useState } from 'react'

import type { PullView, RepoRef } from '@/lib/repo'
import { tipOidOf, type RepoHome } from '@/lib/view'
import { mergeBaseTip, mergeBoxShown, mergeBoxSlot } from '@/lib/view/pull-actions'
import type { SquashAuthors } from '@/lib/merge/engine'
import { MergePanel, type CloseIssuesOption, type DeleteBranchOption, type PublishContext } from '@/components/repo/merge-panel'
import { useBrowseReader } from '@/hooks/use-browse-reader'
import { isListedMembersRef } from '@/lib/repo/members-branches'
import { membersLane } from '@/lib/repo'
import { pullBase, useComparisonSides } from '@/components/repo/pull-diff'

/**
 * Where the PR page puts the merge box on `tab` ({@link mergeBoxSlot}), and the callback that
 * tells it a merge is running (pass it as `extras.onRunning`).
 */
export function useMergeSlot(tab: string, draft: boolean): { slot: 'shown' | 'kept' | 'none'; running: boolean; onRunning: (running: boolean) => void } {
  const [running, setRunning] = useState(false)
  // The tab a merge last ran on: its outcome stays on screen there until the merger moves on.
  const [ranOn, setRanOn] = useState<string | null>(null)
  if (running && ranOn !== tab) setRanOn(tab)
  return {
    slot: mergeBoxSlot({ onConversation: tab === 'conversation', draft, running, ranOnPage: ranOn !== null, ranOnThisTab: ranOn === tab }),
    running,
    onRunning: setRunning,
  }
}

export function PullMerge({
  repo,
  home,
  pull,
  canMerge,
  isMaintainer,
  checkout,
  onMerged,
  recheckMembers,
  extras = {},
}: {
  repo: RepoRef
  home: RepoHome
  pull: PullView
  canMerge: boolean
  isMaintainer: boolean
  checkout: string
  onMerged: () => void
  /** Judge the merge again with the members read now (`MergePanel`): why not to merge, or null. */
  recheckMembers: (bypass: readonly string[]) => Promise<string | null>
  /** Review-parity additions: allowed methods, squash authors, delete the branch after merging. */
  extras?: MergeExtras
}): JSX.Element | null {
  // Once shown, the panel stays for the rest of this page view: a merge in it refreshes the PR,
  // which then reads Merged (and `canMerge` turns false) while the panel still has its last steps
  // to report and the branch to delete. Unmounting it there would drop both silently.
  const [shownBefore, setShownBefore] = useState(canMerge)
  const [ranHere, setRanHere] = useState(false)
  const shown = mergeBoxShown(canMerge, shownBefore, !pull.state.open && !pull.state.merged, pull.state.merged && !ranHere)
  if (shown && !shownBefore) setShownBefore(true)
  // A merge run in this box keeps it after the PR reads merged; a merge elsewhere does not.
  const pageOnRunning = useRef(extras.onRunning)
  pageOnRunning.current = extras.onRunning
  const onRunning = useCallback((running: boolean) => {
    if (running) setRanHere(true)
    pageOnRunning.current?.(running)
  }, [])
  const watched: MergeExtras = { ...extras, onRunning }
  // Only a maintainer or writer resolves the readers the merge needs.
  if (!shown) return null
  // A members-only base is merged with git: the web writes no members-only ref (DESIGN §4.3).
  const { baseRefName } = pullBase(pull, home)
  if (extras.publishBlocked === true) {
    return (
      <p className="rounded-lg border border-anvil-200 p-4 text-dense text-anvil-700 dark:border-anvil-800 dark:text-anvil-200" data-testid="merge-publish-blocked">
        This pull request comes from a members-only branch whose newest push couldn&apos;t be read here. Reload the page, or publish it with <span className="font-mono">dg publish</span>.
      </p>
    )
  }
  if (pull.membersPatch?.basePublic === false || (repo.visibility === 'public' && isListedMembersRef(repo.repoId, baseRefName))) {
    return (
      <p className="rounded-lg border border-anvil-200 p-4 text-dense text-anvil-700 dark:border-anvil-800 dark:text-anvil-200" data-testid="merge-members-base">
        This pull request goes into a members-only branch. Merge it with git (<span className="font-mono">git merge</span>, <span className="font-mono">git push</span>): Forge can&apos;t mark it merged yet.
      </p>
    )
  }
  return <MergeReaders repo={repo} home={home} pull={pull} isMaintainer={isMaintainer} checkout={checkout} onMerged={onMerged} recheckMembers={recheckMembers} extras={watched} />
}

/** What the PR page adds to the merge panel. */
export interface MergeExtras {
  readonly allowedMethods?: number
  readonly squashAuthors?: SquashAuthors
  readonly deleteBranch?: DeleteBranchOption | null
  /** Close the open issues the description links ("Fixes #12") after merging. */
  readonly closeIssues?: CloseIssuesOption | null
  readonly onRunning?: (running: boolean) => void
  /** Told whether the merge box stops the merge (`MergePanel`). */
  readonly onBlocked?: (blocked: boolean) => void
  /** Merging is the page's primary action. */
  readonly leads?: boolean
  /** False while the page keeps the box mounted but hidden (no merge check runs then). */
  readonly active?: boolean
  /** The branch rules the PR does not meet; the merge stays disabled unless bypassed. */
  readonly unmetRules?: readonly string[]
  /** The merger may bypass them (a maintainer). */
  readonly canBypass?: boolean
  /** The source branch is past the PR head: the merge waits for "Update PR head" (QW3-013). */
  readonly branchAhead?: { readonly branch: string; readonly tip: string } | null
  /** Re-read the source branch right before merging: why not to, or null. */
  readonly checkSourceBranch?: () => Promise<string | null>
  /** "Delete the branch after merging" deleted it. */
  readonly onBranchDeleted?: () => void
  /** The record box shown above the merge box (Q5-A09): the up-to-date hint points to it. */
  readonly recordAbove?: { readonly kind: 'record' | 'command'; readonly oid: string } | null
  /** A members-only branch's PR into a public base: publish it ({@link PublishContext}). */
  readonly publish?: PublishContext
  /** A members-only branch's PR whose real head this page could not read: a note, never a merge. */
  readonly publishBlocked?: true
}

function MergeReaders({
  repo,
  home,
  pull,
  isMaintainer,
  checkout,
  onMerged,
  recheckMembers,
  extras,
}: {
  repo: RepoRef
  home: RepoHome
  pull: PullView
  isMaintainer: boolean
  checkout: string
  onMerged: () => void
  recheckMembers: (bypass: readonly string[]) => Promise<string | null>
  extras: MergeExtras
}): JSX.Element | null {
  const { sides, baseOnly, sidesKey } = useComparisonSides(repo, pull.sourceId)
  // A member's merge into a public base: what the public reads (no members key), which the pack
  // must complete, whether it publishes a members-only branch or not.
  const publicRepo = useMemo(() => (membersLane(repo) === undefined ? null : { ...repo, lane: undefined }), [repo])
  const publicState = useBrowseReader(publicRepo)
  const publicReader = publicRepo === null ? undefined : publicState.kind === 'ready' ? publicState.reader : null
  // Build only on the base as it stands now, and only on a base the PR could merge into (D-501);
  // `pullBase` falls back to the PR's historical tip, which is right for the diff only.
  const { baseRefName } = pullBase(pull, home)
  const current = tipOidOf(home.branches.find((b) => b.refName === baseRefName))
  return (
    <MergePanel
      repo={repo}
      pull={pull}
      sides={sides}
      baseOnly={baseOnly}
      sidesKey={sidesKey}
      baseTipOid={mergeBaseTip(pull, baseRefName, current)}
      protectedPatterns={home.config?.protectedPatterns ?? []}
      canMerge
      isMaintainer={isMaintainer}
      checkout={checkout}
      onMerged={onMerged}
      recheckMembers={recheckMembers}
      {...(extras.allowedMethods !== undefined ? { allowedMethods: extras.allowedMethods } : {})}
      {...(extras.squashAuthors !== undefined ? { squashAuthors: extras.squashAuthors } : {})}
      {...(extras.deleteBranch !== undefined ? { deleteBranch: extras.deleteBranch } : {})}
      {...(extras.closeIssues !== undefined ? { closeIssues: extras.closeIssues } : {})}
      {...(extras.onRunning !== undefined ? { onRunning: extras.onRunning } : {})}
      {...(extras.onBlocked !== undefined ? { onBlocked: extras.onBlocked } : {})}
      {...(extras.leads !== undefined ? { leads: extras.leads } : {})}
      {...(extras.active !== undefined ? { active: extras.active } : {})}
      {...(extras.unmetRules !== undefined ? { unmetRules: extras.unmetRules } : {})}
      {...(extras.canBypass !== undefined ? { canBypass: extras.canBypass } : {})}
      {...(extras.branchAhead !== undefined ? { branchAhead: extras.branchAhead } : {})}
      {...(extras.checkSourceBranch !== undefined ? { checkSourceBranch: extras.checkSourceBranch } : {})}
      {...(extras.onBranchDeleted !== undefined ? { onBranchDeleted: extras.onBranchDeleted } : {})}
      {...(extras.recordAbove !== undefined ? { recordAbove: extras.recordAbove } : {})}
      {...(extras.publish !== undefined ? { publish: extras.publish } : {})}
      {...(publicReader !== undefined ? { publicReader } : {})}
    />
  )
}
