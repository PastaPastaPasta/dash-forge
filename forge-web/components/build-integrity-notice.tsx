'use client'

import { useEffect, useRef, useState } from 'react'
import { ShieldAlert, ShieldCheck } from 'lucide-react'

import { checkThisBuild, type BuildCheck } from '@/lib/build-check'
import { verifyGuideUrl } from '@/lib/build-info'
import { cn } from '@/lib/utils'

/**
 * Opt-in build provenance check shown where a private repository or encryption key is unlocked
 * (lib/build-check.ts). Does NOT contact GitHub automatically on mount so unlocking a private
 * repository leaks nothing to third parties; runs only when the viewer explicitly asks to check.
 */
export function BuildIntegrityNotice({ className }: { className?: string }): JSX.Element {
  const [state, setState] = useState<BuildCheck | 'idle' | 'checking'>('idle')
  const live = useRef(true)
  const checking = useRef(false)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])

  const onCheck = (): void => {
    if (checking.current) return
    checking.current = true
    setState('checking')
    void checkThisBuild().then((s) => {
      checking.current = false
      if (live.current) setState(s)
    })
  }

  if (state === 'unpublished') {
    return (
      <p role="note" data-testid="build-integrity-notice" className={cn('flex items-center gap-2 text-[12px] text-caution-700 dark:text-caution-400', className)}>
        <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>
          Unpublished build — verify before unlocking keys.{' '}
          <a href={verifyGuideUrl()} target="_blank" rel="noreferrer" className="hit-area underline">
            Verify
          </a>
        </span>
      </p>
    )
  }

  if (state === 'published') {
    return (
      <p role="note" data-testid="build-integrity-notice" className={cn('flex items-center gap-2 text-[12px] text-verify-700 dark:text-verify-400', className)}>
        <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>
          Published build attestation found on GitHub.{' '}
          <a href={verifyGuideUrl()} target="_blank" rel="noreferrer" className="hit-area underline">
            Verify externally
          </a>
        </span>
      </p>
    )
  }

  return (
    <p role="note" data-testid="build-integrity-optin" className={cn('flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-anvil-600 dark:text-anvil-400', className)}>
      <button
        type="button"
        onClick={onCheck}
        disabled={state === 'checking'}
        data-testid="build-integrity-check"
        className="hit-area underline hover:text-anvil-900 disabled:opacity-60 dark:hover:text-anvil-100"
      >
        {state === 'checking' ? 'Checking build on GitHub…' : 'Check build attestation (queries GitHub)'}
      </button>
      {state === 'unknown' ? <span>Could not check build attestation. Try again.</span> : null}
      <a href={verifyGuideUrl()} target="_blank" rel="noreferrer" className="hit-area underline hover:text-anvil-900 dark:hover:text-anvil-100">
        Verify guide
      </a>
    </p>
  )
}
