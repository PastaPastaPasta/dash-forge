/**
 * View-model glue barrel — presentation-layer composition over the rules/sdk/repo/browse core.
 *
 * Nothing here changes core behavior: these modules only compose reads, format values, and
 * parse artifact bytes for rendering. The pages import from here rather than reaching into the
 * core services directly.
 */

export {
  balanceToDash,
  branchName,
  creditsAsDash,
  formatBytes,
  formatDash,
  formatDate,
  modeKind,
  plural,
  priceLabel,
  forkSourcePrefix,
  shortIdentity,
  shortOid,
  timeAgo,
} from './format'
export {
  commitSubject,
  decodeTextBlob,
  parseCommit,
  parseTree,
  type CommitObject,
  type GitIdent,
  type TreeEntry,
} from './git-objects'
export { headingSlug, isRelativeHref, MARKDOWN_MAX_CHARS, parseMarkdown, splitRefs, type Block, type Inline, type RefPiece, type TableAlignment } from './markdown'
export {
  compactDiffLines,
  diffStat,
  diffTextLines,
  type CompactDiffLine,
  type DiffGap,
  type TextDiffLine,
} from './text-diff'
export {
  INLINE_BLOB_MAX_BYTES,
  diffTotals,
  loadFilePatch,
  modeString,
  uncountedReasons,
  type DiffTotals,
  type FilePatch,
  type PatchPlaceholder,
} from './file-diff'
export {
  findMergeBase,
  loadPullComparison,
  MergeBaseCancelledError,
  type MergeBaseOptions,
  type PullComparison,
  type PullComparisonInput,
} from './pull-diff'
export { highlightBlob, highlightFence, type HighlightedBlob } from './highlight'
export {
  listRecentRepos,
  listReposByOwner,
  rankedRepos,
  recentReposPage,
  searchRepos,
  type DiscoveredRepo,
  type Keyset,
  type RepoPage,
} from './discovery'
export {
  artifactRangeFetch,
  browseGeneration,
  buildPackSource,
  clearChunkCache,
  subscribeBrowseGeneration,
  forgetDeadMirrors,
  invalidateBrowseContext,
  loadArtifactBytes,
  loadArtifactBytesProgress,
  loadBrowseContext,
  loadBrowseContextCached,
  loadFlatIndex,
  peekBrowseState,
  PackUnavailableError,
  StorageUnreachableError,
  type BrowseContext,
  type BrowseState,
  type UnavailablePack,
} from './browse-source'
export {
  cachedFallback,
  fallbackNeedsAsk,
  FallbackTooLargeError,
  restoreFallback,
  startFallback,
  type FallbackProgress,
} from './browse-fallback'
export {
  beginView,
  contentChecks,
  NO_CONTENT_CHECKS,
  subscribeContentChecks,
  type ContentChecks,
} from './content-checks'
export {
  connectionTrust,
  deriveConnectionTrust,
  deriveTrust,
  failedRows,
  isChecking,
  TRUST_LABEL,
  TRUST_ROW_TITLE,
  worstOf,
  type ConnectionTrust,
  type PinnedReach,
  type PinnedTip,
  type PrivacyNote,
  type Sealed,
  type TipLink,
  type TrustFailure,
  type TrustInputs,
  type TrustLink,
  type TrustReport,
  type TrustRow,
  type TrustState,
} from './trust'
export {
  commitReach,
  findInHistory,
  holdCommitReach,
  REACH_BUDGET_MS,
  REACH_MAX_COMMITS,
  reachBase,
  reachKey,
  runCommitReach,
  settleCommitReach,
  subscribeCommitReach,
  type CommitReach,
  type ReachBase,
  type ReachResult,
} from './commit-reach'
export { QUORUM_CHECK_MAX_AGE_MS, crossCheckQuorumKeysCached, lastQuorumCheck, probeQuorumService, QuorumProbeError, quorumCheckDueInMs, type QuorumCrossCheck } from './quorum-check'
export {
  describeUnavailable,
  onlyGatewaysFailed,
  onlyUnfollowed,
  normalizeGateway,
  readGateways,
  readGatewaysFor,
  setUserGateways,
  skippedPacksText,
  userGateways,
} from './storage-status'
export { ACL_NAME, ARCHIVED_REASON, nobodyElseReviews, policyOf, pullActions, verdictSummary, type PullActionInputs, type PullActions, type VerdictSummary } from './pull-actions'
export {
  backendInfo,
  loadPrivateHome,
  withLetterReader,
  withMembersSession,
  withMembersRefs,
  loadRepoHome,
  type BackendInfo,
  type PrivateAccess,
  type MembersAccess,
  type RepoHome,
  type RepoHomeRefs,
} from './repo-view'
export { namesFromDomains, prefetchDpnsNames, resolveDpnsId, resolveDpnsName, resolveDpnsNames, seedDpnsNames } from './dpns'
export {
  commitRootTree,
  findEntry,
  isMissingPathError,
  pickReadme,
  readBlob,
  readCommit,
  readTree,
  treeAtPath,
  type ObjectReader,
} from './tree-nav'
export {
  findBranch,
  headOidsOf,
  isDiverged,
  hasCode,
  isLive,
  neverPushed,
  isPublicRef,
  matchesRefQuery,
  pinnedAt,
  branchParam,
  refParamFor,
  selectedTip,
  selectRef,
  splitRefPath,
  tipOidOf,
  type SelectedRef,
} from './refs'
export {
  CommitIdError,
  diffTrees,
  loadCommitChanges,
  resolveCommitOid,
  type CommitChanges,
  type DiffSides,
  type FileChange,
  type LogEntry,
  type TreeDiff,
} from './commit-log'
export { mapPooled } from './pool'
export {
  blobDisplay,
  lineHash,
  parseLineHash,
  selectLine,
  visibleRows,
  VIRTUALIZE_LINES,
  type BlobDisplay,
  type LineRange,
} from './blob-view'
export {
  isMembersOnlyTarget,
  readTargetUntil,
  repliesNotShown,
  targetShowsComment,
  issueWriteShows,
  loadIssueOrMembersOnly,
  loadIssueThread,
  loadPullOrMembersOnly,
  loadPullThread,
  readComments,
  readThread,
  type CommentView,
  type IssueThread,
  type IssueWrite,
  type MembersOnlyEntry,
  type MembersOnlyTarget,
  type PullApprovals,
  type PullThread,
  type TimelineItem,
} from './issues-view'
