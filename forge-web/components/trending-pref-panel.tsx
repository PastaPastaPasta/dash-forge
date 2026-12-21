'use client'

/**
 * Settings → Stars: "Count my stars toward Trending" (platform-parity-spec §4.3). On (the
 * default), a new star also writes a small `starBeat` document that the Explore page's Trending
 * ranks by; off, a star is just the star. Stored in this browser.
 *
 * On a fused-star contract (RC2 C1, `lib/repo/star-shape.ts`) there is no choice to make: every
 * star is its own Trending entry (Explore leaves out private repos, and an owner's star on a
 * repo created inside the window, on read), so there is no section. Nor while the shape is read:
 * the released contracts are fused, so the common case never shows one and then hides it.
 */

import { useState } from 'react'
import { creditsToDash } from '@/lib/sdk/cost'
import { FiatNote } from '@/components/ui/fiat-note'

import { useStarShape } from '@/hooks/use-star-shape'
import { ACTIVE_NETWORK } from '@/lib/constants'
import { previewCreate } from '@/lib/sdk'
import { setTrendingPref, trendingPref } from '@/lib/repo/trending'
import { creditsAsDash } from '@/lib/view/format'

export function TrendingPrefPanel(): JSX.Element | null {
  const [on, setOn] = useState(() => trendingPref())
  const beat = previewCreate('starBeat', {})
  const shape = useStarShape(ACTIVE_NETWORK.v2)
  if (shape !== 'beat') return null
  return (
    <section aria-labelledby="stars-title" className="space-y-2 rounded-lg border border-anvil-200 p-4 dark:border-anvil-800" data-testid="trending-pref">
      <h2 id="stars-title" className="mb-3 text-dense font-medium text-anvil-500 dark:text-anvil-400">Stars</h2>
      <label className="flex items-center gap-2 text-dense coarse:min-h-11">
        <input
          type="checkbox"
          checked={on}
          onChange={(e) => {
            setTrendingPref(e.target.checked)
            setOn(e.target.checked)
          }}
          data-testid="trending-pref-toggle"
        />
        Count my stars toward Trending
      </label>
      <p className="text-[12px] text-anvil-500 dark:text-anvil-400">
        Each new star adds about {creditsAsDash(beat.credits)} DASH<FiatNote dash={creditsToDash(beat.credits)} /> so Trending can count it for a week. It isn&apos;t refunded, and stars on
        your own repos never count.
      </p>
    </section>
  )
}
