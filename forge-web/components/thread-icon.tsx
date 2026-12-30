import { CheckCircle2, CircleDot } from 'lucide-react'
import { pullWorkStateView } from '@/components/repo/pull-state'
import { inboxIcon } from '@/components/inbox-href'
import { STATE_TEXT } from '@/lib/design/state'
import { headlineItem, type InboxThread } from '@/lib/view/inbox'
import type { RowState } from '@/lib/view/thread-state'
import { cn } from '@/lib/utils'

/**
 * A home or inbox row's icon: an issue's or PR's current state, as the repo lists draw it (shape,
 * colour and a screen-reader word), once read; until then, and for pushes, what the row is about.
 * Same size either way, so nothing moves when the state lands.
 */
export function ThreadIcon({ thread, state }: { thread: InboxThread; state: RowState | undefined }): JSX.Element {
  const box = 'mt-0.5 h-4 w-4 shrink-0'
  const kind = thread.target?.kind
  if (kind !== undefined && state !== undefined) {
    if (kind === 'pull') {
      const v = pullWorkStateView(state)
      return (
        <span className="contents" data-state={v.state} data-testid="thread-state">
          <v.Icon className={cn(box, v.klass)} aria-hidden />
          <span className="sr-only">{v.label} pull request</span>
        </span>
      )
    }
    const open = state === 'open'
    const Icon = open ? CircleDot : CheckCircle2
    return (
      <span className="contents" data-state={open ? 'open' : 'done'} data-testid="thread-state">
        <Icon className={cn(box, open ? STATE_TEXT.open : STATE_TEXT.done)} aria-hidden />
        <span className="sr-only">{open ? 'Open' : 'Closed'} issue</span>
      </span>
    )
  }
  const Icon = inboxIcon(kind !== undefined ? { kind } : headlineItem(thread))
  return <Icon className={cn(box, 'text-anvil-500 dark:text-anvil-400')} aria-hidden />
}
