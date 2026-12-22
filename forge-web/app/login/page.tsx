'use client'

/** `/login` — a dedicated entry point that opens the sign-in modal (also reachable from the header). */

import { useEffect } from 'react'
import Link from 'next/link'
import { KeyRound } from 'lucide-react'
import { AppShell } from '@/components/app-shell'
import { Button, buttonClass } from '@/components/ui/button'
import { EmptyState, Spinner } from '@/components/ui/states'
import { useAuth } from '@/contexts/auth-context'
import { useUiStore } from '@/hooks/use-ui-store'
import { IdentityPill } from '@/components/ui/identity-pill'
import { ACTIVE_NETWORK, networkName } from '@/lib/constants'

export default function LoginPage(): JSX.Element {
  const openLogin = useUiStore((s) => s.openLogin)
  const loginOpen = useUiStore((s) => s.loginOpen)
  const { identity, resuming } = useAuth()

  useEffect(() => {
    if (!identity && !resuming) openLogin()
  }, [identity, resuming, openLogin])

  return (
    <AppShell>
      {resuming ? <Spinner label="Checking your sign-in" /> : identity ? (
        <EmptyState
          title="You're signed in"
          body={`This browser holds your Forge key for ${networkName()}.`}
          action={
            <div className="flex items-center gap-3">
              <IdentityPill identityId={identity} />
              <Link href="/explore/" className={buttonClass({ variant: 'primary' })}>Explore repositories</Link>
            </div>
          }
        />
      ) : (
        <div hidden={loginOpen}>
          <EmptyState
            heading="h1"
            icon={KeyRound}
            title="Sign in to Dash Forge"
            body={
              ACTIVE_NETWORK.v2 === null
                ? `Dash Forge isn't available on ${networkName()} yet, so there's nothing to sign in to here.`
                : 'Sign in with your Dash wallet, a passkey or dg, or create a new identity. Reading works without signing in.'
            }
            action={<Button variant="primary" onClick={() => openLogin()}>Open sign-in</Button>}
          />
        </div>
      )}
    </AppShell>
  )
}
