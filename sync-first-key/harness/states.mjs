// Lists an identity's forge-user state documents (slot, keyId, revision): node states.mjs <identityId>
import { EvoSDK } from '/work/home/agent/workspace/dash-forge/.claude/worktrees/agent-a53fef7c207f8a6bd/forge-web/node_modules/@dashevo/evo-sdk/dist/sdk.js'

const sdk = EvoSDK.testnetTrusted({ settings: { timeoutMs: 30000 } })
await sdk.connect()
const res = await sdk.documents.query({ dataContractId: '46phmETaASw6L1AsBc3MDTCQTMGkiVV8hGwsgi5ay6BU', documentTypeName: 'state', where: [['$ownerId', '==', process.argv[2]]], orderBy: [['slot', 'asc']], limit: 20 })
const docs = res instanceof Map ? [...res.values()] : Array.isArray(res) ? res : Object.values(res)
for (const d of docs) {
  if (!d) continue
  const j = d.toJSON()
  console.log(j.$id, j.slot, 'keyId', j.keyId, 'rev', j.$revision, 'v', j.v)
}
process.exit(0)
