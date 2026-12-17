/**
 * Shared item-number bounds (`$defs.num`: positive u32 integer, 1..4294967295) kept in an
 * SDK-free module so lightweight routing hooks (`hooks/use-query-param.ts`) never pull in SDK
 * query code.
 */

/** The largest issue or PR number the contracts accept (`$defs.num`: 1 to u32 max). */
export const MAX_ITEM_NUMBER = 4_294_967_295

/** An issue or PR number from the URL, or NaN when it is not one the contracts can hold. */
export function parseItemNumber(raw: string): number {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return Number.NaN
  const n = Number(trimmed)
  return Number.isInteger(n) && n >= 1 && n <= MAX_ITEM_NUMBER ? n : Number.NaN
}
