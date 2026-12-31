#!/usr/bin/env python3
"""The JSON Schemas of `dg … --json`, written to docs/schemas/dg/ with an index (README.md and
index.json). One schema per command; the shapes they share are in dg/common.schema.json.

  python3 docs/schemas/generate.py           write the files
  python3 docs/schemas/generate.py --check   write nothing; exit 1 when a committed file differs

The specs below are the source: edit them with the command's output, then regenerate. dg's unit
test `json_schemas` checks that every dg command is in the index, that every schema compiles, and
that the output of dg's own JSON builders validates against them.

Every schema follows the same rules (docs/VERSIONING.md):
- the output is an object carrying `"schemaVersion": 1`;
- `required` lists the fields every success of that command has; others appear in some outcomes;
- `additionalProperties` is true: a new field is not a breaking change;
- a field typed `{}` is passed through as Platform or a sub-tool returns it.
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'dg')
# Raw URLs, so a validator can fetch common.schema.json when it resolves a `$ref`.
BASE = 'https://raw.githubusercontent.com/PastaPastaPasta/dash-forge/master/docs/schemas/dg/'
VERSION = 1

# ---------------------------------------------------------------------------------------------
# Type helpers
# ---------------------------------------------------------------------------------------------

S = {'type': 'string'}
I = {'type': 'integer'}
F = {'type': 'number'}
B = {'type': 'boolean'}
ANY = {}
OBJ = {'type': 'object'}


def nl(t):
    """`t` or null."""
    if set(t) == {'type'} and isinstance(t['type'], str):
        return {'type': [t['type'], 'null']}
    return {'anyOf': [t, {'type': 'null'}]}


def A(items=None):
    return {'type': 'array', 'items': items} if items is not None else {'type': 'array'}


def O(props, req=()):
    o = {'type': 'object', 'properties': props}
    if req:
        o['required'] = list(req)
    return o


def E(*values):
    return {'type': 'string', 'enum': list(values)}


def R(name):
    return {'$ref': f'common.schema.json#/$defs/{name}'}


def D(desc, t):
    return {**t, 'description': desc}


SA = A(S)
COST = R('cost')
NCOST = nl(R('cost'))
STEPS = R('steps')
AUD = R('audience')
MADE_PUBLIC = nl(O({'by': S, 'state': E('public', 'editedAfter'), 'publishedRevision': I}, ['by', 'state']))
LETTER = R('letter')
WHILE_PRIVATE = D('Whether this was written while the repository was private, before its owner made it public. '
                  'Its `audience` stays `members`; `readableByEveryone` says whether it is public in effect. '
                  'In a pull request\'s `reviews` and `comments`, each item carries the same two fields.', B)
READABLE_BY_EVERYONE = D('Whether everyone can read something written while the repository was private, because its '
                         'owner made the earlier conversations public (Everything), not only its members (Code only).', B)
OID = R('oid')

# ---------------------------------------------------------------------------------------------
# Shared shapes
# ---------------------------------------------------------------------------------------------

COMMON = {
    'cost': D('Credits spent (or quoted) and the same in DASH; `usd` only when a price was read.',
              O({'credits': I, 'dash': F, 'usd': nl(F), 'usdPrice': nl(F),
                 'fiat': D('Current selected-currency equivalent; absent without a usable rate.',
                           O({'currency': S, 'amount': F, 'rate': F, 'source': E('ctx', 'coingecko', 'DASH_USD'),
                              'fetchedAt': I}, ['currency', 'amount', 'rate', 'source', 'fetchedAt']))},
                ['credits', 'dash'])),
    'steps': D('What a multi-step write did, in order.',
               A(O({'step': S, 'ok': B, 'detail': S}, ['step', 'ok']))),
    'createSteps': D('Each document a repository create needed, and whether this run wrote it, finished an '
                     'interrupted run\'s write, or found it there already.',
                     {'type': 'object', 'additionalProperties': E('created', 'resumed', 'existed')}),
    'issueQuery': D('A parsed issue search: the filters it applied (the web\'s issue list query).', O({
        'state': E('open', 'closed', 'all'), 'labels': SA, 'author': nl(S), 'assignee': nl(S), 'mentions': B,
        'sort': S, 'q': S, 'page': I, 'notLabels': SA, 'noLabel': B, 'milestone': nl(S), 'noMilestone': B,
        'authorLogin': nl(S), 'scope': E('any', 'title', 'body'), 'comments': nl(S), 'reason': nl(S),
    }, ['state', 'labels', 'sort', 'q'])),
    'pullQuery': D('A parsed pull request search: the filters it applied.', O({
        'state': S, 'labels': SA, 'author': nl(S), 'assignee': nl(S), 'sort': S, 'q': S, 'page': I,
        'notLabels': SA, 'noLabel': B, 'milestone': nl(S), 'noMilestone': B, 'authorLogin': nl(S),
        'scope': E('any', 'title', 'body'), 'comments': nl(S), 'reason': nl(S), 'draft': nl(B),
        'reviewRequested': nl(S),
    }, ['state', 'labels', 'sort', 'q'])),
    'audience': D('Who can read a document: everyone, the repository\'s members, or the people listed.',
                  E('public', 'members', 'specificPeople')),
    'letter': D('Who a message to specific people went to: `to` in slot order (the writer first), the role group it '
                'named when sent (`maintainers`, or `writers` for writers and maintainers), and, when just posted, '
                'who was left out for having no encryption key. Null for anything else.',
                nl(O({'to': SA, 'group': nl(E('maintainers', 'writers')), 'skipped': SA}, ['to', 'group']))),
    'oid': D('A git object id, lowercase hex.', {'type': 'string', 'pattern': '^[0-9a-f]{40}([0-9a-f]{24})?$'}),
    'hiddenBy': D('A maintainer\'s hide of the whole thread, or null. `via` `ban`: its author is banned from the '
                  'repository (`eventId` is then the ban\'s id, `banReason` its reason).',
                  nl(O({'by': S, 'reason': nl(S), 'at': I, 'eventId': S, 'via': E('item', 'review', 'ban'),
                        'banReason': nl(S)}))),
    'issueRow': O({
        'number': I, 'title': nl(S), 'author': S, 'open': B, 'state': E('open', 'closed'),
        'labels': SA, 'assignees': SA, 'pinned': B, 'audience': AUD, 'readable': B,
        'why': S, 'hiddenBy': R('hiddenBy'),
    }, ['number', 'author', 'open', 'state', 'labels', 'assignees', 'readable']),
    'pullRow': O({
        'number': I, 'title': nl(S), 'author': S, 'state': E('open', 'closed', 'merged'),
        'baseRef': S, 'baseRefName': S, 'headOid': S, 'draft': B, 'labels': SA, 'assignees': SA,
        'audience': AUD, 'readable': B, 'why': S, 'hiddenBy': R('hiddenBy'),
    }, ['number', 'author', 'state']),
    'error': D('The error block every failing command prints (docs/errors.md).',
               O({'code': S, 'message': S, 'cause': nl(S), 'fix': A(S), 'note': nl(S), 'docs': nl(S), 'exitCode': I},
                 ['code', 'message'])),
    'rotation': D('A key rotation of a private or members-only repository.', OBJ),
    'policy': D('A branch policy, as `dg repo policy show` prints it.',
                nl(O({'requiredApprovals': I, 'maintainersOnly': B, 'requireChecks': B, 'mergeMethods': SA,
                      'requiredChecks': SA, 'requiredCheckSources': SA, 'requireCodeOwners': B},
                     ['requiredApprovals', 'maintainersOnly', 'requireChecks', 'mergeMethods']))),
}

# ---------------------------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------------------------

COMMANDS = {}
NO_JSON = {}


def cmd(name, desc, props, req=(), one_of=()):
    """`name`: the command words (`issue view`). `req`: fields every success has. `one_of`: when a
    command prints one of several shapes, each as (the fields it narrows, the fields it requires);
    exactly one must match."""
    COMMANDS[name] = (desc, props, list(req), [O(p, r) for p, r in one_of])


def none(name, why):
    NO_JSON[name] = why


def write_result(extra, req=('status',)):
    return {'status': S, 'cost': COST, **extra}, req


# An owner action on an organization's repository made a request instead of writing (`dg repo create
# --owner`, `dg collab add|remove` and `dg ci runner add|revoke` on an organization's repository,
# `dg profile set --owner`, `dg org publish`; docs/design/organizations.md).
ORG_REQUESTED = {
    'org': S, 'orgId': S,
    'requestId': D('The request the members sign with `dg org sign <requestId>`.', S),
    'title': S, 'collected': I, 'threshold': I, 'signCommand': S,
    'signUrl': D('The request on the organization\'s page in the web app, for co-signers who sign in a browser; absent on a devnet.', S),
    'maintainer': D('A 1-of-1 organization\'s new repository: its creator was given Maintain access too (`status` `done`).', B),
}

# -- auth -------------------------------------------------------------------------------------
# The Forge contract group's members this dg does not know, and the ones it could not check.
GROUP = {'unknownGroupMembers': SA, 'uncheckedGroupMembers': SA}
cmd('auth new', 'A new identity and the key stored for this computer.', {
    'status': E('created'), 'identityId': S, 'network': S, 'keyId': I, 'budgetCredits': nl(I), 'expiresAt': nl(I),
    'storage': S, 'storedAt': S, 'encryptionKeyIds': A(I), 'assetLockTxid': S, 'proof': E('instant', 'chain'),
    'balanceCredits': I, 'balanceDash': F, 'name': nl(S), 'backupFile': nl(S), **GROUP,
}, ['status', 'identityId', 'network'])
cmd('auth login', 'Signed in: the identity and the key stored for it.', {
    'status': E('logged_in'), 'identityId': S, 'network': S, 'keyId': nl(I), 'fullKey': B, 'encryptionKeyIds': A(I),
    'budgetCredits': nl(I), 'expiresAt': nl(I), 'storage': S, 'storedAt': S, 'source': S,
    'balanceCredits': nl(I), 'balanceDash': nl(F), 'cost': NCOST, **GROUP,
    'keyOrigin': D('Where the key came from: `wallet` (a DashPay wallet granted it), `phrase` (registered with the '
                   'recovery phrase) or `file` (an identity file).', E('wallet', 'phrase', 'file')),
    'names': SA, 'budgetRemainingCredits': I,
    'proposedBudgetCredits': D('With `--wallet`: the budget dg proposed (the wallet may grant another).', I),
    'renew': D('With `--wallet`: the command that renews the key.', S),
    'previousKeyLeftLive': D('With `--wallet`: the limited key this computer held before, which stays live on '
                             'Platform, and how to disable it; else null.', nl(S)),
    'previousKeyKeptAt': D('Where the keys this sign-in replaced were kept, as key sources `--identity` '
                           'takes: a `.bak-<UTC time>` copy of the key file, or a `keychain:` entry of that '
                           'name. Empty when nothing was replaced.', SA),
    'masterKeyKeptAt': D('With `--wallet`: the key source that still holds this identity\'s master key, which '
                         'the wallet\'s key only replaced as the default; else null.', nl(S)),
}, ['status', 'identityId', 'network'])
cmd('auth status', 'Who is signed in on this computer, and the key\'s limits.', {
    'network': S, 'authenticated': B, 'identityId': S, 'names': SA, 'keyId': nl(I), 'keyDisabled': nl(B),
    'limited': nl(B), 'capped': nl(B), 'boundDocumentType': nl(S), 'encryptionKeyIds': nl(A(I)),
    'budgetCredits': nl(I), 'budgetRemainingCredits': nl(I), 'expiresAt': nl(I), 'balanceCredits': nl(I),
    'balanceDash': nl(F), 'storage': nl(S), 'storedAt': nl(S), 'defaultIdentityId': nl(S),
    'masterKeyStored': nl(B),
    'keyUnopened': D('Why the stored key could not be opened here (it is sealed and no passphrase is available), '
                     'or null.', nl(S)),
    'keyOrigin': D('Where the key came from: `wallet` (a DashPay wallet granted it), `phrase` or `file` (dg '
                   'registered it, or stored the identity, from the recovery phrase or an identity file), `dfk1` (an inline DASH_FORGE_KEY), '
                   '`keychain` (in the OS keychain, origin not recorded); null for a pasted key, a key file an '
                   'earlier dg stored without recording its origin, or no key.',
                   nl(E('wallet', 'phrase', 'file', 'dfk1', 'keychain'))),
    'renew': D('The command that renews a wallet-granted key, else null.', nl(S)),
    'orgRequestsWaiting': D('Requests in the organizations connected here that wait for your signature; null when '
                            'none is connected (or on mainnet).', nl(I)),
}, ['network', 'authenticated'])
cmd('auth balance', 'An identity\'s proved balance.', {
    'identityId': S, 'network': S, 'balanceCredits': I, 'balanceDash': F,
}, ['identityId', 'network', 'balanceCredits', 'balanceDash'])
cmd('auth keys list', 'The identity\'s keys.', {'identityId': S, 'keys': A(OBJ)}, ['identityId', 'keys'])
cmd('auth keys add', 'A key added to the identity (a limited key, a browser key or an encryption key).', {
    'status': E('added', 'exists'), 'identityId': S, 'keyId': I, 'purpose': S, 'derived': B, 'budgetCredits': nl(I),
    'expiresAt': nl(I), 'replacedKeyId': nl(I), 'encryptionKeyId': nl(I), 'encryptionKeyIds': A(I), 'storedAt': S,
    'reply': ANY, 'warning': ANY, **GROUP,
}, ['status', 'keyId'])
cmd('auth keys disable', 'A key (or, with --all-limited, every signing key but the master and the one in use) disabled on the identity.', {
    'status': E('disabled', 'already_disabled', 'nothing_to_disable'), 'keyId': I, 'keyIds': A(I),
    'keys': A(O({'keyId': I, 'kind': E('forge-limited', 'wallet-sign-in', 'ci-runner', 'other')}, ['keyId', 'kind'])),
    'keptKeyId': nl(I), 'updates': I, 'cost': COST,
}, ['status'])
cmd('auth keys rotate', 'The encryption key rotated, and the repositories it was re-shared to.', {
    'status': E('added', 'replaced'), 'identityId': S, 'oldKeyIds': A(I), 'newKeyId': I,
    'repos': A(O({'repo': S, 'repoId': S, 'status': E('rotated', 'not_maintainer', 'failed'), 'detail': ANY})),
    'askMaintainer': A(O({'repo': S, 'repoId': S})), 'disabledKeyIds': nl(A(I)), 'storedAt': nl(S),
    'storeError': D('Why the new key could not be stored on this computer, or null.', nl(S)), 'cost': COST,
}, ['status', 'identityId', 'repos'])
cmd('auth name register', 'A DPNS name registered for the identity.', {
    'status': E('registered'), 'name': S, 'identityId': S, 'cost': COST,
}, ['status', 'name', 'identityId'])
cmd('auth export', 'The identity file written.', {
    'status': E('exported'), 'path': S, 'identityId': S, 'keyId': nl(I), 'encrypted': B, 'format': S, 'network': S,
    'scope': E('group', 'core'), 'group': S, 'boundContract': S, **GROUP,
}, ['status', 'path', 'identityId'])
cmd('auth lock', 'The passphrase-protected key file is asked for again.', {
    'status': E('locked'),
    'wasUnlocked': D('Whether a key file was still unlocked in this login session.', B),
}, ['status', 'wasUnlocked'])
cmd('auth logout', 'Signed out on this computer.', {
    'status': E('logged_out'), 'identityId': S, 'removed': ANY,
    'keptAt': D('Copies kept before removing a key that holds the master key, or that dg could not open to check, '
                'as key sources `--identity` takes.', SA),
    'disabledKeyId': nl(I),
}, ['status'])

# -- repo -------------------------------------------------------------------------------------
PUBLISH = {
    'status': E('created', 'exists'), 'generation': ANY, 'repoId': S, 'ownerId': S, 'name': S, 'remoteUrl': S,
    'webUrl': nl(S), 'storage': ANY, 'network': S, 'visibility': E('public', 'private'),
    'protectedPatterns': D('What the config this run wrote protects; null when an earlier run wrote it.', nl(SA)),
    'steps': R('createSteps'),
    'membersOnly': D('Whether members-only content is on after the create: null for a private repository and for a '
                     're-run that created nothing; `off` with `reason` (`skipped`: --no-members-only; '
                     '`noEncryptionKey`); `failed` with the `error` object (the repository stands without it).',
                     nl(O({'status': E('on', 'off', 'failed'), 'reason': E('skipped', 'noEncryptionKey'), 'error': OBJ},
                          ['status']))),
    'cost': COST, 'totalCost': COST, 'remote': S, 'gitConfig': SA,
    'push': nl(O({'remote': S, 'branch': S, 'oid': S, 'tracking': B, 'cost': COST, 'indexSkipped': ANY})),
    'balanceCredits': nl(I),
}
cmd('repo create', 'A new repository, or (with --owner) the request an organization\'s members sign to create it.',
    {**PUBLISH, **ORG_REQUESTED, 'status': E('created', 'exists', 'requested', 'done')}, ['status', 'repoId', 'ownerId', 'name'])
cmd('init', 'The current git repository published as a new repository.', PUBLISH, ['status', 'repoId', 'ownerId', 'name'])
cmd('repo clone', 'Where the repository was cloned.', {
    'remoteUrl': S, 'directory': S, 'network': S, 'gitConfig': ANY,
    'empty': D('Whether nothing was cloned: no branch or tag you can read yet.', B),
}, ['remoteUrl', 'directory'])
cmd('repo fork', 'A fork of a repository.', {
    'status': E('forked', 'exists'), 'repoId': S, 'ownerId': S, 'name': S, 'forkOf': S, 'parent': S, 'remoteUrl': S,
    'gitRemote': D('The remote the fork has in the clone it was made in; null outside a clone of the parent.', nl(S)),
    'manifestsWritten': I, 'platformPacksReferenced': I, 'manifestsExisting': I, 'unreferenceablePacks': SA,
    'refsWritten': D('The refs this run wrote to the fork.', SA),
    'packsCopied': D('Parent packs copied to your own storage and listed first in their manifests.', I),
    'cost': COST, 'pin': OBJ,
}, ['status', 'repoId'])
cmd('repo sync', 'A fork brought up to date with its parent.', {'status': S, 'packsCopied': I}, ['status'])
cmd('repo pin', 'A repository\'s packs copied to your storage and recorded as pack mirrors, or followed repositories refreshed (`--all`).', {
    'status': E('pinned', 'planned', 'partial', 'refreshed'), 'repo': S, 'repoId': S, 'storage': S,
    'packsCopied': I, 'packsAlready': I, 'packsPlanned': I, 'packsOnPlatform': I, 'bytes': I, 'failed': ANY,
    'estimate': D('What recording the planned packs costs, before it is paid.', COST), 'cost': COST, 'following': B,
    'repos': A(OBJ),
}, ['status'])
cmd('repo unpin', 'Your pack mirror records for a repository deleted.', {
    'status': E('unpinned', 'partial'), 'repo': S, 'recordsRemoved': I, 'recordsLeft': I,
}, ['status', 'repo', 'recordsRemoved'])
STAR = {'status': S, 'repo': S, 'starred': B, 'stars': nl(I), 'cost': NCOST}
cmd('repo star', 'The repository starred.', STAR, ['status', 'repo'])
cmd('repo unstar', 'The star removed.', STAR, ['status', 'repo'])
WATCH = {'status': S, 'repo': S, 'watchers': nl(I), 'cost': NCOST}
cmd('repo watch', 'The repository watched.', WATCH, ['status', 'repo'])
cmd('repo unwatch', 'The watch removed.', WATCH, ['status', 'repo'])
cmd('repo topic', 'The repository\'s topics (and what changed).', {
    'repo': S, 'topics': SA, 'added': SA, 'removed': SA, 'cost': COST,
}, ['repo', 'topics'])
cmd('repo activity', 'One branch\'s or tag\'s activity, newest first.', {
    'repo': S, 'ref': S,
    'events': A(O({
        'kind': E('created', 'pushed', 'forcePushed', 'updated', 'moved', 'deleted', 'diverged',
                  'protectionAdded', 'protectionLifted', 'protectionRestored'),
        'id': S, 'at': I,
        'by': D('Who pushed, or for a protection change who wrote the config; null when unknown.', nl(S)),
        'from': nl(S), 'to': nl(S),
    }, ['kind', 'id', 'at'])),
}, ['repo', 'ref', 'events'])
cmd('repo view', 'A repository: its refs, packs and members.', {
    'repoId': S, 'ownerId': S, 'name': S, 'description': nl(S), 'visibility': E('public', 'private'),
    'archived': D('Whether the repository is archived; null when its config could not be read.', nl(B)),
    'defaultBranch': nl(S), 'refs': A(O({'name': S, 'state': ANY}, ['name'])), 'packCount': I, 'packBytes': I, 'members': ANY, 'remoteUrl': S,
    'securityPolicy': D('Where the default branch keeps its security policy (`.github/SECURITY.md`, `SECURITY.md` or `docs/SECURITY.md`, in that order); null when it has none or was not looked at (see securityPolicyChecked).', nl(S)),
    'securityPolicyChecked': D('Whether the default branch\'s files were looked at. False for a private repo, a repo too large to download for this and a failed look; then a null securityPolicy means unknown.', B),
    'securityPolicyNote': D('Why the security policy was not looked at, in plain words, when the viewer can do something about it; else null.', nl(S)),
    'securityPolicyError': D('A failed look\'s cause as git or git-remote-dash reported it (for scripts and bug reports); else null.', nl(S)),
}, ['repoId', 'ownerId', 'name', 'visibility'])
cmd('repo list', 'An identity\'s repositories.', {
    'ownerId': S, 'count': I, 'repos': A(O({'name': S, 'repoId': S, 'description': nl(S)}, ['name', 'repoId'])),
}, ['ownerId', 'count', 'repos'])
cmd('repo backend set', 'The repository\'s storage backend.', {
    'status': E('backend_set', 'unchanged'), 'repoId': S, 'backend': S, 'mode': ANY, 'configDocumentId': nl(S), 'network': S,
}, ['status', 'repoId'])
cmd('repo keys status', 'A private or members-only repository\'s key epochs and who can read them.', {
    'epoch': ANY, 'anchorId': ANY, 'currentEpoch': ANY, 'writeEpoch': ANY, 'readableEpochs': ANY, 'burnedEpochs': ANY,
    'nonMembers': ANY, 'missingWraps': ANY, 'rotate': ANY,
})
cmd('repo keys repair', 'Keys shared again, or the key rotated, so every member can read.', {
    'status': E('repaired', 'nothing_to_do'), 'rotated': nl(R('rotation')), 'nonMembers': ANY, 'wrapped': ANY,
    'skipped': ANY, 'postKeys': ANY, 'cost': COST,
}, ['status'])
cmd('repo keys rotate', 'A new key epoch.', {'status': E('rotated'), 'rotation': R('rotation'), 'cost': COST}, ['status'])
cmd('repo keys export', 'A private repository\'s current epoch key written as `dfrk1:` for CI (`DASH_FORGE_REPO_KEY`).', {
    'status': E('exported'), 'path': S, 'repo': S, 'repoId': S, 'epoch': I, 'format': E('dfrk1'), 'network': S,
}, ['status', 'path', 'repo', 'repoId', 'epoch', 'format', 'network'])
cmd('repo members enable', 'Members-only content turned on. When it is on already and the key needs a repair (a '
    'member with no key yet, a rotation), the command repairs it and prints what `dg repo keys repair` prints.', {
    'status': S, 'repo': S, 'epoch': ANY, 'wrapped': ANY, 'skipped': ANY, 'postKeys': ANY, 'cost': COST,
}, ['status'], one_of=[
    ({'status': E('enabled', 'finished', 'already_on')}, ['repo']),
    ({'status': E('repaired', 'nothing_to_do'), 'rotated': nl(R('rotation')), 'nonMembers': ANY}, []),
])
cmd('repo make-public', 'A private repository made public, or (with --check) what would become public. A run that '
    'stopped part-way (another step is the owner\'s) is `in_progress`; run it again with --resume.', {
    'status': E('check', 'public', 'in_progress'), 'repo': S, 'owner': S,
    'mode': D('`codeOnly` or `everything`; null in a check that shows both.', nl(E('codeOnly', 'everything'))),
    'made': D('The repository was made public already (a check after the flip).', B),
    'blockers': SA, 'notes': SA,
    'codeOnly': D('What Code only publishes: the refs and their tips, and the possible secrets in them.', OBJ),
    'everything': D('What Everything publishes: every live ref, the counts of what becomes readable, the former members '
                    'whose words become public, environments still holding old-format values (E812) and the possible secrets.', OBJ),
    'staysPrivate': O({'letters': I, 'environments': I}, ['letters', 'environments']),
    'minClientVersion': S,
    'estimates': A(O({'mode': E('codeOnly', 'everything'), 'cost': COST, 'storage': COST}, ['mode', 'cost', 'storage'])),
    'steps': D('Each step and whether this run wrote it (`written`), found it done (`done`) or left it to the owner (`owner`).',
               A(O({'step': E('sealOff', 'flip', 'config', 'code', 'notify', 'history'), 'status': E('written', 'done', 'owner'),
                    'epoch': ANY, 'refs': SA}, ['step', 'status']))),
    'notPublished': D('Refs left out: members pushed members-only commits to them after the repository was made public.', SA),
    'startOver': D('With --start-over, the recorded run it replaced: its key change (`replacedSealOffEpoch`, `blockHeight`) '
                   'and the branch and tag updates written since (`refUpdatesSince`); null otherwise.',
                   nl(O({'replacedSealOffEpoch': I, 'blockHeight': ANY, 'refUpdatesSince': I}, ['replacedSealOffEpoch', 'refUpdatesSince']))),
    'boundaryKept': D('The repository states another boundary than this run\'s own key change: this computer kept its record, '
                      'so the history it publishes stops at the lower one.', B),
    'cost': COST,
}, ['status', 'repo'])
cmd('repo members status', 'Whether members-only content is on, and who has no key yet.', {
    'repo': S, 'on': B, 'epoch': ANY, 'youCanRead': B, 'noKeyYet': ANY,
}, ['repo', 'on'])
cmd('repo edit', 'The repository\'s description, topics or default branch changed.', {
    'status': E('edited', 'unchanged'), 'repo': S, 'defaultBranch': nl(S), 'description': nl(S), 'topics': nl(SA),
    'configDocumentId': nl(S), 'repoEdited': B, 'cost': COST,
}, ['status', 'repo'])
cmd('repo protect list', 'The repository\'s protected patterns.', {
    'repo': S, 'protectedPatterns': SA, 'defaultBranch': nl(S),
}, ['repo', 'protectedPatterns'])
PROTECT = {
    'status': E('protected', 'unprotected', 'unchanged'), 'repo': S, 'pattern': ANY, 'protectedPatterns': SA,
    'configDocumentId': nl(S), 'cost': COST,
}
for c, d in [('add', 'A pattern protected.'), ('remove', 'A pattern no longer protected.'),
             ('defaults', 'The default branch and every tag protected.')]:
    cmd(f'repo protect {c}', d, PROTECT, ['status', 'repo', 'protectedPatterns'])
cmd('repo policy show', 'The branch policy in force.', {'repo': S, 'policy': R('policy'), 'note': S}, ['repo', 'policy'])
cmd('repo policy set', 'A new branch policy.', {
    'status': E('set', 'unchanged'), 'repo': S, 'policy': R('policy'), 'documentId': S, 'id': S, 'note': S, 'cost': COST,
}, ['status', 'repo', 'policy'])
cmd('repo reindex', 'The browse index published again.', {
    'status': E('indexed', 'reindexed', 'unchanged', 'partial'), 'repoId': S, 'indexedPacks': I, 'indexObjects': I,
    'skipped': A(O({'packHash': S, 'reason': S})), 'missingPacks': I, 'history': ANY, 'locatorManifestId': nl(S),
    'cost': D('Null when the balance could not be read after the write.', NCOST),
}, ['status'])
ARCHIVE = {'status': S, 'repo': S, 'archived': B, 'configDocumentId': nl(S), 'cost': COST}
cmd('repo archive', 'The repository archived (read-only).', ARCHIVE, ['status', 'repo', 'archived'])
cmd('repo unarchive', 'The repository writable again.', ARCHIVE, ['status', 'repo', 'archived'])
cmd('repo ban', 'An identity banned from the repository.', {
    'status': E('banned'), 'repo': S, 'identityId': S, 'reason': nl(S), 'documentId': S, 'cost': COST,
}, ['status', 'repo', 'identityId', 'documentId'])
cmd('repo unban', 'Your ban of an identity lifted. With no ban of yours to lift it is an error: E601 when another maintainer banned it, E102 when no ban of it counts.', {
    'status': E('lifted'), 'repo': S, 'identityId': S, 'documentId': S,
}, ['status', 'repo', 'identityId', 'documentId'])
cmd('repo bans', 'Every ban of the repository: who wrote it, whether it counts, and the one that decides.', {
    'repo': S,
    'bans': A(O({'identityId': S, 'by': S, 'reason': nl(S), 'createdAt': I, 'documentId': S, 'counts': B, 'decides': B},
                ['identityId', 'by', 'createdAt', 'documentId', 'counts', 'decides'])),
}, ['repo', 'bans'])

# -- issues -----------------------------------------------------------------------------------
EVENT = O({'id': S, 'kind': S, 'actor': S, 'value': nl(S), 'createdAt': I})
TRANSITION = O({'id': S, 'kind': ANY, 'actor': S, 'asAuthor': ANY, 'createdAt': I, 'reason': ANY, 'dupNumber': ANY, 'closedIn': ANY})
cmd('issue status', 'Issues assigned to you, mentioning you, and opened by you.', {
    'repo': S, 'assigned': A(OBJ), 'mentioned': A(OBJ), 'authored': A(OBJ), 'hidden': I, 'membersOnly': I, 'hiddenOmitted': I,
}, ['repo', 'assigned', 'mentioned', 'authored'])
cmd('issue list', 'A page of issues.', {
    'count': I, 'total': I, 'membersOnly': I, 'toSpecificPeople': I, 'page': I, 'pages': I, 'issues': A(R('issueRow')), 'hidden': I,
    'hiddenOmitted': I, 'truncated': B,
}, ['count', 'total', 'page', 'pages', 'issues', 'truncated'])
cmd('issue view', 'An issue, its comments, events and state.', {
    'number': I, 'title': nl(S), 'body': nl(S), 'bodyIncomplete': ANY, 'author': S, 'documentId': S, 'id': S,
    'audience': AUD, 'letter': LETTER, 'recipients': nl(I), 'readable': B, 'why': S, 'createdAt': I,
    'writtenWhilePrivate': WHILE_PRIVATE, 'readableByEveryone': READABLE_BY_EVERYONE,
    'state': E('open', 'closed'), 'open': B, 'labels': SA, 'assignees': SA, 'stateReason': nl(S), 'duplicateOf': nl(I), 'milestone': nl(S), 'pinned': B, 'locked': B,
    'comments': A(O({'id': S, 'author': S, 'body': nl(S), 'bodyIncomplete': ANY, 'audience': AUD, 'letter': LETTER,
                     'writtenWhilePrivate': WHILE_PRIVATE, 'readableByEveryone': READABLE_BY_EVERYONE,
                     'replyTo': nl(S), 'createdAt': I, 'madePublic': MADE_PUBLIC}, ['id', 'author'])),
    'membersOnlyComments': A(OBJ), 'membersOnlyHidden': I, 'events': A(EVENT), 'transitions': A(TRANSITION),
    'hiddenComments': ANY, 'moderation': ANY, 'hiddenEventValues': ANY, 'plaintextEventValues': ANY,
    'madePublic': D('Who made this members-only issue public with a make-public bundle, and whether its author edited it since; null when no maintainer did.', MADE_PUBLIC),
    'earlierVersions': D('With --history: the earlier versions of the issue a maintainer made public, oldest first.', A(O({'revision': nl(I), 'title': nl(S), 'body': nl(S), 'updatedAt': nl(I), 'madePublicBy': S}, ['madePublicBy']))),
    'bundleAlerts': D('Make-public entries whose key does not match the post they name: ignored.', A(O({'documentId': S, 'revision': I, 'by': S}, ['documentId', 'revision', 'by']))),
}, ['number', 'author', 'id', 'readable', 'state', 'open', 'labels', 'assignees'])
cmd('issue create', 'A new issue.', {
    'status': E('created'), 'number': I, 'documentId': S, 'id': S, 'title': S, 'audience': AUD, 'letter': LETTER,
    'resumed': B, 'url': D('Its web page; null in a private repository.', nl(S)), 'cost': COST,
}, ['status', 'number', 'documentId'])
cmd('pr edit', 'A pull request\'s title, body or metadata edited.', {
    'status': E('edited', 'unchanged'), 'pr': I, 'written': B, 'title': ANY, 'bodyChanged': B, 'changes': A(OBJ),
    'eventIds': SA, 'unchanged': ANY, 'cost': COST,
}, ['status', 'pr'])
cmd('issue edit', 'An issue\'s title, body or metadata edited.', {
    'status': E('edited', 'unchanged'), 'issue': I, 'written': B, 'title': ANY, 'bodyChanged': B, 'changes': A(OBJ),
    'eventIds': SA, 'unchanged': ANY, 'cost': COST,
}, ['status', 'issue'])
cmd('issue comment', 'A comment posted.', {
    'status': E('commented'), 'issue': I, 'commentId': S, 'replyTo': nl(S), 'audience': AUD, 'letter': LETTER,
    'cost': COST,
}, ['status', 'issue', 'commentId'])
cmd('issue edit-comment', 'A comment edited.', {'status': E('edited', 'unchanged'), 'comment': S, 'cost': COST}, ['status', 'comment'])
cmd('issue delete-comment', 'A comment deleted.', {'status': E('deleted', 'absent'), 'comment': S, 'cost': COST}, ['status', 'comment'])
OPEN = {
    'status': S, 'issue': I, 'via': ANY, 'transitionId': nl(S), 'kind': ANY, 'open': nl(B), 'state': nl(E('open', 'closed')),
    'stateReason': nl(S), 'duplicateOf': nl(I), 'written': B, 'cost': COST,
}
cmd('issue close', 'An issue closed.', OPEN, ['status', 'issue'])
cmd('issue reopen', 'An issue reopened.', OPEN, ['status', 'issue'])
cmd('issue label', 'Labels added to or removed from an issue.', {
    'status': E('labeled', 'unchanged'), 'issue': I, 'label': nl(S), 'labels': SA, 'action': E('add', 'remove'),
    'eventId': nl(S), 'eventIds': SA, 'unchanged': ANY, 'written': B, 'cost': COST,
}, ['status', 'issue', 'labels', 'action'])
ASSIGN = {'status': S, 'issue': I, 'assignees': SA, 'eventIds': SA, 'unchanged': ANY, 'written': B, 'cost': COST}
cmd('issue assign', 'People assigned to an issue.', ASSIGN, ['status', 'issue', 'assignees'])
cmd('issue unassign', 'People unassigned from an issue.', ASSIGN, ['status', 'issue', 'assignees'])
cmd('issue milestone', 'An issue\'s milestone set or cleared.', {
    'status': E('set', 'cleared'), 'issue': I, 'milestone': nl(S), 'eventId': S, 'cost': COST,
}, ['status', 'issue'])
FLAG = {'status': S, 'issue': I, 'written': B, 'eventId': S, 'transitionId': S, 'cost': COST}
cmd('issue pin', 'An issue pinned or unpinned.', FLAG, ['status', 'issue'])
cmd('issue lock', 'An issue\'s conversation locked or unlocked.', FLAG, ['status', 'issue'])
cmd('issue hide', 'An issue or a comment hidden or shown again (maintainers).', {
    'status': E('hidden', 'unhidden'), 'issue': I, 'comment': nl(S), 'reason': nl(S), 'eventId': S, 'cost': COST,
}, ['status', 'issue'])

# -- pull requests ----------------------------------------------------------------------------
PRS_STATUS = A(OBJ)
cmd('pr status', 'Your pull requests: the current branch\'s, the ones you opened, the ones waiting for your review.', {
    'repo': S, 'currentBranch': nl(O({'name': S, 'pr': nl(OBJ)})), 'createdBy': PRS_STATUS, 'needsReview': PRS_STATUS,
    'searchedNewest': I, 'truncated': B, 'hiddenOmitted': I,
}, ['repo', 'createdBy', 'needsReview'])
cmd('pr create', 'A new pull request.', {
    'status': E('created'), 'number': I, 'documentId': S, 'id': S, 'title': S, 'baseRef': S, 'headRef': S, 'headOid': S,
    'sourceRepoId': S, 'sourceRepo': S, 'draft': B, 'draftTransitionId': nl(S), 'resumed': B, 'url': D('Its web page; null in a private repository.', nl(S)), 'codeOwners': ANY, 'cost': COST,
    'audience': AUD,
}, ['status', 'number', 'documentId', 'baseRef', 'headRef'])
cmd('pr list', 'A page of pull requests.', {
    'count': I, 'membersOnly': I, 'toSpecificPeople': I, 'prs': A(R('pullRow')), 'hidden': I, 'hiddenOmitted': I, 'truncated': B, 'otherStates': ANY,
}, ['count', 'prs', 'truncated'])
cmd('pr view', 'A pull request: its state, head, reviews, threads and comments.', {
    'number': I, 'id': S, 'repoId': S, 'title': nl(S), 'body': nl(S), 'bodyIncomplete': ANY, 'author': S, 'createdAt': I,
    'state': E('open', 'closed', 'merged'), 'draft': B, 'labels': SA, 'assignees': SA, 'retargetedTo': nl(S), 'baseRef': S,
    'baseRefName': S, 'baseTip': nl(S), 'headOid': S,
    'realHeadOid': D('For a members-only pull request from a members-only branch, read by a member: the commit its head '
                     'names (`headOid` is then the blinded id everyone sees); null otherwise.', nl(S)),
    'initialHeadOid': S, 'headOnBase': B, 'headUpdates': A(OBJ),
    'resolvedThreads': SA, 'milestone': nl(S), 'sourceRepoId': S, 'sourceRepo': ANY, 'sourceRefName': nl(S),
    'approvedBy': SA, 'changesRequestedBy': SA, 'reviewers': A(OBJ), 'requestedReviewers': A(OBJ), 'dismissedReviews': A(OBJ),
    'sinceYourReview': ANY, 'policy': R('policy'), 'approvals': ANY, 'reviews': A(OBJ), 'threads': A(OBJ),
    'generalComments': A(OBJ), 'comments': A(OBJ), 'hiddenComments': ANY, 'hiddenReviews': ANY, 'moderation': ANY,
    'hiddenEventValues': ANY, 'plaintextEventValues': ANY, 'audience': AUD, 'recipients': nl(I), 'readable': B,
    'writtenWhilePrivate': WHILE_PRIVATE, 'readableByEveryone': READABLE_BY_EVERYONE,
    'why': S, 'membersOnlyComments': A(OBJ), 'membersOnlyHidden': I, 'membersOnlyReviewsHidden': I, 'mergeContent': ANY,
    'madePublic': D('What maintainers made public with a make-public bundle, by id: the pull request itself (its own id), its comments and its reviews.', {'type': 'object', 'additionalProperties': MADE_PUBLIC}),
    'bundleAlerts': D('Make-public entries whose key does not match the post they name: ignored.', A(OBJ)),
    'policyMet': D('Whether the open PR meets the branch policy; null with no policy, on a PR that is not open, or when only code owner approvals are left (`dg pr merge` checks them).', nl(B)),
    'unmetRules': D('The branch rules left unmet, one line each, as `dg pr merge` names them (code owner approvals are not checked here).', SA),
    'codeOwners': D('The policy requires code owner approvals, which `dg pr merge` checks (`checked` is always false here); null when it does not, or the PR is not open.', nl(O({'required': B, 'checked': B}, ['required', 'checked']))),
    'requiredCheckRuns': ANY, 'requiredCheckRunsError': ANY, 'policyBypasses': A(OBJ),
}, ['number', 'id', 'author', 'state', 'labels', 'assignees', 'readable'])
cmd('pr verify', 'Whether a merged pull request\'s recorded merge contains it.', {
    'pr': I, 'merged': B, 'mergeContent': nl(O({'oid': S, 'verdict': E('contains', 'squash', 'rebase', 'missing', 'unknown'),
                                                'combined': D('For a squash or rebase: files changed on both sides, not checked for the pull request\'s change.', SA)}, ['oid', 'verdict'])),
    'rulesAtMerge': ANY,
}, ['pr', 'merged', 'mergeContent'])
cmd('pr checkout', 'The pull request\'s head checked out as a local branch.', {
    'pr': I, 'headOid': S, 'branch': S, 'sourceRepoId': S, 'fetched': B, 'branchCreated': B, 'switched': B,
}, ['pr', 'headOid', 'branch'])
cmd('pr review', 'A review: submitted, kept pending, or discarded.', {
    'status': E('reviewed', 'pending', 'discarded', 'no_pending_review'), 'pr': I, 'verdict': ANY, 'verdictLabel': ANY,
    'audience': AUD, 'letter': LETTER, 'commitOid': S, 'reviewId': nl(S), 'comments': A(ANY), 'documents': ANY, 'landed': ANY, 'failed': ANY,
    'resumed': ANY, 'counts': D('Whether the verdict counts toward the required approvals (yours is an approver\'s).', B),
    'added': I, 'anchoredTo': S, 'headMoved': B, 'encrypted': B, 'draftFile': S,
    'discarded': D('How many pending comments were thrown away; null when the pending review could not be read.', nl(I)),
    'cost': COST,
}, ['status', 'pr'])
cmd('pr comment', 'A comment on a pull request: general, inline, or a reply.', {
    'status': E('commented'), 'pr': I, 'commentId': S, 'kind': S, 'audience': AUD, 'letter': LETTER, 'replyTo': nl(S),
    'location': ANY,
    'commitOid': nl(S),
}, ['status', 'pr', 'commentId', 'kind'])
cmd('pr sync', 'The pull request\'s head moved to its branch\'s tip.', {
    'status': S, 'pr': I, 'written': B, 'previousHead': S, 'headOid': S, 'via': ANY, 'eventId': S, 'cost': COST,
}, ['status', 'pr', 'written'])
DRAFT = {'status': S, 'pr': I, 'written': B, 'draft': B, 'via': ANY, 'transitionId': S, 'kind': ANY, 'cost': COST}
cmd('pr ready', 'A draft marked ready for review.', DRAFT, ['status', 'pr', 'written'])
cmd('pr draft', 'A pull request converted to a draft.', DRAFT, ['status', 'pr', 'written'])
cmd('pr lock', 'A pull request\'s conversation locked or unlocked.', {
    'status': S, 'pr': I, 'locked': B, 'transitionId': S, 'written': B, 'cost': COST,
}, ['status', 'pr'])
cmd('pr hide', 'A pull request, a comment or a review hidden or shown again (maintainers).', {
    'status': E('hidden', 'unhidden'), 'pr': I, 'item': nl(S), 'reason': nl(S), 'eventId': S, 'cost': COST,
}, ['status', 'pr'])
RESOLVE = {'status': S, 'pr': I, 'written': B, 'threadId': S, 'resolved': B, 'via': ANY, 'eventId': S, 'cost': COST}
cmd('pr resolve', 'A review thread resolved.', RESOLVE, ['status', 'pr', 'written'])
cmd('pr unresolve', 'A review thread unresolved.', RESOLVE, ['status', 'pr', 'written'])
REQ = {'pr': I, 'reviewers': A(OBJ), 'status': S, 'written': B}
cmd('pr request-review', 'Reviews requested.', REQ, ['pr'])
cmd('pr unrequest-review', 'Review requests withdrawn.', REQ, ['pr'])
cmd('pr dismiss-review', 'A review dismissed.', {
    'status': S, 'pr': I, 'written': B, 'reviewId': S, 'reviewer': S, 'reason': nl(S), 'via': ANY, 'eventId': S, 'cost': COST,
}, ['status', 'pr', 'written'])
cmd('pr checks', 'The checks on the pull request\'s head, and the required ones.', {
    'pr': I, 'headOid': S, 'checks': A(OBJ), 'passed': I, 'failed': I, 'pending': I, 'required': ANY, 'requiredMet': ANY,
}, ['pr', 'headOid', 'checks'])
cmd('pr commits', 'The pull request\'s commits.', {
    'pr': I, 'baseOid': nl(S), 'headOid': S, 'total': I, 'truncated': B, 'commits': A(OBJ),
}, ['pr', 'headOid', 'commits'])
cmd('pr merge', 'A pull request merged (or a merge recorded).', {
    'status': E('merged', 'merge_recorded', 'already_merged', 'bypass_recorded'), 'pr': I, 'method': S, 'mergeOid': S, 'transitionId': S,
    'eventId': D('With --record-bypass: the policy-bypass event recorded.', S), 'bypassRecorded': B,
    'merged': B, 'mergeOnBase': ANY, 'branchDeleted': ANY, 'branchCheckNote': nl(S), 'bypassedRules': ANY,
    'checksNotPassing': ANY, 'closedIssues': ANY, 'linkedIssuesOmitted': ANY, 'linkedIssuesImported': ANY,
    'uncheckedFiles': D('With --event-only: files the base changed too, not checked for the pull request\'s change.', SA),
    'cost': COST, 'steps': STEPS,
}, ['status', 'pr', 'merged'])
cmd('pr update-branch', 'The base merged into the pull request\'s branch.', {
    'status': E('updated', 'up_to_date'), 'pr': I, 'written': B, 'headOid': S, 'baseOid': S, 'eventId': nl(S), 'steps': STEPS,
}, ['status', 'pr', 'written'])
cmd('pr suggestion apply', 'Suggested changes committed to the pull request\'s branch.', {
    'status': E('applied', 'nothing_to_apply'), 'pr': I, 'written': B, 'commit': S, 'applied': SA, 'headOid': S,
    'eventId': nl(S), 'steps': STEPS,
}, ['status', 'pr', 'written', 'applied'])
PRSTATE = {'status': S, 'pr': I, 'via': ANY, 'transitionId': S, 'kind': ANY, 'draft': B, 'written': B, 'cost': COST}
cmd('pr close', 'A pull request closed.', PRSTATE, ['status', 'pr'])
cmd('pr reopen', 'A pull request reopened.', PRSTATE, ['status', 'pr'])
cmd('pr diff', 'The pull request\'s diff.', {
    'pr': I, 'range': S,
    'comparedWith': D('What the diff starts from: the base branch now (an open PR), the base tip its merge built on '
                      '(a merged PR), or the base now when a merged PR\'s merge records no earlier tip.',
                      E('base', 'tipBeforeMerge', 'baseNow')),
    'diffAvailable': B, 'diff': S,
}, ['pr', 'diff'])
cmd('pr revert', 'A pull request that reverts a merged one, opened on a new branch.', {
    'status': E('created'), 'pr': D('The merged pull request reverted.', I),
    'number': D('The new pull request.', I), 'documentId': S, 'title': S, 'baseRef': S, 'headRef': S,
    'revertCommit': OID, 'mergeOid': OID, 'landed': E('merge-commit', 'squash', 'rebase', 'fast-forward'),
    'cost': COST, 'steps': STEPS,
}, ['status', 'pr', 'number', 'documentId', 'baseRef', 'headRef', 'revertCommit'])

# -- releases, labels, milestones -------------------------------------------------------------
REL = {
    'status': S, 'tag': S, 'sealed': B, 'documentId': S, 'id': S, 'assets': A(ANY), 'assetListKept': ANY,
    'assetListReused': ANY, 'warnings': ANY, 'cost': COST,
}
cmd('release create', 'A release published.', REL, ['status', 'tag', 'documentId'])
cmd('release unpublish', 'A release taken down.', REL, ['status', 'tag'])
cmd('release list', 'The repository\'s releases.', {
    'count': I, 'releases': A(OBJ), 'previous': A(OBJ), 'hidden': ANY, 'earlierUse': ANY, 'stale': ANY,
    'assetListLateCheckError': ANY,
}, ['count', 'releases'])
cmd('release download', 'A release\'s assets downloaded and checked.', {
    'status': E('downloaded'), 'tag': S, 'count': I,
    'assets': A(O({'name': S, 'sha256': S, 'bytes': I, 'output': S})),
}, ['status', 'tag', 'assets'])
cmd('release verify', 'Whether a release\'s tag and assets are still what was first published.', {
    'repo': S, 'tag': S, 'altered': B, 'provenance': ANY, 'signature': ANY,
}, ['repo', 'tag', 'altered'])
cmd('label list', 'The repository\'s labels.', {
    'count': I, 'labels': A(O({'name': S, 'color': nl(S), 'description': nl(S), 'retired': B}, ['name'])),
}, ['count', 'labels'])
LABEL = {'status': S, 'name': S, 'documentId': S, 'id': S, 'retired': ANY, 'deletedDocuments': ANY, 'cost': COST}
cmd('label create', 'A label defined.', LABEL, ['status', 'name'])
cmd('label retire', 'A label retired.', LABEL, ['status', 'name'])
cmd('label delete', 'A label retired, and your definitions of it deleted.', LABEL, ['status', 'name'])
cmd('milestone list', 'The repository\'s milestones.', {
    'count': I, 'milestones': A(O({'title': S, 'description': nl(S), 'dueOn': ANY, 'closed': ANY, 'open': ANY,
                                  'closedItems': ANY}, ['title'])),
}, ['count', 'milestones'])
MS = {'status': S, 'title': S, 'closed': B, 'documentId': S, 'id': S, 'cost': COST}
cmd('milestone create', 'A milestone defined.', MS, ['status', 'title'])
cmd('milestone close', 'A milestone closed.', MS, ['status', 'title'])

# -- boards (docs/design/boards.md §6) --------------------------------------------------------
BOARD = O({
    'key': I, 'name': nl(S), 'state': E('open', 'closed', 'deleted'), 'sealed': B, 'repoId': S, 'columns': nl(SA),
    'specError': D('Why the definition is not shown: a refusal of the board rules, or `unreadable` (sealed).', nl(S)),
    'updatedAt': I, 'editedBy': S,
}, ['key', 'state'])
CARD = O({
    'item': S, 'label': S, 'documentId': S, 'created': B, 'changed': B, 'col': nl(I), 'rank': nl(S),
    'state': E('active', 'archived', 'removed'),
}, ['item', 'documentId', 'state'])
cmd('board list', 'The repository\'s boards.', {'count': I, 'boards': A(BOARD)}, ['count', 'boards'])
cmd('board view', 'A board: its columns (or the view\'s groups) with their items, totals and work-in-progress limits; '
    'every item with where it shows; and `fold`, the placement both clients compute (docs/design/boards.md §2.4).', {
    'board': BOARD, 'view': nl(S), 'groupBy': S, 'sumField': nl(S), 'now': I,
    'columns': A(O({'key': ANY, 'name': S, 'count': I, 'sum': ANY, 'wip': nl(I), 'over': B, 'items': SA},
                   ['name', 'count', 'items'])),
    'items': A(O({
        'id': S, 'number': I, 'repoId': S, 'repo': nl(S), 'kind': E('issue', 'pr'), 'state': E('open', 'closed', 'merged'),
        'title': S, 'labels': SA, 'assignees': SA, 'milestone': nl(S), 'author': S, 'closedAt': nl(I), 'hidden': B,
        'on': B, 'shown': B, 'column': nl(S), 'col': nl(I), 'rank': nl(S), 'archived': nl(E('card', 'auto')),
        'removed': B, 'fields': OBJ,
    }, ['id', 'number', 'kind', 'state'])),
    'progress': nl(OBJ), 'unresolved': SA, 'hidden': SA, 'missing': SA, 'partial': B, 'hasOlderClosed': B,
    'fold': nl(OBJ),
}, ['board', 'columns', 'items'])
cmd('board create', 'A board created (`exists`: an earlier run of the same create had already made it).', {
    'status': E('created', 'exists'), 'key': I, 'name': S, 'documentId': S, 'id': S, 'columns': SA, 'cost': COST,
}, ['status', 'key', 'documentId'])
BOARD_STATE = {'status': E('closed', 'reopened', 'deleted'), 'key': I, 'documentId': S, 'changed': B, 'cost': COST}
cmd('board close', 'A board closed or reopened.', BOARD_STATE, ['status', 'key'])
cmd('board delete', 'A board deleted.', BOARD_STATE, ['status', 'key'])
cmd('board move', 'An item moved on a board.', {
    'status': E('moved'), 'board': I, 'column': S, 'card': CARD, 'cost': COST,
}, ['status', 'board', 'card'])
cmd('board set', 'An item\'s fields set on a board.', {
    'status': E('set'), 'board': I, 'fields': OBJ, 'card': CARD, 'cost': COST,
}, ['status', 'board', 'card'])
BOARD_BULK = {
    'status': S, 'board': I, 'count': I, 'cards': A(CARD), 'failed': nl(O({'item': S, 'error': S}, ['item'])),
    'skipped': SA, 'cost': COST,
}
cmd('board add', 'Items put on a board, or a new issue opened there (`--title`).', {
    **BOARD_BULK, 'issue': O({'number': I, 'id': S}, ['number', 'id']), 'column': S, 'card': CARD,
}, ['status', 'board'])
cmd('board archive', 'Items archived on a board, or restored.', BOARD_BULK, ['status', 'board', 'count'])
cmd('board remove', 'Items removed from a board.', BOARD_BULK, ['status', 'board', 'count'])
cmd('board next-iteration', 'The current iteration\'s open items moved into the next.', {
    **BOARD_BULK, 'iteration': S,
}, ['status', 'board', 'count'])

# -- profile, signing keys, collaborators -----------------------------------------------------
cmd('profile show', 'An identity\'s public profile.', {
    'identityId': S, 'profile': nl(OBJ),
    'bot': D('The identity\'s operator when both profiles agree, else null.', nl(O({'operator': S}, ['operator']))),
}, ['identityId', 'profile'])
cmd('profile set', 'Your profile changed (with --owner: the request the organization\'s members sign for it, status `requested`).', {
    **ORG_REQUESTED, 'status': S, 'documentId': S, 'fields': OBJ, 'cost': COST}, ['status'])
cmd('profile delete', 'Your profile deleted.', {'status': E('deleted', 'absent'), 'documentId': S}, ['status'])
BOT_CLAIM = D('The signer\'s bot claim as written: the identity that operates it, and the bots it operates.',
              O({'operator': S, 'operates': SA}))
for _verb, _desc in (('operator', 'Your profile names (or stops naming) the identity that operates it as a bot.'),
                     ('add', 'Your profile lists a bot you operate.'),
                     ('remove', 'Your profile stops listing a bot you operate.')):
    cmd(f'profile bot {_verb}', _desc, {
        'status': E('created', 'updated', 'unchanged'), 'documentId': S, 'bot': BOT_CLAIM, 'cost': COST,
    }, ['status'])
cmd('profile key list', 'The signing keys on your profile.', {'keys': A(OBJ)}, ['keys'])
cmd('profile key add', 'A signing key added to your profile.', {'status': S, 'entry': S, 'fingerprint': ANY, 'cost': COST}, ['status'])
cmd('profile key remove', 'A signing key removed from your profile.', {'status': E('removed', 'unchanged')}, ['status'])
cmd('verify-commit', 'Each commit\'s signature checked against the keys members publish.', {
    'repo': S, 'commits': A(O({'rev': S, 'oid': S, 'signature': ANY})),
}, ['repo', 'commits'])
cmd('verify-mirror', 'A plain-git mirror checked against Platform.', {
    'url': S, 'repo': S, 'verdict': S, 'refs': ANY, 'manifest': nl(OBJ), 'manifestError': ANY, 'manifestProblems': ANY,
    'membersOnly': O({'onPlatform': I, 'notServedClaimed': nl(I)}, ['onPlatform', 'notServedClaimed']),
}, ['url', 'verdict'])
cmd('verify-app', 'A deployed copy of the web app checked against a published build.', {
    'url': S, 'manifest': ANY, 'source': ANY, 'commit': ANY, 'network': ANY, 'variant': ANY, 'servedManifestAgrees': ANY,
    'files': ANY, 'matched': ANY, 'differ': ANY, 'missing': ANY, 'ok': B,
    'cfBeaconRemoved': D('Of `matched`, the pages that matched once the Cloudflare Web Analytics beacon Cloudflare injects '
                         'was removed (docs/hosting.md section 6).', I),
}, ['url', 'ok'])
cmd('collab add', 'A member added, or their role changed (on an organization\'s repository: the request for it).', {
    **ORG_REQUESTED, 'status': S, 'member': S, 'role': S, 'previousRole': nl(S), 'environmentsSavedFirst': ANY,
    'environmentsSavedAgain': ANY, 'environmentPlan': ANY, 'documentId': S, 'id': S,
    'repo': S, 'cost': COST, 'keyShared': B, 'keyPending': ANY, 'postKeySent': B, 'rotation': nl(R('rotation')),
    'branchesShared': D('Branches for fewer people whose key the change sent (to anyone who joined) or renewed '
                        '(for everyone left), each `sent`, `unchanged` or `failed`; null when none can change.',
                        ANY),
}, ['status', 'member', 'role'])
cmd('collab accept', 'An invitation accepted (or withdrawn).', {
    'status': S, 'repo': S, 'identityId': S, 'documentId': S, 'id': S, 'cost': COST,
}, ['status', 'repo'])
cmd('collab remove', 'A member removed (on an organization\'s repository: the request for it).', {
    **ORG_REQUESTED, 'status': E('removed', 'not_a_member', 'requested', 'done'), 'member': S, 'role': S, 'repo': S, 'rotation': nl(R('rotation')),
    'droppedEpochs': ANY, 'losingMembers': ANY, 'environments': ANY, 'resavedEnvironments': ANY, 'environmentPlan': ANY,
    'branchesShared': D('Branches for fewer people the removal renewed the key of, as for `collab add`.', ANY),
}, ['status', 'member'])
cmd('make-public', 'Members-only posts made public: your own each edited to Public (a review given a public comment that carries its text), or anyone\'s by a maintainer\'s make-public bundle (`carrier` "bundle").', {
    'status': E('madePublic'), 'cost': COST, 'carrier': E('bundle'),
    'manifest': D('The bundle\'s packManifest document id.', S), 'authors': SA,
    'posts': A(O({'id': S, 'kind': E('issue', 'comment', 'review'), 'number': nl(I), 'written': S,
                  'lost': SA, 'author': S, 'revisions': A(I)}, ['id', 'kind'])),
    'leftOut': D('Posts named that the bundle leaves out, and why.', A(O({'id': S, 'kind': S, 'author': S, 'why': E('alreadyPublic', 'unreadable', 'notSent', 'longBody', 'pullRequest')}, ['id', 'why']))),
}, ['status', 'posts'])
cmd('collab list', 'The repository\'s members and their roles.', {
    'count': I, 'members': A(OBJ), 'ownerId': S, 'roles': {'const': True},
}, ['count', 'members', 'ownerId', 'roles'])

# -- organizations (docs/design/organizations.md) ---------------------------------------------
ORG_MEMBER = O({'index': I, 'name': S, 'authPub': S}, ['index', 'name', 'authPub'])
ORG_REQUEST = {
    'org': S, 'orgId': S, 'id': S, 'title': S,
    'forge': D('Made by Forge; false for a proposal made elsewhere (in multisig.dashhq.org).', B),
    'status': E('collecting', 'ready', 'done', 'expired', 'declined', 'invalid'),
    'collected': D('Valid signatures (the fewest any part of the request has).', I),
    'threshold': I, 'signedByYou': B, 'declinedByYou': B,
    'text': D('The sentence both clients show for `invalid` ("Forge won\'t sign this: …"), `declined` and a done '
              'request whose document is gone; null otherwise.', nl(S)),
    'problems': D('Why Forge won\'t sign it; empty when it passes review.', SA),
    'parts': D('Each part\'s state, in order.', A(E('collecting', 'ready', 'done', 'gone', 'expired'))),
    'dismissed': D('Dismissed on this computer (`dg org dismiss`).', B),
}
ORG_REQUEST_REQ = ['org', 'orgId', 'id', 'title', 'status', 'collected', 'threshold']
cmd('org connect', 'An organization connected on this computer.', {
    'status': E('connected'), 'orgId': S, 'label': S, 'threshold': I,
    'members': A(O({'index': I, 'name': S, 'authPub': S, 'you': B}, ['index', 'name', 'authPub', 'you'])),
    'network': S, 'room': S, 'relay': S,
}, ['status', 'orgId', 'label', 'threshold', 'members'])
cmd('org list', 'The organizations connected on this computer or found through the signed-in identity\'s orgMember documents, for the network (public values only).', {
    'network': S,
    'orgs': A(O({'network': S, 'orgId': S, 'room': S, 'relay': S, 'authPub': S, 'label': S, 'threshold': I,
                 'members': A(ORG_MEMBER), 'dismissed': D('Requests dismissed on this computer.', SA),
                 'via': D('The Forge identity whose orgMember found it (only that identity sees it); absent for one connected here.', S)},
                ['network', 'orgId', 'room', 'relay', 'authPub', 'label', 'threshold', 'members'])),
    'connectAgain': D('Organizations whose current key no longer includes the member key this computer has for them (connected here, or bound to the signed-in identity); they are left out of `orgs`.', SA),
    'unchecked': D('Organizations whose signers could not be read from Platform now; their threshold and members are as this computer last saw them.', SA),
    'problems': D('What could not be read while looking for the signed-in identity\'s organizations on Platform.', SA),
}, ['network', 'orgs'])
ORG_CHANGE = O({'orgId': S, 'change': S, 'threshold': I, 'members': D('The new signers\' identities, in order.', SA)},
               ['change', 'threshold', 'members'])
cmd('org requests', 'Every request in the connected organizations, and their changes of signers under way.', {
    'requests': A(O(ORG_REQUEST, ORG_REQUEST_REQ)),
    'changes': D('Changes of signers under way (`dg org continue` picks one up).', A(ORG_CHANGE)),
}, ['requests'])
ORG_SHOW_REQUEST = {
    **ORG_REQUEST, 'writes': SA, 'signers': SA, 'declined': A(O({'by': S, 'reason': S}, ['by', 'reason'])),
    'next': D('The command to run next, or null.', nl(S)),
}
ORG_SHOW_ORG = {
    'orgId': S, 'label': S, 'threshold': I, 'size': I,
    'members': D('The current signers\' names.', SA), 'keyId': I,
    'openChange': D('A change of signers under way, or null.', nl(ORG_CHANGE)),
}
cmd('org show', 'One request: what it writes, who signed and declined, and what is next; or, given an organization, its signers (N of M) and any change under way.',
    {**ORG_SHOW_REQUEST, **ORG_SHOW_ORG}, [], one_of=[
        (ORG_SHOW_REQUEST, ORG_REQUEST_REQ + ['writes', 'signers', 'declined', 'problems', 'next']),
        (ORG_SHOW_ORG, ['orgId', 'label', 'threshold', 'size', 'members']),
    ])
cmd('org create', 'A new organization with you as its only signer (1 of 1).', {
    'status': E('created'), 'orgId': S, 'label': S, 'threshold': I, 'members': I, 'network': S,
}, ['status', 'orgId', 'label', 'threshold', 'members'])
ORG_CHANGED = ({
    'status': D('`done`: the organization uses the new signers; `waiting`: paused until the others act (`dg org continue`); `sign`: the key change waits for your signature (`dg org sign`).', E('done', 'waiting', 'sign')),
    'orgId': S, 'label': S, 'change': S,
    'threshold': D('Signatures needed now.', I), 'members': D('Signers now.', I),
}, ['status', 'orgId', 'change', 'threshold', 'members'])
cmd('org add', 'A change of signers that adds one (the organization stays the same).', *ORG_CHANGED)
cmd('org threshold', 'A change of how many signatures the organization needs.', *ORG_CHANGED)
cmd('org join', 'Joining an organization a member added you to.', *ORG_CHANGED)
cmd('org continue', 'An organization\'s creation or change of signers picked up where it stopped.', {
    **ORG_CHANGED[0], 'status': E('done', 'waiting', 'sign', 'nothing', 'created'),
    'network': S,
}, ['status', 'orgId'])
none('org key backup', 'it shows the organization key only to a person at a terminal')
# What a request that is on Platform created (dg's `created_json`): only for a repository create.
ORG_CREATED = {
    'repoId': D('When the request created a repository: its id.', S),
    'ownerId': D('With repoId: the organization that owns it.', S),
    'name': D("With repoId: the repository's name.", S),
    'remoteUrl': D('With repoId: its dash:// remote URL.', S),
    'webUrl': D("With repoId: its page in the network's web app.", S),
}
cmd('org sign', 'A request signed (and put on Platform when this signature completed it).', {
    'status': E('signed', 'alreadySigned', 'done'), 'org': S, 'id': S, 'collected': I, 'threshold': I,
    'broadcast': D('Parts of the request this run put on Platform.', I),
    **ORG_CREATED,
}, ['status', 'id', 'collected', 'threshold'])
cmd('org decline', 'A request declined.', {
    'status': E('declined'), 'org': S, 'id': S, 'posted': I,
}, ['status', 'id'])
cmd('org finish', 'A fully signed request put on Platform. A request that cannot finish yet exits with an error instead.', {
    'status': E('done'), 'org': S, 'id': S, 'broadcast': I, 'collected': I, 'threshold': I,
    **ORG_CREATED,
}, ['status', 'id'])
cmd('org publish', 'The request that publishes the organization on Platform: its roster and the N-of-M link in its profile (`unchanged`: both are already there, nothing posted).', {
    **ORG_REQUESTED, 'status': E('requested', 'unchanged', 'done'),
}, ['status'])
cmd('org dismiss', 'A request hidden on this computer (nothing is written).', {
    'status': E('dismissed'), 'org': S, 'id': S,
}, ['status', 'id'])
cmd('org migrate', 'Your own messages in the relay\'s open requests copied to Platform.', {
    'status': E('migrated', 'nothing'), 'org': S, 'posted': I,
}, ['status', 'posted'])

# -- branches and publishing ------------------------------------------------------------------
BRANCH_ROW = O({'branch': S, 'tip': S, 'publishedAs': S, 'onto': S}, ['branch', 'tip', 'publishedAs', 'onto'])
cmd('branch list', 'The repository\'s branches and who can see them. A member sees the members-only ones too, a branch for fewer people with who it is for when they hold its key, and counts the others in `noAccessBranches`; anyone else sees `alsoMembersOnly` instead (never how many).', {
    'repo': S,
    'branches': A(O({'name': S, 'ref': S, 'tip': nl(S), 'audience': E('public', 'members', 'narrower'),
                     'audienceLabel': D('Who a branch for fewer people is for ("Maintainers").', S),
                     'visibleTo': D('How many people it is for now.', I)}, ['name', 'ref', 'audience'])),
    'alsoMembersOnly': B,
    'noAccessBranches': D('Branches for fewer people this reader has no key for (one per key generation).', I),
}, ['repo', 'branches', 'alsoMembersOnly'])
cmd('branch new', 'A branch started in this clone, and who will see it once pushed (null: what the repository decides; `narrower`: fewer people than all members, `--to`).', {
    'status': E('created'), 'branch': S, 'audience': {'anyOf': [nl(AUD), E('narrower')]},
    'audienceLabel': S, 'to': S, 'people': SA,
}, ['status', 'branch'])
cmd('branch share', 'A members-only branch shared, as it is now, with people who are not members (only they and you can open the share; later pushes are not shared).', {
    'status': E('shared'), 'branch': S, 'ref': S, 'head': S,
    'commits': D('Commits on the branch beyond the public branches.', I),
    'extraCommits': D('Commits the shared packs hold that are not on the branch (stored with its commits by another members-only branch or an earlier push).', I),
    'extraObjects': D('Git objects of any kind the shared packs hold that are neither on the branch nor on a public branch (extraCommits counts the commits among them).', I),
    'packs': D('How many stored members-only packs the share opens.', I),
    'to': D('The identity ids it was shared with (you are always a recipient too).', SA),
    'letter': D('The share\'s packManifest document id (kind 10).', S), 'packHash': S, 'cost': COST,
}, ['status', 'branch', 'ref', 'head', 'commits', 'extraCommits', 'extraObjects', 'packs', 'to', 'letter', 'packHash', 'cost'])
cmd('branch audience', 'Who a branch for fewer people is for, or the change `--to` made.', {
    'branch': S, 'status': E('changed', 'local'), 'audience': S, 'label': S, 'audienceLabel': S, 'to': S,
    'people': SA, 'holders': SA, 'sentTo': SA, 'noKey': SA, 'cost': COST,
}, ['branch'])
cmd('branch cleanup', 'The local branches whose content `dg publish` published: deleted, or listed with --dry-run.', {
    'deleted': A(BRANCH_ROW), 'wouldDelete': A(BRANCH_ROW), 'keptCurrent': A(BRANCH_ROW),
}, ['deleted', 'wouldDelete', 'keptCurrent'])
EMBARGO_PLAN = O({
    'at': D('The publication date, Unix seconds (UTC).', I), 'pr': I, 'branch': S, 'onto': S, 'tag': S, 'message': S,
}, ['at'])
EMBARGO_STEP = O({'step': E('makePublic', 'publish', 'tag', 'release'), 'issue': I, 'tag': S, 'done': B}, ['step', 'done'])
cmd('publish', 'A members-only branch (or a members-only pull request\'s branch) published onto a public branch, '
    'checked without writing (`--check`), or given a publication date (`--at`).', {
    'status': E('published', 'checked', 'scheduled'), 'branch': S, 'onto': S, 'method': E('squash', 'history'),
    'commit': S, 'membersOnlyTip': S, 'commits': SA, 'files': I, 'pr': nl(I), 'mergeTransitionId': nl(S),
    'localBase': D('What happened to your local copy of the base: `moved` to the published commit, `needs-reset` '
                   '(it holds more; reset it yourself) or `untouched`.', E('moved', 'needs-reset', 'untouched')),
    'number': D('`--at`: the issue or pull request the date is recorded on.', I),
    'at': D('`--at`: the date, Unix seconds (UTC).', I), 'plan': EMBARGO_PLAN, 'checklist': A(EMBARGO_STEP),
    'eventId': S, 'cost': COST,
}, ['status'], one_of=[
    ({'status': E('published')}, ['branch', 'onto', 'method', 'commit']),
    ({'status': E('checked')}, ['branch', 'onto', 'method']),
    ({'status': E('scheduled')}, ['number', 'at', 'plan', 'checklist', 'eventId']),
])
EMBARGO_STATE = O({'state': E('scheduled', 'cancelled', 'done'), 'by': S, 'at': I, 'commit': S}, ['state'])
cmd('embargo list', 'The repository\'s publication dates, where each stands, and its checklist.', {
    'repo': S, 'count': I, 'embargoes': A(O({
        'number': I, 'at': I, 'due': B, 'plan': EMBARGO_PLAN, 'setBy': S, 'setAt': I, 'state': EMBARGO_STATE,
        'checklist': A(EMBARGO_STEP),
    }, ['number', 'at', 'due', 'plan', 'setBy', 'state', 'checklist'])),
}, ['repo', 'count', 'embargoes'])
cmd('embargo cancel', 'A publication date withdrawn.', {
    'status': E('cancelled'), 'number': I, 'eventId': S, 'cost': COST,
}, ['status', 'number', 'eventId'])
cmd('embargo run', 'The release bot: one line per date it published (several JSON documents, one per step, as each '
    'command prints them).', {
    'status': E('published'), 'number': I, 'commit': S,
}, ['status', 'number', 'commit'])

# -- cost, maintenance, storage ---------------------------------------------------------------
cmd('cost estimate', 'What a first push of the current repository would cost.', {
    'mode': E('first_push'), 'bytes': I, 'objects': I, 'objectsCounted': ANY, 'sealed': B, 'backend': S,
    'platformStoresBytes': ANY, 'externalTargets': ANY, 'manifests': ANY, 'refUpdates': I, 'historyIndexBytes': nl(I),
    'historyIndexSkipped': ANY, 'metadataCredits': I, 'chunkCredits': I, 'depositCredits': I, 'totalCredits': I,
    'cost': COST, 'storageDeposit': COST, 'notPriced': ANY, 'upperBound': B, 'note': S,
}, ['mode', 'totalCredits', 'cost'])
cmd('cost audit', 'What an identity spent, or what a repository\'s storage holds.', {
    'mode': S, 'identityId': S, 'sinceMs': ANY, 'documentCount': I, 'totalCredits': I, 'cost': COST, 'byType': A(OBJ),
    'byRepo': A(OBJ), 'excludedTypes': ANY, 'note': S, 'scopeNote': ANY, 'chunkGapNote': ANY, 'repoId': S, 'packCount': I,
    'packBytes': I, 'platformPacks': I, 'platformBytes': I, 'externalPacks': I, 'externalBytes': I, 'depositLocked': COST,
}, ['mode'])
cmd('cost prices', 'What each kind of write costs, at most.', {
    'mode': E('per_operation_estimates'), 'operations': A(OBJ), 'note': S,
}, ['mode', 'operations'])
cmd('repack', 'The repository\'s packs combined into one.', {
    'status': E('repacked'), 'repoId': S, 'newPackHash': S, 'newManifestId': S, 'locatorManifestId': ANY,
    'newPackBytes': I, 'objectCount': I, 'newUris': SA, 'supersededCount': I, 'supersededBytes': I,
    'unnamedLivePacks': ANY, 'deletedDocuments': I, 'cost': COST,
}, ['status', 'repoId'])
cmd('reseed', 'Packs stored again where the storage policy wants them.', {
    'status': E('reseeded', 'partial'), 'repoId': S, 'target': ANY, 'targets': ANY, 'packs': ANY, 'unreadable': SA,
    'restored': ANY, 'healthy': I, 'missingLocally': ANY,
    'superseded': D('With --from-local: packs a readable repack replaces, skipped.', SA),
    'unreachable': D('With --from-local: packs whose recorded hosts do not answer, not uploaded.',
                     A(O({'packHash': S, 'hosts': SA}, ['packHash', 'hosts']))),
}, ['status', 'repoId'])
cmd('ipfs pin', 'Repository files pinned or planned, or followed repositories refreshed.', {
    'status': E('pinned', 'planned', 'unfollowed', 'refreshed'), 'repoId': S, 'profile': S,
    'plan': O({'targets': A(O({'candidates': A(O({'cid': S, 'swarmAllowed': B}, ['cid', 'swarmAllowed'])),
                                'size': I, 'sha256': S, 'what': OBJ}, ['candidates', 'size', 'sha256', 'what'])), 'notOnIpfs': I, 'membersOnlySkipped': I, 'unreadableSkipped': I, 'invalidCidsSkipped': I, 'conflictingCidsSkipped': I,
               'strangerCopiesIgnored': I, 'needsConsent': B}, ['targets', 'notOnIpfs', 'membersOnlySkipped', 'unreadableSkipped', 'invalidCidsSkipped', 'conflictingCidsSkipped', 'strangerCopiesIgnored', 'needsConsent']),
    'totalBytes': I, 'costDash': I, 'report': O({'pinned': I, 'already': I, 'failed': A(OBJ), 'bytes': I}, ['pinned', 'already', 'failed', 'bytes']),
    'repos': A(OBJ), 'failed': SA,
}, ['status'])
cmd('storage status', 'Where the repository\'s packs are stored.', {
    'repoId': S, 'packCount': I, 'ipfsGateways': SA, 'packs': A(OBJ),
}, ['repoId', 'packs'])
cmd('storage add', 'A storage profile added.', {
    'status': E('added', 'replaced'), 'profile': S, 'kind': S, 'path': S, 'unresolvedSecrets': ANY, 'warnings': ANY,
    'allowPrivateUri': B,
}, ['status', 'profile'])
cmd('storage list', 'The storage profiles.', {'path': S, 'profiles': A(OBJ), 'ipfsGateways': SA}, ['profiles'])
cmd('storage remove', 'A storage profile removed.', {'status': E('removed'), 'profile': S, 'keychain': ANY}, ['status', 'profile'])
# Managed loopback IPFS node. Pairing codes are short-lived; bearer tokens never appear.
IPFS_CONNECT = O({'link': S, 'code': S, 'expiresAt': I}, ['link', 'code', 'expiresAt'])
IPFS_NODE = O({'kuboVersion': S, 'peerId': S, 'api': S, 'gateway': S, 'origins': SA,
               'swarmPort': I, 'internalApiPort': I, 'internalGatewayPort': I,
               'service': E('manual', 'login')}, ['kuboVersion', 'peerId', 'api', 'gateway', 'origins',
                                               'swarmPort', 'internalApiPort', 'internalGatewayPort', 'service'])
cmd('ipfs up', 'A verified local IPFS node and a one-time browser connection.', {
    'node': IPFS_NODE, 'profile': S, 'connect': IPFS_CONNECT,
}, ['node', 'profile', 'connect'])
cmd('ipfs connect', 'A one-time connection code for this computer’s IPFS node.', {
    'connect': IPFS_CONNECT,
}, ['connect'])
cmd('ipfs status', 'The managed node’s owner-only status.', {
    'kuboVersion': S, 'peerId': S, 'api': S, 'gateway': S, 'swarmPort': I, 'repoBytes': I, 'recursivePins': I,
    'listenAddresses': SA, 'reachability': S, 'fix': nl(S), 'service': S, 'origins': SA, 'followed': OBJ,
}, ['kuboVersion', 'peerId', 'api', 'gateway', 'swarmPort', 'repoBytes', 'recursivePins', 'listenAddresses',
    'reachability', 'fix', 'service', 'origins', 'followed'])
for action in ('add', 'remove'):
    cmd(f'ipfs origin {action}', 'The websites allowed to connect to this node.', {'origins': SA}, ['origins'])
cmd('ipfs down', 'The managed node stopped, optionally with its data deleted.', {
    'status': E('stopped'), 'purged': B,
}, ['status', 'purged'])
cmd('ipfs ipfs', 'Output captured from the managed IPFS program.', {
    'exitCode': nl(I), 'stdout': S, 'stderr': S,
}, ['exitCode', 'stdout', 'stderr'])
none('ipfs serve', 'Long-running node supervisor; writes logs rather than a JSON result.')

cmd('storage test', 'A storage profile tried end to end.', {
    'profile': S, 'kind': S, 'ok': B, 'steps': A(OBJ), 'fixes': ANY,
}, ['profile', 'ok'])
cmd('storage use', 'Which storage profiles pushes use.', {
    'storage': D('The profiles pushes store on, comma-separated, as git config `dash.storage` holds them.', S),
    'replicas': ANY, 'platformFallback': ANY, 'scope': E('global', 'repo'), 'warnings': ANY,
    'advertisedMode': ANY, 'existingPacks': ANY,
}, ['storage', 'scope'])
cmd('storage share', 'The storage a repository’s maintainers get, set or stopped, and who has it.', {
    'status': E('shared', 'stopped'), 'repo': S, 'profiles': SA, 'epoch': I,
    'granted': SA, 'waiting': SA, 'revoked': SA,
}, ['status', 'repo', 'epoch'])
cmd('storage advertise', 'The storage the repository advertises to forks and mirrors.', {
    'status': E('advertised', 'unchanged'), 'mode': ANY, 'uris': SA, 'configDocId': nl(S),
}, ['status'])
PACK_MIRROR = O({
    'documentId': S, 'by': D('Its writer\'s identity id.', S), 'repoId': S,
    'repo': D('The repository as `owner/name`; absent when it no longer resolves.', S), 'packHash': S,
    'kind': D('1: https addresses; 2: IPFS addresses.', I), 'uris': SA, 'createdAt': I,
}, ['documentId', 'by', 'repoId', 'packHash', 'kind', 'uris', 'createdAt'])
cmd('storage mirror add', 'A pack mirror recorded.', {
    'status': E('recorded'), 'repo': S, 'packHash': S, 'uris': SA, 'documentId': S, 'cost': COST,
}, ['status', 'packHash', 'uris', 'documentId', 'cost'])
cmd('storage mirror list', 'The pack mirrors recorded for a repository, or by you (`--mine`).', {
    'mirrors': A(PACK_MIRROR),
}, ['mirrors'])
cmd('storage mirror remove', 'A pack mirror record deleted.', {
    'status': E('removed'), 'documentId': S, 'type': E('packMirror'),
}, ['status', 'documentId'])
cmd('storage sync move-key', 'Synced settings moved to a new sync key, or already under the newest one.', {
    'status': D('moved: this run moved or finished moving; current: already under the newest key, nothing written.', E('moved', 'current')),
    'identityId': S, 'keyId': I,
    'disabledKeyIds': D('The keys this run disabled; empty when an earlier run or another device already moved.', A(I)),
    'resealed': D('Slots sealed again under the new key.', SA),
    'created': D('Slots created empty under the new key.', SA),
    'shares': D('Repositories whose shared storage moved to a new epoch.', SA),
    'grantsRewritten': I, 'grantsDropped': I,
    'storedAt': D('Where this computer keeps the key; null when nothing changed.', nl(S)),
}, ['status', 'identityId', 'keyId'])
cmd('storage sync add-key', 'This computer\'s sync key: added, already current, or registered from the recovery phrase to turn sync on.', {
    'status': D('added: the identity\'s current key, now on this computer; current: already here; on: sync turned on (or a turn-on finished) with a key made from the phrase.', E('added', 'current', 'on')),
    'identityId': S, 'keyId': I, 'storedAt': nl(S),
    'registered': D('With `on`: whether this run\'s identity update added the key.', B),
    'resealed': D('With `on`: slots sealed again under the key.', SA),
    'created': D('With `on`: slots started empty under the key.', SA),
}, ['status', 'identityId', 'keyId'])

# -- webhooks, CI -----------------------------------------------------------------------------
cmd('webhook add', 'A webhook registered with a relay.', {
    'status': E('created'), 'repo': S, 'repoId': S, 'documentId': S, 'id': S, 'hookId': S, 'url': S, 'events': SA,
    'relayIdentityId': S, 'relayKeyId': ANY, 'senderKeyId': ANY, 'secretFile': nl(S), 'estimate': COST, 'cost': COST,
}, ['status', 'hookId'])
cmd('webhook list', 'The repository\'s webhooks.', {'repo': S, 'count': I, 'webhooks': A(OBJ)}, ['repo', 'count', 'webhooks'])
cmd('webhook remove', 'A webhook removed.', {
    'status': E('removed'), 'repo': S, 'hookId': S, 'deleted': ANY, 'tombstone': ANY,
}, ['status', 'hookId'])
cmd('ci runner new', 'A runner identity and key created, and enrolled.', {
    'status': E('created'), 'repo': S, 'runner': S, 'keyId': I, 'boundTo': OBJ, 'budgetCredits': I, 'expiresAt': nl(I),
    'path': S, 'enrolled': nl(S), 'alreadyEnrolled': nl(S), 'keyCost': COST, 'enrolCost': COST,
}, ['status', 'runner'])
cmd('ci runner add', 'A runner enrolled (on an organization\'s repository: the request for it).', {
    **ORG_REQUESTED, 'status': E('enrolled', 'exists', 'requested', 'done'), 'runner': S, 'documentId': S, 'id': S, 'written': B,
    'cost': COST, 'repo': S,
}, ['status', 'runner'])
cmd('ci runner list', 'The repository\'s runners.', {'count': I, 'runners': A(OBJ)}, ['count', 'runners'])
cmd('ci runner revoke', 'A runner no longer trusted (on an organization\'s repository: the request for it).', {
    **ORG_REQUESTED, 'status': E('revoked', 'not_a_runner', 'requested', 'done'), 'runner': S, 'repo': S}, ['status', 'runner'])
cmd('ci report', 'A check run reported on a commit.', {
    'status': S, 'documentId': S, 'id': S, 'name': S, 'checkStatus': S, 'conclusion': nl(S), 'headOid': S,
    'logUrl': nl(S), 'logSha256': nl(S), 'artifacts': ANY, 'artifactsLeftOut': ANY, 'leftOut': ANY, 'url': nl(S),
    'cost': COST, 'policyNote': nl(S), 'supersedes': ANY,
    'membersOnly': D('A members-only branch\'s run (`--members-branch`): what members read. `name` and `headOid` '
                     'above are what the public sees (a name only members can read, and the commit\'s blind).',
                     nl(O({'branch': S, 'name': S, 'commit': S}, ['branch', 'name', 'commit']))),
}, ['status', 'documentId', 'name'])
cmd('ci status', 'The newest check run per name on a commit. A member reads a members-only branch\'s runs too, '
    'each with `membersOnly`: its branch, the name members read (null when its log could not be opened here) and '
    'the blind `headOid` it is reported on.', {
    'headOid': S, 'checks': A(OBJ), 'url': nl(S),
}, ['headOid', 'checks'])
cmd('ci log', 'A check run\'s log: written to a file (`-o`, with `output`) or returned inline (`log`).', {
    'name': S,
    'bytes': D('Raw byte length of the downloaded log payload before UTF-8 conversion.', I),
    'output': D('Path written when `-o` is given.', S),
    'log': D('UTF-8 log text (invalid UTF-8 bytes replaced) when `-o` is omitted.', S),
}, ['name', 'bytes'], one_of=[
    ({'output': S}, ['output']),
    ({'log': S}, ['log']),
])
cmd('ci refs', 'The repository\'s live refs, their commits and who can see each. A member\'s identity reads the '
    'members-only ones too (`membersView`), by their real names and commits; a member whose key cannot read them here '
    'gets an error, never a list without them. Anyone else with an identity (a runner bot) reads the members-only '
    'branches shared with it (`sharedView`), as git lists them.', {
    'repo': S, 'visibility': E('public', 'private'), 'membersView': B,
    'sharedView': D('Whether the members-only branches shared with this reader were read (a reader outside the members of a public repository).', B),
    'shared': D('The members-only branches shared with this reader (full names), listed among the refs as members.', SA),
    'refs': A(O({'ref': S, 'tip': S, 'audience': E('public', 'members', 'private')}, ['ref', 'tip', 'audience'])),
}, ['repo', 'visibility', 'membersView', 'refs'])
cmd('ci rerun', 'A re-run of a pull request\'s checks requested.', {
    'status': E('requested'), 'pr': I, 'sha': S, 'check': nl(S), 'eventId': S, 'cost': COST,
}, ['status', 'pr', 'sha'])
cmd('ci reruns', 'The re-run requests written since a time.', {
    'since': I, 'count': I, 'requests': A(OBJ),
}, ['count', 'requests'])

BOT_MAY = D('What the bot may do: post, postMembersOnly, readOnRequest, ciMembersBranches (and abilities a later version adds).', SA)
BOT_THREADS = D('"all", or the issue and pull request numbers it may be asked about.', {'anyOf': [E('all'), A(I)]})
BOT_ASKERS = E('writers', 'maintainers')
BOT_PUSH_ENTRIES = D('The push access the notice lists: each grant\'s id (hex) and what it covers.',
                     A(O({'grant': S, 'target': D('{"prefix": ref prefix} or {"members": name hash, hex}.', OBJ)},
                         ['grant', 'target'])))
BOT_NOTICE = {
    'bot': S, 'may': BOT_MAY, 'askers': BOT_ASKERS, 'threads': BOT_THREADS,
    'processor': nl(S), 'until': nl(I), 'line': D('The access as everyone reads it.', S),
    'push': BOT_PUSH_ENTRIES,
    'notice': D('The notice\'s packManifest document ids (a private repository stores two copies).', SA),
    'packHash': S, 'cost': COST,
}
BOT_NOTICE_REQ = ['status', 'bot', 'may', 'line', 'notice', 'packHash', 'cost']
cmd('bot allow', 'A bot\'s access written: a new access notice everyone reads (and, with --push, its push grants first).',
    dict(BOT_NOTICE, status=E('allowed')), BOT_NOTICE_REQ + ['askers', 'threads'])
cmd('bot revoke', 'A bot\'s access taken away: a new access notice allowing nothing (with --push, only the push access you gave).',
    dict(BOT_NOTICE, status=E('revoked', 'pushRevoked')), BOT_NOTICE_REQ)
cmd('bot suspend', 'A bot\'s pushes suspended: a new access notice without push.',
    dict(BOT_NOTICE, status=E('suspended')), BOT_NOTICE_REQ)
cmd('bot resume', 'A suspended bot\'s pushes resumed: a new access notice listing its usable push grants.',
    dict(BOT_NOTICE, status=E('resumed')), BOT_NOTICE_REQ)
cmd('bot renew', 'A bot\'s push access renewed: a new grant per branch or prefix, and the notice listing them (or, for a suspended bot, the new grants only).', {
    **{k: v for k, v in BOT_NOTICE.items()},
    'status': E('renewed'),
    'renewed': D('The new grants (only when the bot is suspended: no notice is written).', A(O({'grant': S, 'branch': S, 'until': I}, ['grant', 'branch', 'until']))),
    'suspended': B,
}, ['status'])
BOT_PUSH = D('The bot\'s push access (null where the contract has no push grants).', nl(O({
    'suspended': B,
    'policy': D('The notice\'s push rules.', nl(O({'fastForwardOnly': B, 'deleteOwnOnly': B, 'openPrNotPush': B}))),
    'grants': A(O({'grant': S, 'prefix': nl(S), 'scope': nl(S), 'until': I, 'by': S, 'at': I,
                   'status': E('usable', 'stale', 'expired', 'granterGone', 'notABot', 'olderThanBotRow'),
                   'inNotice': B, 'renewDue': B,
                   'branchRef': D('An exact grant\'s branch, when this reader holds its key and the grant names its current key.', nl(S)),
                   'people': D('Who that branch is for now, bots left out.', nl(SA))},
                  ['grant', 'until', 'by', 'at', 'status'])),
}, ['suspended', 'grants'])))
cmd('bot list', 'Each bot\'s current access to a repository, as everyone reads it, with its push access.', {
    'repo': S, 'count': I, 'unreadable': D('Access records this reader could not read.', I),
    'bots': A(O({'bot': S, 'may': BOT_MAY, 'askers': nl(BOT_ASKERS), 'threads': nl(BOT_THREADS), 'processor': nl(S),
                 'until': nl(I), 'live': B, 'note': nl(S), 'by': nl(S), 'at': nl(I), 'line': nl(S), 'notice': nl(S),
                 'push': BOT_PUSH},
                ['bot', 'may', 'live'])),
}, ['repo', 'count', 'bots'])
cmd('bot ask', 'A bot asked to work on a pull request or issue: the request, and the letter that hands it the thread\'s members-only content as it is now.', {
    'status': E('asked'), 'bot': S, 'pr': I, 'issue': I,
    'request': D('The request\'s event id: the job.', S),
    'letter': D('The letter\'s packManifest document id, when members-only content was shared.', nl(S)),
    'documents': D('Members-only posts the letter opens (the request itself included).', I),
    'code': D('The members-only branch whose code was shared, if any.', nl(S)),
    'membersOnly': D('Whether the thread is members-only (the task is then members-only too).', B), 'cost': COST,
}, ['status', 'bot', 'request', 'documents', 'membersOnly', 'cost'])
cmd('bot jobs', 'The requests to a bot (you, or --bot) in a repository since a time.', {
    'bot': S, 'since': I, 'count': I,
    'requests': A(O({'id': S, 'number': I, 'asker': S, 'task': nl(S), 'at': I,
                     'allowed': D('Whether the bot\'s access allowed the request when it was written (a runner works only on those).', B),
                     'letter': D('Whether the asker shared the thread\'s members-only content with you.', B)},
                    ['id', 'number', 'asker', 'at', 'letter'])),
}, ['bot', 'since', 'count', 'requests'])
cmd('bot read', 'As a bot: one request\'s thread as you were given it.', {
    'request': S, 'allowed': B, 'number': I, 'asker': S, 'task': nl(S),
    'taskMembersOnly': D('Whether the task is members-only (whatever reads it has read members-only content).', B),
    'foreignPull': D('For a pull request: whether it comes from a fork or from someone outside the members (a runner works on it in public mode only); null for an issue.', nl(B)),
    'at': I, 'letter': nl(S), 'asOf': nl(I),
    'head': nl(S),
    'packs': I, 'packFiles': SA,
    'posts': A(O({'kind': E('pull request', 'issue', 'comment', 'review'), 'id': S, 'author': S, 'at': I,
                  'status': E('public', 'membersOnly', 'notShared', 'after'), 'title': nl(S), 'body': nl(S)},
                 ['kind', 'id', 'author', 'at', 'status'])),
}, ['request', 'number', 'asker', 'at', 'packs', 'posts'])

# -- search, status, doctor, import -----------------------------------------------------------
cmd('search issues', 'Issues matching a query.', {
    'repo': S, 'query': R('issueQuery'), 'notApplied': SA, 'total': I, 'count': I, 'hidden': I, 'membersOnly': I,
    'hiddenOmitted': I,
    'issues': A(O({'number': I, 'title': nl(S), 'state': E('open', 'closed'), 'author': S, 'labels': SA, 'assignees': SA,
                   'milestone': nl(S), 'createdAt': I, 'hiddenBy': R('hiddenBy')}, ['number', 'state', 'author'])),
}, ['repo', 'query', 'count', 'issues'])
cmd('search prs', 'Pull requests matching a query.', {
    'repo': S, 'query': R('pullQuery'), 'notApplied': SA, 'total': I, 'count': I, 'searchedNewest': I, 'truncated': B,
    'hiddenOmitted': I,
    'prs': A(O({'number': I, 'title': nl(S), 'state': E('open', 'closed', 'merged'), 'draft': B, 'author': S,
                'labels': SA, 'assignees': SA, 'milestone': nl(S), 'baseRefName': S, 'headRefName': nl(S),
                'createdAt': I, 'hiddenBy': R('hiddenBy')}, ['number', 'state', 'author'])),
}, ['repo', 'query', 'count', 'prs'])
cmd('search repos', 'Repositories matching a query.', {
    'count': I, 'repos': A(O({'ownerId': S, 'name': S, 'repoId': S, 'fullName': S, 'description': nl(S),
                              'visibility': E('public', 'private')}, ['ownerId', 'name', 'repoId'])),
}, ['count', 'repos'])
cmd('doctor', 'Each check of the setup, and what fixes it.', {
    'ok': B, 'network': S, 'forgeV2': nl(O({'core': S, 'collab': S, 'community': S, 'group': ANY})), 'failed': I,
    'warnings': I,
    'sections': A(O({'name': S, 'checks': A(O({'name': S, 'status': S, 'ok': B, 'detail': S, 'fix': nl(S),
                                              'autoFix': nl(S)}, ['name', 'status', 'ok']))}, ['name', 'checks'])),
    'fixesApplied': A(ANY),
}, ['ok', 'network', 'failed', 'warnings', 'sections'])
IMPORT_COUNTS = ('refs', 'packs', 'packBytes', 'issues', 'prs', 'comments', 'reviews', 'events', 'transitions',
                 'releases', 'labels', 'skipped', 'gitSkipped', 'unprovedMerges', 'assetsOmitted', 'assetsUnhashed',
                 'assetsLinked')
cmd('import', 'What an import or re-sync mirrored (the Mirror Action reads this). A run that did not finish exits '
    'non-zero and prints the same object with `error` holding the error block, so it matches error.schema.json.', {
    'status': E('ok', 'dry_run', 'partial', 'cap_exceeded', 'error'), 'network': S, 'source': S,
    'repo': O({'owner': S, 'name': S, 'id': S, 'url': S, 'created': B}, ['owner', 'name', 'id', 'url', 'created']),
    'counts': O({c: I for c in IMPORT_COUNTS}, IMPORT_COUNTS), 'estimateCredits': I, 'spentCredits': I,
    'creditsPerDash': I, 'balanceCredits': nl(I),
    'key': O({'id': nl(I), 'budgetCredits': nl(I), 'remainingCredits': nl(I), 'expiresAt': nl(I)}),
    'warnings': SA,
    'error': D('Null when the run finished; the error block when it did not (and dg exits non-zero).',
               {'anyOf': [{'type': 'null'}, S, R('error')]}),
}, ['status', 'network', 'source', 'repo', 'counts'])

# -- environments -----------------------------------------------------------------------------
ENV_SAVE = {
    'status': E('saved', 'unchanged'), 'env': S, 'audience': ANY, 'to': ANY, 'skipped': ANY, 'changes': ANY, 'id': S,
    'packHash': S, 'sizeBytes': I, 'quote': COST, 'spent': COST, 'markedChanged': ANY, 'saved': ANY, 'notSaved': ANY,
}
cmd('env ls', 'The repository\'s environments, or one environment\'s variables (names and types, not values).', {
    'environments': A(OBJ), 'hidden': ANY, 'ignored': ANY, 'env': S, 'audience': ANY, 'to': ANY, 'updatedBy': S,
    'oldFormat': ANY, 'needsSaving': ANY,
    'updatedAt': I, 'entries': A(O({'name': S, 'type': S, 'note': nl(S)})),
})
cmd('env get', 'One variable of an environment.', {'env': S, 'name': S, 'type': S, 'value': S}, ['env', 'name', 'value'])
for c, d in [('set', 'A variable set.'), ('unset', 'A variable removed.'), ('edit', 'An environment edited.'),
             ('import', 'Variables imported from a file.'), ('audience', 'An environment saved for a new audience.'),
             ('share', 'People given access to an environment.'), ('unshare', 'People\'s access to an environment taken away.'),
             ('resave', 'Environments saved again for the people their audiences cover now.'),
             ('mark-changed', 'Values saved in the old format recorded as changed where they\'re used.')]:
    cmd(f'env {c}', d, ENV_SAVE, ['status', 'env'])
cmd('env export', 'An environment written to a file. Only with `--output`: without it, `dg env export` prints '
    'the variables as a .env file, not JSON, even with `--json`.', {
    'status': E('written'), 'env': S, 'file': S, 'entries': I, 'mode': S, 'ignored': ANY,
}, ['status', 'env', 'file'])
cmd('env history', 'An environment\'s saved versions.', {
    'env': S, 'state': ANY, 'heads': ANY, 'changes': A(OBJ), 'ignored': ANY,
}, ['env', 'changes'])
cmd('env exposure', 'Who could read each of an environment\'s current values: everyone a version holding the same '
    'value was saved for, from the versions you can open.', {
    'env': S,
    'entries': A(O({'name': S, 'readers': D('Identity ids, sorted.', SA),
                    'oldFormat': D('A version saved in the old format held it too: anyone who held the members key '
                                   'could read it.', B)}, ['name', 'readers', 'oldFormat'])),
    'unopened': D('Versions of the environment you can\'t open; the people they were saved for are not counted.', I),
    'ignored': D('Changes in the repository by people who aren\'t maintainers now, which are never opened; the people '
                 'they were saved for are not counted.', I),
}, ['env', 'entries', 'unopened', 'ignored'])
cmd('ci env', 'An environment\'s values, for a CI runner it is shared with by name (what forge-runner reads).', {
    'env': S, 'id': nl(S), 'updatedBy': S, 'updatedAt': I,
    'entries': A(O({'name': S, 'type': E('secret', 'variable'), 'value': S}, ['name', 'type', 'value'])),
}, ['env', 'entries'])

# A command that prints JSON only when given one of these flags (and otherwise prints its own
# format, even with --json).
JSON_ONLY_WITH = {'env export': ['--output', '-o']}

# -- no --json output -------------------------------------------------------------------------
none('completions', 'prints a shell completion script')
none('env run', 'runs a command with the environment; its output is the command\'s')
none('api query', 'prints raw Platform documents as they are, with no `schemaVersion` (like `gh api`)')

# ---------------------------------------------------------------------------------------------
# Writing
# ---------------------------------------------------------------------------------------------


def file_of(name):
    return name.replace(' ', '-') + '.schema.json'


def schema_of(name, desc, props, req, one_of):
    schema = {
        '$schema': 'https://json-schema.org/draft/2020-12/schema',
        '$id': BASE + file_of(name),
        'title': f'dg {name} --json',
        'description': desc,
        'type': 'object',
        'properties': {'schemaVersion': {'const': VERSION}, **props},
        'required': ['schemaVersion', *req],
        'additionalProperties': True,
    }
    if one_of:
        schema['oneOf'] = one_of
    return schema


def common_schema():
    return {
        '$schema': 'https://json-schema.org/draft/2020-12/schema',
        '$id': BASE + 'common.schema.json',
        'title': 'Shapes shared by dg\'s --json output',
        '$defs': COMMON,
    }


def error_schema():
    return {
        '$schema': 'https://json-schema.org/draft/2020-12/schema',
        '$id': BASE + 'error.schema.json',
        'title': 'dg --json: a failed command',
        'description': 'Printed on stdout instead of the command\'s output when it fails. A command that '
                       'finished part of its work adds that part\'s fields beside `error`.',
        'type': 'object',
        'properties': {'schemaVersion': {'const': VERSION}, 'error': R('error')},
        'required': ['schemaVersion', 'error'],
        'additionalProperties': True,
    }


def dumps(v):
    return json.dumps(v, indent=2, ensure_ascii=False) + '\n'


def readme():
    lines = [
        '# dg `--json` output schemas',
        '',
        '<!-- Generated by docs/schemas/generate.py; edit the specs there, then run it. -->',
        '',
        f'Every `dg` command run with `--json` prints one JSON object with `"schemaVersion": {VERSION}`. '
        'The schemas here (JSON Schema draft 2020-12) describe each command\'s object. A failed command prints '
        '[`error.schema.json`](dg/error.schema.json) instead, and the shapes several commands share are in '
        '[`common.schema.json`](dg/common.schema.json). [Versioning](../VERSIONING.md#json-output) says when '
        '`schemaVersion` changes.',
        '',
        'The exit code says which schema applies: 0, the command\'s own; anything else, the error schema. A '
        'command that finished part of its work before it failed adds that part\'s fields beside `error`. '
        '`dg env export` prints JSON only with `--output`; without it, it prints a .env file.',
        '',
        '[`index.json`](dg/index.json) maps each command to its schema, for tools. The CLI end-to-end suite '
        'checks every `--json` output it captures against them (`e2e/cli/json_check.py`).',
        '',
        '| Command | Schema |',
        '|---|---|',
    ]
    for name in sorted(set(COMMANDS) | set(NO_JSON)):
        if name in COMMANDS:
            lines.append(f'| `dg {name}` | [`{file_of(name)}`](dg/{file_of(name)}) |')
        else:
            lines.append(f'| `dg {name}` | none: {NO_JSON[name]} |')
    return '\n'.join(lines) + '\n'


def index():
    return {
        'schemaVersion': VERSION,
        'commands': {n: file_of(n) for n in sorted(COMMANDS)},
        'noJson': dict(sorted(NO_JSON.items())),
        'error': 'error.schema.json',
        'jsonOnlyWith': {n: flags for n, flags in sorted(JSON_ONLY_WITH.items())},
    }


def outputs():
    out = {os.path.join(OUT, 'common.schema.json'): dumps(common_schema()),
           os.path.join(OUT, 'error.schema.json'): dumps(error_schema()),
           os.path.join(OUT, 'index.json'): dumps(index()),
           os.path.join(HERE, 'README.md'): readme()}
    for name, (desc, props, req, one_of) in COMMANDS.items():
        out[os.path.join(OUT, file_of(name))] = dumps(schema_of(name, desc, props, req, one_of))
    return out


def main():
    check = '--check' in sys.argv[1:]
    want = outputs()
    have = {os.path.join(OUT, f) for f in os.listdir(OUT)} if os.path.isdir(OUT) else set()
    stale = sorted(have - set(want))
    diff = [p for p, text in want.items() if not os.path.exists(p) or open(p, encoding='utf-8').read() != text]
    if check:
        for p in diff + stale:
            print(f'out of date: {os.path.relpath(p, os.path.dirname(HERE))}', file=sys.stderr)
        if diff or stale:
            print('run: python3 docs/schemas/generate.py', file=sys.stderr)
            sys.exit(1)
        return
    os.makedirs(OUT, exist_ok=True)
    for p in stale:
        os.remove(p)
    for p, text in want.items():
        with open(p, 'w', encoding='utf-8') as f:
            f.write(text)
    print(f'{len(COMMANDS)} command schemas, {len(NO_JSON)} commands without JSON')


if __name__ == '__main__':
    main()
