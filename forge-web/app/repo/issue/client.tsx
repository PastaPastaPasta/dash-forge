'use client'

import { RepoScaffold } from '@/components/repo/repo-scaffold'
import { IssueContent } from '@/components/repo/issue-content'
import { UpstreamRedirect } from '@/components/repo/upstream-redirect'
import { parseItemNumber, useParam, useRepoAddress } from '@/hooks/use-query-param'

export function IssueClient(): JSX.Element {
  const addr = useRepoAddress()
  const number = parseItemNumber(useParam('number'))
  // `?upstream=N`: a mirrored body's `#N` (the source's number), resolved to this repo's item.
  const upstreamRaw = useParam('upstream').trim()
  const upstream = parseItemNumber(upstreamRaw)
  // Keyed by repo and number, as the PR page: the same number in another repo is a fresh page.
  const key = `${addr.repoId ?? `${addr.owner}/${addr.name}`}#${number}`
  return (
    <RepoScaffold addr={addr} rail={false} refs="default">
      {(home) => (upstreamRaw !== '' ? <UpstreamRedirect home={home} addr={addr} upstream={upstream} /> : <IssueContent key={key} home={home} addr={addr} number={number} />)}
    </RepoScaffold>
  )
}
