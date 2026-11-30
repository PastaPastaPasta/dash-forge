import { LandingPage } from '@/components/landing-page'
import { landingShimScript } from '@/lib/short-url'

/** The home page, with the shim for a host that serves `index.html` for every unknown path. */
export default function Home(): JSX.Element {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: landingShimScript() }} />
      <LandingPage />
    </>
  )
}
