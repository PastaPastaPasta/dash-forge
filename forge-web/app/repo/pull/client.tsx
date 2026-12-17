'use client'

import { RepoScaffold } from '@/components/repo/repo-scaffold'
import { PullContent } from '@/components/repo/pull-content'
import { UpstreamRedirect } from '@/components/repo/upstream-redirect'
import { parseItemNumber, useParam, useRepoAddress } from '@/hooks/use-query-param'

export function PullClient(): JSX.Element {
  const addr = useRepoAddress()
  const number = parseItemNumber(useParam('number'))
  // `?upstream=N`: a mirrored body's `#N` (the source's number), resolved to this repo's item.
  const upstreamRaw = useParam('upstream').trim()
  const upstream = parseItemNumber(upstreamRaw)
  // Keyed by repo and number: another PR, here or in another repo, is a fresh page (its reads, its
  // refresh and just-created state), not this one's.
  const key = `${addr.repoId ?? `${addr.owner}/${addr.name}`}#${number}`
  return (
    <RepoScaffold addr={addr} rail={false}>
      {(home, reloadHome) =>
        upstreamRaw !== '' ? <UpstreamRedirect home={home} addr={addr} upstream={upstream} /> : <PullContent key={key} home={home} addr={addr} number={number} reloadHome={reloadHome} />
      }
    </RepoScaffold>
  )
}
