'use client'

import { useRef } from 'react'
import { RepoScaffold } from '@/components/repo/repo-scaffold'
import { PullContent } from '@/components/repo/pull-content'
import { UpstreamRedirect } from '@/components/repo/upstream-redirect'
import type { FoundRepo } from '@/hooks/use-repo'
import { readPullAhead } from '@/lib/view/pull-ahead'
import { parseItemNumber, useParam, useRepoAddress } from '@/hooks/use-query-param'

export function PullClient(): JSX.Element {
  const created = useParam('created') !== ''
  const opened = useRef<string | null>(null)
  const addr = useRepoAddress()
  const number = parseItemNumber(useParam('number'))
  // `?upstream=N`: a mirrored body's `#N` (the source's number), resolved to this repo's item.
  const upstreamRaw = useParam('upstream').trim()
  const upstream = parseItemNumber(upstreamRaw)
  // Keyed by repo and number: another PR, here or in another repo, is a fresh page (its reads, its
  // refresh and just-created state), not this one's.
  const key = `${addr.repoId ?? `${addr.owner}/${addr.name}`}#${number}`
  // Not behind a PR already on the page (its home is only being re-checked), nor for one just
  // created here, which a node may not have yet.
  const readAhead: FoundRepo = (sdk, repo, network) => {
    if (opened.current !== key && upstreamRaw === '' && !created) readPullAhead(sdk, repo, number, network)
  }
  return (
    <RepoScaffold addr={addr} rail={false} onFound={readAhead}>
      {(home, reloadHome) => {
        opened.current = key
        return upstreamRaw !== '' ? <UpstreamRedirect home={home} addr={addr} upstream={upstream} /> : <PullContent key={key} home={home} addr={addr} number={number} reloadHome={reloadHome} />
      }}
    </RepoScaffold>
  )
}
