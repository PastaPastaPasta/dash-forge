/**
 * Which ways in the sign-in sheet offers, in what order, and which one it recommends: one place
 * that decides, so the sheet only renders (docs/design/wallet-primary.md). On mainnet and testnet
 * the wallet leads unless the chain says App Connect v2 is not on offer; no Platform version
 * demotes it. On a devnet it is listed under "Other ways to sign in", saying why. On mainnet a
 * newcomer is sent to DashPay to create the identity (decision 3): a "Get DashPay" link under the
 * wallet tile, which shows the install step before any code. Every way in that types a recovery
 * phrase (import, create here) sits under Advanced there.
 */

import type { Network } from '@/lib/constants'

export type SignInMethodId = 'resume-create' | 'wallet' | 'get-dashpay' | 'create' | 'passkey' | 'import' | 'dg' | 'raw-key'

/**
 * Where a method sits: shown (`primary`; where the wallet leads, the wallet, the passkey, and the
 * Get DashPay link on mainnet or creating an identity on testnet),
 * inside the one collapsed "Other ways to sign in" (`more`), or under its Advanced (`advanced`).
 */
export type SignInGroup = 'primary' | 'more' | 'advanced'

export interface SignInMethod {
  readonly id: SignInMethodId
  readonly group: SignInGroup
  /** The one method badged "Recommended", if any. */
  readonly recommended: boolean
}

export interface SignInContext {
  readonly network: Network
  /**
   * Whether App Connect v2 is on offer here: true or false once the chain says, null before it
   * answers or when it could not be read (the flow then names what failed). The wallet tile shows
   * unless it is false.
   */
  readonly walletV2: boolean | null
  /** An identity creation started in this browser is unfinished. */
  readonly creating: boolean
}

/**
 * Whether the wallet tile leads, recommended, rather than sitting under Other ways, muted: on
 * mainnet and testnet, unless the chain says App Connect v2 is not on offer. Released wallets
 * carry no devnet's settings.
 */
export function walletLeads(ctx: Pick<SignInContext, 'network' | 'walletV2'>): boolean {
  return (ctx.network === 'mainnet' || ctx.network === 'testnet') && ctx.walletV2 !== false
}

/**
 * The sheet's methods, in order. Where the wallet leads on mainnet, it and the passkey are all that
 * shows; everything else waits under "Other ways to sign in". On testnet creating an identity shows
 * under the wallet too: only a testnet build of DashPay answers there, and the faucet makes
 * creating one here free. On a devnet creating an identity leads, as no released wallet can finish there.
 */
export function signInMethods(ctx: SignInContext): readonly SignInMethod[] {
  const leads = walletLeads(ctx)
  // On mainnet a newcomer gets DashPay and creates the identity there; only where the wallet can
  // then sign them in, so the newcomer's first step is never a dead end.
  const dashpayFirst = leads && ctx.network === 'mainnet'
  const m = (id: SignInMethodId, group: SignInGroup, recommended = false): SignInMethod => ({ id, group, recommended })
  const wallet = (group: SignInGroup): SignInMethod[] => (ctx.walletV2 !== false ? [m('wallet', group, leads && !ctx.creating)] : [])
  // Mainnet: typing a recovery phrase into a web page is a developer path, never a suggested one.
  const phrase: SignInGroup = ctx.network === 'mainnet' ? 'advanced' : 'more'
  const createBesideWallet = leads && ctx.network === 'testnet'
  return [
    ...(ctx.creating ? [m('resume-create', 'primary')] : []),
    ...(leads ? wallet('primary') : [m('create', 'primary', !ctx.creating)]),
    ...(dashpayFirst ? [m('get-dashpay', 'primary')] : []),
    ...(createBesideWallet ? [m('create', 'primary')] : []),
    m('passkey', 'primary'),
    m('import', phrase),
    m('dg', 'more'),
    ...(leads ? [] : wallet('more')),
    ...(leads && !createBesideWallet ? [m('create', phrase)] : []),
    m('raw-key', 'advanced'),
  ]
}
