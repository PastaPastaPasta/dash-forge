'use client'

import { useDpnsName } from '@/hooks/use-dpns-name'
import { passkeyUserName } from '@/lib/auth'

/**
 * The name a passkey made now for `identityId` is saved under ({@link passkeyUserName}). Read
 * ahead of the prompt: Safari only shows a passkey prompt started by the click itself, so the
 * name can't be looked up after it.
 */
export function usePasskeyName(identityId: string | null | undefined): string {
  return passkeyUserName(useDpnsName(identityId ?? ''), identityId)
}
