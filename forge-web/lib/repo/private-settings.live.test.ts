/**
 * A private repo's settings, live, between the web and `dg` (#532): each writes a sealed config
 * the other reads. SKIPPED by default (real spend: a private repo, two key epochs and four
 * configs, about 0.01 DASH):
 *
 *   FORGE_LIVE=1 NEXT_PUBLIC_NETWORK=testnet FORGE_SETTINGS_OWNER=<identity.json> DG_BIN=<path to dg> \
 *     pnpm exec vitest run lib/repo/private-settings.live.test.ts
 *
 *   1. dg creates a private repo (epoch 0, its anchor written by Rust);
 *   2. the web protects `main` (a sealed config, epoch 0); `dg repo protect list` shows it;
 *   3. dg rotates to epoch 1; the web makes `trunk` the default branch and archives the repo (a
 *      sealed config repeating epoch 1's chain link); `dg repo view` shows both;
 *   4. dg protects `refs/tags/**`; a fresh web session reads it beside `main`, under `trunk`;
 *   5. `dg repo keys status` reports no alerts: the web's configs broke nothing in the key chain.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { parseIdentityFileText } from '../auth'
import { encryptionOps } from '../auth/encryption-key'
import { holdForSession, storeEncryptionKey } from '../auth/vault'
import { DEFAULT_NETWORK, NETWORKS } from '../constants'
import { resetMemoryStores } from '../idb'
import { hexToBytes } from '../private'
import { evoSdkService, type WriteAuth } from '../sdk'
import { loadRepoHome } from '../view'
import { DOC } from './contract'
import { loadPrivateSessionUncached, sessionUnwrapper } from './private-session'
import { updateConfig } from './settings'
import { contractOf } from './source'

const network = DEFAULT_NETWORK
const OWNER_FILE = process.env['FORGE_SETTINGS_OWNER'] ?? ''
const DG = process.env['DG_BIN'] ?? ''
const LIVE = process.env['FORGE_LIVE'] === '1' && network !== 'mainnet' && OWNER_FILE !== '' && existsSync(OWNER_FILE) && DG !== '' && existsSync(DG)

const say = (line: string): void => void process.stdout.write(`${line}\n`)
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function dg(...args: string[]): string {
  const out = execFileSync(DG, [...args, '--network', network], { env: { ...process.env, DASH_FORGE_KEY: OWNER_FILE }, input: '', encoding: 'utf8', timeout: 600_000 })
  say(`$ dg ${args.join(' ')}\n${out.trim()}`)
  return out
}

async function eventually<T>(read: () => Promise<T>, done: (v: T) => boolean, tries = 20): Promise<T> {
  let v = await read()
  for (let i = 0; i < tries && !done(v); i++) {
    await sleep(3000)
    v = await read()
  }
  return v
}

describe.skipIf(!LIVE)('live private-repo settings, web <-> dg', () => {
  it(
    'each client reads the sealed configs the other writes, across a key rotation',
    async () => {
      resetMemoryStores()
      const file = parseIdentityFileText(readFileSync(OWNER_FILE, 'utf8'))
      const raw = JSON.parse(readFileSync(OWNER_FILE, 'utf8')) as { identityKeys: { id: number; purpose: string; privateKeyHex: string }[] }
      const auth: WriteAuth = { identityId: file.identityId, network, getSigningKeyWif: () => file.signingKeyWif }
      const forge = NETWORKS[network].v2
      if (forge === null) throw new Error(`no forge-v2 set on ${network}`)
      await evoSdkService.initialize({ network, contractIds: [], timeoutMs: 30000 })
      const sdk = evoSdkService.getSdk()
      const enc = raw.identityKeys.find((k) => k.purpose === 'ENCRYPTION')
      if (enc === undefined) throw new Error('the owner has no ENCRYPTION key')
      holdForSession(network, { identityId: file.identityId, keyId: -1, wif: file.signingKeyWif })
      await storeEncryptionKey(network, file.identityId, enc.id, hexToBytes(enc.privateKeyHex))
      const ops = await encryptionOps(sdk, network, file.identityId, contractOf(forge, DOC.repoKey))
      if (ops === null) throw new Error('no encryption ops')

      const name = `settings-live-${Date.now().toString(36)}`
      const label = `${file.identityId}/${name}`
      dg('repo', 'create', name, '--private', '--storage', 'platform', '--no-protect', '--yes')
      const home = await eventually(() => loadRepoHome(sdk, { network, owner: file.identityId, name }), (h) => h !== null)
      if (home === null) throw new Error(`${name} did not resolve`)
      const repo = home.repo
      expect(repo.visibility).toBe('private')
      const session = async () => {
        const s = await loadPrivateSessionUncached(sdk, repo, network, file.identityId, sessionUnwrapper(ops))
        s.close()
        return s
      }

      // 2. the web protects main under epoch 0
      const s0 = await eventually(session, (s) => s.config !== null)
      expect(s0.resolution.writeEpoch).toBe(0)
      expect(s0.config?.protectedPatterns).toEqual([])
      expect(await updateConfig(sdk, auth, repo, s0.config, { addPatterns: ['refs/heads/main'] }, `live-protect-${name}`)).not.toBeNull()
      const protectedList = await eventually(async () => dg('repo', 'protect', 'list', label), (o) => o.includes('refs/heads/main'))
      expect(protectedList.trim().split('\n')).toEqual(['refs/heads/main'])

      // 3. dg rotates; the web writes under epoch 1
      dg('repo', 'keys', 'rotate', label, '--yes')
      const s1 = await eventually(session, (s) => s.resolution.writeEpoch === 1)
      expect(s1.resolution.writeEpoch).toBe(1)
      expect(await updateConfig(sdk, auth, repo, s1.config, { defaultBranch: 'trunk' }, `live-branch-${name}`)).not.toBeNull()
      const s1b = await eventually(session, (s) => s.config?.defaultBranch === 'trunk')
      expect(await updateConfig(sdk, auth, repo, s1b.config, { archived: true }, `live-archive-${name}`)).not.toBeNull()
      const view = await eventually(async () => JSON.parse(dg('repo', 'view', label, '--json')) as Record<string, unknown>, (v) => JSON.stringify(v).includes('trunk') && JSON.stringify(v).includes('"archived":true'))
      expect(JSON.stringify(view)).toContain('trunk')
      expect(JSON.stringify(view)).toContain('"archived":true')

      // 4. dg adds a pattern; the web reads both under trunk
      expect(dg('repo', 'protect', 'add', label, 'refs/tags/**', '--yes')).not.toContain('nothing to change')
      const s2 = await eventually(session, (s) => (s.config?.protectedPatterns ?? []).includes('refs/tags/**'))
      expect(s2.config).toMatchObject({ defaultBranch: 'trunk', archived: true })
      expect([...(s2.config?.protectedPatterns ?? [])].sort()).toEqual(['refs/heads/main', 'refs/tags/**'])
      expect(s2.resolution.alerts).toEqual([])

      // 5. the key chain is intact for dg
      const status = dg('repo', 'keys', 'status', label)
      expect(status.toLowerCase()).not.toContain('alert')
      say(`PASS ${label}`)
    },
    30 * 60_000,
  )
})
