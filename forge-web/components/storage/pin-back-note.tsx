'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'

import type { StorageConfigState } from '@/hooks/use-storage-config'
import { backLabel, isPinReturn, safeNext } from '@/lib/settings-links'
import { copyableProfiles } from '@/lib/storage/pin-copies'
import { buttonClass } from '@/components/ui/button'

/** Sent here by a repo's Pin dialog (`storageSetupHref`): once a profile others can read is saved, the next step is going back. */
export function PinBackNote({ storage }: { storage: StorageConfigState }): JSX.Element | null {
  const [next, setNext] = useState<string | null>(null)
  useEffect(() => {
    const back = safeNext(new URLSearchParams(location.search).get('next'))
    setNext(back !== null && isPinReturn(back) ? back : null)
  }, [])
  if (next === null || copyableProfiles(storage.config?.profiles ?? []).length === 0) return null
  return (
    <p className="flex flex-wrap items-center gap-2 rounded-md border border-forge-200 bg-forge-50 px-3 py-2 text-dense dark:border-forge-900 dark:bg-forge-950" data-testid="pin-back">
      Your storage is ready for pinning.
      <Link href={next} className={buttonClass({ variant: 'primary', size: 'sm' })}>{backLabel(next)}</Link>
    </p>
  )
}
