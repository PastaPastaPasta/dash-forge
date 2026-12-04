import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { canonical, checkGroupContract } from './verify-group-contract.mjs';

const committed = JSON.parse(readFileSync(new URL('../contracts/org/forge-org.json', import.meta.url), 'utf8'));
const schemas = committed.documentSchemas;
const OWNER = 'Deployer';
const GROUP = 'Group';
const good = {
  contractId: 'Org',
  record: { contractId: 'Org', ownerId: OWNER, contractGroupId: GROUP, status: 'registered' },
  groupId: GROUP,
  pinnedOwner: OWNER,
  // As the chain returns it: unset config options spelled out as null.
  contract: { version: 1, owner: OWNER, documentSchemas: JSON.parse(canonical(schemas)), config: { ...committed.config, requiresIdentityEncryptionBoundedKey: null }, tokens: {}, groups: {}, keywords: [], description: null },
  group: { ownerId: OWNER, adminIds: [] },
  memberOf: [GROUP],
  committed,
};

test('a registration that matches the record and the committed JSON passes', () => {
  assert.deepEqual(checkGroupContract(good), []);
});

test('each mismatch is named', () => {
  const failing = (patch) => checkGroupContract({ ...good, ...patch });
  assert.match(failing({ contract: null }).join(), /not found/);
  assert.match(failing({ record: { ...good.record, status: 'broadcasting' } }).join(), /status is broadcasting/);
  assert.match(failing({ record: { ...good.record, contractGroupId: 'Other' } }).join(), /group is Other/);
  assert.match(failing({ record: { ...good.record, ownerId: 'Other' } }).join(), /record's owner/);
  assert.match(failing({ record: undefined }).join(), /holds no id/);
  assert.deepEqual(failing({ record: null }), [], '--contract skips the record checks');
  assert.deepEqual(failing({ record: { ...good.record, status: undefined }, needsStatus: false }), [], 'forge-user records carry no status');
  assert.match(failing({ contract: { ...good.contract, config: { ...committed.config, canBeDeleted: true } } }).join(), /config differs/);
  assert.match(failing({ contract: { ...good.contract, tokens: { 0: {} } } }).join(), /has tokens/);
  assert.match(failing({ contract: { ...good.contract, keywords: ['x'] } }).join(), /has keywords/);
  assert.match(failing({ contract: { ...good.contract, description: 'd' } }).join(), /description/);
  assert.match(failing({ contract: { ...good.contract, owner: 'Other' } }).join(), /owner Other/);
  assert.match(failing({ contract: { ...good.contract, version: 2 } }).join(), /version 2/);
  assert.match(failing({ group: { ownerId: OWNER, adminIds: ['A'] } }).join(), /admins/);
  assert.match(failing({ group: { ownerId: OWNER } }).join(), /admins/);
  assert.match(failing({ group: null }).join(), /not found/);
  assert.match(failing({ memberOf: ['OtherGroup'] }).join(), /not a whole-contract member/);
  const changed = structuredClone(schemas);
  changed.org.properties.extra = { type: 'string', position: 99 };
  assert.match(failing({ contract: { ...good.contract, documentSchemas: changed } }).join(), /schemas differ/);
});
