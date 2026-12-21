'use client'

/**
 * A picker's "someone else" box (assignees, reviewers): a DPNS name (`alice`, `alice.dash`,
 * `@alice`) or an identity id. The button is always pressable; a name is looked up on press (or
 * Enter) with the same forward resolution as the member fields, and anything that is not a person
 * says so in one line under the box.
 */

import { useEffect, useId, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'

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
  const errorId = useId()
  // The picker's latest callback: ticks made while a name is looked up must not be lost to an older one.
  const pick = useRef(onPick)
  pick.current = onPick
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const use = (id: string): void => {
    const why = pick.current(id)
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
          readOnly={busy}
          aria-invalid={error !== null}
          aria-describedby={error !== null ? errorId : undefined}
          className="h-7 min-w-0 py-0 text-[12px]"
          data-testid="person-field"
        />
        <Button variant="outline" size="sm" aria-label={actionLabel} title={actionLabel} aria-busy={busy} onClick={() => void submit()} className="relative shrink-0">
          <span className={busy ? 'invisible inline-flex items-center' : 'inline-flex items-center'}>{action}</span>
          {busy ? <Loader2 className="absolute inset-0 m-auto h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
        </Button>
      </div>
      {error !== null ? (
        <p id={errorId} role="alert" className="mt-1 text-[12px] text-danger-700 dark:text-danger-400" data-testid="person-field-error">
          {error}
        </p>
      ) : null}
    </div>
  )
}
