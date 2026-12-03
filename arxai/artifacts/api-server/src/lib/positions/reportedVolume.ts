// The shipped EAs report a position's volume with two decimals, so 0.001 lots
// arrives as 0.00 and 0.006 as 0.01. A reported figure that is only the
// rounding of a size ARX already holds evidence for is that size; anything
// else is taken as reported. Pure.

const two = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const isTwoDecimals = (n: number) => Math.abs(n - two(n)) <= 1e-9;

/** `known`: sizes on record, best first. An open position is never 0 lots: a 0 takes the first known size. */
export function unroundedVolume(reported: number, known: ReadonlyArray<number | null | undefined>): number {
  if (!Number.isFinite(reported) || !isTwoDecimals(reported)) return reported;
  const sizes = known.filter((k): k is number => typeof k === "number" && Number.isFinite(k) && k > 0);
  const match = sizes.find((k) => Math.abs(k - reported) <= 0.005 + 1e-9);
  if (match != null) return match;
  return reported > 0 ? reported : sizes[0] ?? reported;
}
