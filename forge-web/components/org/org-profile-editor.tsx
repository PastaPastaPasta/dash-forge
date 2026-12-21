'use client'

import { useEffect, useMemo, useRef, useState } from 'react'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { NOTHING_CHANGED, ProfileFieldsEditor, draftOf, inputOf, problemTarget, type Draft, type ProfileCopy } from '@/components/profile-settings'
import { Button } from '@/components/ui/button'
import { CostPreview } from '@/components/ui/cost-preview'
import { useAsync } from '@/hooks/use-async'
import { useSdk } from '@/hooks/use-sdk'
import { DEFAULT_NETWORK, NETWORKS } from '@/lib/constants'
import { declaredLinks, editableFields, profileRequest } from '@/lib/org/actions'
import type { OrgView } from '@/lib/org/service'
import { normalizeProfile, profileCost, readProfile, sameProfile } from '@/lib/repo/profile'
import { previewCredits } from '@/lib/sdk/cost'
import { MAX_LINKS, profileProblems, type ProfileFields } from '@/lib/rules/profile'
import { namedAction } from '@/lib/spend-toast'
import { onceSigned } from '@/lib/org/requests'
import { useOrgWriteGuard } from './use-org-guard'
import { useOrgRequester } from './use-org-requester'
import { inlineOrgCost } from '@/lib/org/cost'

const ORG_PROFILE: ProfileCopy = {
  nameHint: "Shown above the organization's username.",
  bioPlaceholder: 'Tell people a little about the organization',
  seedOwner: "the organization's identity id",
  initialOwner: 'its',
  storedOwner: 'Its',
}

export const NOTHING_TO_SEND = 'The profile already holds this, so nothing was sent.'

const writesProfile = (r: OrgView['requests'][number]): boolean => r.proposals.some((p) => p.decoded?.documentType === 'profile')
const isOpen = (r: OrgView['requests'][number]): boolean => r.status === 'collecting' || r.status === 'ready'

interface Editable {
  readonly fields: ProfileFields
  readonly maxLinks: number
  /** Whether a profile is stored: a save replaces it, else creates one. */
  readonly exists: boolean
}

/** The fields a member edits: the stored profile without its declared link, which an edit keeps. */
function editableOf(stored: ProfileFields | null): Editable {
  return { fields: editableFields(stored ?? {}), maxLinks: MAX_LINKS - declaredLinks(stored?.links ?? []).length, exists: stored !== null }
}

/**
 * "Edit profile" for a member (§11): the normal profile form, whose save asks the co-signers to
 * sign the change. The declared link, signing keys and bot claim are kept as they are.
 */
export function OrgProfileEditor({ view }: { view: OrgView }): JSX.Element | null {
  const { sdk, ready } = useSdk()
  const forge = NETWORKS[DEFAULT_NETWORK].v2
  const [editing, setEditing] = useState<Editable | null>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const refocus = useRef(false)
  const { record } = view
  const landed = view.requests.filter((r) => r.status === 'done' && writesProfile(r)).length
  const profile = useAsync(() => readProfile(sdk!, forge!, record.orgId), [record.orgId, ready, landed], { enabled: ready && sdk !== null && forge !== null })
  const pending = view.requests.some((r) => isOpen(r) && writesProfile(r))
  useEffect(() => {
    if (pending) setEditing(null)
  }, [pending])
  useEffect(() => {
    if (editing === null && refocus.current && editButton.current) {
      refocus.current = false
      editButton.current.focus()
    }
  })
  if (forge === null || view.reconnect) return null
  if (editing !== null && !pending) {
    return (
      <OrgProfileForm
        view={view}
        editable={editing}
        onClose={(sent) => {
          refocus.current = !sent
          setEditing(null)
        }}
      />
    )
  }
  if (profile.error !== null) {
    return (
      <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="org-profile-unread">
        The organization&apos;s profile could not be read just now.{' '}
        <button type="button" className="text-forge-700 underline dark:text-forge-400" onClick={profile.reload}>
          Try again
        </button>
      </p>
    )
  }
  if (!profile.settled) return null
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button ref={editButton} size="sm" variant="outline" disabled={pending} onClick={() => setEditing(editableOf(profile.data?.fields ?? null))} data-testid="org-profile-edit">
        Edit profile
      </Button>
      {pending ? <span className="text-[12px] text-anvil-500 dark:text-anvil-400">A profile change is waiting for signatures.</span> : null}
    </div>
  )
}

function OrgProfileForm({ view, editable, onClose }: { view: OrgView; editable: Editable; onClose: (sent: boolean) => void }): JSX.Element {
  const forge = NETWORKS[DEFAULT_NETWORK].v2!
  const guard = useOrgWriteGuard()
  const org = useOrgRequester(view.record.orgId)
  const { record } = view
  const heading = useRef<HTMLHeadingElement>(null)
  const [draft, setDraft] = useState<Draft>(() => draftOf(editable.fields, editable.maxLinks))
  const [confirming, setConfirming] = useState(false)
  const [note, setNote] = useState<{ text: string; seq: number } | null>(null)
  const set = <K extends keyof Draft>(k: K, v: Draft[K]): void => {
    setNote(null)
    setDraft((d) => ({ ...d, [k]: v }))
  }
  const input = useMemo(() => inputOf(draft), [draft])
  const problems = useMemo(() => profileProblems(input), [input])
  const valid = Object.keys(problems).length === 0
  const next = useMemo(() => (valid ? normalizeProfile(input) : null), [valid, input])
  const changed = next !== null && !sameProfile(editable.fields, next)
  const cost = org.cost(1, (next && profileCost(editable.exists ? editable : null, next)) ?? previewCredits(0))
  const inline = inlineOrgCost(cost)
  useEffect(() => heading.current?.focus(), [])
  return (
    <section aria-labelledby="org-profile-title" className="space-y-4 rounded-lg border border-anvil-200 p-4 dark:border-anvil-800" data-testid="org-profile-form">
      <h2 id="org-profile-title" ref={heading} tabIndex={-1} className="text-prose outline-none">
        Edit {record.label}&apos;s profile
      </h2>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault()
          const target = problemTarget(problems, draft)
          if (target !== null) {
            document.getElementById(target)?.focus()
            return
          }
          if (!changed) {
            setNote((n) => ({ text: NOTHING_CHANGED, seq: (n?.seq ?? 0) + 1 }))
            return
          }
          if (guard(cost.member, org.solo ? "change the organization's profile" : "ask the co-signers to change the organization's profile")) setConfirming(true)
        }}
      >
        <ProfileFieldsEditor draft={draft} set={set} problems={problems} name={record.label} copy={ORG_PROFILE} maxLinks={editable.maxLinks} />
        <div className="flex flex-wrap items-center gap-2 border-t border-anvil-100 pt-4 dark:border-anvil-850">
          <Button type="submit" variant="primary" data-testid="org-profile-save">
            {org.solo ? 'Save profile' : 'Ask co-signers'}
          </Button>
          {changed ? <CostPreview cost={inline.cost} label={inline.costLabel} /> : null}
          <span role="status" className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="org-profile-save-note">
            {note !== null ? <span key={note.seq}>{note.text}</span> : null}
          </span>
          <Button type="button" variant="ghost" size="sm" className="ml-auto" onClick={() => onClose(false)}>
            Cancel
          </Button>
        </div>
      </form>
      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        title={`Change ${record.label}'s profile?`}
        description={
          org.solo
            ? `Saves the profile with these fields; its organization link and signing keys stay as they are. ${record.label} makes the change now and pays the fee.`
            : `This asks the members to sign the profile with these fields; its organization link and signing keys stay as they are. The profile shows the change ${onceSigned(record)}`
        }
        cost={cost.member}
        orgCost={cost.org}
        confirmLabel={org.solo ? 'Sign & save' : 'Sign & ask co-signers'}
        toast={namedAction(org.solo ? `${record.label}'s profile saved` : 'Profile change sent to co-signers')}
        request
        onConfirm={async (intent) => {
          if (next === null) throw new Error('Fix the fields marked above first.')
          if (!(await org.submit((s) => profileRequest(s, forge, record.orgId, record.label, next, editable.fields), intent, cost))) throw new Error(NOTHING_TO_SEND)
          onClose(true)
        }}
      />
      {org.dialog}
    </section>
  )
}
