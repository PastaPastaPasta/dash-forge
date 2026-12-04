// Read-only, proof-verified check of an extra contract deploy-org.mjs / deploy-user.mjs registered
// into Forge's group: the deployment record's `org` (or `user`) entry against the chain. Writes
// nothing and needs no key.
//
//   (cd forge-contracts/sdk-v2 && npm ci)
//   node forge-contracts/scripts/verify-group-contract.mjs --network mainnet [--record org] [--contract <id>]
//
// --contract checks an id the record doesn't hold yet (before committing it). Exit 0 only when:
// the record's entry is `registered`, in the Forge group and owned by the deployer (what the clients
// require; skipped with --contract); the contract is at version 1 and owned by the group's owner
// (the deployer the record pins); the group has that owner and no admins; the contract is a
// whole-contract member of the group; and its config and document schemas equal the committed JSON
// (contracts/org/forge-org.json) as registered, with no tokens, groups, keywords or description.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { loadEvoSdk } from './deploy-v2.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA_FILES = { org: 'contracts/org/forge-org.json', user: 'contracts/user/forge-user.json' };

/** Key-sorted JSON, so two schemas compare by content. */
export const canonical = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) a[argv[i].slice(2)] = true;
    else { a[argv[i].slice(2)] = next; i++; }
  }
  return a;
}

/** A config as registered: the chain spells out options the committed file leaves unset as null. */
const setOptions = (config) => Object.fromEntries(Object.entries(config ?? {}).filter(([, v]) => v !== null));

/**
 * The checks, given what the chain returned; a list of failures (empty = pass). `record` is the
 * deployment record's entry, or null when an id is checked before it is recorded (`--contract`).
 * `needsStatus`: the clients read the record only once `registered` (forge-org; forge-user's
 * clients ignore the status, and testnet's forge-user record predates it).
 */
export function checkGroupContract({ contractId, record, groupId, pinnedOwner, contract, group, memberOf, committed, needsStatus = true }) {
  const fail = [];
  if (record !== null) {
    if (record?.contractId !== contractId) fail.push(`the record holds ${record?.contractId ?? 'no id'}, not ${contractId}`);
    if (needsStatus && record?.status !== 'registered') fail.push(`the record's status is ${record?.status ?? 'missing'}; clients read only \`registered\``);
    if (record?.contractGroupId !== groupId) fail.push(`the record's group is ${record?.contractGroupId ?? 'missing'}, not ${groupId}; clients ignore it`);
    if (record?.ownerId !== pinnedOwner) fail.push(`the record's owner is ${record?.ownerId ?? 'missing'}, not the deployer ${pinnedOwner}`);
  }
  if (!contract) return [...fail, `${contractId} not found on chain`];
  if (Number(contract.version) !== 1) fail.push(`version ${contract.version}, expected 1`);
  if (contract.owner !== pinnedOwner) fail.push(`owner ${contract.owner}, expected the deployer ${pinnedOwner}`);
  if (!group) fail.push(`group ${groupId} not found`);
  else {
    if (group.ownerId !== pinnedOwner) fail.push(`group owner ${group.ownerId}, expected ${pinnedOwner}`);
    if (!Array.isArray(group.adminIds) || group.adminIds.length > 0) fail.push(`group admins ${JSON.stringify(group.adminIds)}, expected none`);
  }
  if (!memberOf.includes(groupId)) fail.push(`not a whole-contract member of ${groupId} (member of ${JSON.stringify(memberOf)})`);
  if (canonical(contract.documentSchemas) !== canonical(committed.documentSchemas)) fail.push('document schemas differ from the committed JSON');
  if (canonical(setOptions(contract.config)) !== canonical(setOptions(committed.config))) fail.push('config differs from the committed JSON');
  for (const [what, empty] of [['tokens', {}], ['groups', {}], ['keywords', []]]) {
    if (canonical(contract[what] ?? empty) !== canonical(empty)) fail.push(`it has ${what} (${canonical(contract[what])}), the committed JSON none`);
  }
  if (contract.description) fail.push(`it has a description, the committed JSON none`);
  return fail;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const network = args.network || 'testnet';
  const key = String(args.record || 'org');
  if (!SCHEMA_FILES[key]) throw new Error(`--record must be one of ${Object.keys(SCHEMA_FILES).join(', ')}`);
  const dep = JSON.parse(readFileSync(join(ROOT, 'deployments', `${network}.json`), 'utf8'));
  const groupId = dep.v2?.contractGroupId;
  const pinnedOwner = dep.v2?.contractGroup?.owner || dep.v2?.forgeCore?.ownerId;
  const contractId = typeof args.contract === 'string' ? args.contract : dep[key]?.contractId;
  if (!groupId || !pinnedOwner) throw new Error(`deployments/${network}.json records no Forge group and owner`);
  if (!contractId) throw new Error(`deployments/${network}.json has no \`${key}\` record: pass --contract <id>`);
  const committed = JSON.parse(readFileSync(join(ROOT, SCHEMA_FILES[key]), 'utf8'));

  const { EvoSDK } = await loadEvoSdk();
  const sdk = new EvoSDK({ network, addresses: dep.dapiAddresses, trusted: true });
  await sdk.connect();
  const c = await sdk.contracts.fetch(contractId);
  const json = c?.toJSON();
  const contract = c
    ? { version: c.version, owner: typeof c.ownerId === 'string' ? c.ownerId : c.ownerId.toBase58(), documentSchemas: json.documentSchemas, config: json.config, tokens: json.tokens, groups: json.groups, keywords: json.keywords, description: json.description }
    : null;
  const group = await sdk.contractGroups.info(groupId);
  const memberOf = c ? (await sdk.contractGroups.forContract(contractId)).contract : [];
  const record = typeof args.contract === 'string' ? null : dep[key];
  const fail = checkGroupContract({ contractId, record, groupId, pinnedOwner, contract, group, memberOf, committed, needsStatus: key === 'org' });

  console.log(`network          ${network}`);
  console.log(`contract         ${contractId} (${key}${dep[key]?.contractId === contractId ? `, record status ${dep[key].status}` : ', not in the record'})`);
  console.log(`version / owner  ${contract?.version ?? '-'} / ${contract?.owner ?? '-'}`);
  console.log(`group            ${groupId}: owner ${group?.ownerId ?? '-'}, admins ${JSON.stringify(group?.adminIds ?? null)}, member: ${memberOf.includes(groupId) ? 'yes' : 'no'}`);
  console.log(`types            ${contract ? Object.keys(contract.documentSchemas).sort().join(', ') : '-'}`);
  console.log(`schemas sha256   chain ${contract ? sha256(canonical(contract.documentSchemas)) : '-'}`);
  console.log(`                 ${SCHEMA_FILES[key]} ${sha256(canonical(committed.documentSchemas))}`);
  console.log(fail.length === 0 ? 'PASS' : `FAIL\n- ${fail.join('\n- ')}`);
  return fail.length === 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().then((ok) => process.exit(ok ? 0 : 1), (e) => { console.error(`ERROR: ${e?.message || e}`); process.exit(1); });
}
