import Link from 'next/link'
import { PRIVATE_REPOS_SETTINGS } from '@/lib/settings-links'

export function PrivateSettingsLink(): JSX.Element {
  return <Link href={PRIVATE_REPOS_SETTINGS} className="text-forge-700 underline dark:text-forge-400">your account&apos;s Members-only and private content settings</Link>
}
