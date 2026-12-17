// @vitest-environment jsdom
/**
 * What this browser keeps about an identity beyond its key (QA wave 2):
 * - QW2-025: the identity signed in last, which Unlock preselects among several stored keys;
 * - QW2-028: "Sign out & forget key" removes the spend ledger, the notifications inbox and the
 *   last-used marker too, so a shared computer keeps no trace of the identity;
 * - the passkey vault: this device's passkey markers and an unfinished enrolment go with it, so
 *   nothing here vouches for a passkey of a forgotten identity (no re-seal without a prompt).
 */

import { afterEach, describe, expect, it } from 'vitest'
import { idbEntries, idbPut, resetMemoryStores } from '../idb'
import { clearLedger, readBaseline, readLedger, recordSpend } from '../spend'
import { clearInbox, readLastPoll, writeLastPoll } from '../view/inbox'
import { AuthController } from './controller'
import { forgetLastIdentity, lockedIdentityOf, readLastIdentity, rememberLastIdentity } from './last-identity'
import { putMarker, readMarkers, readPending, writePending } from './passkey-vault/markers'

const A = 'JCuebezAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const B = 'BWv9Ku1BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'

afterEach(() => {
  resetMemoryStores()
  window.localStorage.clear()
})

describe('the identity signed in last', () => {
  it('is remembered per network and forgotten with its key only', () => {
    expect(readLastIdentity('devnet')).toBeNull()
    rememberLastIdentity('devnet', A)
    rememberLastIdentity('devnet', B)
    expect(readLastIdentity('devnet')).toBe(B)
    expect(readLastIdentity('testnet')).toBeNull()
    forgetLastIdentity('devnet', A)
    expect(readLastIdentity('devnet')).toBe(B)
    forgetLastIdentity('devnet', B)
    expect(readLastIdentity('devnet')).toBeNull()
  })

  it('picks the locked identity: the last used when still stored, else the first finished key', () => {
    const vaults = [{ identityId: A, staged: true as const }, { identityId: B }]
    expect(lockedIdentityOf(vaults, B)).toBe(B)
    expect(lockedIdentityOf(vaults, 'gone')).toBe(B)
    expect(lockedIdentityOf([{ identityId: A }, { identityId: B }], null)).toBe(A)
    expect(lockedIdentityOf([], A)).toBeNull()
  })
})

describe('forgetting an identity here', () => {
  it("clears its spend ledger and baseline, and leaves other identities' alone", async () => {
    const row = { network: 'devnet' as const, kind: 'issue', estimateCredits: 10, actualCredits: 9, at: 1, balanceBefore: '1000' }
    await recordSpend({ ...row, identityId: A } as unknown as Parameters<typeof recordSpend>[0])
    await recordSpend({ ...row, identityId: B } as unknown as Parameters<typeof recordSpend>[0])
    expect((await readLedger('devnet', A)).length).toBe(1)
    await clearLedger('devnet', A)
    expect(await readLedger('devnet', A)).toEqual([])
    expect(await readBaseline('devnet', A)).toBeNull()
    expect((await readLedger('devnet', B)).length).toBe(1)
  })

  it("clears its inbox (items, cursors, subscriptions), and leaves other identities' alone", async () => {
    await idbPut('inbox', `devnet:${A}:subs`, { repos: [] })
    await idbPut('inbox', `devnet:${A}:seen`, {})
    await idbPut('inbox', `devnet:${A}:item:1`, { id: '1' })
    await idbPut('inbox', `devnet:${B}:subs`, { repos: [] })
    writeLastPoll('devnet', A, 1)
    writeLastPoll('devnet', B, 2)
    await clearInbox('devnet', A)
    expect((await idbEntries('inbox')).map(([k]) => k)).toEqual([`devnet:${B}:subs`])
    expect(readLastPoll('devnet', A)).toBeNull()
    expect(readLastPoll('devnet', B)).toBe(2)
  })

  it("clears this device's passkey markers and unfinished enrolment, and leaves other identities' alone", async () => {
    const marker = { credentialId: new Uint8Array(16).fill(1), recipientKey: new Uint8Array(32).fill(2), keyIds: [5], addedAt: 1 }
    for (const id of [A, B]) {
      await putMarker('devnet', id, marker)
      await writePending('devnet', id, { ownerId: new Uint8Array(32).fill(3), credentialId: new Uint8Array(16).fill(4) })
    }
    await new AuthController(async () => {
      throw new Error('no network in this test')
    }, 'devnet').forget(A)
    expect(await readMarkers('devnet', A)).toEqual([])
    expect(await readPending('devnet', A)).toBeNull()
    expect(await readMarkers('devnet', B)).toHaveLength(1)
    expect(await readPending('devnet', B)).not.toBeNull()
  })
})
