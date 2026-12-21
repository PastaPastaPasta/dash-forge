'use client'

/**
 * useRepoTrust — the Verification card's report for a repo page, from what this session actually
 * checked: the SDK connection's proof mode, the quorum-key cross-check, the folded state of the
 * attested ref, and the browse plane's content-check ledger (which updates live as the page
 * reads objects). The repo frame derives it once: the rail's card renders it, and the page leads
 * with any Failed row (QW-004).
 */

import { useLayoutEffect, useSyncExternalStore } from 'react'

import {
  beginView,
  contentChecks,
  deriveTrust,
  NO_CONTENT_CHECKS,
  pinnedAt,
  readGatewaysFor,
  subscribeContentChecks,
  type PinnedReach,
  type RepoHome,
  type Sealed,
  type SelectedRef,
  type TrustInputs,
  type TrustReport,
} from '@/lib/view'
import { repoContractIds, repoKey } from '@/lib/repo'
import { knownMembersKey } from '@/lib/repo/members-key-cache'
import { useSdk } from '@/hooks/use-sdk'
import { useQuorumCheck } from '@/hooks/use-quorum-check'
import { useTrustView } from '@/hooks/use-trust-view'
import { useCommitReach } from '@/hooks/use-commit-reach'

/**
 * A pinned commit, with the ref whose proven tip it is, if any (QW3-043), else what a walk of the
 * default branch's history found ({@link useCommitReach}), when the page ran one.
 */
function pinnedTip(pinned: string, home: RepoHome, reach: PinnedReach | undefined): TrustInputs['tip'] {
  const at = pinnedAt(pinned, home.branches, home.tags, home.defaultBranch)
  if (at !== undefined) return { pinned, at }
  return reach === undefined ? { pinned } : { pinned, reach }
}

/**
 * What this repo encrypts: everything in a private repo; the Members items of a public one whose
 * members key is known (the viewer holds a session, saw members-only refs, or the page's config
 * read met a sealed anchor). A public repo whose key is not known yet shows no disclosure rather
 * than a guess.
 */
export function sealedOf(home: RepoHome): Sealed | undefined {
  if (home.repo.visibility === 'private') return 'private'
  const lane = home.lane !== undefined && home.lane.access !== 'none'
  return lane || home.membersOnlyRefs === true || knownMembersKey(home.repo.repoId) === true ? 'members-only' : undefined
}

export function useRepoTrust(home: RepoHome, selected: SelectedRef): TrustReport {
  const { connection, network } = useSdk(repoContractIds(home.repo))
  // Not while Platform is unreachable: a comparison run then only reports that it could not run.
  const quorum = useQuorumCheck(network, connection === 'trusted')
  const key = repoKey(home.repo)
  // Each page (a route and its query: another file, ref or tab) is a new view: the summary names
  // the places that served ITS objects (L-18). A layout effect, so it runs before the page's own
  // effects start reading (its reads start the view themselves too, if they come first).
  const view = useTrustView()
  useLayoutEffect(() => beginView(key, view), [key, view])
  const checks = useSyncExternalStore(
    subscribeContentChecks,
    () => contentChecks(key),
    () => NO_CONTENT_CHECKS,
  )
  const sealed = sealedOf(home)
  const reach = useCommitReach(home, selected.pinned)
  return deriveTrust({
    network,
    connection,
    quorum,
    refName: selected.name,
    tip: selected.pinned ? pinnedTip(selected.pinned, home, reach) : selected.ref?.state ?? 'missing',
    checks,
    configuredBackend: home.backend.kind,
    configuredUris: home.backend.uris,
    gateways: readGatewaysFor(key),
    ...(sealed ? { sealed } : {}),
  })
}
