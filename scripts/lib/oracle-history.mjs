// How far back a Reflector feed still serves its period records.
//
// Reflector keeps a ring buffer, so a record for period T is served until the
// buffer wraps past it, and after that `price(asset, T)` returns nothing. Each
// asset declares that window as `oracleHistorySecs` (src/lib/assets/config.ts),
// and every judgement of whether an expired position can still settle at its
// price rests on it, so the number has to come from the chain, not from memory.
//
// The search walks back from the feed's latest period in whole periods:
// doubling until it finds a period the feed no longer serves, then bisecting
// between the last one served and the first one not. A single missing period
// (a hole the feed skipped) would end a bisection early, so before answering it
// looks a few periods past the edge and, if the feed serves any of them, keeps
// going from there.
//
// Pure: handed the reader, so the tests run it without a network.

/** Periods past the edge checked for a record, so a hole is not read as the end. */
export const HOLE_LOOKAHEAD = 3

/**
 * @param {object} io
 * @param {(periodsBack: number) => Promise<boolean>} io.served whether the feed serves the record that many periods before its latest
 * @param {number} io.maxPeriods how far back to look before giving up
 * @returns {Promise<{ periodsBack: number | null, capped: boolean, probes: number }>}
 *   periodsBack: the oldest period still served, counted back from the latest
 *   (null when not even the latest is); capped: the feed serves everything
 *   back to maxPeriods, so the real window is at least that.
 */
export async function oldestServed({ served, maxPeriods }) {
  let probes = 0
  const has = async (k) => {
    probes++
    return served(k)
  }
  if (!(await has(0))) return { periodsBack: null, capped: false, probes }

  // Bracket the edge: lo is served, hi is not.
  let lo = 0
  let hi = 1
  while (hi <= maxPeriods && (await has(hi))) {
    lo = hi
    hi *= 2
  }
  if (hi > maxPeriods) {
    if (await has(maxPeriods)) return { periodsBack: maxPeriods, capped: true, probes }
    hi = maxPeriods
  }

  for (;;) {
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2)
      if (await has(mid)) lo = mid
      else hi = mid
    }
    // `hi` may be a hole rather than the end: look a little further.
    let beyond = null
    for (let k = hi + 1; k <= Math.min(hi + HOLE_LOOKAHEAD, maxPeriods); k++) {
      if (await has(k)) {
        beyond = k
        break
      }
    }
    if (beyond === null) return { periodsBack: lo, capped: false, probes }
    if (beyond === maxPeriods) return { periodsBack: maxPeriods, capped: true, probes }
    lo = beyond
    hi = maxPeriods
    if (!(await has(hi))) continue
    return { periodsBack: maxPeriods, capped: true, probes }
  }
}
