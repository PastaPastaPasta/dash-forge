/**
 * Whether New pull request hides its title and description (w18): when no link or draft names a
 * head and the only branch to pick is the base itself. A repo with no branches at all keeps the
 * form, under its "has no branches yet" note.
 */
export function pullFormHidden(i: {
  readonly headKey: string
  readonly base: string
  readonly repoId: string
  readonly options: readonly { readonly repoId: string; readonly refName: string }[]
}): boolean {
  if (i.headKey !== '' || i.options.length === 0) return false
  return i.options.every((o) => o.repoId === i.repoId && o.refName === i.base)
}
