import { IS_TESTNET } from './stellar'

/**
 * The controlled launch (M3-12, decision D7).
 *
 * A book on the public network opens to everyone at once, but not at full
 * size. Until its first settlement cycles have closed clean — every position of
 * its first expiries settled at its expiry's period record, nothing stranded —
 * each wallet may hold only a small amount in it. Two things bound the launch
 * together:
 *
 *   • on chain, the instance's own limits, set low at deploy (M2-02) and raised
 *     only on the contract's one-day delay;
 *   • here, a per-wallet ceiling on what the quoter will co-sign, which is the
 *     only place a per-wallet rule can live without an allowlist in the
 *     contract and the review surface it would add.
 *
 * The gate is lifted per book, by naming the book in `LAUNCH_CLEARED_BOOKS`
 * once its clean cycles are recorded (M3-14). Lifting is a deliberate change to
 * the deployment, not something the server decides from its own bookkeeping:
 * a clean cycle is judged against the chain, and the evidence for it is the
 * record, not a counter.
 *
 * Testnet is never gated. A ceiling that cannot be read refuses every quote on
 * a gated book rather than quoting without it.
 */

export interface LaunchPolicy {
  /** Whether this book is still in its controlled launch. */
  gated: boolean
  /** What one wallet may hold in the book while it is gated, in USD. */
  walletCapUsd?: number
}

const DEFAULT_WALLET_CAP_USD = 250

type LaunchEnv = Record<string, string | undefined>


/** The books named as cleared, upper-cased. */
export function clearedBooks(env: LaunchEnv): Set<string> {
  return new Set(
    (env.LAUNCH_CLEARED_BOOKS ?? '')
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean),
  )
}

/** Where one book stands. Pure: the network and environment are passed in. */
export function launchPolicyFor(
  book: string,
  { testnet, env }: { testnet: boolean; env: LaunchEnv },
): LaunchPolicy {
  if (testnet || clearedBooks(env).has(book.toUpperCase())) return { gated: false }
  const raw = env.LAUNCH_WALLET_CAP_USD
  const cap = raw === undefined || raw.trim() === '' ? DEFAULT_WALLET_CAP_USD : Number(raw)
  if (!(Number.isFinite(cap) && cap > 0)) {
    throw new Error(`LAUNCH_WALLET_CAP_USD must be a positive number of USD, got "${raw}"`)
  }
  return { gated: true, walletCapUsd: cap }
}

/** Where one book stands on this deployment. */
export function launchPolicy(book: string): LaunchPolicy {
  return launchPolicyFor(book, { testnet: IS_TESTNET, env: process.env })
}
