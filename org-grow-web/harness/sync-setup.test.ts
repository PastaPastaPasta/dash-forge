// One-off live setup (not committed): give fresh testnet identities the forge-user sync key a
// wallet sign-in would register (DIP-15 rotation 0 from their phrase), so "Add the sync key" works.
import { readFileSync } from 'node:fs'
import { it } from 'vitest'

import { decodeIdentifier } from '../auth/base58'
import { deriveAppEncryptionKey } from '../auth/hd'
import { phraseReplaceSyncKey } from '../auth/sync-key-move'

it('registers sync keys', async () => {
  const evo = await import('@dashevo/evo-sdk')
  const sdk = evo.EvoSDK.testnetTrusted({ settings: { timeoutMs: 30000 } })
  await sdk.connect()
  const user = '46phmETaASw6L1AsBc3MDTCQTMGkiVV8hGwsgi5ay6BU'
  for (const role of (process.env['ROLES'] ?? '').split(',')) {
    const f = JSON.parse(readFileSync(`/work/scratch/org-grow/web/ids/${role}.identity.json`, 'utf8')) as { identityId: string; mnemonic: string }
    const id = await sdk.identities.fetch(f.identityId)
    const keyId = Math.max(...id!.publicKeys.map((k) => k.keyId)) + 1
    if (id!.publicKeys.some((k) => k.purposeNumber === 1 && k.contractBounds)) {
      console.log(role, 'already has a bound encryption key')
      continue
    }
    const k = await deriveAppEncryptionKey(f.mnemonic, 'testnet', decodeIdentifier(f.identityId), decodeIdentifier(user), 0)
    await phraseReplaceSyncKey(sdk as never, 'testnet', f.identityId, user, f.mnemonic)({ keyId, secret: k.secret } as never, [])
    console.log(role, f.identityId, 'sync key', keyId)
  }
}, 600_000)
