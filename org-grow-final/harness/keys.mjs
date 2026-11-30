// Prints an identity's balance and keys on testnet: node keys.mjs <identityId>
import { EvoSDK } from '/work/scratch/org-grow/before-wt/forge-web/node_modules/@dashevo/evo-sdk/dist/sdk.js'

const sdk = EvoSDK.testnetTrusted({ settings: { timeoutMs: 30000 } })
await sdk.connect()
const id = await sdk.identities.fetch(process.argv[2])
const j = id.toJSON()
console.log(JSON.stringify({ id: process.argv[2], balance: String(j.balance), revision: j.revision, keys: j.publicKeys.map((k) => ({ id: k.id, purpose: k.purpose, level: k.securityLevel, type: k.type, bound: k.contractBounds ?? null, disabled: k.disabledAt ?? null })) }, null, 1))
process.exit(0)
