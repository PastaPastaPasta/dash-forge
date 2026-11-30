// Prints the forge-org roster ("org" document) of an organization: node roster.mjs <orgId>
import { EvoSDK } from '/work/scratch/org-grow/before-wt/forge-web/node_modules/@dashevo/evo-sdk/dist/sdk.js'
const sdk = EvoSDK.testnetTrusted({ settings: { timeoutMs: 30000 } })
await sdk.connect()
try {
  const res = await sdk.documents.query({ dataContractId: '61dAELEsWbi1Nz9kyVo4WY2GGAUBzMw8AzNn74vhJHjx', documentTypeName: 'org', where: [['$ownerId', '==', process.argv[2]]], limit: 5 })
  const docs = res instanceof Map ? [...res.values()] : Array.isArray(res) ? res : Object.values(res)
  for (const d of docs) {
    if (!d) continue
    const j = d.toJSON()
    console.log(JSON.stringify({ id: j.$id, rev: j.$revision, room: j.room, threshold: j.threshold, keyId: j.keyId, members: j.members?.length, relay: j.relay ?? null }))
  }
} catch (e) {
  console.log('ERR', e?.message ?? JSON.stringify(e))
}
process.exit(0)
