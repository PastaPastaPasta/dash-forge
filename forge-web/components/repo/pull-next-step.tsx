'use client'

/**
 * What happens next, for the author of an open pull request who cannot merge it (a contributor
 * from a fork, usually): who acts now, and what, if anything, is theirs to do.
 */

import { CheckCircle2, Clock, MessageSquareWarning } from 'lucide-react'
import type { VerdictSummary } from '@/lib/view/pull-actions'

/** "Approved" only when no other branch rule still holds the merge: else it reads as waiting for review. */
export function nextStepTone(tone: VerdictSummary['tone'] | null, unmetRules: number): VerdictSummary['tone'] | null {
  return tone === 'approved' && unmetRules > 0 ? 'required' : tone
}

export function nextStepCopy(tone: VerdictSummary['tone'] | null, repoName: string, branch: string | null, fromFork: boolean): { readonly title: string; readonly body: string } {
  const where = branch === null ? 'its branch' : fromFork ? `${branch} in your fork` : branch
  if (tone === 'changes') {
    return { title: 'Changes requested', body: `Read the requested changes in the conversation, then commit them to ${where}. This page then offers to update the pull request.` }
  }
  if (tone === 'approved') {
    return { title: 'Approved', body: `A maintainer of ${repoName} can merge it now. Nothing else is needed from you unless they ask.` }
  }
  return { title: 'Next: a maintainer reviews it', body: `Maintainers of ${repoName} can approve it, ask for changes, or merge it. Their reviews and comments show up on this page.` }
}

export function PullNextStep({ tone, repoName, branch, fromFork }: { tone: VerdictSummary['tone'] | null; repoName: string; branch: string | null; fromFork: boolean }): JSX.Element {
  const { title, body } = nextStepCopy(tone, repoName, branch, fromFork)
  const Icon = tone === 'changes' ? MessageSquareWarning : tone === 'approved' ? CheckCircle2 : Clock
  return (
    <section aria-label="What happens next" className="flex items-start gap-3 rounded-lg border border-anvil-200 px-4 py-3 text-dense dark:border-anvil-800" data-testid="pull-next-step">
      <Icon className={tone === 'approved' ? 'mt-0.5 h-4 w-4 shrink-0 text-verify' : 'mt-0.5 h-4 w-4 shrink-0 text-anvil-500 dark:text-anvil-400'} aria-hidden />
      <div className="min-w-0">
        <p className="font-medium text-anvil-900 dark:text-anvil-50">{title}</p>
        <p className="mt-0.5 text-anvil-600 dark:text-anvil-300">{body}</p>
      </div>
    </section>
  )
}
