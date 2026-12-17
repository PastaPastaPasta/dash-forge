# Dash Forge mirror for GitLab CI

[`dash-forge-mirror.yml`](dash-forge-mirror.yml) is a GitLab CI template. It keeps a Forge repository in step with a GitLab project:

- **Code:** every branch and tag, on every push.
- **Issues, merge requests, labels and releases:** on a schedule, with `forge-import`.

The full walk-through, with the variables to set and what is and is not mirrored, is in [Mirror a GitLab project](../../docs/guides/mirror-a-gitlab-project.md#2-keep-it-in-sync-from-gitlab-ci).

```yaml
include:
  - remote: https://raw.githubusercontent.com/PastaPastaPasta/dash-forge/v0.4.0/integrations/gitlab/dash-forge-mirror.yml
variables:
  FORGE_REPO: dash://<owner identity id>/<repo name>
  FORGE_NETWORK: mainnet
  FORGE_VERSION: "0.4.0"
```

To run code that is not in a release, pin a commit you have reviewed in the URL and set `FORGE_SOURCE_REF: <the same commit>` instead of `FORGE_VERSION`: the job builds the tools from it (several minutes the first time). The default network is mainnet (in the v0.3.2 template and earlier it is testnet, so set `FORGE_NETWORK` explicitly); mainnet needs v0.3.0 or later, since the v0.2.0 binaries know testnet only.

| Variable | Default | Meaning |
|---|---|---|
| `FORGE_REPO` | (required) | The destination, `dash://<owner>/<name>`. Nothing runs while it is empty. |
| `FORGE_NETWORK`, `FORGE_DEVNET_NAME` | `mainnet`, empty | The network. `FORGE_DEVNET_NAME` names a devnet, with `FORGE_NETWORK: devnet`. |
| `FORGE_VERSION` | empty | A Dash Forge release to install, checked against its `SHA256SUMS`. |
| `FORGE_SOURCE_REF` | empty | A full 40-character lowercase hex dash-forge commit SHA you have reviewed, built from source when no release is set or installable. One of the two is required. |
| `FORGE_STORAGE_KIND` | `platform` | `s3` to put packs in your bucket (`FORGE_S3_ENDPOINT`, `_REGION`, `_BUCKET`, `_PUBLIC_URL`, `_PREFIX`, `_VIRTUAL_HOSTED`, and `FORGE_REPLICAS`), with the `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` variables. |
| `FORGE_PUSH_CAP` | `"0.05"` | The hard cap in DASH for one code push. A push priced above it is refused before anything is stored. |
| `FORGE_IMPORT` | `"false"` | `"true"` runs `forge-import` on scheduled and manual pipelines. Setting it is your acknowledgement (`--i-have-the-rights`) that you may publish this project, and what its contributors wrote, permanently on Dash Platform. The job logs the licence GitLab reports and warns when there is none. |
| `FORGE_SYNC` | `code,issues,prs,labels,releases` | What `forge-import` mirrors. |
| `FORGE_COST_CAP` | `"0.05"` | The hard cap in DASH for one import run. |
| `FORGE_FAIL_ON_PARTIAL` | `"false"` | `"true"` fails the import job when it ends partial (exit 4). By default a partial run is a warning. |
| `FORGE_INCLUDE_MEMBERS_ONLY` | `"false"` | `"true"` publishes issues or merge requests that are members-only on GitLab. They become public and permanent. |
| `FORGE_GITLAB_ALLOW_HTTP` | `"false"` | `"true"` allows an `http://` GitLab. |
| `FORGE_ALLOW_UNLIMITED_KEY` | `"false"` | `"true"` accepts an identity JSON file as `DASH_FORGE_KEY` (no key spending budget). Default `"false"`: only a `dfk1:` runner key. |

Secrets, all Protected (the jobs run only on protected branches and tags):

- `DASH_FORGE_KEY`: a **File** variable holding a `dfk1:` runner key (or an identity JSON file with `FORGE_ALLOW_UNLIMITED_KEY: "true"`). Any other type is refused, and its value is never printed.
- `GITLAB_TOKEN`: masked, a project access token with `read_api`.
- The S3 keys, masked.

`bash integrations/gitlab/test.sh` checks the template offline:

- It validates against GitLab's CI schema.
- It runs shellcheck on every script.
- It runs the code push from a shallow checkout against a local repository that has GitLab's hidden refs. It asserts that only `refs/heads/*` and `refs/tags/*` are pushed, and that the push is capped.
- It runs the key and install guards of `before_script`.
- It checks the rules (protected refs only, partial as a warning).
