'use client'

/**
 * Cross-component UI state (Zustand): the sign-in sheet and the top-up sheet. Kept small: data
 * lives in per-page hooks, this is only ephemeral chrome state.
 */

import { create } from 'zustand'
import type { TopUpReason } from '@/lib/view/write-errors'

/** Why the top-up sheet opened: which budget blocks, and by how much (credits). */
export type { TopUpReason }

/**
 * A sign-in sheet view to open on directly (`renew`: Settings → Renew key, the import form worded
 * as a renewal of the signed-in identity's key, QW3-031; `wallet-renew` renews it in the wallet
 * that granted it (App Connect); `wallet-replace` replaces a key from a wallet's older code
 * (unlimited, or covering part of Forge) with one wallet approval, the identity file beside it).
 */
export type LoginView = 'import' | 'renew' | 'wallet-renew' | 'wallet-replace' | 'create' | 'wallet' | 'unlock' | 'dg'

/**
 * What a signed-out click asked to do (L-62): the sheet says "Sign in to star this repo" and what
 * that costs, rather than a generic prompt. `credits`: the write's preview (an upper bound).
 */
export interface SignInIntent {
  /** Completes "Sign in to …": `star this repo`, `fork this repo`, `open an issue`. */
  readonly action: string
  readonly credits?: number
  /** One line on what the action is, shown before its cost. */
  readonly about?: string
  /**
   * The sheet opened to read a private repo (QW2-016): Import keeps the identity's encryption
   * key by default ("Read and write members-only and private content" ticked), so the member lands on readable content.
   */
  readonly privateRepo?: boolean
}

interface UiState {
  readonly codeSearch: 'header' | 'page' | null
  readonly loginOpen: boolean
  /** The view the sheet should open on, or null for its default (Unlock / the tiles). */
  readonly loginView: LoginView | null
  /** Why the sheet opened, when a write asked for it. */
  readonly loginIntent: SignInIntent | null
  openLogin: (view?: LoginView, intent?: SignInIntent) => void
  closeLogin: () => void
  /**
   * The sheet is replacing a key whose unlock is lost, from a tab that holds only its signing key:
   * a replacement that asks for that unlock locks the tab and goes on, as from a fresh visit.
   */
  readonly loginLockFirst: boolean
  lockBeforeReplace: () => void
  /**
   * "Sign in" was asked for while it was not yet known whether this browser's session resumes
   * (a tap before hydration, or on the session-check placeholder). AppHeader opens the sheet once
   * that settles, if nobody is signed in, and clears this.
   */
  readonly signInPending: boolean
  requestSignIn: () => void
  clearSignInRequest: () => void
  /** The page asks to sign in (or unlock) for something of its own: that is the one highlighted button. */
  readonly pageSignIn: boolean
  setPageSignIn: (on: boolean) => void
  readonly topUp: TopUpReason | null
  openTopUp: (reason?: TopUpReason) => void
  closeTopUp: () => void
}

/**
 * What to do with a pending "Sign in" request: wait while the session check runs, then open the
 * sheet only if nobody is signed in (a session that resumed needs none); either way it is done.
 */
export function signInRequestOutcome(i: { pending: boolean; settled: boolean; signedIn: boolean }): 'wait' | 'open' | 'drop' | 'none' {
  if (!i.pending) return 'none'
  if (!i.settled) return 'wait'
  return i.signedIn ? 'drop' : 'open'
}

export const useUiStore = create<UiState>((set) => ({
  codeSearch: null,
  loginOpen: false,
  loginView: null,
  loginIntent: null,
  openLogin: (view, intent) => set({ loginOpen: true, loginView: view ?? null, loginIntent: intent ?? null, loginLockFirst: false }),
  closeLogin: () => set({ loginOpen: false, loginView: null, loginIntent: null, loginLockFirst: false }),
  loginLockFirst: false,
  lockBeforeReplace: () => set({ loginLockFirst: true }),
  signInPending: false,
  requestSignIn: () => set({ signInPending: true }),
  clearSignInRequest: () => set({ signInPending: false }),
  pageSignIn: false,
  setPageSignIn: (on) => set({ pageSignIn: on }),
  topUp: null,
  openTopUp: (reason = { blocker: 'balance', proactive: true }) => set({ topUp: reason }),
  closeTopUp: () => set({ topUp: null }),
}))
