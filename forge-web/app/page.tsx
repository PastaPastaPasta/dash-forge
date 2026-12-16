import { HomePage } from '@/components/home-page'
import { DEFAULT_NETWORK } from '@/lib/constants'
import { returningHomeScript } from '@/lib/view/home'
import { landingShimScript } from '@/lib/short-url'

/**
 * The home page: a signed-in user's home, the landing for everyone else (`HomePage`), with the
 * shim for a host that serves `index.html` for every unknown path, and the script that hides the
 * landing before the first paint in a browser that signed in before.
 */
export default function Home(): JSX.Element {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: landingShimScript() }} />
      <script dangerouslySetInnerHTML={{ __html: returningHomeScript(DEFAULT_NETWORK) }} />
      <HomePage />
    </>
  )
}
