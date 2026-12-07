'use client'

/** `/settings/storage` — bring your own storage (`ux-dx-spec.md` §3.1). */

import Link from 'next/link'
import { HardDrive, MonitorSmartphone } from 'lucide-react'
import { AppShell } from '@/components/app-shell'
import { SignInButton } from '@/components/sign-in-button'
import { EmptyState } from '@/components/ui/states'
import { KuboConnectView } from '@/components/storage/kubo-connect'
import { useStorageConfig } from '@/hooks/use-storage-config'
import { StorageWizardView } from '@/components/storage/storage-wizard'
import { SyncNote } from '@/components/storage/sync-note'
import { PinBackNote } from '@/components/storage/pin-back-note'
import { useAuth } from '@/contexts/auth-context'
import { dashRange, PUSH_COST_DASH } from '@/lib/sdk/cost'
import { FiatNote } from '@/components/ui/fiat-note'

export default function StorageSettingsPage(): JSX.Element {
  const { identity } = useAuth()
  const storage = useStorageConfig()

  return (
    <AppShell>
      <div className="mx-auto max-w-4xl space-y-5">
        <div>
          <p className="text-[12px] text-anvil-500 dark:text-anvil-400">
            <Link href="/settings/" className="hit-area hover:underline">Settings</Link> / Storage
          </p>
          <h1 className="mt-1 text-xl">Storage</h1>
          <p className="mt-1 max-w-2xl text-dense text-anvil-600 dark:text-anvil-300">
            Store git data in your own bucket or IPFS node — pushes cost ~{dashRange(PUSH_COST_DASH.byo)} DASH<FiatNote dash={PUSH_COST_DASH.byo.max} range={PUSH_COST_DASH.byo.min} />.
          </p>
        </div>
        <p className="flex items-center gap-2 rounded-md border border-anvil-200 bg-anvil-50 px-3 py-2 text-[12px] text-anvil-600 dark:border-anvil-800 dark:bg-anvil-900 dark:text-anvil-300 md:hidden">
          <MonitorSmartphone className="h-4 w-4 shrink-0" aria-hidden /> Use a desktop browser for this step.
        </p>
        <KuboConnectView storage={storage} fragmentOnly showUnlock={false} />
        {identity ? (
          <>
            <PinBackNote storage={storage} />
            <StorageWizardView storage={storage} />
            <SyncNote />
          </>
        ) : (
          <EmptyState
            icon={HardDrive}
            title="Sign in to set up storage"
            body="Storage credentials are kept encrypted."
            action={<SignInButton />}
          />
        )}
      </div>
    </AppShell>
  )
}
