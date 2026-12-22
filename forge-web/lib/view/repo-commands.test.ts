/**
 * The repository page's copy-paste commands carry the build's network (L-03, L-21): pasted on a
 * machine where nothing chose one, a bare `git clone dash://…` goes to testnet and fails E702.
 */

import { describe, expect, it } from 'vitest'

import { resolveNetworks } from '@/lib/constants'
import { DEPLOYMENTS } from '@/lib/deployments'
import { cloneByIdCommand, firstPushCommand, repoCommands, shellWord } from './repo-commands'

const OWNER = '8hJmcHWTsdvkHyCrk4UgjbyugDAmE7QfuCTQXpXAc7nB'

const network = (env: { network?: string; devnetName?: string }) => {
  const r = resolveNetworks(env, DEPLOYMENTS)
  return r.networks[r.active]
}

describe('repoCommands', () => {
  it('names the devnet in every command on a devnet build', () => {
    const cmd = repoCommands(OWNER, 'my-project', network({ network: 'devnet', devnetName: 'moutai' }))
    expect(cmd.remote).toBe(`dash://${OWNER}/my-project`)
    expect(cmd.gitClone).toBe(`git clone -c dash.network=devnet -c dash.devnetName=moutai dash://${OWNER}/my-project`)
    expect(cmd.dgClone).toBe(`dg repo clone ${OWNER}/my-project --network devnet --devnet-name moutai`)
    expect(cmd.authLogin).toBe('dg auth login --network devnet --devnet-name moutai')
    expect(cmd.authLoginWords).toBe('dg auth login --mnemonic --network devnet --devnet-name moutai')
    expect(cmd.authNew).toBe('dg auth new --network devnet --devnet-name moutai')
  })

  it('names testnet and mainnet by kind alone', () => {
    const t = repoCommands(OWNER, 'p', network({ network: 'testnet' }))
    expect(t.gitClone).toBe(`git clone -c dash.network=testnet dash://${OWNER}/p`)
    expect(repoCommands(OWNER, 'p', network({ network: 'mainnet' })).dgClone).toBe(`dg repo clone ${OWNER}/p --network mainnet`)
  })

  it('pushes by the new remote name only after binding it to the resolved repo ID', () => {
    const id = 'Hynz8VtPiEBXn7VcMLCLCPgNo4uVK2KKveGn5P4CvinW'
    const add = `git remote add forge dash://${id} && git`
    for (const name of ['mainnet', 'testnet']) {
      expect(firstPushCommand(id, 'trunk', network({ network: name }))).toBe(`${add} -c dash.network=${name} push forge HEAD:refs/heads/trunk`)
    }
    expect(firstPushCommand(id, 'fix/$branch', network({ network: 'devnet', devnetName: 'moutai' }))).toBe(
      `${add} -c dash.network=devnet -c dash.devnetName=moutai push forge 'HEAD:refs/heads/fix/$branch'`,
    )
  })

  it('addresses a repo by its id with the build’s network, for a repo whose owner and name are not shown', () => {
    const ID = 'Hynz8VtPiEBXn7VcMLCLCPgNo4uVK2KKveGn5P4CvinW'
    expect(cloneByIdCommand(ID, network({ network: 'devnet', devnetName: 'sakura' }))).toBe(`git clone -c dash.network=devnet -c dash.devnetName=sakura dash://${ID}`)
    expect(cloneByIdCommand(ID, network({ network: 'testnet' }))).toBe(`git clone -c dash.network=testnet dash://${ID}`)
    expect(cloneByIdCommand(ID, network({ network: 'mainnet' }))).toBe(`git clone -c dash.network=mainnet dash://${ID}`)
  })

  it('quotes a crafted owner or name, and leaves real ones bare', () => {
    const moutai = network({ network: 'devnet', devnetName: 'moutai' })
    const cmd = repoCommands('x;rm -rf ~', "it's", moutai)
    expect(cmd.dgClone).toBe(`dg repo clone 'x;rm -rf ~/it'\\''s' --network devnet --devnet-name moutai`)
    expect(shellWord('forge-v2-empty')).toBe('forge-v2-empty')
  })

  it('keeps the network out of the dash:// URL', () => {
    const cmd = repoCommands(OWNER, 'p', network({ network: 'devnet', devnetName: 'moutai' }))
    expect(cmd.remote).not.toMatch(/moutai|devnet/)
  })
})
