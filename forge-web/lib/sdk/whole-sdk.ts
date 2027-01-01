/**
 * The Platform SDK with all of its code in (`wasm-rest.ts`), for what reading a page does not do:
 * opening and making encrypted values, and building and signing what is sent. Without the wait, each part
 * that is not in yet holds the page while it downloads.
 */

import { loadRest } from './wasm-rest'

export async function wholeSdk(): Promise<typeof import('@dashevo/evo-sdk')> {
  const evo = await import('@dashevo/evo-sdk')
  await loadRest()
  return evo
}
