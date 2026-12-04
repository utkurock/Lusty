// One routed swap, from quote to ledger.
// ====================================
// The pieces beside this file each answer one question — may this path be
// taken, what does it cost, how much of the book is already in flight, what
// did the routes do. Nothing composed them, so nothing called them: the USDC
// leg of a put went through the distributor's bridge instead. This is the
// composition, and it runs on the server because two of the pieces live there.
// The in-flight bound and the journal are this process's memory; a swap built
// in the browser would hold no reservation and leave no record.
//
// TWO CALLS, AND THE WALLET BETWEEN THEM. `prepareRoutedSwap` quotes, reserves
// and builds the transaction the writer signs. `settleRoutedSwap` reads what
// the ledger says happened and releases the reservation either way. Between
// them the writer's wallet signs and submits, and nothing here holds a key.
//
// THE LEDGER DECIDES WHAT FILLED. A client reporting "it filled for this much"
// is not evidence. Settle fetches the transaction and its operation from
// Horizon and records the fill only when a successful path payment with these
// ends, this account and this amount is on the ledger. Anything else releases
// the reservation and records that the swap did not fill.
//
// AND IT MUST BE THE TRANSACTION PREPARE BUILT. Matching by shape alone let a
// caller name any path payment of the right ends and amount — an old one, one
// that cost far more than this swap was allowed to, the same one for several
// ids — and have each journaled as this swap's fill, which is what the monitor
// reads realised slippage off. So prepare keeps the hash it built, settle
// accepts that hash only, and one hash closes at most one swap.

import { randomUUID } from 'crypto'
import { Horizon } from '@stellar/stellar-sdk'
import { HORIZON_URL } from '../stellar'
import { CASH } from '../assets'
import { USDC_CODE, USDC_ISSUER, USDC_ROUTES_TO_CASH } from '../usdc'
import type { UnderlyingAsset } from '../assets'
import { routeFor, type Route } from './allowlist'
import { quoteRoute, RouteRefused, type RouteRefusalCode } from './quote'
import { buildSwapTx, prepareSwap, type RoutedSwap } from './execute'
import { reserve, release, RoutingCapExceeded, type Reserved } from './budget'
import { record } from './journal'

/** The one route a vault flow takes today: the writer's USDC into put cash. */
export function cashRoute(): Route {
  const route = routeFor(
    { code: USDC_CODE, issuer: USDC_ISSUER },
    { code: CASH.code, issuer: CASH.issuer },
  )
  // A missing route is a broken allowlist, not a market condition.
  if (!route) throw new Error(`usdc->${CASH.code.toLowerCase()} is not on the routing allowlist`)
  return route
}

interface Pending {
  address: string
  book: string
  reserved: Reserved
  swap: RoutedSwap
  /** The hash of the transaction prepare built; the only one that fills it. */
  txHash: string
  /** Same lapse as the reservation: an abandoned swap must not linger. */
  expiresAt: number
}

/** Matches the budget's reservation TTL, so the two lapse together. */
const PENDING_TTL_MS = 120_000

const pending = new Map<string, Pending>()

/**
 * Hashes that already closed a swap, until no pending swap could still carry
 * them. Two prepares for one account in the same second build the same
 * transaction — same sequence number, same time bounds — so the same hash, and
 * without this one ledger fill would settle both. Bounded by time: an entry
 * outlives every swap prepared before it was written, and no longer.
 */
const closedBy = new Map<string, number>() // txHash -> forgetAt

function sweep(now: number): void {
  for (const [id, p] of pending) {
    if (p.expiresAt <= now) pending.delete(id)
  }
  for (const [hash, forgetAt] of closedBy) {
    if (forgetAt <= now) closedBy.delete(hash)
  }
}

export interface PreparedSwap {
  id: string
  xdr: string
  /** Exactly what the writer receives. */
  destAmount: number
  /** What the path finder quoted it at. */
  quoted: number
  /** The most it may cost; the network enforces this, not us. */
  sendMax: number
}

export class RoutedSwapRefused extends Error {
  constructor(
    message: string,
    readonly code: RouteRefusalCode | 'routing_cap',
  ) {
    super(message)
    this.name = 'RoutedSwapRefused'
  }
}

/**
 * Quote, reserve and build, or refuse before anything is signed.
 *
 * Every refusal is journaled, because a refusal mix is what the monitor reads
 * to tell an empty book from an allowlist that has fallen behind the market.
 */
export async function prepareRoutedSwap(params: {
  address: string
  book: UnderlyingAsset
  destAmount: number
  now?: number
}): Promise<PreparedSwap> {
  const { address, book, destAmount } = params
  const now = params.now ?? Date.now()
  if (!USDC_ROUTES_TO_CASH) {
    throw new RoutedSwapRefused('the cash puts escrow is USDC; there is nothing to route', 'path_not_allowed')
  }
  const route = cashRoute()

  const refuse = (code: RouteRefusalCode | 'routing_cap', reason: string): never => {
    record({ kind: 'refused', route: route.id, book: book.symbol, code, reason, at: now })
    throw new RoutedSwapRefused(reason, code)
  }

  let swap: RoutedSwap
  try {
    swap = prepareSwap(await quoteRoute(route, destAmount, now), address, now)
  } catch (e) {
    if (e instanceof RouteRefused) return refuse(e.code, e.message)
    throw e
  }

  // Built first: it reads the account and refuses one that cannot pay, so
  // capacity is only ever held for a swap that could actually execute.
  let built: { xdr: string; hash: string }
  try {
    built = await buildSwapTx(swap, address)
  } catch (e) {
    if (e instanceof RouteRefused) return refuse(e.code, e.message)
    throw e
  }

  // One live prepare per address and book: a new one replaces the last, so
  // repeating prepare never stacks holds on the same writer's behalf.
  for (const [id, p] of pending) {
    if (p.address === address && p.book === book.symbol) {
      release(p.reserved)
      pending.delete(id)
    }
  }

  // Both ends are dollars, so the receive amount is the USD the book carries.
  let reserved: Reserved
  try {
    reserved = reserve(book, destAmount, now)
  } catch (e) {
    if (e instanceof RoutingCapExceeded) return refuse('routing_cap', e.message)
    throw e
  }

  sweep(now)
  const id = randomUUID()
  pending.set(id, {
    address,
    book: book.symbol,
    reserved,
    swap,
    txHash: built.hash.toLowerCase(),
    expiresAt: now + PENDING_TTL_MS,
  })
  return { id, xdr: built.xdr, destAmount: swap.destAmount, quoted: swap.quote.sendAmount, sendMax: swap.sendMax }
}

/** What Horizon says one path payment did. The subset settle reads. */
export interface LedgerPathPayment {
  successful: boolean
  type: string
  from: string
  to: string
  amount: string
  source_amount: string
  asset_code?: string
  asset_issuer?: string
  source_asset_code?: string
  source_asset_issuer?: string
}

/**
 * Why this ledger operation is not the swap that was prepared. Null means it is.
 *
 * Pure so the half that decides is testable without pretending to be Horizon.
 */
export function fillRefusal(swap: RoutedSwap, address: string, op: LedgerPathPayment | null): string | null {
  if (!op) return 'no path payment in that transaction'
  if (!op.successful) return 'the transaction failed on the ledger'
  if (op.type !== 'path_payment_strict_receive') return `expected a strict-receive path payment, found ${op.type}`
  if (op.from !== address || op.to !== address) return 'the payment is not from and to the writer who prepared it'
  const { send, receive } = swap.quote.route
  if (op.source_asset_code !== send.code || op.source_asset_issuer !== send.issuer) return 'it spent a different asset'
  if (op.asset_code !== receive.code || op.asset_issuer !== receive.issuer) return 'it delivered a different asset'
  if (Number(op.amount) !== swap.destAmount) return `it delivered ${op.amount}, not ${swap.destAmount}`
  // The network will not let the prepared transaction spend past sendMax, so a
  // payment that did was some other transaction, whatever else it matches.
  if (!(Number(op.source_amount) <= swap.sendMax)) {
    return `it spent ${op.source_amount}, above the ${swap.sendMax} bound`
  }
  return null
}

export type SettledSwap =
  | { filled: true; destAmount: number; spent: number; quoted: number }
  | { filled: false; reason: string; retry?: true }

/**
 * The ledger could not be asked. Not the same answer as "no such payment": an
 * outage says nothing about what the writer's transaction did, so a swap is
 * not closed on one.
 */
export class LedgerUnreadable extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LedgerUnreadable'
  }
}

async function readPathPayment(txHash: string): Promise<LedgerPathPayment | null> {
  let ops: any
  try {
    ops = await new Horizon.Server(HORIZON_URL).operations().forTransaction(txHash).call()
  } catch (e: any) {
    // A 404 is Horizon's answer that the transaction is not on the ledger.
    // Anything else is Horizon not answering.
    if (e?.response?.status === 404) return null
    throw new LedgerUnreadable(e?.message ?? 'horizon unreachable')
  }
  const op = ops?.records?.[0] as any
  if (!op) return null
  return { ...op, successful: op.transaction_successful }
}

/**
 * Close a prepared swap against the ledger, or against the writer's word that
 * it never reached it.
 *
 * Without a hash the swap is abandoned: the writer declined to sign, or the
 * network refused the submission, and either way nothing moved — a path
 * payment is atomic. That is the one claim taken on the caller's word, and the
 * most it can do is release a reservation the caller holds anyway.
 */
export async function settleRoutedSwap(params: {
  id: string
  txHash?: string
  reason?: string
  now?: number
  read?: (txHash: string) => Promise<LedgerPathPayment | null>
}): Promise<SettledSwap> {
  const now = params.now ?? Date.now()
  sweep(now)
  const p = pending.get(params.id)
  if (!p) return { filled: false, reason: 'no such swap, or it lapsed' }

  const { route } = p.swap.quote
  const notFilled = (reason: string): SettledSwap => {
    pending.delete(params.id)
    release(p.reserved)
    record({ kind: 'refused', route: route.id, book: p.book, code: 'not_filled', reason, at: now })
    return { filled: false, reason }
  }

  if (!params.txHash) return notFilled(params.reason?.slice(0, 200) || 'abandoned before submission')

  const hash = params.txHash.toLowerCase()
  if (hash !== p.txHash) return notFilled('that is not the transaction prepared for this swap')

  let op: LedgerPathPayment | null
  try {
    op = await (params.read ?? readPathPayment)(hash)
  } catch (e) {
    // The swap stays pending and its reservation stays held: recording it as
    // unfilled would put a fill the ledger may well hold into the journal as a
    // refusal, and drop the only record that could be settled correctly later.
    if (e instanceof LedgerUnreadable) {
      return { filled: false, reason: `the ledger could not be read (${e.message}); try again`, retry: true }
    }
    throw e
  }
  // Another settle of this same id may have closed it while Horizon answered.
  // It journaled the outcome already; a second entry would contradict it.
  if (pending.get(params.id) !== p) return { filled: false, reason: 'no such swap, or it lapsed' }
  const refusal = fillRefusal(p.swap, p.address, op)
  if (refusal) return notFilled(refusal)

  // Checked and marked in one synchronous step, after the ledger read and with
  // no await before record(). Placed before the read, every concurrent settle
  // of swaps sharing this hash would pass the check while the others waited on
  // Horizon, and each would journal the one fill as its own.
  if (closedBy.has(hash)) return notFilled('that transaction already closed another swap')
  closedBy.set(hash, now + 2 * PENDING_TTL_MS)

  pending.delete(params.id)
  release(p.reserved)
  const spent = Number(op!.source_amount)
  record({
    kind: 'filled',
    route: route.id,
    book: p.book,
    destAmount: p.swap.destAmount,
    quoted: p.swap.quote.sendAmount,
    spent,
    at: now,
  })
  return { filled: true, destAmount: p.swap.destAmount, spent, quoted: p.swap.quote.sendAmount }
}

/** Tests only. */
export function resetRoutedSwaps(): void {
  pending.clear()
  closedBy.clear()
}
