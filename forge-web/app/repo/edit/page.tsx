import { QueryPage } from '@/components/route-loading'
import { EditFileClient } from './client'

/** `/repo/edit?owner=&name=&ref=&path=` — edit or rename an existing file in the browser. */
export default function EditFilePage(): JSX.Element {
  return (
    <QueryPage wide>
      <EditFileClient />
    </QueryPage>
  )
}
