/**
 * The user action a write belongs to (QW3-039). One action (a fork, a Settings save, a merge) may
 * sign many writes; each write's charge is reported later, once it is measured. A write reported
 * while an action is open carries the action's id, so its toast folds into that action's one
 * toast however late the measurement lands.
 *
 * Only a modal dialog opens a scope (nothing else on the page writes while it is open); an action
 * that runs beside the page tags its own signer instead (`WriteAuth.spendAction`), which wins.
 */

let open: string | null = null

/** The id of the action open now, if any. */
export function currentSpendAction(): string | null {
  return open
}

/**
 * Run `run` as action `id`: writes reported while it runs carry `id`. An action started inside
 * another keeps the outer one (a fork that also writes a config is one action).
 */
export async function inSpendScope<T>(id: string, run: () => Promise<T>): Promise<T> {
  if (open !== null) return run()
  open = id
  try {
    return await run()
  } finally {
    open = null
  }
}

/** Per action, the charge reports still on their way (a write's measurement, then its report). */
const reports = new Map<string, Set<Promise<unknown>>>()

/** Track `report`, the coming report of one of action `id`'s writes, until it settles. */
export function noteActionReport(id: string, report: Promise<unknown>): void {
  let pending = reports.get(id)
  if (pending === undefined) reports.set(id, (pending = new Set()))
  const tracked = pending
  tracked.add(report)
  const drop = (): void => {
    tracked.delete(report)
    if (tracked.size === 0 && reports.get(id) === tracked) reports.delete(id)
  }
  report.then(drop, drop)
}

/**
 * Wait until every write of action `id` has reported its charge, reports noted meanwhile
 * included. Bounded by `capMs`; never rejects.
 */
export async function actionReportsSettled(id: string, capMs: number): Promise<void> {
  const deadline = Date.now() + capMs
  for (;;) {
    const pending = reports.get(id)
    const left = deadline - Date.now()
    if (pending === undefined || left <= 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const cap = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, left)
    })
    await Promise.race([Promise.allSettled([...pending]), cap]).finally(() => clearTimeout(timer))
  }
}
