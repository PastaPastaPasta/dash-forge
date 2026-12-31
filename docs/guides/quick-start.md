# Quick start

This guide takes you from nothing to a repository on Dash Forge that you can clone, push to and browse on the web. It uses **mainnet**, where DASH is real money. The amounts are small: you fund an identity with about 0.05 DASH, and a repository costs about 0.0024 DASH to create.

You will:

1. [Install `dg` and `git-remote-dash`](#1-install)
2. [Get a Dash identity](#2-get-an-identity)
3. [Sign in](#3-sign-in)
4. [Choose where your code is stored](#4-choose-where-your-code-is-stored)
5. [Publish a repository with `dg init`](#5-publish-a-repository)
6. [Push](#6-push)
7. [View it on the web](#7-view-it-on-the-web)

Replace every `<…>` placeholder in the commands with your own value before running them; the shell reads a bare `<` or `>` as a redirection.

Allow about 15 minutes. Most of it is waiting for the network to confirm your identity (or, if you build from source, the first build).

> **Which network?** The commands use **mainnet**, and the web app is [forge.dashhq.org](https://forge.dashhq.org). Each command that chooses a network names it (`--network mainnet`), which also records it as your default. [Networks](../networks.md) has the details.
>
> **Try it for free on testnet.** Testnet works the same way, with free test DASH, and the network can be reset. Use `--network testnet` in place of `--network mainnet` in the sign-in commands (`dg auth new --network testnet`, `dg auth login --network testnet`), `git clone -c dash.network=testnet dash://<owner>/<repo>` for a clone, and fund the identity from the [Dash testnet faucet](https://faucet.testnet.networks.dash.org) or [faucet.thepasta.org](https://faucet.thepasta.org). The web app is [testnet-forge.dashhq.org](https://testnet-forge.dashhq.org). To sign in there with your wallet, install the `-testnet.apk` from [DashPay for Android 12.1.0](https://github.com/dashpay/dash-wallet/releases/tag/v12.1.0).

---

## 1. Install

You need two programs on your `PATH`:

- `dg`: the command-line tool, shaped like GitHub's `gh`;
- `git-remote-dash`: the git remote helper. Git runs it whenever a URL starts with `dash://`.

You also need **git 2.44 or newer**. An older git works for most repositories, but refuses to clone a history with a malformed author or committer line ([E511](../errors.md#e511)).

### Prebuilt binaries (Linux and macOS)

This one line installs the latest release's checksum-verified binaries into `~/.local/bin`:

```sh
curl -fsSL https://raw.githubusercontent.com/PastaPastaPasta/dash-forge/master/install.sh | sh
```

The latest release, v0.3.2, works on mainnet and testnet, with testnet as its default network.

[INSTALL.md](../INSTALL.md) covers what the script checks (the SHA-256, and the build attestation when `gh` is installed), manual downloads, Windows (WSL), `cargo binstall`, and pinning a version.

### Build from source

Install the pinned Rust toolchain with rustup and use `protoc` 25 or newer. On Linux you also need a C compiler, `clang`, `pkg-config` and the OpenSSL headers. [Building from source](../BUILDING.md) lists the packages.

```sh
git clone https://github.com/PastaPastaPasta/dash-forge && cd dash-forge
cargo install --locked --path crates/dg
cargo install --locked --path crates/git-remote-dash
```

`cargo install` puts both binaries in `~/.cargo/bin`, which rustup already added to your `PATH`.

### Check the install

```sh
dg --version
dg doctor
```

`dg doctor` checks the toolchain, your identity, the network, the contracts, your storage profiles and your git config. On a fresh install it warns (`!`) that no identity is configured, and exits 0: nothing is broken. Signing in, in the next step, fixes that. `dg` on its own lists the first steps (in v0.3.2, all the commands).

---

## 2. Get an identity

A Dash Platform **identity** is your account on Forge. It holds your keys and your credit balance. Nobody issues it to you: you create it yourself by locking some Dash. [Identity and keys](identity-and-keys.md) explains what it is.

**Forge never funds or creates identities for you.** Create one from the terminal:

```sh
dg auth new --network mainnet
```

1. `dg` shows a **12-word recovery phrase**. Write the words down, in order, and keep them offline: they are the identity, and nobody can recover it without them. It asks you to type three of them back. The words are shown only in a terminal. Scripted, piped or in CI, `dg auth new` never prints them: pass `--backup-file <new file>` and they go only to that file (0600, sealed under a passphrase, `DASH_FORGE_PASSPHRASE` without a terminal or with `--json`). Without that flag it refuses before it creates anything.
2. It shows a deposit address as a QR code and as text. Send 0.05 DASH of real money to it from any Dash wallet. There is no faucet on mainnet. A repository costs about 0.0024 DASH. `dg` locks **everything** the address receives into the identity's credits, so send only what you want to spend on Forge.
3. `dg` waits for the deposit, locks it, registers the identity, and stores a **limited key** for this computer in your OS keychain: it can spend at most 0.25 DASH, only on Forge, for 180 days. The master key is not stored anywhere.

```
✓ identity ExampLeidentityExampLeidentityExampLeidentEx created on mainnet
  key #5: limited, 0.25 DASH budget, only on Dash Forge, expires in 180 day(s)
  stored in macOS Keychain (dash-forge/mainnet/ExampLeidentityExampLeidentityExampLeidentEx)
  balance 0.0499 DASH
```

`dg` proves the deposit with an InstantSend lock when it can, which takes seconds, and otherwise with a chain lock, which takes a few minutes. If `dg` is interrupted, `dg auth new --resume` continues with the same deposit address.

**Other ways in.** All of these derive the same keys from the same 12 words, so an identity made in one opens in the others:

- **In the web app**: on [forge.dashhq.org](https://forge.dashhq.org), **No DashPay yet? Get it first** under the wallet tile leads newcomers to DashPay, to create the identity in the wallet and sign in with it. Creating in the page is under **Other ways to sign in → Advanced**: it shows 12 words, checks three of them, protects this browser's key with a passkey or a passphrase, and shows a deposit QR code. One registration creates the identity and a limited key for this browser.
- **With the Dash bridge**: <https://bridge.thepasta.org/?network=mainnet>, then **Download Key Backup**.

To sign the *browser* in with an identity you already have, choose **Sign in → Use my Dash wallet** (scan a QR code with DashPay and approve once for all of Forge). [Identity and keys](identity-and-keys.md#signing-in-with-the-dash-wallet-app-what-works-today) says which wallets and networks work, and the caveats.

---

## 3. Sign in

`dg auth new` signs you in. If you already have a mainnet identity, you can sign in with its recovery phrase without an Android phone. For a bridge backup, give `dg` the path to the downloaded identity file instead.

```sh
dg auth login --mnemonic --network mainnet
# or: dg auth login --network mainnet /path/to/identity.json
```

If your identity is in DashPay, use `dg auth login --network mainnet --wallet`. It prints a QR code (and the same request as a `dashpay://connect` link). Scan it in DashPay (**More → Tools → Connections → Scan QR**) and approve: the wallet adds a limited key to your identity, and `dg` shows the identity and asks you to confirm it before storing the key. The recovery phrase and the master key stay on the phone. [Signing in from the terminal with DashPay](identity-and-keys.md#signing-in-from-the-terminal-with-dashpay) has the details.

With an identity file or recovery phrase, `dg` asks before it registers a key:

```
Registering a limited key for this computer on ExampLeidentityExampLeidentityExampLeidentEx (mainnet):
  it can spend at most 0.25 DASH, only on Dash Forge, until it expires in 180 day(s)
  one identity update, ~0.0005 DASH; the master key signs once and is not stored
Register the key? [y/N] y
✓ signed in as ExampLeidentityExampLeidentityExampLeidentEx on mainnet
  key #6: limited, 0.25 DASH budget, expires in 180 day(s)
  with encryption key #4: private repositories you are a member of open with it
  stored in macOS Keychain (dash-forge/mainnet/ExampLeidentityExampLeidentityExampLeidentEx)
  balance 0.0494 DASH
  the identity file is no longer needed here; keep it (or the words) offline
```

The prompt defaults to no, so pressing Enter alone declines: type `y`. The quote is an upper bound: on a Platform v5 test network the update was charged about 0.00047 DASH. Without a terminal (a script), `dg` stops with [E802](../errors.md#e802) and writes nothing; add `--yes` once you have checked the estimate.

The identity file's master key signs one update that registers a limited key for this computer, and `dg` stores only that key, with your identity's encryption key beside it for private repositories (never the master key). Afterwards put the identity file somewhere offline. `dg` records the identity and the network as defaults, and `git push` reads the same stored key, so neither needs flags or `DASH_FORGE_KEY`. Where there is no OS keychain (a container, Linux without Secret Service), the key goes to a passphrase-sealed file instead; over SSH, set `DASH_FORGE_NO_KEYCHAIN=1` to get the same.

With a sealed key file, `dg` asks for the passphrase when it first needs the key. On Linux the file then stays unlocked for 15 minutes after its last use, in that login session only, so the next `dg` commands and `git push` don't ask again; `dg auth lock` locks it at once ([how it works](identity-and-keys.md#a-sealed-key-file-stays-unlocked-for-a-while)). On other systems, or where the kernel keyring is not available (some containers), each command that signs asks once:

- `dg init` and the other `dg` commands that push ask once, then hand the unlocked key to the `git push` they run. The key goes through a private pipe, never an environment variable or the command line.
- A plain `git push` asks on the terminal, once per push.
- Without a terminal (a GUI git client, a cron job) the push stops with [`E303`](../errors.md#e303) before anything is written. Its message names the ways out: run it in a terminal, keep the key in the OS keychain, or set `DASH_FORGE_PASSPHRASE` (or a [`dfk1:` key](identity-and-keys.md)) for scripts.

**Which network?** `dg` checks `--network` first, then the clone's local or worktree `dash.network` for commands that use the current repository, then `config.toml`, `DASH_FORGE_NETWORK` and the network recorded in your key. Plain `git clone` and `git push` check `DASH_FORGE_NETWORK` first, then `dash.network` at any git config scope, then `config.toml`. A global `dash.network` applies only to plain git. `dg` warns when a higher setting overrides the network in the environment. When nothing names a network, a `dg` newer than v0.3.2 uses mainnet and v0.3.2 uses testnet. When `dg` runs git for you, it passes its chosen network to git.

Inside a clone, commands that leave out the repository use the clone's (`dg issue list`, `dg pr view 3`, `dg issue label 3 add bug`, `dg release download v1.0`), as `gh` does; `-R <owner>/<name>` names another one. In a clone of a fork, `dg pr create` opens the PR in the fork's parent.

Then check everything:

```sh
dg auth status      # identity, key, budget left, expiry, balance, where the key is stored
dg doctor --fix     # free, local fixes only: file modes and config directories
```

`git push` has a cost guard that is on by default: a push estimated above 0.05 DASH asks before it uploads the pack. Small pushes usually go through. Storing a megabyte of packs on Platform costs enough to trigger the prompt. `dg doctor` shows the guard in its `cost guard` row. `dg doctor --fix` only makes local fixes and never spends anything.

Your identity id is the long base58 string, such as `ExampLeidentityExampLeidentityExampLeidentEx`. You will use it in repository addresses. A DPNS username is optional: `dg auth name register <label>`. It needs your identity's master key once, so pass the identity file with `--master <file>` or type the 12-word recovery phrase when asked; the limited key `dg auth login` stored cannot sign it. `dg` shows the registration price before you confirm. Names work everywhere a repository address does: `forge.dashhq.org/alice/project`, `git clone dash://alice/project` and `dg … alice/project`.

---

## 4. Choose where your code is stored

Forge hosts nothing, so you decide where the pack bytes (the git objects) live. Platform always keeps the small signed pieces: the manifest with each pack's SHA-256, and the ref updates. [Costs](costs.md) has the measured figures.

| Option | Cost | |
|---|---|---|
| Your S3-compatible bucket ([how](bring-your-own-storage.md#an-s3-compatible-bucket)), for example a store on [your own NAS](home-nas-storage.md) | about 0.004–0.0055 DASH per push on Platform, plus your provider's bill, if any | recommended |
| Your IPFS node (kubo) | the same on Platform | |
| Dash Platform | about **0.004–0.011 DASH** for a small push (the top of the range when it moves the default branch), plus about **0.33 DASH per MiB** (the tools quote up to 0.39), permanently | no account needed; fine for tiny repositories |

**From the terminal**, `dg storage add` with no arguments asks for each value and tests the storage as it goes, printing the fix for anything that fails (usually CORS). For the secret access key it offers to paste it, hidden, into your OS keychain. Where there is no keychain (`DASH_FORGE_NO_KEYCHAIN=1`, which is what you want over SSH, or a container) it says so and leaves two choices: an environment variable that holds the secret (`env:R2_SECRET_ACCESS_KEY`; export it where `dg` and `git push` run), or a keychain entry that already exists. A scripted `--secret-access-key` takes one of those two references, never the secret itself ([E501](../errors.md#e501)):

```sh
dg storage add            # e.g. a profile named r2-main; offers to make it your default
dg storage test r2-main   # re-run the checks at any time
```

**In the browser**, open **Settings → Storage** (`/settings/storage`) in the web app. The wizard has the same providers, tests them from the page (so it checks what the browser will actually do), and keeps the credentials encrypted in this browser's vault. Browser storage settings are used for everything the web app uploads: a merge's pack, a commit the browser makes to a pull request's branch (applying suggestions, "Update branch"), and release assets. `git push` uses `dg`'s profiles.

After a sign-in with your Dash wallet (web or `dg auth login --wallet`; `dg` on mainnet from v0.3.2), storage profiles also [follow your identity](identity-and-keys.md#settings-that-follow-your-identity) to every browser and `dg` where you sign in with the wallet.

[Bring your own storage](bring-your-own-storage.md) has the provider-by-provider setup and the flags for scripts.

---

## 5. Publish a repository

Inside the git repository you want to publish:

```sh
cd my-project
dg init                   # = dg repo create --push, for this directory
```

```
Creating Exam…/my-project on mainnet
  repo + maintainer + config     ~0.002 DASH
  members-only content           ~0.0011 DASH   (your key; --no-members-only to skip)
  packs → r2-main (1 of 1 must confirm); Platform: manifest + refs only
  (storage: git config dash.storage; recorded in the repository's public config, which readers and the web follow; `--storage <profile|platform>` records another)
Proceed? [Y/n] y
✓ created  https://forge.dashhq.org/Exam…/my-project
✓ remote 'origin' → dash://Exam…/my-project
✓ git config dash.storage=r2-main
dash: Exam…/my-project ← main (8f3e2a1, 312 objects, 1.2 MiB)
dash: storage      → r2-main · Platform stores manifest + refs only, est 0.0066 DASH
dash: r2-main      ████████████████ 1.2 MiB  verified   0.4 s
dash: platform     manifest 4 · refUpdate 1     est 0.0066 DASH
dash: stored pack 6ce98e05facd (1.2 MiB, 312 objects)
dash: pack 6ce98e05facd (1.2 MiB) stored on r2-main (1 verified)
dash: updated main → 8f3e2a1
dash: history index published (full, 42 paths, 1 commit)
dash: done · Platform charged ≈0.0052 DASH · remaining 0.0418 DASH · https://forge.dashhq.org/Exam…/my-project
To dash://Exam…/my-project
 * [new branch]      main -> main
branch 'main' set up to track 'origin/main'.
✓ main → 8f3e2a1   this push ~0.0052 DASH
  total ~0.0076 DASH (create ~0.0024 DASH + push ~0.0052 DASH) · balance 0.0418 DASH
Open it: https://forge.dashhq.org/Exam…/my-project
```

(A first push to your own bucket; the size and paths are illustrative. The DASH amounts are real money on mainnet, and `dg` quotes each one before you confirm. See [Costs](costs.md).)

A repository is three small documents in Forge's shared contracts: the `repo` itself, your `maintainer` membership, and the first `config`. The quote before you confirm is an upper bound; the measured cost is printed afterwards. Members-only content (below) is on by default, so a default `dg init` creates for about 0.0024 DASH. See [Costs](costs.md).

What it does, in order:

- **Picks the storage before spending anything**: `--storage <profiles>` (comma-separated; `platform` is built in), else `dash.storage` from git config (this repository's, then your global one), else your only storage profile (a Dash Platform profile `dg storage add` saved counts when you have no other). With none, a terminal offers a picker; otherwise it stops with [E508](../errors.md#e508), prices what Platform storage would cost for this repository, and tells you to run `dg storage add` first or pass `--storage platform` to accept that price. Nothing is written.
- **Checks everything else that could refuse**: the identity loads, this is a git repository ([E206](../errors.md#e206) otherwise), the remote name is free, HEAD is on a branch, and every storage secret resolves. Nothing is created when any of these fails.
- **Creates the repository**, named after the directory unless you pass `--name` (`dg repo create <name>`). Its first config records where the packs live, so readers and the web app know where to look. It also protects the default branch and every tag: only maintainers can push to the default branch or create and move tags, and writers propose changes with pull requests. Pass `--no-protect` to leave both open, or change it later with `dg repo protect`.
- **Turns on members-only content**, so members can post comments, reviews and issues only members can read, while everyone can still see that something was posted, by whom and when. It sets up your key for the repository (about 0.0011 DASH). Pass `--no-members-only` to skip it; a maintainer can turn it on later with `dg repo members enable` ([Members-only content](../security/audiences.md#turn-on-members-only-content)). If your identity file has no encryption key, the plan says it stays off and how to add one. If setting it up fails, the repository is still created, and `dg` warns and prints the fix: `dg repo members enable <owner>/<repo>`. Imports, mirrors and forks don't turn it on.
- **Adds the remote** `origin` (`--remote <name>` for another). If `origin` already points somewhere else it stops ([E206](../errors.md#e206)) rather than changing it.
- **Writes this repository's git config**: `dash.storage` (and `dash.replicas` with `--replicas`), plus `dash.network` / `dash.devnetName` when `git push` would otherwise pick a different network than `dg`. From now on a plain `git push` goes to the same place.
- **Pushes the current branch** with `-u`, unless the branch already tracks another remote: an existing GitHub `origin` stays the upstream when the Forge remote is `--remote forge`. A repository with no commits yet is created and configured, and the push is skipped.

It is safe to run again: an existing repository is reused (nothing written), a matching remote is left alone, and an up-to-date branch pushes nothing. `--yes` skips the question (and the push's cost guard); `--json` prints one object with `repoId`, `remoteUrl`, `webUrl`, `storage`, the pushed branch and commit, and the costs.

`dg repo create <name>` without `--push` only creates the repository and prints the `dg init` line with the same network and storage (`--remote` needs `--push`). A re-run of `dg init` without `--name` takes the name from an existing `dash://` remote of yours, so it finds the same repository.

Names are 1–63 characters: lowercase letters, digits, `.`, `_` and `-`, starting with a letter or digit. A directory name is folded to that form (`My Project` → `my-project`).

You can also create a repository in the web app (**New → Repository**, with a cost preview). Under **Public**, **Turn on members-only content now** is ticked; untick it to skip. It needs your encryption key in the browser. On the empty repository page, copy the command under **Push an existing repository** and run it in your local repository. Leave the page open: it shows your code when the push arrives. If it has been open for over an hour, reload it.

---

## 6. Push

After `dg init`, pushing is plain git:

```sh
git push
```

With a passphrase-sealed key (no keychain), `git push` asks for the passphrase on the terminal, unless the file is still unlocked ([§3](#3-sign-in)).

For an empty Forge repository, the web page gives you a command that adds a remote named `forge` using the repository ID, then pushes the current commit to the default branch. Your local branch name, `origin` and upstream stay unchanged.

**Already connected or retrying a push?** Check `git remote -v` first. Verify the push URL points to this repository. Run only the second command after `&&`, replacing `forge` with the existing remote’s name. This keeps its storage and spending settings, including `remote.<name>.dashConfirm` and `remote.<name>.dashCostWarnThreshold`.

```sh
git remote add forge dash://<repository-id> && git -c dash.network=testnet push forge HEAD:refs/heads/main
```

This example uses testnet and `main`. The page fills in the ID, network and branch. If `forge` already exists, the command stops before pushing. If it belongs to another repository, choose an unused name in both places. If you have set `DASH_FORGE_NETWORK`, it takes precedence over the Git setting.

Anyone can clone a public repository without an identity: `git clone dash://<owner>/<repo>` reads refs and packs anonymously (`<owner>` is the identity id or DPNS name). Pushing needs your key. On a computer where `dg` has recorded no network, name it in the clone, which keeps it in the clone's git config:

```sh
git clone -c dash.network=mainnet dash://<owner>/<repo>
```

Without git-remote-dash, a public repository also clones with plain git from dashhq's read-only mirror: `git clone https://git-forge.dashhq.org/<owner>/<repo>.git` (testnet: `testnet-git-forge.dashhq.org`). That mirror is one server run by dashhq, so it is centralized; `dash://` needs no server. [Plain git clones](../FAQ.md#can-i-clone-with-plain-git) has the details.

The repository page's **Clone** box shows this command, with the network filled in.

Or start from an empty clone. `dg repo clone` runs `git clone`, records the network in the clone and puts an empty one on the repository's default branch:

```sh
dg repo clone <your identity id>/my-project
cd my-project
git switch -C main                  # needed after a plain git clone, or with dg v0.3.2
echo "# my-project" > README.md
git add README.md && git commit -m "first commit"
git push -u origin main
```

The helper prints what it will store, and where, before it pays for anything. It ends with what Platform charged:

```
dash: Exam…/my-project ← main (8f3e2a1, 3 objects, 245 B)
dash: storage      → r2-main · Platform stores manifest + refs only, est 0.0058 DASH
dash: r2-main      ████████████████ 245 B  verified   0.2 s
dash: platform     manifest 4 · refUpdate 1     est 0.0058 DASH
dash: history index published (full, 3 paths, 2 commits)
dash: done · Platform charged ≈0.0040 DASH · remaining 0.0378 DASH · https://forge.dashhq.org/Exam…/my-project
```

(The numbers are illustrative. Yours depend on the size of the push; a later push costs a little less than the first, and the estimate is an upper bound. See [Costs](costs.md).)

A repository without `dash.storage` stores its pack bytes on Dash Platform, which costs about **0.33 DASH per MiB** measured (`git push` quotes up to 0.39, an upper bound; [Costs](costs.md)). A push asks before it spends more than 0.05 DASH, and before it stores more than 1 MiB on Platform when `dash.storage` is unset (a pack stored on Platform cannot be deleted). To choose another threshold, or turn it off:

```sh
git config --global dash.costWarnThreshold 0.1
git config --global dash.costWarnThreshold off
```

Everything else is plain git: branches, tags, force-push, `git fetch`, `git clone --filter=blob:none`. Shallow clones (`--depth`) are not supported and fail with [E205](../errors.md#e205).

### jj

jj pushes and fetches through `git-remote-dash` like git does, in colocated and non-colocated repositories. With an owner given as a DPNS name, `jj git clone dash://alice/project` just works.

An identity id is different: `jj git clone` and `jj git remote add` store the URL with its owner in lower case, and an identity id is case-sensitive, so they fail with [E102](../errors.md#e102). Add the remote with git instead, then fetch with jj:

```sh
jj git init                                   # colocated: the git directory is .git
git remote add origin dash://<identity id>/<name>
jj git fetch
jj bookmark track main@origin
jj new main
```

In a non-colocated repository (`jj git init --no-colocate`), add the remote with `git --git-dir=.jj/repo/store/git remote add origin …`. `jj git remote list` then shows the owner in lower case, but jj passes git the URL as stored, so pushes and fetches work.

### Secrets in a push

Anything pushed to a public repository stays public, even after you delete it. So before it signs or stores anything, `git push` checks the files the push publishes for the first time, in every new commit and not only the last one.

It **refuses** a branch or tag that adds one of these, with [E807](../errors.md#e807):

- a `.env` file that sets a value: `.env`, `.env.local`, `.env.production` and the like, in any folder and in any letter case, even in a test folder. Names ending in `.example`, `.sample` or `.template` are fine.
- a PEM private key (`-----BEGIN … PRIVATE KEY-----` with a key inside)
- an AWS access key ID together with its secret
- a GitHub or GitLab token whose built-in checksum is valid

The v0.3.2 helper warns about WIF keys and has no specific check for Forge keys or recovery phrases. To refuse the three formats below, use a `git-remote-dash` newer than v0.3.2 ([build from source](#build-from-source) until the next release).

- a Dash Forge secret key (`dfk1:`, `dfrk1:`, or `fue1:`)
- a Dash or Bitcoin private key in WIF form whose checksum is valid
- a 12- or 24-word English BIP-39 recovery phrase in lowercase on one line, with spaces between the words and a valid checksum

It **warns** and pushes anyway for:

- a direnv `.envrc` that sets a variable
- a value that looks random, assigned to a name like `API_TOKEN` or `password`
- a GitHub or GitLab token it cannot verify
- a private key, AWS key, token, Forge key, WIF, or recovery phrase that would be refused, when it is in a `test`, `tests`, `testdata` or `fixtures` folder or a colocated test file (`*.test.*`, `*.spec.*`, `*_test.*`, `*_tests.*`, `test.*`, `tests.*`) — test keys are common there; a `.env` is not
- anything that would be refused, when it is only in history older than the repository on Forge: commits made more than a day before you created the repo, or anything `forge-import` mirrors

```
$ git push origin main
dash: warning: .envrc is a direnv file that sets variables [46511bb6536b]
dash: warning: test/key.pem line 1 holds a private key (test folder) [b43e53f5c2b3]
dash: these are warnings only. To silence one, add its fingerprint to .forge/secret-scan-allow.
dash: possible secret: .env looks like a secret file (added in 7ecba60) [fd503e94fe13]
dash: error: refs/heads/main adds .env, which looks like a secret file        [E807]
dash:   cause: nothing pushed to a public branch can be taken back
dash:   fix:   keep .env out of git: `git rm --cached .env`, add it to .gitignore, then amend or rebase the commits that added it
dash:   or:    push with -o allow-secret=fd503e94fe13 if you're sure
dash:   or:    add the fingerprint to .forge/secret-scan-allow and commit it
dash:   note:  checked before anything was signed or stored: these refs were not pushed
 ! [remote rejected] main -> main (possible secret in new files)
```

Only the refused branch or tag is held back. The rest of the push goes ahead.

The code in brackets is the finding's **fingerprint**. It names that secret in that file. It is a short hash, so treat it as public, but for a tiny file or a short value someone could guess the content from it. To push a finding you've checked, pass its fingerprint for this push:

```sh
git push -o allow-secret=fd503e94fe13 origin main
```

To allow it for good, commit a `.forge/secret-scan-allow` file. Each line is a fingerprint or a path, and `#` starts a comment:

```
fd503e94fe13      # the demo .env, holds no real keys
# revoked example keys: still shown, never refused
docs/examples/**/*.pem
```

- A **fingerprint** allows that one finding: it is neither refused nor shown again.
- A **path** only turns a refusal into a warning. Every finding under it is still printed on each push, so a broad path can't hide a secret nobody has looked at.

Paths match from the repository's root: `.env` is the root `.env` only, and `config/*.env` is a file in `config`. Start with `**/` to match at any depth (`**/*.pem`). `*` stays within a folder, `**` crosses folders, and a folder's path covers everything in it. Each branch or tag is checked against the allow file at its own tip.

The check is a safety net, not a guarantee: it knows a handful of formats, and it never runs on a private repository, whose content is encrypted. Keep secrets out of git altogether: an [environment](environments.md) keeps a `.env`'s values encrypted for your maintainers or members, outside git (`dg env import .env --env dev`, then `dg env run --env dev -- <command>`).

---

## 7. View it on the web

Open the link from the push's last line. Short links work too: `https://forge.dashhq.org/<owner id>/my-project` (`testnet-forge.dashhq.org` on testnet).

The web app has no server behind it. Your browser reads the repository straight from Dash Platform, checks the Platform proofs, and re-hashes every file it shows. The **Verification** card in the right-hand rail says what was checked, including whether the quorum keys the proofs rest on agreed with a second source. [Verify Forge](verify-forge.md) explains it.

Browsing, cloning and downloading a branch as a zip (up to 100 MB, built in your browser) are free and need no sign-in. So is [code search](#search-the-code).

### Search the code

Every repository page has a **Search code** box (press `/` inside a repository). It searches the content and paths of the files on the branch or tag you are viewing, with GitHub's code search syntax: `word other` (every word), `"exact phrase"`, `/regular expression/`, `NOT word` or `-word`, `path:src/net` or `path:*.cpp`, `language:cpp`, `content:word` (content only) and `case:yes`. Qualifiers that need more than one repository (`repo:`, `org:`) and `OR` are reported as not applied.

There is no search server. The first search of a branch reads each of its text files once from the repository's storage, checks each against its id, and keeps them in your browser (IndexedDB). After that, every search runs in your browser and sends no request; a later commit re-reads only the files that changed. A small repository is indexed at once. A larger one shows how much it will read and asks first. The page lists what the index leaves out:

- binary files, symlinks and submodules;
- files over 384 KiB;
- anything past 100 MiB of text (clone the repository and use `git grep` instead).

A **large repository** (over 2,000 files, or 16 MiB stored) is indexed on its default branch only, and one index is kept. For `dashpay/dash`, indexing `develop` reads about 25 MiB (4,398 files, 45 MiB of text) and takes about 35 seconds. A private repository's index is kept in memory for the tab only, never on disk. Your browser keeps up to 256 MiB of indexes across repositories and drops the least recently used first.

To file an issue, review a pull request or star a repository from the browser, choose **Sign in**. **Use my Dash wallet** has your wallet add a limited key for this browser; your recovery phrase or identity file can register one instead (the master key is used once and not stored). The key spends only on Forge, 0.05 DASH for 90 days by default, and the browser keeps it encrypted. [Identity and keys](identity-and-keys.md#limited-keys) explains the options.

---

## Next steps

- [Move a project from GitHub or GitLab](moving-from-github.md), or [mirror a GitHub repository](mirror-a-github-repo.md) so it can't be taken down.
- [Collaborate](collaborating.md): members, issues, pull requests, merges, releases.
- [Identity and keys](identity-and-keys.md): backups, recovery, and keeping keys out of web pages.
- [Costs](costs.md): what each action costs, and what comes back.
- [FAQ](../FAQ.md), and [Limits](../limits.md) for what is too big or too many.

If something fails, the error names a code such as `[E301]`. [My first push failed](first-push-troubleshooting.md) covers the usual ones, and [docs/errors.md](../errors.md) explains each code and its fix.
