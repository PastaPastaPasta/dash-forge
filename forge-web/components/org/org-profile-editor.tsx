'use client'

import { useMemo, useState } from 'react'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { ProfileFieldsEditor, draftOf, inputOf, type Draft, type ProfileCopy } from '@/components/profile-settings'
import { Button } from '@/components/ui/button'
import { CostPreview } from '@/components/ui/cost-preview'
import { useAsync } from '@/hooks/use-async'
import { useSdk } from '@/hooks/use-sdk'
import { DEFAULT_NETWORK, NETWORKS } from '@/lib/constants'
import { declaredLinks, profileRequest } from '@/lib/org/actions'
import type { OrgView } from '@/lib/org/service'
import { normalizeProfile, readProfile, sameProfile } from '@/lib/repo/profile'
import { MAX_LINKS, profileProblems, type ProfileFields } from '@/lib/rules/profile'
import { useOrgWriteGuard } from './use-org-guard'
import { useOrgRequester } from './use-org-requester'

const ORG_PROFILE: ProfileCopy = {
  nameHint: "Shown above the organization's username.",
  bioPlaceholder: 'Tell people a little about the organization',
  seedOwner: "the organization's identity id",
  initialOwner: 'its',
  storedOwner: 'Its',
}

const writesProfile = (r: OrgView['requests'][number]): boolean => (r.status === 'collecting' || r.status === 'ready') && r.proposals.some((p) => p.decoded?.documentType === 'profile')

/**
 * "Edit profile" for a member (§11): the normal profile form, whose Save asks the co-signers to
 * sign the edit. The declared link, signing keys and bot claim are kept as they are.
 */
export function OrgProfileEditor({ view }: { view: OrgView }): JSX.Element | null {
  const { sdk, ready } = useSdk()
  const forge = NETWORKS[DEFAULT_NETWORK].v2
  const [editing, setEditing] = useState(false)
  const { record } = view
  const done = view.requests.filter((r) => r.status === 'done').length
  const profile = useAsync(() => readProfile(sdk!, forge!, record.orgId), [record.orgId, ready, done], { enabled: ready && sdk !== null && forge !== null })
  const pending = view.requests.some(writesProfile)
  if (forge === null || view.reconnect || !profile.settled || profile.error !== null) return null
  if (!editing) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" variant="outline" disabled={pending} onClick={() => setEditing(true)} data-testid="org-profile-edit">
          Edit profile
        </Button>
        {pending ? <span className="text-[12px] text-anvil-500 dark:text-anvil-400">A profile change is waiting for signatures.</span> : null}
      </div>
    )
  }
  const stored = profile.data?.fields ?? {}
  const declared = declaredLinks(stored.links ?? [])
  const editable: ProfileFields = { ...stored }
  const links = (stored.links ?? []).filter((l) => !declared.includes(l))
  if (links.length > 0) editable.links = links
  else delete editable.links
  return <OrgProfileForm view={view} editable={editable} maxLinks={MAX_LINKS - declared.length} onCancel={() => setEditing(false)} />
}

function OrgProfileForm({ view, editable, maxLinks, onCancel }: { view: OrgView; editable: ProfileFields; maxLinks: number; onCancel: () => void }): JSX.Element {
  const forge = NETWORKS[DEFAULT_NETWORK].v2!
  const guard = useOrgWriteGuard()
  const org = useOrgRequester(view.record.orgId)
  const { record } = view
  const [draft, setDraft] = useState<Draft>(() => draftOf(editable, maxLinks))
  const [confirming, setConfirming] = useState(false)
  const [unchanged, setUnchanged] = useState(false)
  const set = <K extends keyof Draft>(k: K, v: Draft[K]): void => setDraft((d) => ({ ...d, [k]: v }))
  const input = useMemo(() => inputOf(draft), [draft])
  const problems = useMemo(() => profileProblems(input), [input])
  const next = useMemo(() => (Object.keys(problems).length === 0 ? normalizeProfile(input) : null), [problems, input])
  const changed = next !== null && !sameProfile(editable, next)
  const cost = org.cost(1)
  return (
    <section className="space-y-4 rounded-lg border border-anvil-200 p-4 dark:border-anvil-800" data-testid="org-profile-form">
      <h2 className="text-prose">Edit {record.label}&apos;s profile</h2>
      <p className="text-[12px] text-anvil-500 dark:text-anvil-400">The profile is public. Saving asks the co-signers to sign the change; it shows once {record.threshold} of {record.members.length} sign.</p>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault()
          if (changed && guard(cost, "ask the co-signers to change the organization's profile")) setConfirming(true)
        }}
      >
        <ProfileFieldsEditor draft={draft} set={set} problems={problems} name={record.label} copy={ORG_PROFILE} />
        <div className="flex flex-wrap items-center gap-2 border-t border-anvil-100 pt-4 dark:border-anvil-850">
          <Button type="submit" variant="primary" disabled={!changed} data-testid="org-profile-save">
            Ask co-signers
          </Button>
          {changed ? <CostPreview cost={cost} /> : <span className="text-[12px] text-anvil-500 dark:text-anvil-400">{unchanged ? 'The profile already holds this.' : 'No changes.'}</span>}
          <Button type="button" variant="ghost" size="sm" className="ml-auto" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </form>
      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        title={`Change ${record.label}'s profile?`}
        description={`This asks the members to sign one write: the organization's profile with these fields. Its declared link and signing keys stay as they are. Once ${record.threshold} members sign, the profile shows the change.`}
        cost={cost}
        confirmLabel="Sign & ask co-signers"
        request
        onConfirm={async (intent) => {
          if (next === null) return
          if (!(await org.submit((s) => profileRequest(s, forge, record.orgId, record.label, next), intent))) setUnchanged(true)
        }}
      />
      {org.dialog}
    </section>
  )
}
