import type { IdentitySettingsSync } from '@/hooks/use-user-sync'

/** Reserve the larger message's height while the tab looks up the identity's sync key. */
export function SettingsSyncHint({ state, on, unknown, unavailable }: Record<IdentitySettingsSync, string> & { state: IdentitySettingsSync }): JSX.Element {
  if (state === 'unavailable') return <>{unavailable}</>
  return (
    <span className="grid after:invisible after:col-start-1 after:row-start-1 after:content-[attr(data-alternate)]" data-alternate={state === 'on' ? unknown : on}>
      <span className="col-start-1 row-start-1">{state === 'on' ? on : unknown}</span>
    </span>
  )
}
