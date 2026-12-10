'use client'

/**
 * The app's error boundary (L-56). Its common cause is a page whose code could not be fetched,
 * because the connection dropped before the tab loaded that page's chunk: without this, Next
 * shows a blank "Application error". An offline browser waits for reconnection. A failed chunk retries with backoff.
 *
 * Automatic reloads are capped (`lib/auto-reload.ts`): a page that fails the same way after
 * every reload must not loop.
 */

import Link from 'next/link'
import { AlertTriangle, WifiOff } from 'lucide-react'
import { errorMessage } from '@/lib/utils'
import { usePageError } from '@/hooks/use-page-error'
import { Button, buttonClass } from '@/components/ui/button'
import { ErrorDetails } from '@/components/ui/states'

export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }): JSX.Element {
  const { offline, reload, title, body } = usePageError(error)
  const Icon = offline ? WifiOff : AlertTriangle
  return (
    <main id="main" className="mx-auto flex min-h-[70vh] max-w-md flex-col items-center justify-center px-6 text-center" data-testid={offline ? 'app-offline' : 'app-error'}>
      <span className="mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-caution/10 text-caution-700 dark:text-caution-400">
        <Icon className="h-5 w-5" aria-hidden />
      </span>
      <h1 role="status" className="text-xl">
        {title}
      </h1>
      <p className="mt-2 text-dense text-anvil-600 dark:text-anvil-300">
        {body}
      </p>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
        <Button variant="primary" onClick={() => (reload ? window.location.reload() : reset())}>
          Try again
        </Button>
        <Link href="/" className={buttonClass({ variant: 'outline' })}>
          Go home
        </Link>
      </div>
      <ErrorDetails message={errorMessage(error, 'unknown error')} />
    </main>
  )
}
