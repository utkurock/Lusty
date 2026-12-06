import { NextResponse } from 'next/server'
import { errorRef } from '@/lib/api-error'
import {
  getPositionsForAddress,
  backfillPositionApr,
  type DbPosition,
} from '@/lib/db-queries'
import { isValidStellarAddress } from '@/lib/utils'
import { rateLimit } from '@/lib/rate-limit'
import { getClientIp } from '@/lib/anti-spam'
import { expiryLabel } from '@/lib/expiries'
import {
  getPositionsOf,
  getRecordedPrice,
  settlementPayout,
  VAULT_ID,
  type VaultPosition,
} from '@/lib/vault-contract'
import {
  fetchSettlements,
  settlementKey,
  type SettlementRecord,
} from '@/lib/contract-events'
import { settleableUnderlyings, type UnderlyingAsset } from '@/lib/assets'
import { getDailyCloses, closeOn, type DatedClose } from '@/lib/price-history'
import { realizedApr } from '@/lib/apr'
import {
  pastWindow,
  withinOracleWindow,
  type PastWindow,
  type PastWindowPrice,
} from '@/lib/oracle-window'

export const dynamic = 'force-dynamic'
export const revalidate = 0

// A wallet's positions, with the ledger as the source of truth.
// =============================================================
// Everything that decides what a position IS — its side, collateral, strike,
// expiry, premium, and whether it has settled and how — is read from the vault
// contract's own state. The database is consulted only for what it alone
// recorded: the APR the quote engine published at deposit time, and the
// transaction hashes. Where the two disagree about a shared field the contract
// wins, because the contract is what will actually pay out.
//
// This is what makes a position portable. It lives on chain, indexed by owner
// in contract state, so it is visible from any device and readable by anyone —
// including after this server and its database are gone.
//
// If the contract cannot be reached the response degrades to the database
// mirror, flagged as such, rather than showing the user nothing.

export interface PositionView extends DbPosition {
  /** Contract-assigned id — what `settle(id)` takes. */
  positionId: number
  outcome: 'open' | 'kept' | 'assigned'
  /**
   * What settlement paid the writer and in which token, computed with the
   * contract's own arithmetic. Null while the position is still open.
   *
   * This is the field that answers the question a settled position otherwise
   * leaves hanging — an assigned call returns cash, not the XLM that went in,
   * and a screen that says only "settled: yes" reads exactly like a screen
   * saying the money never came back.
   */
  payout: { amount: number; asset: string } | null
  /** Oracle price the contract settled against, when the event is still readable. */
  settlePrice: number | null
  settledAt: string | null
  /** The settle transaction, for a writer who wants to see it on the ledger. */
  settleHash: string | null
  /**
   * Where the APR beside it came from. `recorded` is the figure this server
   * measured when the position was written; `derived` is the same formula run
   * later against the day's closing price, for positions opened before the
   * rate was being recorded at all. Null when neither was possible — which is
   * shown as unknown, never as 0.00%.
   */
  aprSource: 'recorded' | 'derived' | null
  /**
   * For an expired, unsettled position the oracle no longer has a price for:
   * whether the instance recorded one, and if not when it releases the
   * collateral. Null for every other position.
   */
  pastWindow: PastWindow | null
}

export async function GET(req: Request) {
  try {
    const url = new URL(req.url)
    const address = url.searchParams.get('address') ?? ''
    if (!isValidStellarAddress(address)) {
      return NextResponse.json({ error: 'invalid address' }, { status: 400 })
    }

    // Keyed on the client, not on the address it asks about. Addresses are
    // free to mint, so an address-only key gave every caller as many buckets
    // as it cared to name, and each read here is a contract read per book.
    const rl = rateLimit(`positions:ip:${getClientIp(req) ?? 'anon'}`, 60_000, 60)
    if (!rl.ok) {
      return NextResponse.json(
        { error: `rate limited — retry after ${rl.retryAfter}s` },
        { status: 429 }
      )
    }

    // Every book with an instance to read, not just the one this application
    // started with. A wallet's list of what it holds is not an aggregate — no
    // total is taken here — so returning both books mixes nothing, and each
    // row says which one it came from.
    //
    // Wider than the tradeable set on purpose, exactly as settlement is: an
    // asset withdrawn from quoting still has open positions, and a writer must
    // be able to see the collateral they are waiting on.
    const books = settleableUnderlyings()

    // Each source is best-effort on its own: a database outage must not hide
    // positions that are perfectly readable from the ledger, and vice versa.
    const [reads, mirror, settlements] = await Promise.all([
      Promise.all(
        books.map(async (asset) => ({
          asset,
          positions: await getPositionsOf(address, 100, asset).catch((err) => {
            console.warn(`vault/positions: ${asset.symbol} contract read failed`, err)
            return null
          }),
        }))
      ),
      getPositionsForAddress(address).catch((err) => {
        console.warn('vault/positions: database read failed', err)
        return [] as DbPosition[]
      }),
      // Best-effort, and only ever additive: it carries the settlement price
      // and hash, never whether a position settled. The contract owns that.
      fetchSettlements().catch((err) => {
        console.warn('vault/positions: settlement events unavailable', err)
        return new Map<string, SettlementRecord>()
      }),
    ])

    const answered = reads.filter(
      (r): r is { asset: UnderlyingAsset; positions: VaultPosition[] } =>
        r.positions !== null
    )

    if (answered.length === 0) {
      return NextResponse.json(
        { ok: true, source: 'database', positions: mirror },
        { headers: { 'Cache-Control': 'no-store' } }
      )
    }

    // A book that could not be read is named rather than left out. Silently
    // returning the books that answered would show a writer a shorter list
    // than they hold and give them no way to know it was short.
    const unreadable = reads
      .filter((r) => r.positions === null)
      .map((r) => r.asset.symbol)

    // Price history is per book — an XLM close cannot reconstruct a BTC rate —
    // and only rows written before the deposit route recorded an APR need it.
    const closes = new Map<string, DatedClose[]>(
      await Promise.all(
        answered.map(
          async (b) =>
            [
              b.asset.symbol,
              await getDailyCloses(b.asset).catch((err) => {
                console.warn(
                  `vault/positions: ${b.asset.symbol} price history unavailable`,
                  err
                )
                return [] as DatedClose[]
              }),
            ] as [string, DatedClose[]]
        )
      )
    )

    // Keyed by book as well as id: each instance numbers its positions from
    // zero, so the number alone would hand one book's deposit row to another
    // book's position.
    const byPosition = new Map<string, DbPosition>()
    for (const row of mirror) {
      if (row.positionId !== null) {
        byPosition.set(`${row.underlying}#${row.positionId}`, row)
      }
    }

    const recorded = await readPastWindowPrices(answered)

    const positions = answered.flatMap((b) =>
      b.positions.map((p) =>
        merge(
          address,
          p,
          b.asset,
          byPosition.get(`${b.asset.symbol}#${p.id}`),
          settlements.get(settlementKey(b.asset.contracts.vault, p.id)),
          closes.get(b.asset.symbol) ?? [],
          recorded.get(pastWindowKey(b.asset, p.expiry))
        )
      )
    )

    // Write down whatever had to be reconstructed, so the next read does not
    // depend on an outside feed being up. Fire and forget: the response is
    // already correct, and a database that will not take the note must not
    // cost the caller their positions.
    //
    // The APR only, against the position's own row: the close it was derived
    // from is the indexing day's, so it is shown here and never stored as the
    // price the position opened at.
    void Promise.all(
      positions
        .filter((p) => p.aprSource === 'derived' && p.apr !== null && p.depositHash)
        .map((p) =>
          backfillPositionApr(
            { address, underlying: p.underlying, positionId: p.positionId },
            p.apr as number
          )
        )
    ).catch((err) => console.warn('vault/positions: APR backfill failed', err))

    return NextResponse.json(
      {
        ok: true,
        source: 'contract',
        // Kept for callers written when there was one instance; `books` is
        // what a caller reading more than XLM should use.
        contractId: VAULT_ID,
        books: answered.map((b) => ({
          underlying: b.asset.symbol,
          contractId: b.asset.contracts.vault,
        })),
        ...(unreadable.length > 0 ? { unreadableBooks: unreadable } : {}),
        positions,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (e: any) {
    return NextResponse.json(
      { error: 'failed to load positions', ref: errorRef('vault/positions', e) },
      { status: 500 }
    )
  }
}

const pastWindowKey = (asset: UnderlyingAsset, expiry: Date) =>
  `${asset.contracts.vault}|${expiry.getTime()}`

/**
 * What each instance holds for the expiries of positions the oracle can no
 * longer price. One read per instance and expiry, not per position: the price
 * belongs to the expiry. A failed read is 'unknown' rather than a failed page.
 */
async function readPastWindowPrices(
  books: { asset: UnderlyingAsset; positions: VaultPosition[] }[],
  now: Date = new Date()
): Promise<Map<string, PastWindowPrice>> {
  const wanted = new Map<string, { asset: UnderlyingAsset; expiry: Date }>()
  for (const { asset, positions } of books) {
    for (const p of positions) {
      if (p.settled || p.expiry > now || withinOracleWindow(p.expiry, asset, now)) continue
      wanted.set(pastWindowKey(asset, p.expiry), { asset, expiry: p.expiry })
    }
  }
  const out = new Map<string, PastWindowPrice>()
  await Promise.all(
    [...wanted].map(async ([key, { asset, expiry }]) => {
      out.set(
        key,
        await getRecordedPrice(expiry, asset).catch((err) => {
          console.warn(`vault/positions: ${asset.symbol} recorded price unreadable`, err)
          return 'unknown' as const
        })
      )
    })
  )
  return out
}

/**
 * Contract state, plus the off-chain fields it does not carry. Only the APR
 * and the transaction hashes come from the mirror — every economic field is
 * the ledger's.
 */
function merge(
  address: string,
  position: VaultPosition,
  asset: UnderlyingAsset,
  mirror: DbPosition | undefined,
  settlement: SettlementRecord | undefined,
  closes: DatedClose[],
  pastWindowPrice: PastWindowPrice | undefined
): PositionView {
  const openedAt = mirror?.createdAt ?? null
  const spotAtOpen =
    mirror?.spotAtOpen ?? (openedAt != null ? closeOn(closes, openedAt) : null)
  const { apr, aprSource } = resolveApr(position, mirror, openedAt, spotAtOpen)

  return {
    id: mirror?.depositHash ?? `position-${position.id}`,
    positionId: position.id,
    address,
    type: position.side,
    asset: position.side === 'call' ? asset.symbol : asset.cash.code,
    underlying: asset.symbol,
    collateralAmount: position.collateral,
    strikePrice: position.strike,
    apr,
    // `aprSource` is the field the UI reads; the mirror's own flag is passed
    // through only because PositionView extends the row it came from.
    aprSource,
    aprDerived: aprSource === 'derived',
    spotAtOpen,
    premium: position.premium,
    depositHash: mirror?.depositHash ?? '',
    premiumHash: mirror?.premiumHash ?? null,
    expiryIso: position.expiry.toISOString(),
    expiryLabel: expiryLabel(position.expiry),
    daysToExpirySnapshot: mirror?.daysToExpirySnapshot ?? null,
    createdAt: mirror?.createdAt ?? position.expiry.getTime(),
    settled: position.settled,
    outcome: position.outcome,
    payoutHash: mirror?.payoutHash ?? null,
    // Contract state cannot know this — the conversion is a separate
    // transaction — so it comes from the mirror or not at all.
    fundedWith: mirror?.fundedWith ?? null,
    payout: settlementPayout(position, asset),
    settlePrice: settlement?.priceUsd ?? null,
    settledAt: settlement?.at ?? null,
    settleHash: settlement?.txHash ?? null,
    pastWindow: pastWindowPrice ? pastWindow(position.expiry, pastWindowPrice) : null,
  }
}

/**
 * The APR to show beside this position's premium.
 *
 * Recorded first: that is the rate measured against the price the underlying
 * actually had when the position was written, and nothing computed afterwards
 * beats it. Failing that the same formula runs against the closing price for
 * the day it opened, which is what the older rows have — the engine's APR was
 * never written down for them, and printing 0.00% for a position that paid a
 * premium is worse than printing a figure a day's close can justify.
 *
 * A put needs no price at all: its collateral is already the capital.
 */
function resolveApr(
  position: VaultPosition,
  mirror: DbPosition | undefined,
  openedAt: number | null,
  spotAtOpen: number | null
): { apr: number | null; aprSource: PositionView['aprSource'] } {
  if (mirror?.apr != null) {
    return {
      apr: mirror.apr,
      aprSource: mirror.aprDerived ? 'derived' : 'recorded',
    }
  }
  if (openedAt == null) return { apr: null, aprSource: null }

  const derived = realizedApr({
    side: position.side,
    collateral: position.collateral,
    premium: position.premium,
    openedAt,
    expiry: position.expiry.getTime(),
    spotAtOpen,
  })
  return derived == null
    ? { apr: null, aprSource: null }
    : { apr: derived, aprSource: 'derived' }
}
