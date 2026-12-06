/**
 * A key sealed with a passphrase or passkey in this page load holds back the Passkey Vault backup
 * offer until a later load (F14): it would stack on that choice. A key kept by this browser alone
 * (no protection chosen) does not.
 */

import { beforeEach, expect, it, vi } from 'vitest'

import { offerDeferred } from './passkey-vault/offer'

vi.mock('./vault', async (orig) => {
  const real = await orig<typeof import('./vault')>()
  return { ...real, storeInVault: vi.fn(async () => ({})), stageInVault: vi.fn(async () => undefined) }
})

const { AuthController } = await import('./controller')
const NET = 'testnet' as const
const secret = (identityId: string): { identityId: string; keyId: number; wif: string } => ({ identityId, keyId: 3, wif: 'unused' })

let controller: InstanceType<typeof AuthController>
beforeEach(() => {
  controller = new AuthController(async () => {
    throw new Error('no SDK in this test')
  }, NET)
})

it('a passphrase chosen at sign-up holds the offer back for this load', async () => {
  await controller.persistKey(secret('passphrase-id'), { passphrase: 'correct horse battery staple' }, { staged: true })
  expect(offerDeferred(NET, 'passphrase-id')).toBe(true)
})

it('a passkey chosen holds it back too', async () => {
  await controller.persistKey(secret('passkey-id'), { passkey: { credentialId: new Uint8Array(1), prfSalt: new Uint8Array(1), output: new Uint8Array(32) } })
  expect(offerDeferred(NET, 'passkey-id')).toBe(true)
})

it('a key kept by this browser alone does not', async () => {
  await controller.persistKey(secret('device-id'), { device: true })
  expect(offerDeferred(NET, 'device-id')).toBe(false)
})
