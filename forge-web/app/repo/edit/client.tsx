'use client'

import { FileEditor } from '@/components/repo/file-editor'
import { RepoScaffold } from '@/components/repo/repo-scaffold'
import { useParam, useRepoAddress } from '@/hooks/use-query-param'

export function EditFileClient(): JSX.Element {
  const addr = useRepoAddress()
  const path = useParam('path')
  const refParam = useParam('ref')
  return (
    <RepoScaffold addr={addr} browse refParam={refParam} rail={false}>
      {(home, reload) => <FileEditor mode="edit" home={home} addr={addr} refParam={refParam} initialPath={path} reload={reload} />}
    </RepoScaffold>
  )
}
