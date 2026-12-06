import { base58Encode } from '../auth/base58'
import { ROLE_LABEL, writerRoleOf } from '../rules/roles'
import type { DecodedTransition } from './transition'
import { isAllowed } from './transition'
import { sameValue } from './util'

export interface DescribeNames {
  readonly org: string
  readonly orgId: string
  readonly person: (identityId: string) => string
  readonly repo: (repoId: string) => string | null
  readonly stored?: Record<string, unknown> | null
  /**
   * Describe the write from its own values, with no diff against today's documents: for a
   * request no longer open, or a part already on Platform. `stored` is then what a delete
   * removed, as read before it landed, or null when this tab never saw it.
   */
  readonly written?: boolean
}

const idOf = (v: unknown): string => (v instanceof Uint8Array && v.length === 32 ? base58Encode(v) : typeof v === 'string' ? v : '')
const text = (v: unknown): string => (typeof v === 'string' ? v : '')
const quote = (s: string, max = 80): string => `“${s.length > max ? `${s.slice(0, max - 1)}…` : s}”`

const FIELD_LABELS: Readonly<Record<string, string>> = {
  avatarConfig: 'avatar',
  description: 'description',
  displayName: 'display name',
  topics: 'topics',
  language: 'language',
  renamedTo: 'new location',
  defaultBranch: 'default branch',
}

const plain = (v: unknown): unknown =>
  v instanceof Uint8Array ? (v.length === 32 ? base58Encode(v) : Array.from(v)) : typeof v === 'bigint' || typeof v === 'number' ? String(v) : Array.isArray(v) ? v.map(plain) : v

/** What a replace changes against the stored document: every field, so nothing is left unsaid. */
function changes(next: Record<string, unknown>, stored: Record<string, unknown> | null | undefined, repo: (id: string) => string | null): string {
  if (!stored) return `its current version could not be read; it would ${changes(next, {}, repo)}`
  const keys = [...new Set([...Object.keys(next), ...Object.keys(stored)])].filter((k) => !k.startsWith('$') && !sameValue(next[k], stored[k]))
  if (keys.length === 0) return 'no change'
  return keys
    .map((k) => {
      const label = FIELD_LABELS[k] ?? k
      const v = next[k]
      if (v === undefined) return `remove the ${label}`
      if (Array.isArray(v)) return `set the ${label} to ${v.map((x) => String(plain(x))).join(', ') || 'none'}`
      const shown = plain(v)
      if (k === 'renamedTo' && typeof shown === 'string') return `set the ${label} to ${repo(shown) ?? shown}`
      return `set the ${label} to ${quote(String(shown))}`
    })
    .join(', ')
}

const escapeUri = (s: string): string =>
  Array.from(s, (c) => {
    const n = c.codePointAt(0) ?? 0
    if (n < 0x20 || (n >= 0x7f && n <= 0x9f)) return ' '
    if (c === '\\') return '\\\\'
    return n < 0x7f ? c : `\\u{${n.toString(16)}}`
  }).join('')

/**
 * A proposer's address as one quoted token: control characters become spaces, `\` is escaped and
 * anything else outside printable ASCII (bidi overrides, look-alike letters, quote marks) shows as
 * `\u{..}`. A long address keeps its scheme and host whole and loses the middle of its path.
 */
export function quoteUri(uri: string, max = 80): string {
  const chars = Array.from(uri)
  if (chars.length <= max) return `“${escapeUri(uri)}”`
  const host = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(uri)
  if (host === null) return `“${escapeUri(uri)}”`
  const head = Array.from(host[0]).length
  const keep = Math.max(max - head - 1, 16)
  if (chars.length - head <= keep) return `“${escapeUri(uri)}”`
  const front = head + Math.ceil(keep / 2)
  const back = chars.length - Math.floor(keep / 2)
  return `“${escapeUri(chars.slice(0, front).join(''))}…${escapeUri(chars.slice(back).join(''))}”`
}

/** `; files read from …` when a first config advertises where its files are read (`backend.uris`). */
function readFrom(backend: unknown): string {
  const uris = backend !== null && typeof backend === 'object' ? (backend as Record<string, unknown>)['uris'] : undefined
  const shown = Array.isArray(uris) ? uris.map(text).filter((u) => u !== '') : []
  return shown.length > 0 ? `; files read from ${shown.map((u) => quoteUri(u)).join(', ')}` : ''
}

const LIST_SHOWN = 4

const one = (v: unknown): string => {
  const p = plain(v)
  return p !== null && typeof p === 'object' ? '(a nested value)' : quote(String(p))
}

const shown = (v: unknown): string => {
  if (!Array.isArray(v)) return one(v)
  if (v.length === 0) return 'none'
  const items = v.slice(0, LIST_SHOWN).map(one).join(', ')
  return v.length > LIST_SHOWN ? `${items} and ${v.length - LIST_SHOWN} more` : items
}

/** The values a create or replace writes, every field named. */
function written(data: Record<string, unknown>, repo: (id: string) => string | null): string {
  const keys = Object.keys(data)
    .filter((k) => !k.startsWith('$') && data[k] !== undefined)
    .sort()
  if (keys.length === 0) return 'no fields'
  return keys
    .map((k) => {
      const renamed = k === 'renamedTo' ? plain(data[k]) : null
      return `${FIELD_LABELS[k] ?? k} ${typeof renamed === 'string' ? (repo(renamed) ?? quote(renamed)) : shown(data[k])}`
    })
    .join(', ')
}

const short = (id: string): string => (id.length > 13 ? `${id.slice(0, 6)}…${id.slice(-6)}` : id)

/** A delete whose removed document this tab never read: named by its id. */
const GONE: Readonly<Record<string, string>> = {
  maintainer: 'Remove Maintain access',
  writer: 'Remove repository access',
  topic: 'Remove a topic',
  runner: 'Remove a CI runner',
}

export function describeTransition(d: DecodedTransition, names: DescribeNames): string {
  if (!isAllowed(d.documentType, d.action)) return `Unrecognised action (${d.action || 'unknown'} ${d.documentType || 'document'}): Forge will not sign it`
  if (names.written && d.action === 'delete' && !names.stored && GONE[d.documentType]) return `${GONE[d.documentType]} (no longer on Platform, id ${short(d.documentId)})`
  if (names.written && d.documentType === 'profile' && (d.action === 'create' || d.action === 'replace')) return `${d.action === 'create' ? 'Create' : 'Set'} the organization's profile: ${written(d.data, names.repo)}`
  const source = d.action === 'delete' ? (names.stored ?? {}) : d.data
  const repoId = idOf(source['repoId'])
  const repoName = repoId ? (names.repo(repoId) ?? 'a repository') : 'a repository'
  const member = idOf(source['memberId'])
  const who = member === names.orgId ? 'the organization' : member ? names.person(member) : 'someone'
  switch (`${d.documentType}:${d.action}`) {
    case 'repo:create':
      return `Create the repository ${names.org}/${text(d.data['name'])}`
    case 'repo:replace': {
      const name = text(d.data['name']) || text(names.stored?.['name'])
      if (names.written) return `Set the listing of ${names.org}/${name}: ${written(d.data, names.repo)}`
      return `Edit the listing of ${names.org}/${name}: ${changes(d.data, names.stored, names.repo)}`
    }
    case 'maintainer:create':
      return member === names.orgId ? `Make the organization the maintainer of ${repoName}` : `Give ${who} Maintain access to ${repoName}`
    case 'writer:create': {
      const role = writerRoleOf(d.data['role']) ?? 'writer'
      return `Give ${who} ${ROLE_LABEL[role]} access to ${repoName}`
    }
    case 'maintainer:delete':
      return `Remove ${who}'s Maintain access to ${repoName}`
    case 'writer:delete': {
      const role = writerRoleOf(source['role']) ?? 'writer'
      return `Remove ${who}'s ${ROLE_LABEL[role]} access to ${repoName}`
    }
    case 'config:create': {
      const branch = text(d.data['defaultBranch']) || 'main'
      const protectedPatterns = Array.isArray(d.data['protectedPatterns']) && d.data['protectedPatterns'].length > 0
      return `Set up ${repoName} with default branch ${branch}${protectedPatterns ? ', protected' : ''}${readFrom(d.data['backend'])}`
    }
    case 'profile:create':
      return `Create the organization's profile: ${changes(d.data, {}, names.repo)}`
    case 'profile:replace': {
      return `Update the organization's profile: ${changes(d.data, names.stored, names.repo)}`
    }
    case 'topic:create':
      return `Add the topic ${quote(text(d.data['name']))} to ${repoName}`
    case 'topic:delete':
      return `Remove the topic ${quote(text(source['name']))} from ${repoName}`
    case 'runner:create':
      return `Let ${who} report CI checks on ${repoName}`
    case 'org:create':
    case 'org:replace': {
      const size = d.data['members'] instanceof Uint8Array ? d.data['members'].length / 32 : 0
      return `Publish the organization's roster: ${String(d.data['threshold'] ?? '?')} of ${size} members must sign`
    }
    case 'runner:delete':
      return `Stop ${who} reporting CI checks on ${repoName}`
    default:
      return `Unrecognised action (${d.action} ${d.documentType}): Forge will not sign it`
  }
}
