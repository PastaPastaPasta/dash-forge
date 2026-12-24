'use client'

import { useState } from 'react'
import { RepoScaffold } from '@/components/repo/repo-scaffold'
import { CommitContent } from '@/components/repo/commit-content'
import { useParam, useRepoAddress } from '@/hooks/use-query-param'

export function CommitClient(): JSX.Element {
  const addr = useRepoAddress()
  const oid = useParam('oid')
  const [missing, setMissing] = useState(false)
  return (
    <RepoScaffold addr={addr} browse refParam={oid} rail={false} verification={!missing}>
      {(home) => <CommitContent home={home} addr={addr} oid={oid} onMissing={setMissing} />}
    </RepoScaffold>
  )
}
