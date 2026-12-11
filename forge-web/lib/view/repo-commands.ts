/**
 * The repository page's copy-paste commands. Each names this build's network, so it works
 * pasted verbatim where nothing else chose one (else git-remote-dash falls back to its
 * built-in default: mainnet, or testnet in v0.3.2; L-03). The network goes into git config (`git clone -c …` keeps it in the clone), never
 * into the `dash://` URL, which names only the repository.
 */

import { ACTIVE_NETWORK, type NetworkConfig } from '@/lib/constants'

/**
 * `s` as one shell word: as it is when it holds only characters no shell treats specially
 * (every real owner id, DPNS name, repo slug and network name), else single-quoted. The
 * values come from the URL, so a crafted one must not become a command in a copy-paste line.
 */
export function shellWord(s: string): string {
  return /^[A-Za-z0-9._/:=@+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}

/** The `git config` keys and values that select `config`'s network for git-remote-dash. */
function gitNetworkConfig(config: NetworkConfig): [string, string][] {
  return config.devnetName !== null
    ? [
        ['dash.network', 'devnet'],
        ['dash.devnetName', config.devnetName],
      ]
    : [['dash.network', config.network]]
}

export function gitNetworkArgs(config: NetworkConfig = ACTIVE_NETWORK): string {
  return gitNetworkConfig(config).map(([key, value]) => `-c ${shellWord(`${key}=${value}`)}`).join(' ')
}

/** The `dg` flags that select `config`'s network. */
export function dgNetworkFlags(config: NetworkConfig = ACTIVE_NETWORK): string {
  return config.devnetName !== null ? `--network devnet --devnet-name ${config.devnetName}` : `--network ${config.network}`
}

/**
 * The clone line for a repository addressed by its document id (`dash://<repo id>`), with this
 * build's network in the clone's config like {@link repoCommands}'s: used where no owner or name
 * is shown (a repo this site does not show).
 */
export function cloneByIdCommand(repoId: string, config: NetworkConfig = ACTIVE_NETWORK): string {
  return `git clone ${gitNetworkArgs(config)} ${shellWord(`dash://${repoId}`)}`
}

/** Installs the latest release's `dg` and `git-remote-dash` on Linux and macOS (`install.sh`, checksum-verified). */
export const INSTALL_COMMAND = 'curl -fsSL https://raw.githubusercontent.com/PastaPastaPasta/dash-forge/master/install.sh | sh'

export interface RepoCommands {
  /** `dash://owner/name`: the remote URL. */
  readonly remote: string
  /** `git clone -c dash.network=… dash://owner/name`: the network is kept in the clone's config. */
  readonly gitClone: string
  /** `dg repo clone owner/name --network …`: clones, and records the network in the clone. */
  readonly dgClone: string
  /** `git remote add origin dash://…`, for an existing repository. */
  readonly remoteAdd: string
  /** `git config dash.network … && …`: this repository's network, before its first push. */
  readonly setNetwork: string
  /** `dg auth login --network …`: signs `dg` in on this network with a DashPay wallet (a QR code). */
  readonly authLogin: string
  /** `dg auth login --mnemonic --network …`: the same with the 12 words instead of a wallet. */
  readonly authLoginWords: string
  /** `dg auth new --network …`: makes an identity on this network. */
  readonly authNew: string
}

/** The commands for `owner/name` on `config`'s network. */
export function repoCommands(owner: string, name: string, config: NetworkConfig = ACTIVE_NETWORK): RepoCommands {
  const remote = `dash://${owner}/${name}`
  const pairs = gitNetworkConfig(config)
  const quoted = shellWord(remote)
  return {
    remote,
    gitClone: `git clone ${gitNetworkArgs(config)} ${quoted}`,
    dgClone: `dg repo clone ${shellWord(`${owner}/${name}`)} ${dgNetworkFlags(config)}`,
    remoteAdd: `git remote add origin ${quoted}`,
    setNetwork: pairs.map(([k, v]) => `git config ${k} ${shellWord(v)}`).join(' && '),
    authLogin: `dg auth login ${dgNetworkFlags(config)}`,
    authLoginWords: `dg auth login --mnemonic ${dgNetworkFlags(config)}`,
    authNew: `dg auth new ${dgNetworkFlags(config)}`,
  }
}

/** The copy-to-shell checkout line, from the resolved repo (never the URL's own text). */
export function checkoutCommand(repo: { readonly ownerId: string; readonly name: string }, number: number): string {
  return `dg pr checkout ${shellWord(`${repo.ownerId}/${repo.name}`)} ${number} ${dgNetworkFlags()}`
}

export function prMergeCommand(repo: { readonly ownerId: string; readonly name: string }, number: number, record?: { oid: string; bypass: boolean }): string {
  const flags = record ? ` --event-only --merge-oid ${shellWord(record.oid)}${record.bypass ? ' --override-policy' : ''}` : ''
  return `dg pr merge ${shellWord(`${repo.ownerId}/${repo.name}`)} ${number}${flags} ${dgNetworkFlags()}`
}
