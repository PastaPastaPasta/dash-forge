'use client'

/**
 * A picker's "someone else" box (assignees, reviewers): a DPNS name (`alice`, `alice.dash`,
 * `@alice`) or an identity id. The button is always pressable; a name is looked up on press (or
 * Enter) with the same forward resolution as the member fields, and anything that is not a person
 * says so in one line under the box.
 */

import { useEffect, useRef, useState } from 'react'

import { useSdk } from '@/hooks/use-sdk'
import { NAME_LOOKUP_FAILED, NOT_A_PERSON, lookUpName, parsePersonInput } from '@/lib/repo/person-input'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

export const noOneNamed = (typed: string): string => `No one is named ${typed} on this network.`
export const TYPE_A_PERSON = 'Type a name like alice.dash or an identity id.'

export function PersonField({
  label,
  action,
  actionLabel,
  onPick,
}: {
  /** The box's accessible name. */
  label: string
  /** The button's content. */
  action: React.ReactNode
  /** The button's accessible name, when `action` is an icon. */
  actionLabel?: string
  /** Use the identity `id`; returns why it can't be used here, or null when it was. */
  onPick: (id: string) => string | null
}): JSX.Element {
  const { sdk, network } = useSdk()
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const use = (id: string): void => {
    const why = onPick(id)
    if (!mounted.current) return
    setError(why)
    if (why === null) setText('')
  }
  const submit = async (): Promise<void> => {
    if (busy) return
    const input = parsePersonInput(text)
    if (input.kind === 'empty') return setError(TYPE_A_PERSON)
    if (input.kind === 'invalid') return setError(NOT_A_PERSON)
    if (input.kind === 'id') return use(input.id)
    if (sdk === null) return setError(NAME_LOOKUP_FAILED)
    setBusy(true)
    setError(null)
    try {
      const id = await lookUpName(sdk, input.name, network)
      if (!mounted.current) return
      if (id === null) setError(noOneNamed(text.trim().replace(/^@/, '')))
      else use(id)
    } catch {
      if (mounted.current) setError(NAME_LOOKUP_FAILED)
    } finally {
      if (mounted.current) setBusy(false)
    }
  }
  return (
    <div className="pt-1">
      <div className="flex gap-1">
        <Input
          aria-label={label}
          value={text}
          onChange={(e) => {
            setText(e.target.value)
            setError(null)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              void submit()
            }
          }}
          placeholder="name or identity id"
          autoComplete="off"
          spellCheck={false}
          aria-invalid={error !== null}
          className="h-7 min-w-0 py-0 text-[12px]"
          data-testid="person-field"
        />
        <Button variant="outline" size="sm" aria-label={actionLabel} title={actionLabel} loading={busy} onClick={() => void submit()} className="shrink-0">
          {action}
        </Button>
      </div>
      {error !== null ? (
        <p role="alert" className="mt-1 text-[12px] text-danger-700 dark:text-danger-400" data-testid="person-field-error">
          {error}
        </p>
      ) : null}
    </div>
  )
}
