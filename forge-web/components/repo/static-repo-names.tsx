/**
 * The repo's owner and name in the exported page. One page serves every repo (`/repo?owner=&name=`),
 * so its HTML cannot hold them: {@link RepoOwner} and {@link RepoName} are empty slots that the
 * inline {@link RepoNamesScript} after them fills from the address, as text only. React never
 * hydrates these: they are the fallback of a boundary the export leaves to the client
 * (`route-loading.tsx`). The script is allowed by its hash (`scripts/csp-hashes.mjs`).
 */

export function RepoOwner(): JSX.Element {
  return <span data-static-repo="owner" />
}

export function RepoName(): JSX.Element {
  return <span data-static-repo="name" />
}

/** @internal Exported for tests. An identity id is shortened as `ownerLabel` does. */
export const REPO_NAMES_SCRIPT = `(function(){
  var q = new URLSearchParams(location.search);
  var owner = (q.get('owner') || '').replace(/^@/, '');
  if (/^[1-9A-HJ-NP-Za-km-z]{42,44}$/.test(owner)) owner = owner.slice(0, 7) + '\\u2026' + owner.slice(-5);
  var values = { owner: owner, name: q.get('name') || '' };
  document.querySelectorAll('[data-static-repo]').forEach(function(slot){
    slot.textContent = values[slot.getAttribute('data-static-repo')];
  });
})();`

export function RepoNamesScript(): JSX.Element {
  return <script dangerouslySetInnerHTML={{ __html: REPO_NAMES_SCRIPT }} />
}
