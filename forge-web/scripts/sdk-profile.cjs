/**
 * The recorded profile of the Platform SDK (scripts/sdk-profile.json, written by sdk-profile.mjs): which
 * functions the page waits for. Read by next.config.js, which tells the app how many files the SDK is
 * in, and by scripts/split-wasm.mjs, which writes them.
 */

const { createHash } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')

const { parse, splitModule, walk } = require('./wasm-split.cjs')

/** The largest function kept for being called by one the profile recorded. */
const NEIGHBOUR_BYTES = 2048

const PROFILE_FILE = join(__dirname, 'sdk-profile.json')

/** Throws when `profile` was recorded for another wasm than `wasm`. */
function checkProfile(profile, wasm) {
  if (createHash('sha256').update(wasm).digest('hex') !== profile.sha256) {
    throw new Error(
      `scripts/sdk-profile.json was recorded for @dashevo/wasm-sdk ${profile.version}, not the installed one: ` +
        'record it again (scripts/sdk-profile.mjs, docs/BUILDING.md)',
    )
  }
}

/** The function indexes `profile` recorded. */
function readProfile(profile, wasm) {
  checkProfile(profile, wasm)
  const bits = Buffer.from(profile.functions, 'base64')
  const { imported, bodies } = parse(wasm)
  const kept = new Set()
  for (let i = 0; i < bodies.length; i++) if (bits[i >> 3] & (1 << (i & 7))) kept.add(imported + i)
  return kept
}

/** The name of this split: of its profile and of the code that makes it, so its files are never mixed with another's. */
function splitId(profile) {
  const hash = createHash('sha256').update(profile.sha256).update(profile.functions)
  for (const file of ['wasm-split.cjs', 'sdk-profile.cjs']) hash.update(readFileSync(join(__dirname, file)))
  return hash.digest('hex').slice(0, 16)
}

/**
 * `kept` and the small functions they call: what a recorded function does with other data than the
 * recorded pages had (a longer list, an absent value). They add about 2% to the download.
 */
function withNeighbours(kept, wasm) {
  const { imported, bodies } = parse(wasm)
  const all = new Set(kept)
  for (const index of kept) {
    walk(bodies[index - imported], (target) => {
      if (target >= imported && bodies[target - imported].length <= NEIGHBOUR_BYTES) all.add(target)
    })
  }
  return all
}

const splitSdk = (wasm, profile) => splitModule(wasm, withNeighbours(readProfile(profile, wasm), wasm), splitId(profile))

/** What a build needs to know of the split of the wasm at `file` before it is made. */
function readSplit(file) {
  const profile = JSON.parse(readFileSync(PROFILE_FILE, 'utf8'))
  checkProfile(profile, readFileSync(file))
  return { id: splitId(profile), firstBytes: profile.firstBytes, files: 1 + profile.restFiles }
}

module.exports = { PROFILE_FILE, readProfile, readSplit, splitId, splitSdk }
