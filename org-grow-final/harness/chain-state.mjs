import * as evo from "/work/scratch/org-grow/before-wt/forge-web/node_modules/@dashevo/evo-sdk/dist/sdk.js"
const sdk = evo.EvoSDK.testnetTrusted({ settings: { timeoutMs: 20000 } })
await sdk.connect()
const org = process.argv[2]
const id = await sdk.identities.fetch(org)
console.log('org', org, 'revision', id.revision, 'balance', id.balance)
console.log('keys', id.publicKeys.map((k) => `${k.keyId}:${k.purposeNumber}/${k.securityLevelNumber}/t${k.keyTypeNumber}${k.disabledAt !== undefined ? 'X' : ''}`).join(' '))
const q = async (contract, type, where) => [...(await sdk.documents.query({ dataContractId: contract, documentTypeName: type, where, limit: 20 })).values()].filter(Boolean).map((d) => d.toJSON?.() ?? d)
const meta = '6NmKygbFGPTsRFWYJrtWNhoNHpGPNi7U2ZqPMe1oxDCc'
for (const [c, t, w] of [
  ['61dAELEsWbi1Nz9kyVo4WY2GGAUBzMw8AzNn74vhJHjx', 'org', [['$ownerId', '==', org]]],
  [process.argv[3], 'profile', [['$ownerId', '==', org]]],
  [process.argv[4], 'repo', [['$ownerId', '==', org]]],
]) {
  if (!c) continue
  try {
    const docs = await q(c, t, w)
    console.log(t, JSON.stringify(docs.map((d) => ({ id: d.$id, rev: d.$revision, threshold: d.threshold, keyId: d.keyId, links: d.links, displayName: d.displayName, name: d.name }))))
  } catch (e) {
    console.log(t, 'ERR', String(e).slice(0, 200))
  }
}
void meta
process.exit(0)
