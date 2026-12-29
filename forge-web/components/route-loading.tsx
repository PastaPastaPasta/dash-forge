'use client'

/**
 * The page frame for query-param pages (`/repo?owner=&name=`, `/u?name=`). Their content reads
 * `useSearchParams`, so a static export renders it on the client only (a Suspense bailout). The
 * chrome is rendered OUTSIDE that Suspense: the header is in the exported HTML and hydrates with
 * the page (its Sign in works as soon as the app does, and it is not remounted when the content
 * resolves); only the content area shows a loading state until then: on a repo page the repo's name,
 * tabs and loading steps ({@link StaticRepoLoading}), elsewhere a spinner. Keep the header out of any
 * Suspense boundary: a pre-hydration tap is acted on in its mount effect (lib/prehydration.ts).
 */

import { Suspense, type ReactNode } from 'react'
import { AppShell } from '@/components/app-shell'
import { StaticRepoLoading } from '@/components/repo/repo-loading'
import { LoadingBlock } from '@/components/ui/states'
import { usePathname } from '@/hooks/use-route'
import { bareRoute } from '@/lib/page-title'

export function QueryPage({ wide = false, children }: { wide?: boolean; children: ReactNode }): JSX.Element {
  const repo = bareRoute(usePathname()).startsWith('/repo')
  return (
    <AppShell wide={wide}>
      <Suspense fallback={repo ? <StaticRepoLoading /> : <LoadingBlock label="Loading" />}>{children}</Suspense>
    </AppShell>
  )
}
