'use client'

/**
 * "Create a new identity" (`ux-dx-spec.md` §2.2 tile 2, §2.5):
 *   1. twelve words, shown once, with the honest backup warning;
 *   2. a quiz on three of them (the flow does not continue until they match);
 *   3. how to protect this browser's key (passkey / passphrase);
 *   4. the deposit QR + address (any Dash wallet; the faucet on dev networks), watched through
 *      the network's own nodes (DAPI); then the asset lock, its proof, and one IdentityCreate that also
 *      registers this browser's limited key — stored in the vault before it is registered.
 * A closed tab resumes from step 4 once the same words are typed in again; an unfinished
 * creation can be discarded (after a warning when its deposit address holds funds).
 *
 * One run at a time: the run's AbortController lives in a ref, is aborted when the sheet
 * unmounts, and the buttons are disabled while a run is active.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { AlertTriangle, Check, Loader2 } from 'lucide-react'
import { creditsToDash } from '@/lib/sdk/cost'
import { PushCostText, PushStorageHint } from '@/components/ui/push-cost-text'
import { FiatNote } from '@/components/ui/fiat-note'
import { TestCreditsBadge, TestCreditsNote } from '@/components/ui/test-credits'
import { useAuth } from '@/contexts/auth-context'
import { Button } from '@/components/ui/button'
import { Field, Input, Textarea } from '@/components/ui/input'
import { PaymentAddress } from '@/components/ui/payment-address'
import { ErrorBox, GroupNotice, useProtection } from '@/components/auth/protection-fields'
import { StepFailed, Waiting } from '@/components/auth/step-status'
import { FaucetButton, FaucetLinks } from '@/components/faucet-links'
import { faucetUrls, fillsAddress } from '@/lib/faucets'
import { coreEndpoints } from '@/lib/auth/asset-lock'
import { ACTIVE_NETWORK, NotDeployedError } from '@/lib/constants'
import { creditsAsDash } from '@/lib/view/format'
import { isAbort } from '@/lib/sdk/facade'
import { PHASE_TEXT, STEP_MS, connectPlatform, loadSdkLibrary, type ConnectPhase } from '@/lib/auth/connect'
import { withTimeout } from '@/lib/timeout'
import {
  clearCreationJournal,
  createIdentityFromMnemonic,
  discardCreationJournal,
  depositAddressOf,
  depositBalance,
  readCreationJournal,
  sameCreation,
  IdentityNotCreatedError,
  MIN_DEPOSIT_DUFFS,
  type CreateStage,
  type CreationJournal,
} from '@/lib/auth/create-identity'
import { invalidMnemonicMessage, isValidMnemonic, newMnemonic, normalizeMnemonic, quizAnswerOk, quizPositions } from '@/lib/auth/hd'
import { errorMessage } from '@/lib/utils'
import { deferOfferThisLoad } from '@/lib/auth/passkey-vault/offer'
import { NameStatus, useNameAvailability } from '@/components/username-dialog'
import { NAME_REGISTER_CREDITS, typicalIssueCredits } from '@/lib/sdk'
import { PhraseWarning } from '@/components/auth/phrase-warning'

type Step = 'loading' | 'words' | 'quiz' | 'name' | 'protect' | 'fund' | 'resume'

const STAGE_TEXT: Readonly<Record<CreateStage, string>> = {
  'waiting-deposit': 'Watching for your deposit…',
  locking: 'Locking the deposit for Platform…',
  proving: 'Waiting for the lock to be provable…',
  registering: 'Registering your identity…',
  verifying: "Checking this browser's key on Platform…",
}

/** What the funding step suggests sending, and the amount its wallet link fills in (DASH). */
const SUGGESTED_DEPOSIT_DASH = 0.05

/**
 * What a finished creation hands the sheet: the new identity, and the deposit to check for a second
 * payment (F13), or 'unreadable' when this browser's record of it could not be read.
 */
export interface CreatedIdentity {
  readonly identityId: string
  readonly deposit: CreationJournal | 'unreadable' | null
  /** The username picked at sign-up: registered (`name`), or why it was not (`error`). */
  readonly username?: { readonly name: string; readonly error: string | null }
}

export function CreateIdentityFlow({ onDone }: { onDone: (created: CreatedIdentity) => void }): JSX.Element {
  const { controller, reloadVaults } = useAuth()
  const network = ACTIVE_NETWORK.network
  const [step, setStep] = useState<Step>('loading')
  // The words are the identity: held in a ref (not React state) and dropped on unmount. They
  // are rendered for the backup only after "Reveal" (not in the DOM before it, so a screen
  // share or a screenshot of the sheet does not carry them); nothing else keeps them.
  const mnemonicRef = useRef<string | null>(null)
  const [wordsShown, setWordsShown] = useState(0)
  const mnemonic = wordsShown > 0 ? mnemonicRef.current : null
  const setMnemonic = (m: string | null): void => {
    mnemonicRef.current = m
    setWordsShown((n) => n + 1)
  }
  const [visibility, setVisibility] = useState<'unseen' | 'shown' | 'hidden'>('unseen')
  const revealed = visibility === 'shown'
  const [positions, setPositions] = useState<number[]>([])
  // The quiz answers are words of the phrase: they live in the inputs' value property only (an
  // uncontrolled input; React mirrors a controlled input's value into the `value` attribute).
  // State keeps only whether each is filled in and whether it is wrong.
  const answerRefs = useRef<(HTMLInputElement | null)[]>([null, null, null])
  const [filled, setFilled] = useState<boolean[]>([false, false, false])
  const [wrong, setWrong] = useState<boolean[]>([false, false, false])
  // Which quiz answers to judge: one the user has left (blur) or tried to continue with. A word
  // is not marked wrong while it is still being typed.
  const [judged, setJudged] = useState<boolean[]>([false, false, false])
  const [journal, setJournal] = useState<CreationJournal | null>(null)
  const [address, setAddress] = useState<string | null>(null)
  const [stage, setStage] = useState<string | null>(null)
  const [seen, setSeen] = useState(0)
  const [error, setError] = useState<string | null>(null)
  // The last run's IdentityCreate did not land (L-06): its message says what the deposit allows,
  // and "Try again" reuses the lock when enough of it is left ('retry').
  const [notCreated, setNotCreated] = useState<'retry' | 'final' | null>(null)
  // The words of the last run, for "Try again" (a resumed creation's words are typed, not shown).
  const runWords = useRef<string | null>(null)
  // The browser key the last run stored: when its identity turns out to exist, "Try again"
  // checks this key instead of paying for a renewal (L-06). Memory only; dropped with the words.
  const storedKey = useRef<{ identityId: string; keyId: number; wif: string } | null>(null)
  const [running, setRunning] = useState(false)
  // Checking typed words before a run (the library may still be downloading).
  const [preparing, setPreparing] = useState(false)
  const [resumeWords, setResumeWordsState] = useState('')
  // The typed words live in the textarea's value property only (a controlled textarea's value
  // is also its DOM text). Clearing the state clears the field; a fresh field starts empty.
  const resumeRef = useRef<HTMLTextAreaElement | null>(null)
  const setResumeWords = (w: string): void => {
    if (w === '' && resumeRef.current) resumeRef.current.value = ''
    setResumeWordsState(w)
  }
  const bindResume = useCallback((el: HTMLTextAreaElement | null) => {
    if (el === null && resumeRef.current) resumeRef.current.value = ''
    else if (el !== null) setResumeWordsState('')
    resumeRef.current = el
  }, [])
  // Cleared as soon as a run starts (start() empties it).
  const [discardWarning, setDiscardWarning] = useState<ReactNode>(null)
  // The creation that question is about.
  const askedAbout = useRef<CreationJournal | null>(null)
  // The username picked before the passkey, so the passkey is saved under it; a resumed creation keeps the one it picked.
  const [nameTyped, setNameTyped] = useState('')
  const [picked, setPicked] = useState<string | null>(null)
  const username = picked ?? journal?.username ?? null
  const { fields, protection, problem } = useProtection(username !== null ? { passkeyName: `${username}.dash` } : {})
  const words = mnemonic?.split(' ') ?? []
  const run = useRef<AbortController | null>(null)
  // The first step: this device's unfinished creation (IndexedDB), else fresh words (the
  // evo-sdk WASM). Each wait is bounded and named; a failure offers "Try again" (`attempt`).
  const [loadingWhat, setLoadingWhat] = useState('Checking this browser for a creation in progress')
  const [loadError, setLoadError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    setLoadError(null)
    void (async () => {
      try {
        setLoadingWhat('Checking this browser for a creation in progress')
        const j = await withTimeout(readCreationJournal(network), STEP_MS, "Reading this browser's storage")
        if (cancelled) return
        if (j) {
          setJournal(j)
          setAddress(j.depositAddress)
          setStep('resume')
          return
        }
        await loadSdkLibrary(() => !cancelled && setLoadingWhat(PHASE_TEXT.downloading))
        if (cancelled) return
        setLoadingWhat('Generating your 12 words')
        const m = await withTimeout(newMnemonic(), STEP_MS, 'Generating your 12 words')
        if (cancelled) return
        setMnemonic(m)
        setVisibility('unseen')
        setPositions(quizPositions(12, 3))
        setStep('words')
      } catch (e) {
        if (!cancelled) setLoadError(errorMessage(e))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [network, attempt])

  // Unmount only: stop a running creation and drop the words.
  useEffect(
    () => () => {
      run.current?.abort()
      mnemonicRef.current = null
      runWords.current = null
      storedKey.current = null
    },
    [],
  )

  const answer = (i: number): string => answerRefs.current[i]?.value ?? ''
  const answerWrong = (i: number): boolean => answer(i).trim() !== '' && !quizAnswerOk(answer(i), words[positions[i]!])
  const quizFilled = filled.every(Boolean)
  const quizWrong = (i: number): boolean => judged[i] === true && wrong[i] === true
  /** The words masked again and the quiz empty (its fields remount empty: so does its state). */
  const resetBackup = (): void => {
    setVisibility('hidden')
    setFilled([false, false, false])
    setWrong([false, false, false])
    setJudged([false, false, false])
  }

  /** The deposit address of `m` once the words check out, or null with the error shown. */
  const checkWords = async (m: string): Promise<string | null> => {
    setPreparing(true)
    try {
      await loadSdkLibrary()
      if (!(await withTimeout(isValidMnemonic(m), STEP_MS, 'Checking the words'))) {
        setError(await invalidMnemonicMessage(m))
        return null
      }
      const deposit = await withTimeout(depositAddressOf(m, network), STEP_MS, 'Deriving the deposit address')
      if (journal && journal.depositAddress !== deposit) {
        setError('These words do not match the creation in progress on this device.')
        return null
      }
      return deposit
    } catch (e) {
      setError(errorMessage(e))
      return null
    } finally {
      setPreparing(false)
    }
  }

  const start = async (phrase: string): Promise<void> => {
    if (!protection || running || preparing) return
    setError(null)
    setNotCreated(null)
    const m = normalizeMnemonic(phrase)
    const v2 = ACTIVE_NETWORK.v2
    if (!v2) {
      setError(new NotDeployedError(ACTIVE_NETWORK).message + '.')
      return
    }
    // Nothing could watch the deposit: never show an address for it.
    if (coreEndpoints(network).dapi.length === 0) {
      setError('This build lists no Dash network nodes, so it cannot watch a deposit. Use another Forge build or dg auth new.')
      return
    }
    const deposit = await checkWords(m)
    if (deposit === null) return
    runWords.current = m
    const controllerRun = new AbortController()
    run.current = controllerRun
    setRunning(true)
    setAddress(deposit)
    setStep('fund')
    setResumeWords('')
    try {
      const sdk = await connectPlatform(network, (p: ConnectPhase) => setStage(`${PHASE_TEXT[p]}…`))
      setStage(null)
      const { identityId, key } = await createIdentityFromMnemonic(sdk, {
        network,
        mnemonic: m,
        group: v2.group,
        trust: controller.groupTrust(),
        minDepositDuffs: MIN_DEPOSIT_DUFFS,
        signal: controllerRun.signal,
        persistKey: async (id, k, o) => {
          await controller.persistKey({ identityId: id, keyId: k.keyId, wif: k.wif }, protection, o)
          // A staged key (a renewal in flight) is not the key this browser holds yet.
          if (!o?.staged) storedKey.current = { identityId: id, keyId: k.keyId, wif: k.wif }
        },
        // This sheet's own run first; else (the sheet was reopened) the key the vault holds for
        // the identity, opened with the protection chosen now.
        heldKey: async (id) => (storedKey.current?.identityId === id ? storedKey.current : controller.storedKeyFor(id, protection)),
        username,
        onStage: (s, detail) => setStage(detail ?? STAGE_TEXT[s]),
        onDeposit: setSeen,
        onCharge: (id, charge) => controller.reportCharge(id, charge),
      })
      reloadVaults()
      // Before the session opens: the always-mounted backup offer must not race the sheet (F14).
      deferOfferThisLoad(network, identityId)
      await controller.openStored(identityId, null, key.limits)
      // Kept past the journal: the welcome view checks its address for a payment the lock missed.
      const deposit = await withTimeout(readCreationJournal(network), STEP_MS, "Reading this browser's storage").then((j) => j ?? null, () => 'unreadable' as const)
      // An unreadable record is kept: a later sign-up run can still read its deposit address and check it.
      // Cleared before the username: the identity is made, and a reload now must not ask for the words again.
      if (deposit !== 'unreadable') await clearCreationJournal(network).catch(() => undefined)
      // The words are still here: they sign the username once, with no second ask.
      let registered: CreatedIdentity['username']
      if (username !== null) {
        setStage('Registering your username…')
        registered = await controller.registerUsername({ mnemonic: m }, username).then(
          (name) => ({ name, error: null }),
          (e: unknown) => ({ name: `${username}.dash`, error: errorMessage(e) }),
        )
      }
      setMnemonic(null)
      runWords.current = null
      storedKey.current = null
      onDone({ identityId, deposit, ...(registered !== undefined ? { username: registered } : {}) })
    } catch (e) {
      // Drop the key this attempt unlocked in this tab (other tabs keep their sessions). A
      // session already opened and kept by an earlier step stays kept: a reload picks it up.
      controller.abandonSignIn()
      if (!isAbort(e)) {
        setError(errorMessage(e))
        setNotCreated(e instanceof IdentityNotCreatedError ? (e.retryable ? 'retry' : 'final') : null)
      }
      reloadVaults()
    } finally {
      if (run.current === controllerRun) run.current = null
      setRunning(false)
    }
  }

  const discard = async (): Promise<void> => {
    try {
      // Read again each time: a creation that failed in this sheet has no `journal` state yet, and
      // another tab may have replaced the one the question was about.
      const current = await withTimeout(readCreationJournal(network), STEP_MS, "Reading this browser's storage")
      if (current && current.depositAddress !== address) {
        // Not the creation on screen: show that one, and discard nothing on this press.
        askedAbout.current = null
        setDiscardWarning(null)
        setNotCreated(null)
        runWords.current = null
        storedKey.current = null
        setMnemonic(null)
        setPicked(null)
        setJournal(current)
        setAddress(current.depositAddress)
        setSeen(0)
        setStep('resume')
        setError('Another tab started a different creation. It is shown here now, and nothing was discarded.')
        return
      }
      if (current && !(askedAbout.current && sameCreation(askedAbout.current, current))) {
        const held = await withTimeout(depositBalance(network, current), STEP_MS, 'Checking the deposit address').catch(() => -1)
        // A broadcast lock empties the address: the deposit is in the lock this record holds, not gone.
        const locked = current.lockTxid !== null
        if (held !== 0 || locked) {
          askedAbout.current = current
          setDiscardWarning(
            held > 0
              ? <>The deposit address still holds {(held / 1e8).toFixed(4)} DASH<FiatNote dash={held / 1e8} balance />. Discarding forgets this creation; only your 12 words can recover those funds. Discard anyway?</>
              : locked && notCreated === 'final'
                ? 'This deposit can no longer create an identity, so there is nothing left to finish. Discarding also gives up what remains of it. Discard anyway?'
                : locked
                  ? 'Your deposit is already locked for this identity. Discarding forgets the record Forge needs to finish it, and the deposit could be lost. Discard anyway?'
                  : "Couldn't check the deposit address for funds. If you sent any, only your 12 words can recover them. Discard anyway?",
          )
          return
        }
      }
      if (current && !(await withTimeout(discardCreationJournal(network, current), STEP_MS, "Updating this browser's storage"))) {
        askedAbout.current = null
        setDiscardWarning(null)
        setError('Another tab changed this creation, so nothing was discarded. Press Discard again to check it.')
        return
      }
      // Cleared only once the discard is done: the question above is asked beside the error.
      askedAbout.current = null
      setError(null)
      setNotCreated(null)
      runWords.current = null
      storedKey.current = null
      run.current?.abort()
      setJournal(null)
      setSeen(0)
      setDiscardWarning(null)
      setResumeWords('')
      // Fresh words come from the loading step (bounded, with "Try again").
      resetBackup()
      setStep('loading')
      setAttempt((a) => a + 1)
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  if (step === 'loading') {
    return loadError ? (
      <StepFailed error={loadError} onRetry={() => setAttempt((a) => a + 1)} />
    ) : (
      <Waiting label={loadingWhat} />
    )
  }

  if (step === 'resume') {
    return (
      <div className="space-y-3" data-testid="create-resume">
        <p className="text-dense">
          An identity creation is in progress on this device (deposit address <span className="font-mono">{address}</span>). Type
          your 12 words to finish it.
        </p>
        {username !== null ? (
          <p className="text-dense" data-testid="create-resume-username">
            Username: <span className="font-mono">{username}.dash</span>, registered once the identity exists.
          </p>
        ) : null}
        <PhraseWarning />
        <Field label="Your 12 words" htmlFor="resume-words">
          <Textarea id="resume-words" ref={bindResume} onChange={(e) => setResumeWordsState(e.target.value)} className="min-h-[72px] font-mono" spellCheck={false} autoComplete="off" />
        </Field>
        {fields}
        <Button
          variant="primary"
          className="w-full"
          loading={running || preparing}
          disabled={running || preparing || resumeWords.trim().split(/\s+/).length < 12 || protection === null}
          onClick={() => start(resumeWords)}
        >
          Continue
        </Button>
        {discardWarning ? <p className="text-dense text-caution-700 dark:text-caution-400">{discardWarning}</p> : null}
        <Button variant="ghost" size="sm" disabled={running} onClick={discard}>
          {discardWarning ? 'Discard anyway' : 'Discard this creation'}
        </Button>
        <ErrorBox error={error} />
      </div>
    )
  }

  if (step === 'words') {
    return (
      <div className="space-y-3">
        <p className="text-dense font-medium">Write these 12 words down, in order, on paper.</p>
        <ol data-testid="mnemonic-words" className="grid grid-cols-3 gap-1.5 rounded-md border border-anvil-200 p-3 font-mono text-dense dark:border-anvil-800">
          {words.map((w, i) => (
            <li key={i}>
              <span className="text-anvil-500 dark:text-anvil-400">{i + 1}.</span>{' '}
              {revealed ? <span data-word={i}>{w}</span> : <span aria-hidden>••••••</span>}
            </li>
          ))}
        </ol>
        <Button variant="outline" className="w-full" disabled={words.length === 0} aria-pressed={revealed} onClick={() => setVisibility(revealed ? 'hidden' : 'shown')}>
          {revealed ? 'Hide recovery phrase' : 'Reveal recovery phrase'}
        </Button>
        <div className="flex gap-2 rounded-md border border-caution/40 bg-caution/5 px-3 py-2 text-dense text-caution-700 dark:text-caution-400">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>
            The 12 words are the identity. Lose them and nobody can recover it. Keep them offline; Forge only ever keeps a limited
            key in this browser.
          </span>
        </div>
        <Button variant="primary" className="w-full" disabled={words.length === 0 || visibility === 'unseen'} onClick={() => setStep('quiz')}>
          I wrote them down
        </Button>
      </div>
    )
  }

  if (step === 'quiz') {
    return (
      <div className="space-y-3">
        <p className="text-dense">Check your backup: type these words.</p>
        {positions.map((p, i) => (
          <Field key={p} label={`Word ${p + 1}`} htmlFor={`quiz-${p}`}>
            <Input
              id={`quiz-${p}`}
              ref={(el) => {
                answerRefs.current[i] = el
              }}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={quizWrong(i) || undefined}
              aria-describedby={quizWrong(i) ? `quiz-${p}-wrong` : undefined}
              className={quizWrong(i) ? 'border-danger focus-visible:border-danger dark:border-danger' : undefined}
              onChange={(e) => {
                const isFilled = e.target.value.trim() !== ''
                const isWrong = answerWrong(i)
                setFilled((f) => f.map((x, j) => (j === i ? isFilled : x)))
                setWrong((w) => w.map((x, j) => (j === i ? isWrong : x)))
              }}
              onBlur={() => setJudged((d) => d.map((x, j) => (j === i ? answer(i).trim() !== '' : x)))}
            />
            {quizWrong(i) ? (
              <p id={`quiz-${p}-wrong`} role="alert" className="text-[12px] text-danger-700 dark:text-danger-400" data-testid="quiz-wrong">
                That isn&apos;t word {p + 1}. Check your written copy, or show the words again.
              </p>
            ) : null}
          </Field>
        ))}
        <div className="flex gap-2">
          <Button
            variant="ghost"
            onClick={() => {
              resetBackup()
              setStep('words')
            }}
          >
            Show words again
          </Button>
          <Button
            variant="primary"
            className="flex-1"
            disabled={!quizFilled}
            onClick={() => {
              if (positions.length === 3 && positions.every((p, i) => quizAnswerOk(answer(i), words[p]))) setStep('name')
              // Say which words are wrong rather than doing nothing.
              else setJudged([true, true, true])
            }}
          >
            Continue
          </Button>
        </div>
      </div>
    )
  }

  if (step === 'name') {
    return (
      <NameStep
        typed={nameTyped}
        onType={setNameTyped}
        onBack={() => {
          resetBackup()
          setStep('quiz')
        }}
        onPick={(label) => {
          setPicked(label)
          setStep('protect')
        }}
      />
    )
  }

  if (step === 'protect') {
    return (
      <div className="space-y-3">
        {fields}
        <GroupNotice check={() => controller.checkGroup()} />
        <Button
          variant="primary"
          className="w-full"
          loading={running || preparing}
          disabled={running || preparing || protection === null || mnemonic === null}
          onClick={() => mnemonic && start(mnemonic)}
        >
          Continue to funding
        </Button>
        {problem ? <p className="text-[12px] text-anvil-500 dark:text-anvil-400">{problem}</p> : null}
        <ErrorBox error={error} />
        <Button variant="ghost" size="sm" disabled={running || preparing} onClick={() => setStep('name')}>Back</Button>
      </div>
    )
  }

  const faucets = faucetUrls()
  const quickFaucet = faucets.find(fillsAddress)
  // Until the address holds the minimum, it stays on screen: a smaller payment needs the rest.
  const enough = seen >= MIN_DEPOSIT_DUFFS
  const otherWays = (
    <>
      <p className="text-dense">
        Send at least <span className="font-mono">{MIN_DEPOSIT_DUFFS / 1e8} DASH</span><FiatNote dash={MIN_DEPOSIT_DUFFS / 1e8} /> to this address from any Dash wallet;{' '}
        <span className="font-mono">{SUGGESTED_DEPOSIT_DASH} DASH</span><FiatNote dash={SUGGESTED_DEPOSIT_DASH} /> is suggested. It becomes your
        Platform credits: about {creditsAsDash(typicalIssueCredits())} DASH per issue<FiatNote dash={creditsToDash(typicalIssueCredits())} />, <PushCostText />.{' '}
        <TestCreditsNote />
      </p>
      <p className="text-dense font-medium" data-testid="fund-once">
        Send one payment. Once the address holds enough, Forge turns what is there into your identity; anything sent after that stays on the address.
      </p>
      <p className="text-dense text-anvil-600 dark:text-anvil-300" data-testid="push-storage-hint">
        <PushStorageHint />
      </p>
      {/* Copy, and a wallet link for paying from this same phone (QW3-008). */}
      {address ? <PaymentAddress address={address} amountDash={SUGGESTED_DEPOSIT_DASH} label="Deposit address" /> : null}
      <FaucetLinks urls={quickFaucet ? faucets.filter((url) => url !== quickFaucet) : faucets} suffix={quickFaucet ? ' (paste the address above)' : ''} />
    </>
  )
  return (
    <div className="space-y-3" data-testid="fund-step">
      <TestCreditsBadge />
      {quickFaucet ? (
        <>
          {!enough ? <p className="text-dense">Fund your identity with free test DASH. Once it arrives, Forge creates the identity.</p> : null}
          {/* Once enough is seen, a second one would only stay on the address (fund-once). */}
          {address && !enough ? <FaucetButton url={quickFaucet} address={address} /> : null}
        </>
      ) : (
        otherWays
      )}
      {address ? <span data-testid="deposit-address" className="sr-only">{address}</span> : null}
      <div className="flex items-center gap-2 text-dense text-anvil-600 dark:text-anvil-300" aria-live="polite">
        {running ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
        <span data-testid="create-stage">{stage ?? STAGE_TEXT['waiting-deposit']}</span>
        {seen > 0 ? (
          <span className="inline-flex items-center gap-1 text-verify-700 dark:text-verify-400">
            <Check className="h-3.5 w-3.5" aria-hidden /> {(seen / 1e8).toFixed(4)} DASH seen<FiatNote dash={seen / 1e8} balance />
          </span>
        ) : null}
      </div>
      {running ? (
        <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="fund-hint">
          {enough
            ? 'Your deposit is here. Keep this page open while Forge creates the identity.'
            : seen > 0
              ? `Send at least ${Math.ceil((MIN_DEPOSIT_DUFFS - seen) / 10_000) / 10_000} DASH more to the same address: creating the identity takes ${MIN_DEPOSIT_DUFFS / 1e8} DASH.`
              : 'Keep this page open. It sees your deposit by itself, usually within a few minutes.'}
        </p>
      ) : null}
      {quickFaucet && !enough ? (
        <details className="text-dense" data-testid="fund-other-ways">
          <summary className="hit-area cursor-pointer select-none font-medium text-anvil-700 hover:text-anvil-900 dark:text-anvil-200 dark:hover:text-anvil-50">
            Send from a wallet or another faucet
          </summary>
          <div className="mt-2 space-y-3">{otherWays}</div>
        </details>
      ) : null}
      {error && !running && notCreated === 'final' ? (
        // Nothing left to retry with: this deposit cannot create the identity.
        <div className="space-y-3" data-testid="signin-failed">
          <ErrorBox error={error} />
          <p className="text-dense text-anvil-600 dark:text-anvil-300">
            Discard this creation and start again: new words and a new deposit of at least {MIN_DEPOSIT_DUFFS / 1e8} DASH<FiatNote dash={MIN_DEPOSIT_DUFFS / 1e8} />.
          </p>
          {discardWarning ? <p className="text-dense text-caution-700 dark:text-caution-400">{discardWarning}</p> : null}
          <Button variant="outline" className="w-full" onClick={discard}>
            {discardWarning ? 'Discard anyway' : 'Discard this creation'}
          </Button>
        </div>
      ) : error && !running ? (
        <StepFailed
          {...(notCreated === 'retry'
            ? { error, retryLabel: 'Try again with the same deposit' }
            : { error: `${error} — anything you sent is recorded on this device: "Try again" resumes (or reopen this sheet later and type your 12 words).` })}
          onRetry={() => {
            const words = runWords.current ?? mnemonic
            if (words) void start(words)
            else {
              setStep('loading')
              setAttempt((a) => a + 1)
            }
          }}
        />
      ) : null}
    </div>
  )
}

/**
 * Optional, before the passkey: the username the identity gets right after it is created, and
 * the name its passkey is saved under. Skipped, the passkey is saved as "Dash Forge" and a name
 * can be registered later.
 */
function NameStep({ typed, onType, onPick, onBack }: { onBack: () => void; typed: string; onType: (t: string) => void; onPick: (label: string | null) => void }): JSX.Element {
  const { check, label, shown, free, retry } = useNameAvailability(typed, null)
  return (
    <form
      className="space-y-3"
      data-testid="create-username"
      onSubmit={(e) => {
        e.preventDefault()
        if (free && label !== null) onPick(label)
      }}
    >
      <p className="text-dense font-medium">Choose a username</p>
      <p className="text-[12px] text-anvil-500 dark:text-anvil-400">
        It shows instead of your identity id (<span className="font-mono">/alice/project</span>), and your passkey is saved under it. It is
        registered from your new balance right after the identity is created (up to {creditsAsDash(NAME_REGISTER_CREDITS)} DASH
        <FiatNote dash={creditsToDash(NAME_REGISTER_CREDITS)} kind="bound" />).
      </p>
      <Field label="Username" htmlFor="create-username-input">
        <div className="flex items-center gap-1.5">
          <Input
            id="create-username-input"
            value={typed}
            onChange={(e) => onType(e.target.value)}
            className="font-mono"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={80}
            aria-invalid={check.kind === 'invalid'}
            aria-describedby="create-username-status"
            data-testid="username-input"
            autoFocus
          />
          <span className="shrink-0 font-mono text-anvil-500 dark:text-anvil-400">.dash</span>
        </div>
      </Field>
      <div id="create-username-status" aria-live="polite" className="min-h-5" data-testid="username-status">
        <NameStatus check={check} shown={shown} onPick={onType} onRetry={retry} />
      </div>
      <Button type="submit" variant="primary" className="w-full" disabled={!free} data-testid="create-username-continue">
        {free && label !== null ? `Continue as ${label}.dash` : 'Continue'}
      </Button>
      <Button type="button" variant="ghost" size="sm" onClick={() => onPick(null)} data-testid="create-username-skip">
        Skip for now
      </Button>
      <Button type="button" variant="ghost" size="sm" onClick={onBack}>Back</Button>
    </form>
  )
}
