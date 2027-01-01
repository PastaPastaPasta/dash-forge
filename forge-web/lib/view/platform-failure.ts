/**
 * What a failed connect or read says, in plain words, naming the part that failed (QW-056,
 * QW-057). Every Platform answer is checked against quorum public keys from one HTTPS service
 * (`quorums.<net>.networks.dash.org`), so "Platform is down", "the key service is down", "the
 * key service lags a rotation" (#212) and "the answer failed its proof" are four different
 * states. The raw error stays behind Details in every one. Pure: callers pass the message.
 */

import { QUORUM_KEY_ENDPOINT, type Network } from '../constants'
import { isClientErrorDownload, isDownloadFailure, isProofFailure, isQuorumMiss, isQuorumServiceError } from '../sdk/unreachable'
import { urlHost } from './format'

const OFFLINE_BODY = 'This page will load as soon as your connection is back.'

export interface FailureCopy {
  readonly title: string
  readonly body: string
}

/** The quorum key service's host for `network`, for copy. */
function keyHost(network: Network): string {
  return urlHost(QUORUM_KEY_ENDPOINT[network]) || 'the quorum key service'
}

/**
 * The connect failed (the SDK status is `error`). `cached`: the page still shows what this tab
 * read and checked earlier. `offline`: the browser has no network, which explains any failure
 * and is the one thing to fix, so no part is blamed.
 */
export function connectFailureCopy(
  message: string,
  { network, cached, offline = false }: { network: Network; cached: boolean; offline?: boolean },
): FailureCopy {
  const keep = cached
    ? 'Showing what this tab already read and checked. It is not being re-checked until the connection comes back.'
    : 'Nothing can be read or checked until the connection comes back.'
  // Coming back online does not mend this one (`lib/sdk/wasm-rest.ts` `restLost`).
  if (isDownloadFailure(message) && /part way/.test(message)) {
    return { title: "The Platform verifier didn't download", body: 'Part of it was needed and did not arrive. Check your connection, then reload the page.' }
  }
  if (offline) return { title: "You're offline", body: cached ? keep : OFFLINE_BODY }
  // A 4xx for the hashed file: the site was updated since this page loaded.
  if (isDownloadFailure(message) && isClientErrorDownload(message)) {
    return { title: "The Platform verifier didn't download", body: 'This site was updated since the page loaded. Reload the page.' }
  }
  if (isDownloadFailure(message)) {
    return {
      title: "The Platform verifier didn't download",
      body: `Check your connection. ${keep}`,
    }
  }
  if (isQuorumServiceError(message)) {
    return {
      title: "Can't reach the quorum key service right now",
      body: `This app checks every Platform answer against quorum keys from ${keyHost(network)}, and that service isn't answering in time. Dash Platform itself may be up, but without the keys nothing it returns can be checked. ${keep}`,
    }
  }
  return { title: "Can't reach Dash Platform right now", body: keep }
}

/** A read that nothing answered ({@link isUnreachableError}), for the retrying state. */
export function unreachableReadCopy(message: string, { network, offline }: { network: Network; offline: boolean }): FailureCopy {
  if (offline) return { title: "You're offline", body: OFFLINE_BODY }
  if (isQuorumMiss(message)) {
    return {
      title: 'Waiting for new quorum keys',
      body: `Platform answered, but ${keyHost(network)} hasn't published the new quorum key that signed the proof yet, so the answer can't be checked. This page will try again by itself.`,
    }
  }
  return { title: "Couldn't reach Dash Platform", body: 'Nothing answered this read. It will try again by itself in a few seconds.' }
}

/** The copy for a read whose answer failed its proof check, or null for any other error. */
export function proofFailureCopy(error: unknown): FailureCopy | null {
  if (!isProofFailure(error)) return null
  return {
    title: "Verification failed: Platform's answer did not match its proof",
    body: 'A node returned data that its cryptographic proof does not back, so none of it is shown. A faulty or dishonest node can cause this. Try again; if it keeps failing, use the CLI against a node you run.',
  }
}
