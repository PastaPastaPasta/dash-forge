'use client'

/**
 * `next/link`, prefetching on intent instead of on sight (next.config.js aliases `next/link` here).
 *
 * Next's app router prefetches the route payload of every link that scrolls into view. On this
 * static export a route's payload is the same file whatever the query, but each `?owner=&name=`
 * link is fetched on its own: a page of repo cards fetched `/repo/index.txt` and `/u/index.txt`
 * ten times each, beside the SDK download. A link left at the default prefetch (`prefetch`
 * unset) now prefetches when the pointer rests on it, it takes focus or a touch starts, which is
 * still ahead of the click; `prefetch={true}` or `{false}` keep Next's own behavior.
 */

import NextLink from 'next/dist/client/link'
import { useRouter } from 'next/navigation'
import { forwardRef, useCallback, type ComponentProps, type FocusEvent, type MouseEvent, type TouchEvent } from 'react'

type LinkProps = ComponentProps<typeof NextLink>

/** The in-app path a link goes to, or null (an external URL, a fragment, a URL object). */
export function intentTarget(href: LinkProps['href']): string | null {
  return typeof href === 'string' && href.startsWith('/') && !href.startsWith('//') ? href : null
}

const IntentLink = forwardRef<HTMLAnchorElement, LinkProps>(function IntentLink({ prefetch, onMouseEnter, onTouchStart, onFocus, ...props }, ref) {
  const router = useRouter()
  const target = prefetch == null ? intentTarget(props.href) : null
  const warm = useCallback(() => {
    if (target !== null) router.prefetch(target)
  }, [router, target])
  if (prefetch != null) return <NextLink ref={ref} prefetch={prefetch} onMouseEnter={onMouseEnter} onTouchStart={onTouchStart} onFocus={onFocus} {...props} />
  return (
    <NextLink
      ref={ref}
      prefetch={false}
      onMouseEnter={(e: MouseEvent<HTMLAnchorElement>) => {
        warm()
        onMouseEnter?.(e)
      }}
      onTouchStart={(e: TouchEvent<HTMLAnchorElement>) => {
        warm()
        onTouchStart?.(e)
      }}
      onFocus={(e: FocusEvent<HTMLAnchorElement>) => {
        warm()
        onFocus?.(e)
      }}
      {...props}
    />
  )
})

export default IntentLink
