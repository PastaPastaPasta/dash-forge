import { QueryPage } from '@/components/route-loading'
import { NewFileClient } from './client'

/** `/repo/new?owner=&name=&ref=&path=` — create a new file in the browser (including on empty repos). */
export default function NewFilePage(): JSX.Element {
  return (
    <QueryPage wide>
      <NewFileClient />
    </QueryPage>
  )
}
