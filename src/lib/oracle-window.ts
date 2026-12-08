/**
 * How long after expiry a position can still be settled.
 *
 * Settlement is priced at the oracle's reading for the expiry timestamp, and
 * the contract fails closed when it cannot get one. Reflector keeps a ring
 * buffer of historical prices, not a permanent record: once the expiry period
 * is pruned, `price(asset, expiry)` returns nothing, and the contract's only
 * fallback — the live price — is gated on being within an hour of expiry, so
 * that a late settlement cannot pick its own price. Past that point a position
 * settles only at a price written on chain while the oracle still had it — by
 * the first settlement on its expiry or by `record_price` (v5 onwards). Without
 * one, settle is refused until UNPRICED_RELEASE_SECS after expiry and then
 * releases the collateral to its owner as kept, assigned or not. A v4 instance
 * has neither, and its collateral stays escrowed for good.
 *
 * How long the buffer reaches back is the feed's, per network, and measured:
 * each asset declares it as `oracleHistorySecs` (lib/assets/config).
 *
 * This lives alone in a leaf module because both sides of the app need it and
 * only one of them can afford the settlement runner's imports. The server uses
 * it to decide what to attempt; the dashboard uses it to stop describing a
 * position nobody can close as one that is about to be closed.
 */
export interface OracleWindowed {
  oracleHistorySecs: number
}

/**
 * The shortest window any of these books declares, in seconds, or 0 when none
 * has a measured one (the public network before D3). One runner settles every
 * book and one page describes them all, so the shortest is the one that binds.
 */
export function shortestWindowSecs(books: OracleWindowed[]): number {
  const windows = books.map((b) => b.oracleHistorySecs).filter((s) => s > 0)
  return windows.length === 0 ? 0 : Math.min(...windows)
}

/** A declared window in hours for people to read ("11 hours"), or null when it is not measured. */
export function windowHours(secs: number): string | null {
  if (!(secs > 0)) return null
  const hours = +(secs / 3600).toFixed(1)
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}`
}

/** The last moment the asset's feed still prices this expiry. */
export function settleBy(expiry: Date, asset: OracleWindowed): Date {
  return new Date(expiry.getTime() + asset.oracleHistorySecs * 1000)
}

/**
 * How long after expiry a v5+ instance keeps refusing to settle a position with
 * no recorded price, before releasing it as kept. The contract's
 * `UNPRICED_RELEASE_SECS`.
 */
export const UNPRICED_RELEASE_SECS = 30 * 24 * 60 * 60

/**
 * What an instance holds for an expiry the oracle has dropped: its recorded
 * price (v5+), no price (v5+), no `recorded_price` at all (v4), or a read that
 * failed.
 */
export type PastWindowPrice = 'recorded' | 'unrecorded' | 'unsupported' | 'unknown'

/**
 * Where an expired, unsettled position stands once the oracle no longer has
 * its expiry. A recorded price settles it whenever the sweep gets there; no
 * price means the contract releases it to its owner as kept at `releaseAt`;
 * a v4 instance has neither, and the collateral stays escrowed.
 */
export interface PastWindow {
  price: PastWindowPrice
  releaseAt: string | null
}

export function pastWindow(expiry: Date, price: PastWindowPrice): PastWindow {
  return {
    price,
    releaseAt:
      price === 'unrecorded'
        ? new Date(expiry.getTime() + UNPRICED_RELEASE_SECS * 1000).toISOString()
        : null,
  }
}

/** Whether the oracle can still price this expiry. */
export function withinOracleWindow(expiry: Date, asset: OracleWindowed, now: Date = new Date()): boolean {
  return now.getTime() <= settleBy(expiry, asset).getTime()
}
