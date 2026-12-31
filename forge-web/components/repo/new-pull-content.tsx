'use client'

/**
 * NewPullContent — open a PR from the browser (`ux-dx-spec.md` §1d, §5.7). Nothing is pushed
 * here: the head is a branch that already exists, in this repo, in one of the viewer's forks
 * of it (the `forkOf` index), or in the fork a `?head=<forkRepoId>:<branch>` link names (a
 * fork's Contribute link, QW3-012). On a fork, "Base repository" offers its parent, as GitHub's
 * compare page does. The base defaults to the repo's default branch, the diff renders
 * before submit, the title comes from the head commit's subject, and the `patch` is numbered
 * by the repo's allocation rule, retrying past a number someone claims meanwhile. A signed-out
 * draft is kept in this tab while the sign-in sheet is open (`lib/view/pr-draft.ts`; a private
 * repo's in page memory only).
 *
 * A member of a public repo may open a members-only PR (mixed-visibility DESIGN §4.4): from or
 * into a members-only branch it is always members-only (a public PR would name the branch and its
 * commits), and from a public branch the audience chip offers Members. Its head is the blind the
 * source branch's ref update introduced (rule C), sealed with the real head and its salt.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'

import { DraftMarkError, createPatch, findForks, patchFirsts, postTargetEvent, readRefs, repoKey, type ResolvedRef, type RepoRef } from '@/lib/repo'
import { ARCHIVED_REASON, branchName, branchParam, forkSourcePrefix, commitSubject, readCommit, tipOidOf, type DiffSides, type RepoHome } from '@/lib/view'
import { ownerLabel } from '@/lib/page-title'
import { useDpnsNames } from '@/hooks/use-dpns-name'
import { preferring, type PullComparison } from '@/lib/view/pull-diff'
import { branchRefName, headKeyOf, sortBranches } from '@/lib/view/refs'
import { CREATED_PLAIN, createdParamFor } from '@/lib/view/created-pull'
import { dropPrDraft, loadPrDraft, savePrDraft } from '@/lib/view/pr-draft'
import { useQuotedUntilEmptied } from '@/lib/view/draft-text'
import { BodyCounter, PrivateComposeNote, SealedLimit, composeCost, composeTooLong, privateComposeBlock } from '@/components/repo/private-compose'
import { useLongCompose } from '@/components/repo/long-body'
import { AudienceChip, useComposerAudience, useMembersTexts, useQuoteGate } from '@/components/repo/audience'
import { blindBook } from '@/lib/repo/members-blinds'
import { membersLane } from '@/lib/repo'
import type { MembersPatch } from '@/lib/repo/private-writes'
import { bytesToHex, hexToBytes } from '@/lib/private'
import { quotesMembersText } from '@/lib/view/audience'
import { useAuth } from '@/contexts/auth-context'
import { useSdk } from '@/hooks/use-sdk'
import { useAsync } from '@/hooks/use-async'
import { useWriteGuard } from '@/hooks/use-write-guard'
import { useIntent } from '@/hooks/use-intent'
import { SupersededWriteError, UnconfirmedWriteError, previewCreate, showing, sumPreviews, withAddressee, type FirstWrite } from '@/lib/sdk'
import { memberMayWriteEvent } from '@/lib/rules/roles'
import { useViewerRole } from '@/hooks/use-repo-chrome'
import { toast } from '@/hooks/use-toasts'
import { useFirstWrite } from '@/hooks/use-first-write'
import { CodeOwnerReviewers, useOwnerRequests } from '@/components/repo/code-owners'
import { repoHref, useParam, type RepoAddress } from '@/hooks/use-query-param'
import { ComparisonDiff, type BaseSide } from '@/components/repo/pull-diff'
import { TemplatePicker, usePullTemplates } from '@/components/repo/issue-templates'
import { applyTemplate } from '@/lib/view/issue-templates'
import { namedTemplate, type PullTemplate } from '@/lib/view/pull-templates'
import { MarkdownEditor, submitShortcut } from '@/components/repo/markdown-editor'
import { Button } from '@/components/ui/button'
import { Field, fieldError, Input } from '@/components/ui/input'
import { CostPreview } from '@/components/ui/cost-preview'
import { PushBranchHint } from '@/components/repo/push-branch-hint'
import { pullFormHidden } from '@/lib/view/pull-form'
import { contributeHref, forkHeadBranch, useForkParent } from '@/components/repo/fork-contribute'
import { spendAction } from '@/lib/spend-toast'

/**
 * How a members-only PR from `head` into `base` names its branches and head (DESIGN §4.4): public
 * ones by their public hash, members-only ones keyed; a members-only source's head is the blind
 * its branch's ref update introduced, copied with its salt (rule C). Throws when this tab never
 * verified that blind (reload the branch list).
 */
function membersPatchOf(repo: RepoRef, head: HeadOption, base: ResolvedRef | undefined): { readonly headOid: string; readonly patch: MembersPatch } {
  const basePublic = base?.audience !== 'members'
  if (head.audience !== 'members') return { headOid: head.oid, patch: { basePublic, sourcePublic: true } }
  const lane = membersLane(repo)
  const intro = lane === undefined ? undefined : blindBook(lane.ctx).introduced(head.refName, head.oid)
  if (intro === undefined) throw new Error(`${branchName(head.refName)}'s newest push could not be read here; reload the page and try again`)
  return { headOid: bytesToHex(intro.blind), patch: { basePublic, sourcePublic: false, head: { real: hexToBytes(head.oid), salt: intro.salt } } }
}

/** A branch a PR can come from: this repo's, or one of the viewer's forks'. */
interface HeadOption {
  readonly key: string
  readonly repo: RepoRef
  readonly refName: string
  readonly oid: string
  readonly label: string
  /** A members-only branch of this repo (`ResolvedRef.audience`). */
  readonly audience?: 'members'
}

const short = branchName

export function NewPullContent({ home, addr }: { home: RepoHome; addr: RepoAddress }): JSX.Element {
  const repo = home.repo
  const { sdk, ready } = useSdk()
  const { identity, signer, locked } = useAuth()
  const guard = useWriteGuard()
  const router = useRouter()
  const draftIntent = useIntent()

  const baseParam = useParam('base')
  const headParam = useParam('head')
  const saved = useMemo(() => (typeof window === 'undefined' ? null : loadPrDraft(repo)), [repo])
  const [title, setTitle] = useState(saved?.title ?? '')
  const [titleTouched, setTitleTouched] = useState((saved?.title ?? '') !== '')
  const [body, setBody] = useState(saved?.body ?? '')
  // `?base=master&head=develop` as GitHub writes them, or full ref names and `repo:branch` keys (L-30).
  // A link's own base and head win over a kept draft's: a Contribute link or a Base repository
  // switch names the head to propose (QW3-012).
  const [base, setBase] = useState(branchRefName(baseParam) || saved?.base || `refs/heads/${home.defaultBranch}`)
  const [headKey, setHeadKey] = useState(headParam.trim() !== '' ? headKeyOf(headParam, repo.repoId) : (saved?.head ?? ''))
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  // "Create draft pull request" (review-parity P6): the PR opens as a draft, marked ready later.
  const [asDraft, setAsDraft] = useState(false)

  // PR templates (P1-6): once read, an empty description takes the one `?template=` names, else
  // the default; a kept draft's description is never replaced. Several are offered to pick from.
  const templateParam = useParam('template')
  const pullTemplates = usePullTemplates(home)
  const [pullTemplate, setPullTemplate] = useState<PullTemplate | null>(null)
  const [templateSeeded, setTemplateSeeded] = useState(false)
  useEffect(() => {
    if (templateSeeded || pullTemplates === null) return
    setTemplateSeeded(true)
    // A kept description that is a template's untouched text still counts as that template.
    if (body.trim() !== '') {
      setPullTemplate(pullTemplates.templates.find((x) => x.body === body) ?? null)
      return
    }
    const t = namedTemplate(pullTemplates.templates, templateParam) ?? pullTemplates.templates.find((x) => x.file === pullTemplates.defaultFile) ?? null
    if (t === null) return
    setBody(t.body)
    setPullTemplate(t)
  }, [templateSeeded, pullTemplates, templateParam, body])
  // Untouched template text follows the pick; anything typed stays (as for issues, QW4-037).
  const pickTemplate = (t: PullTemplate | null): void => {
    const as = (x: PullTemplate | null): { title: string; body: string } | null => (x === null ? null : { title: '', body: x.body })
    setBody(applyTemplate({ title: '', body }, as(pullTemplate), as(t)).body)
    setPullTemplate(t)
  }

  // Members-only text this tab opened in the repo: a PR (always public here) that repeats it asks
  // first (product H8), and a draft that quotes it stays in this page's memory only.
  const membersTexts = useMembersTexts(repo.repoId)
  const quoteGate = useQuoteGate()
  // Once it quoted, the draft stays in memory until the form is emptied: a locked tab forgets the
  // members-only text, and the quoting text must not land on disk then.
  const quoting = useQuotedUntilEmptied(
    repo.visibility === 'public' && quotesMembersText(`${title}\n${body}`, membersTexts),
    title.trim() === '' && body.trim() === '',
  )

  // Keep the draft for this tab (a sign-in in between must not lose it). Only a title the author
  // typed is kept: one filled in from a head commit belongs to that head, and a draft restored
  // later (another branch, a new push) must take its own head's subject (L-16).
  // Not while the PR is being opened, nor after a submit whose outcome is unknown: a reload must
  // not bring the draft back to be opened a second time.
  // A draft naming a members-only branch (its head or its base) stays in memory only.
  const membersDraft = home.branches.some((b) => b.audience === 'members' && (b.refName === base || headKey.endsWith(`:${b.refName}`)))
  const draftHeld = useRef(false)
  useEffect(() => {
    if (!draftHeld.current) savePrDraft(repo, { title: titleTouched ? title : '', body, head: headKey, base }, { memoryOnly: quoting || membersDraft })
  }, [repo, title, titleTouched, body, headKey, base, quoting, membersDraft])

  // A branch for fewer people than all members is neither the head nor the base of a members-only PR (DESIGN §4.3).
  const branches = useMemo(() => sortBranches(home.branches.filter((b) => tipOidOf(b) !== null && b.narrower === undefined), home.defaultBranch), [home.branches, home.defaultBranch])
  // Open when there is likely nothing to pick yet; not when a link or draft already names the head.
  const [hintOpen, setHintOpen] = useState(() => branches.length <= 1 && headKey === '')
  // A fork the link's (or the kept draft's) head names, e.g. a fork's Contribute link: listed even
  // when it is not the viewer's, for as long as this form is open.
  const [namedFork] = useState(() => {
    const colon = headKey.indexOf(':')
    return colon > 0 && headKey.slice(0, colon) !== repo.repoId ? headKey.slice(0, colon) : null
  })
  const forks = useAsync(
    async () => {
      // Every fork of this repo (one `forkOf` index read), kept: the viewer's and the named one.
      const mine = (await findForks(sdk!, repo.forge, repo.repoId)).filter((f) => f.ownerId === identity || f.repoId === namedFork)
      // One fork whose refs will not read loses its branches, not the viewer's other forks (nor
      // the push hint's knowledge that the fork exists).
      return Promise.all(
        mine.map(async (f) => ({
          fork: f,
          refs: await readRefs(sdk!, f).then(
            (rs) => rs.filter((r) => r.refName.startsWith('refs/heads/')),
            () => [],
          ),
        })),
      )
    },
    [ready, repo.repoId, identity ?? '', namedFork ?? ''],
    // A private repo has no forks (only public repos fork).
    { enabled: ready && sdk !== null && (identity !== null || namedFork !== null) && repo.visibility === 'public' },
  )
  const ownForks = useMemo(() => (forks.data ?? []).filter((f) => f.fork.ownerId === identity), [forks.data, identity])
  const forkParent = useForkParent(home)
  // A fork's form whose link names the parent's branch as the head (the fork bar's "merge the
  // parent's branch into this fork" when a sync cannot fast-forward, P1-4): the parent's
  // branches are heads too, read only then.
  const parentNamed = forkParent !== null && namedFork === forkParent.repoId
  const parentBranches = useAsync(
    async () => (await readRefs(sdk!, forkParent!)).filter((r) => r.refName.startsWith('refs/heads/')),
    [ready, forkParent?.repoId ?? ''],
    { enabled: ready && sdk !== null && parentNamed },
  )

  const ownerNames = useDpnsNames([repo.ownerId, ...(forkParent === null ? [] : [forkParent.ownerId]), ...(forks.data ?? []).map(({ fork }) => fork.ownerId)])
  const ownerOf = (id: string): string => ownerLabel(id, ownerNames.get(id))
  const options = useMemo<HeadOption[]>(() => {
    const labelOf = (id: string): string => ownerLabel(id, ownerNames.get(id))
    const opt = (r: RepoRef, b: ResolvedRef, label: string): HeadOption | null => {
      const oid = tipOidOf(b)
      if (oid === null) return null
      const membersOnly = b.audience === 'members'
      return { key: `${r.repoId}:${b.refName}`, repo: r, refName: b.refName, oid, label: membersOnly ? `${label} (members only)` : label, ...(membersOnly ? { audience: 'members' as const } : {}) }
    }
    const own = branches.map((b) => opt(repo, b, short(b.refName)))
    const fromForks = (forks.data ?? []).flatMap(({ fork, refs }) => refs.map((b) => opt(fork, b, `${forkSourcePrefix({ ownerId: fork.ownerId, ownerLabel: labelOf(fork.ownerId), name: fork.name }, repo)}${short(b.refName)}`)))
    const fromParent =
      forkParent === null
        ? []
        : (parentBranches.data ?? []).map((b) => opt(forkParent, b, `${forkSourcePrefix({ ownerId: forkParent.ownerId, ownerLabel: labelOf(forkParent.ownerId), name: forkParent.name }, repo)}${short(b.refName)}`))
    return [...own, ...fromForks, ...fromParent].filter((o): o is HeadOption => o !== null)
  }, [branches, forks.data, repo, forkParent, parentBranches.data, ownerNames])

  // No head until one is picked (L-47): guessing one started a merge-base walk over a branch
  // nobody asked about, and prefilled its title.
  const head = options.find((o) => o.key === headKey) ?? null
  // No branch but the base to pick (a reader with no fork yet, or a one-branch repo): the hint
  // below is the next step, and a title with nothing to propose would only meet a disabled button.
  const hideForm = pullFormHidden({ headKey, base, options: options.map((o) => ({ repoId: o.repo.repoId, refName: o.refName })), repoId: repo.repoId })
  const forksSettled = identity === null || repo.visibility !== 'public' || forks.data !== null || forks.error !== null
  const hintForced = hideForm && ready && forksSettled

  // "Base repository" (QW3-012), as on GitHub's compare page: a fork's form offers its parent; a
  // parent's form proposing a fork's branch offers that fork. Switching opens the other repo's
  // form with the same head, title and description.
  const baseRepos: { readonly repo: RepoRef; readonly label: string }[] =
    forkParent !== null
      ? [
          { repo: forkParent, label: `${ownerOf(forkParent.ownerId)}/${forkParent.name} (forked from)` },
          { repo, label: `${ownerOf(repo.ownerId)}/${repo.name} (this fork)` },
        ]
      : head !== null && head.repo.repoId !== repo.repoId
        ? [
            { repo, label: `${ownerOf(repo.ownerId)}/${repo.name} (this repo)` },
            { repo: head.repo, label: `${ownerOf(head.repo.ownerId)}/${head.repo.name} (the fork)` },
          ]
        : []
  const switchBase = (to: RepoRef): void => {
    // Into the parent, this fork's branch is the head; into the fork, the head is its own branch.
    const intoParent = forkParent !== null && to.repoId === forkParent.repoId
    const branch = head === null ? forkHeadBranch(home) : branchName(head.refName)
    // The head picked keeps its repo (this fork, or a fork of it), never silently swapped.
    const headRepo = intoParent ? (head?.repo ?? repo) : to
    const href = intoParent ? contributeHref(to, headRepo, branch) : repoHref('/repo/pulls/new', { owner: to.ownerId, name: to.name }, { head: branchParam(branch) })
    savePrDraft(to, { title: titleTouched ? title : '', body, head: `${headRepo.repoId}:refs/heads/${branch}`, base: '' }, { memoryOnly: quoting || membersDraft })
    router.push(href)
  }
  const baseRef = branches.find((b) => b.refName === base)
  const baseTip = tipOidOf(baseRef) ?? ''
  // The base must be a branch of this repo now (D-501): a `?base=` link or a kept draft can
  // name one that was never pushed or has been deleted, and a merge into a branch created
  // after the PR never counts.
  const noBase = baseRef === undefined
  const sameBranch = head !== null && head.repo.repoId === repo.repoId && head.refName === base
  // The comparison below says whether the base already contains the head (nothing to merge).
  const [comparison, setComparison] = useState<PullComparison | null>(null)
  const [tried, setTried] = useState(false)
  const [comparisonError, setComparisonError] = useState<string | null>(null)
  const nothing = head !== null && (head.oid === baseTip || comparison?.upToDate === true)

  // The head commit's subject becomes the title until the author types one (L-16). It is read
  // for the head picked now, through the readers the diff below uses, and again whenever those
  // are replaced (the source repo loaded, or a push reached it). A title filled in for another
  // head is cleared as soon as the head changes, never left behind.
  const [sides, setSides] = useState<{ readonly sides: DiffSides; readonly key: string } | null>(null)
  const [baseSide, setBaseSide] = useState<BaseSide>('loading')
  const onSides = useCallback((s: DiffSides | null, key: string, base: BaseSide) => {
    setSides(s === null ? null : { sides: s, key })
    setBaseSide(base)
  }, [])
  const subject = useAsync(
    async () => commitSubject((await readCommit(preferring(sides!.sides.head, sides!.sides.base), head!.oid)).message),
    [head?.key ?? '', head?.oid ?? '', sides?.key ?? ''],
    { enabled: sides !== null && head !== null },
  )
  // Cleared when the head changes; filled once its subject is read. Readers replaced under the
  // same head re-read the subject but never blank the field meanwhile.
  const headId = head === null ? '' : `${head.key}@${head.oid}`
  useEffect(() => {
    if (!titleTouched) setTitle('')
  }, [headId, titleTouched])
  useEffect(() => setTried(false), [headId])
  useEffect(() => {
    if (!titleTouched && subject.data) setTitle(subject.data)
  }, [subject.data, titleTouched])

  // A members-only branch on either side makes the PR members-only; a public pair may be either.
  const membersBranch = head?.audience === 'members' || baseRef?.audience === 'members'
  const audience = useComposerAudience(home, { parent: membersBranch ? 'members' : 'public', letters: false })
  const membersPull = repo.visibility === 'public' && audience.audience === 'members'
  const input =
    head === null
      ? null
      : { title: title.trim(), body, baseRefName: base, sourceRepoId: head.repo.repoId, sourceRefName: head.refName, headOid: head.oid }
  // Code owners of the changed files (the base's CODEOWNERS), asked for review once the PR is
  // open: a member's `event`, or the author's own `authorEvent` (kind 13 either way). Read through
  // the base repo's own reader: the diff's base side is the fork's while the base repo loads.
  const owners = useOwnerRequests({
    repo,
    reader: head === null || sameBranch || noBase ? null : baseSide,
    readerKey: sides?.key ?? '',
    baseOid: baseTip,
    changes: comparison === null ? null : comparison.upToDate === true ? [] : comparison.changes,
    changesFailed: comparisonError,
    author: identity,
  })
  const [skipOwners, setSkipOwners] = useState<ReadonlySet<string>>(() => new Set())
  const ownerRequests = (owners.requests?.request ?? []).filter((id) => !skipOwners.has(id))
  const viewerRole = useViewerRole(repo).role
  const requestAs = memberMayWriteEvent(viewerRole, 13) ? 'event' : 'authorEvent'
  // A repo's or an author's first PR builds their subtrees: read which, for the estimate shown (the bound counts them all).
  const first = useFirstWrite(() => patchFirsts(sdk!, repo, identity!), [repoKey(repo), identity ?? ''], ready && sdk !== null && identity !== null)
  const pricePull = (f: FirstWrite = {}) => sumPreviews([composeCost(repo, 'patch', input ?? { title: title.trim(), body }, f), ...ownerRequests.map(() => withAddressee(previewCreate(requestAs)))])
  const cost = showing(pricePull(), pricePull(first))
  // An archived repo is read-only (QW3-017): no pull request opens there, from any link.
  const composeBlock = home.config?.archived === true ? ARCHIVED_REASON : privateComposeBlock(home)
  // A description over its field: stored whole by a maintainer or writer (forge-v2.md §6.3).
  const longBody = useLongCompose(repo, 'patch', body, input ?? { title: title.trim() })
  const tooLong = composeTooLong(repo, 'patch', input ?? { title: title.trim(), body }, longBody)
  // Said when Create is pressed; what the form already explains (`blocked`) keeps the button off.
  const lacking = input === null ? 'Pick a branch to compare.' : title.trim() === '' ? 'Add a title.' : null
  const headError = tried && input === null ? lacking : null
  const titleError = tried && input !== null ? lacking : null
  const blocked = noBase || sameBranch || nothing || composeBlock !== null || tooLong || audience.blocked !== null

  // The PR is open whatever happens here: a request that fails is reported, and can be made again
  // from the PR's Reviewers card.
  const requestOwners = async (auth: NonNullable<typeof signer>, pr: { readonly documentId: string; readonly number: number }, ids: readonly string[]): Promise<void> => {
    if (!sdk || identity === null) return
    let failed = 0
    let unconfirmed = 0
    for (const id of ids) {
      try {
        await postTargetEvent(sdk, auth, repo, {
          target: { id: pr.documentId, number: pr.number },
          kind: 'reviewRequest',
          author: identity,
          isMember: requestAs === 'event',
          payload: { refId: id },
          intent: `${draftIntent.intent}:owner:${id}`,
        })
      } catch (e) {
        // Sent but not yet seen: it may land, so it is never offered as safe to redo.
        if (e instanceof UnconfirmedWriteError) unconfirmed++
        else failed++
      }
    }
    if (unconfirmed > 0) {
      toast({ title: `${unconfirmed} code owner review ${unconfirmed === 1 ? 'request was' : 'requests were'} sent but not yet confirmed`, tone: 'warn', detail: 'Check the Reviewers card on the pull request in a moment before requesting again.' })
    }
    if (failed > 0) {
      toast({ title: `${failed} code owner review ${failed === 1 ? 'request' : 'requests'} failed`, tone: 'warn', detail: 'Request them again from the Reviewers card on the pull request.' })
    }
  }

  const submit = (): void => {
    if (pending || blocked || owners.loading) return
    if (lacking !== null || input === null) {
      setTried(true)
      document.getElementById(input === null ? 'pr-head' : 'pr-title')?.focus()
      return
    }
    if (!guard.check(cost, 'collab', 'open a pull request')) return
    if (!sdk || !signer) return
    // Checked at submit, against all the members-only text the tab has opened by now (a
    // members-only PR may quote it).
    quoteGate.check(repo.visibility === 'public' && !membersPull ? `${input.title}\n${input.body}` : null, membersTexts, () => void send())
  }

  const send = async (): Promise<void> => {
    if (pending || input === null || !sdk || !signer) return
    setPending(true)
    setError(null)
    setNote(null)
    // Until the outcome is known, a reload must not bring the PR back to be opened twice.
    draftHeld.current = true
    dropPrDraft(repo)
    try {
      // The PR, its draft mark and its code owners' review requests are one action: one toast
      // with their total (QW3-039).
      const created = await spendAction({ running: 'Opening the pull request…', done: 'Pull request opened' }, async (tag) => {
        let pr: Awaited<ReturnType<typeof createPatch>>
        try {
          const members = membersPull && head !== null ? membersPatchOf(repo, head, baseRef) : null
          pr = await createPatch(sdk, tag(signer), repo, { ...input, ...(members !== null ? { headOid: members.headOid, members: members.patch } : {}), ...(asDraft ? { draft: true } : {}), intent: draftIntent.intent }, (taken, next) =>
            setNote(`Someone claimed #${taken} a moment ago; retrying as #${next}.`),
          )
        } catch (e) {
          // The PR landed without its draft mark: its owners are still asked, in this action.
          if (e instanceof DraftMarkError) await requestOwners(tag(signer), e.created, ownerRequests)
          throw e
        }
        await requestOwners(tag(signer), pr, ownerRequests)
        return pr
      })
      dropPrDraft(repo)
      router.push(repoHref('/repo/pull', addr, { number: String(created.number), created: createdParamFor(asDraft) }))
    } catch (e) {
      if (e instanceof DraftMarkError) {
        // The PR itself landed: never post it again. Open it; its page offers "Convert to draft".
        dropPrDraft(repo)
        draftIntent.renew()
        router.push(repoHref('/repo/pull', addr, { number: String(e.created.number), created: CREATED_PLAIN }))
        return
      }
      if (e instanceof SupersededWriteError) {
        // The earlier version of this PR was posted: this draft is done (never post it twice).
        dropPrDraft(repo)
        draftIntent.renew()
        router.push(repoHref('/repo/pulls', addr))
        return
      }
      // Nothing was sent: keep the draft again. (Sent but unconfirmed: it stays dropped.)
      if (!(e instanceof UnconfirmedWriteError)) {
        draftHeld.current = false
        savePrDraft(repo, { title: titleTouched ? title : '', body, head: headKey, base }, { memoryOnly: quoting || membersDraft })
      }
      setError(guard.failed(e))
      setPending(false)
    }
  }

  return (
    <div className="max-w-5xl space-y-5">
      <div>
        <h1 className="text-xl">Open a pull request</h1>
        <p className="mt-1 text-dense text-anvil-600 dark:text-anvil-300">
          Pick a branch to merge into {repo.name}, or{' '}
          <Link href={repoHref('/repo/compare', addr, { base: branchParam(branchName(base)), head: head === null || head.repo.repoId !== repo.repoId ? '' : branchParam(branchName(head.refName)) })} className="hit-area text-forge-700 underline underline-offset-2 dark:text-forge-400">
            compare tags or commits
          </Link>
          .
        </p>
      </div>

      {/* Each field may shrink below its select's widest option, so a long branch name never pushes the pickers past a phone's edge. */}
      <div className="flex flex-wrap items-end gap-3 rounded-lg border border-anvil-200 p-3 dark:border-anvil-800 [&>*]:min-w-0 [&>*]:max-w-full">
        {baseRepos.length > 1 ? (
          <Field label="Base repository" htmlFor="pr-base-repo">
            <select
              id="pr-base-repo"
              value={repo.repoId}
              data-testid="pr-base-repo"
              onChange={(e) => {
                const to = baseRepos.find((b) => b.repo.repoId === e.target.value)
                if (to !== undefined && to.repo.repoId !== repo.repoId) switchBase(to.repo)
              }}
              className="h-9 min-w-0 max-w-full rounded-md border border-anvil-300 bg-white px-2 font-mono text-dense coarse:h-11 coarse:text-base text-anvil-900 dark:border-anvil-700 dark:bg-anvil-950 dark:text-anvil-100"
            >
              {baseRepos.map((b) => (
                <option key={b.repo.repoId} value={b.repo.repoId}>
                  {b.label}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        <Field label="Base" htmlFor="pr-base">
          <select
            id="pr-base"
            value={base}
            onChange={(e) => setBase(e.target.value)}
            className="h-9 min-w-0 max-w-full rounded-md border border-anvil-300 bg-white px-2 font-mono text-dense coarse:h-11 coarse:text-base text-anvil-900 dark:border-anvil-700 dark:bg-anvil-950 dark:text-anvil-100"
          >
            {noBase ? <option value={base}>{short(base)} (not a branch)</option> : null}
            {branches.map((b) => (
              <option key={b.refName} value={b.refName}>
                {short(b.refName)}
              </option>
            ))}
          </select>
        </Field>
        <span className="pb-2 text-anvil-500 dark:text-anvil-400" aria-hidden>
          ←
        </span>
        <Field label="Compare (your branch)" htmlFor="pr-head">
          <select
            id="pr-head"
            {...fieldError('pr-head', headError)}
            value={head?.key ?? ''}
            onChange={(e) => setHeadKey(e.target.value)}
            className="h-9 min-w-0 max-w-full rounded-md border border-anvil-300 bg-white px-2 font-mono text-dense coarse:h-11 coarse:text-base sm:min-w-[14rem] text-anvil-900 dark:border-anvil-700 dark:bg-anvil-950 dark:text-anvil-100"
          >
            <option value="">{options.length === 0 ? 'No branches yet' : 'Pick a branch…'}</option>
            <optgroup label={`${repo.name} (this repo)`}>
              {options
                .filter((o) => o.repo.repoId === repo.repoId)
                .map((o) => (
                  <option key={o.key} value={o.key}>
                    {o.label}
                  </option>
                ))}
            </optgroup>
            {(forks.data ?? []).length > 0 ? (
              <optgroup label={ownForks.length === (forks.data ?? []).length ? 'Your forks' : 'Forks'}>
                {options
                  .filter((o) => o.repo.repoId !== repo.repoId && o.repo.repoId !== forkParent?.repoId)
                  .map((o) => (
                    <option key={o.key} value={o.key}>
                      {o.label}
                    </option>
                  ))}
              </optgroup>
            ) : null}
            {forkParent !== null && (parentBranches.data ?? []).length > 0 ? (
              <optgroup label={`${forkParent.name} (forked from)`}>
                {options
                  .filter((o) => o.repo.repoId === forkParent.repoId)
                  .map((o) => (
                    <option key={o.key} value={o.key}>
                      {o.label}
                    </option>
                  ))}
              </optgroup>
            ) : null}
          </select>
        </Field>
        {forks.loading && identity !== null ? <span className="pb-2 text-[12px] text-anvil-600 dark:text-anvil-400">Looking for your forks…</span> : null}
      </div>
      {headError !== null ? <p role="alert" id="pr-head-error" className="text-dense text-danger-700 dark:text-danger-400">{headError}</p> : null}

      <details className="text-dense" open={hintOpen || hintForced} onToggle={(e) => setHintOpen(e.currentTarget.open)}>
        <summary className="hit-area cursor-pointer select-none text-anvil-600 hover:text-anvil-900 dark:text-anvil-300 dark:hover:text-anvil-50">
          Need to push a branch first?
        </summary>
        <div className="mt-2">
          <PushBranchHint repo={repo} {...(noBase ? {} : { base: branchName(base) })} forkDefaults={{ defaultBranch: home.defaultBranch, description: home.description }} forks={forks.error !== null ? 'failed' : forks.data === null ? null : ownForks.map((f) => f.fork)} />
        </div>
      </details>

      {noBase ? (
        <p role="alert" className="text-dense text-caution-700 dark:text-caution-400">
          {branches.length === 0
            ? `${repo.name} has no branches yet. Push a base branch before opening a pull request.`
            : `${short(base)} is not a branch of ${repo.name}. Pick an existing base branch: a merge into a branch created later never counts.`}
        </p>
      ) : null}
      {sameBranch ? <p className="text-dense text-caution-700 dark:text-caution-400">Pick a branch other than the base to compare.</p> : null}
      {nothing && !sameBranch ? (
        <p className="text-dense text-caution-700 dark:text-caution-400" data-testid="nothing-to-merge">
          {short(base)} {head?.oid === baseTip ? 'already points at this commit' : `already contains everything on ${head?.label ?? 'this branch'}`}; there is nothing to merge.
        </p>
      ) : null}

      <div className="space-y-3 rounded-lg border border-anvil-200 p-4 dark:border-anvil-800" hidden={hideForm} data-testid="pr-form">
        <Field label="Title" htmlFor="pr-title" error={titleError}>
          <Input
            id="pr-title"
            {...fieldError('pr-title', titleError)}
            value={title}
            onChange={(e) => {
              setTitle(e.target.value)
              setTitleTouched(true)
            }}
            onKeyDown={(e) => submitShortcut(e, submit)}
            placeholder="What does this change?"
          />
        </Field>
        {/* Offered whenever there is a template besides the one filled in by default. */}
        {pullTemplates !== null && pullTemplates.templates.some((t) => t.file !== pullTemplates.defaultFile) ? (
          <TemplatePicker templates={pullTemplates.templates} selected={pullTemplate} onPick={pickTemplate} blank="No template" label="Pull request template" />
        ) : null}
        <div>
          <p className="mb-1.5 text-dense font-medium text-anvil-700 dark:text-anvil-200" aria-hidden>
            Description
          </p>
          <MarkdownEditor id="pr-body" label="Description" value={body} onChange={setBody} placeholder="Markdown supported." onSubmit={submit} submitLabel={asDraft ? 'create the draft' : 'create the pull request'} />
          <BodyCounter repo={home.repo} text={body} field="description" long={longBody} />
          <SealedLimit repo={home.repo} kind="patch" text={title.trim() + body + (input?.baseRefName ?? '') + (input?.sourceRefName ?? '')} long={longBody} />
        </div>
        <CodeOwnerReviewers
          owners={owners}
          partial={comparison?.truncated === true}
          skip={skipOwners}
          onToggle={(id, on) =>
            setSkipOwners((prev) => {
              const next = new Set(prev)
              if (on) next.delete(id)
              else next.add(id)
              return next
            })
          }
        />
        {composeBlock !== null ? <PrivateComposeNote reason={composeBlock} /> : null}
        {membersBranch && repo.visibility === 'public' ? (
          <p className="text-dense text-anvil-600 dark:text-anvil-300" data-testid="members-pull-note">
            This pull request is members-only because its branch is. Publish its changes from the pull request when they are ready.
          </p>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <CostPreview cost={cost} />
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-1.5 text-dense text-anvil-700 coarse:min-h-11 dark:text-anvil-200">
              <input type="checkbox" className="h-4 w-4 accent-forge-700" checked={asDraft} onChange={(e) => setAsDraft(e.target.checked)} />
              Open as a draft
            </label>
            <AudienceChip home={home} state={audience} testId="pull-audience-chip" />
            <Button
              variant="primary"
              onClick={submit}
              loading={pending}
              disabled={blocked || owners.loading || guard.disabledReason !== null}
              title={guard.disabledReason ?? (owners.loading ? 'Reading the code owners of these changes' : undefined)}
            >
              {identity ? (asDraft ? 'Create draft pull request' : 'Create pull request') : locked ? 'Unlock to create' : 'Sign in to create'}
            </Button>
          </div>
        </div>
        {note ? <p className="text-dense text-caution-700 dark:text-caution-400">{note}</p> : null}
        {error ? (
          <p role="alert" className="rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-dense text-danger-700 dark:text-danger-400 break-words">
            {error}
          </p>
        ) : null}
      </div>

      {head !== null && !sameBranch && !noBase ? (
        <ComparisonDiff
          key={`${repoKey(repo)}:${base}:${head.key}`}
          baseRepo={repo}
          sourceId={head.repo.repoId}
          spec={{ baseTipOid: baseTip, baseOidAtOpen: baseTip, headOid: head.oid, merged: false, imported: false, importedUrl: '', sourceBaseOid: '' }}
          noHead="Pick a branch to compare."
          onSides={onSides}
          onResult={setComparison}
          onError={setComparisonError}
        />
      ) : null}
      {quoteGate.dialog}
    </div>
  )
}
