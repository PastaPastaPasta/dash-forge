import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { canonical, checkGroupContract } from './verify-group-contract.mjs';

const schemas = JSON.parse(readFileSync(new URL('../contracts/org/forge-org.json', import.meta.url), 'utf8')).documentSchemas;
const OWNER = 'Deployer';
const GROUP = 'Group';
const good = {
  record: { contractId: 'Org' },
  groupId: GROUP,
  pinnedOwner: OWNER,
  contract: { version: 1, owner: OWNER, documentSchemas: JSON.parse(canonical(schemas)) },
  group: { ownerId: OWNER, adminIds: [] },
  memberOf: [GROUP],
  committedSchemas: schemas,
};

test('a registration that matches the record and the committed JSON passes', () => {
  assert.deepEqual(checkGroupContract(good), []);
});

test('each mismatch is named', () => {
  const failing = (patch) => checkGroupContract({ ...good, ...patch });
  assert.match(failing({ contract: null })[0], /not found/);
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
