'use client'
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useWalletContext } from '@/providers/WalletProvider'
import { formatUsdc, formatUnits, formatStrike } from '@/lib/utils'
import {
  ExternalLink,
  Loader2,
  Wallet,
  LayoutList,
  ArrowRight,
  ChevronRight,
} from 'lucide-react'
import { OnChainActivity } from '@/components/shared/OnChainActivity'
import { Panel } from '@/components/shared/Panel'
import { StatStrip } from '@/components/shared/StatStrip'
import { EmptyState } from '@/components/shared/EmptyState'
import { PageHeader } from '@/components/shared/PageHeader'
import {
  CASH,
  enabledUnderlyings,
  displayDecimalsOf,
  logoOf,
  resolveUnderlying,
  underlying,
  type UnderlyingSymbol,
} from '@/lib/assets'
import { withinOracleWindow, windowHours, type PastWindow } from '@/lib/oracle-window'
import { explorerTxUrl } from '@/lib/stellar'

// Mirrors DbPosition from the /api/vault/positions response. Positions are read
// from contract state and mirrored in the shared DB, so they show from any
// device rather than from whichever browser opened them.
interface Position {
  id: string
  address: string
  type: 'call' | 'put'
  asset: string
  collateralAmount: number
  strikePrice: number | null
  apr: number | null
  premium: number
  depositHash: string
  premiumHash: string | null
  expiryIso: string | null
  expiryLabel: string
  settled: boolean
  /**
   * How the contract resolved it. A covered call that is `assigned` gave up its
   * underlying and was paid cash; one that is `kept` got it back. The distinction
   * is the whole answer to "where did my collateral go", so it is carried all
   * the way to the card rather than flattened into settled/not.
   */
  outcome?: 'open' | 'kept' | 'assigned'
  /** Set by the server for an unsettled position the oracle no longer prices. */
  pastWindow?: PastWindow | null
  /** What settlement actually paid, in the token it paid in. */
  /** What settlement paid, in whichever asset paid it — cash, or the book's own. */
  payout?: { amount: number; asset: string } | null
  /**
   * Where the APR came from: measured at open, or reconstructed afterwards
   * from the day's close. Shown so a derived figure is never mistaken for the
   * one that was quoted.
   */
  aprSource?: 'recorded' | 'derived' | null
  /** Oracle price at expiry — the price the outcome was decided at. */
  settlePrice?: number | null
  settledAt?: string | null
  settleHash?: string | null
  /**
   * Contract-assigned id, or null for a position from the retired distributor
   * rail. Only the first kind can appear while the contract is reachable; the
   * second survives in the database mirror, and its book is closed.
   */
  positionId: number | null
  /**
   * The stablecoin the writer spent, when it was converted into the cash this
   * position escrows. The collateral is still cash — this only keeps "I paid
   * in USDC" from disappearing the moment it was converted.
   */
  fundedWith?: string | null
}

// Mirrors the /api/vault/portfolio response.
//
// Nothing on this screen recomputes a Greek. The requirement is that displayed
// risk matches the pricing engine's own output, and a client-side re-derivation
// would be a second opinion that drifts the moment either side changes. The
// numbers arrive already negated for the writer (lib/portfolio.ts owns that
// flip); all this file does is choose units and labels.
interface PortfolioGreeks {
  /** Whose book: the wallet is short every option it opened. */
  basis: 'writer'
  /** Underlying units. Negative = short the book's own asset. */
  netDelta: number
  /** USD per 1.00 of σ. Displayed per vol point, so divided by 100. */
  netVega: number
  pricedPositions: number
}

/** The vault's whole book at one expiry, from contract state. Not this wallet. */
interface VaultExpiryLoad {
  callUnderlying: number
  putUsd: number
  maxCallUnderlying: number
  maxPutUsd: number
}

interface ExpiryBucket {
  expiryIso: string
  expiryLabel: string
  daysToExpiry: number
  positions: number
  callCollateral: number
  putCollateralUsd: number
  premiumUsd: number
  netDelta: number | null
  netVega: number | null
  awaitingSettlement: number
  vault?: VaultExpiryLoad
}

interface Portfolio {
  source: 'contract' | 'database'
  counts: { open: number; awaitingSettlement: number; settled: number }
  /** Two tokens, deliberately never summed into one figure. */
  collateral: { callUnderlying: number; putUsd: number }
  premiumUsd: number
  greeks: PortfolioGreeks | null
  byExpiry: ExpiryBucket[]
  market: { spot: number } | null
}

function daysRemaining(expiryIso: string | null): number {
  if (!expiryIso) return 0
  const ms = new Date(expiryIso).getTime() - Date.now()
  return Math.max(0, Math.ceil(ms / (1000 * 60 * 60 * 24)))
}

function isExpired(expiryIso: string | null): boolean {
  if (!expiryIso) return false
  return new Date(expiryIso).getTime() <= Date.now()
}

/** Signed, with a real minus sign — the sign is the point of these numbers. */
function signed(n: number, digits = 2): string {
  const body = Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })
  return `${n < 0 ? '−' : '+'}${body}`
}

/**
 * Portfolio-level risk, straight from /api/vault/portfolio.
 *
 * The sign convention gets its own line on screen rather than a tooltip: a
 * reader who assumes these are the option's Greeks reads every number
 * backwards, and that is a worse failure than showing nothing.
 */
function RiskPanel({
  portfolio,
  symbol,
}: {
  portfolio: Portfolio
  symbol: string
}) {
  const g = portfolio.greeks

  // Absent Greeks are not zero risk, and must never render as zero. Say which
  // of the two reasons it is.
  const absence =
    portfolio.counts.open === 0
      ? 'nothing open to price (expired positions settle at a price the oracle already fixed)'
      : !portfolio.market
        ? 'price feed unavailable, so live risk cannot be computed'
        : 'positions could not be priced'

  return (
    <Panel
      title="Portfolio risk"
      note="you wrote these options, so your book carries the opposite sign to the option itself"
    >
      {g ? (
        <>
          <StatStrip
            stats={[
              {
                label: 'Net delta',
                value: signed(g.netDelta),
                unit: symbol,
                sub: `${g.netDelta < 0 ? 'short' : 'long'} the underlying · the same directional exposure as holding ${signed(g.netDelta, 0)} ${symbol}`,
              },
              {
                label: 'Net vega',
                value: signed(g.netVega / 100),
                unit: 'USD / vol pt',
                sub: `${g.netVega < 0 ? 'short' : 'long'} volatility · P&L per 1 point of implied vol`,
              },
            ]}
          />
          {g.pricedPositions < portfolio.counts.open && (
            <div className="font-mono text-tiny text-brand mt-4">
              priced {g.pricedPositions} of {portfolio.counts.open} open
              positions; the rest could not be priced and are left out of these
              totals
            </div>
          )}
        </>
      ) : (
        <div className="font-mono text-caption text-ink-2">Not shown: {absence}.</div>
      )}
    </Panel>
  )
}

function amount(n: number, digits = 2): string {
  return n.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })
}

function pctFull(used: number, cap: number): number | null {
  if (!(cap > 0)) return null
  return Math.min(100, (used / cap) * 100)
}

/**
 * Asset-level exposure: what is locked, in which token, coming due when.
 *
 * The two legs are never added together. A call escrows the underlying and a
 * put escrows cash, so a "total collateral" would be a currency error — one that
 * reads as a perfectly sensible number right up until someone sizes a decision
 * on it. The API refuses to produce that figure and so does this panel.
 *
 * The vault column is the whole book at that expiry, not this wallet's share.
 * It comes from the contract's own `exposure(kind, expiry)` view — the same
 * number `open` checks against `max_expiry` — so it answers "how much room is
 * left on this date" with the figure that will actually refuse the next
 * deposit, rather than with a database mirror of it.
 */
function ExposurePanel({
  portfolio,
  symbol,
}: {
  portfolio: Portfolio
  symbol: UnderlyingSymbol
}) {
  const buckets = portfolio.byExpiry
  if (buckets.length === 0) return null
  const book = underlying(symbol)

  return (
    <Panel
      title="Asset exposure"
      note={`calls lock ${symbol} and puts lock cash, two different tokens, so there is no combined total`}
    >
      <StatStrip
        className="mb-6"
        stats={[
          {
            label: 'Locked in calls',
            value: amount(portfolio.collateral.callUnderlying, displayDecimalsOf(symbol)),
            unit: symbol,
          },
          {
            label: 'Locked in puts',
            value: `$${amount(portfolio.collateral.putUsd)}`,
          },
        ]}
      />

      <div className="scroll-slim overflow-x-auto">
        <div className="min-w-[560px]">
          <div className="label grid grid-cols-[1.1fr_0.9fr_0.9fr_0.8fr_1.1fr] gap-3 pb-2">
            <div>Expiry</div>
            <div className="text-right">Calls ({symbol})</div>
            <div className="text-right">Puts (USD)</div>
            <div className="text-right">Upfront</div>
            <div className="text-right">Vault load at this expiry</div>
          </div>

          {buckets.map((b) => {
            const callPct = b.vault ? pctFull(b.vault.callUnderlying, b.vault.maxCallUnderlying) : null
            const putPct = b.vault ? pctFull(b.vault.putUsd, b.vault.maxPutUsd) : null
            const due = b.awaitingSettlement > 0 && b.awaitingSettlement === b.positions
            // Same distinction the position rows make: a bucket whose expiry
            // is past the oracle's history window is not waiting for anything.
            const closed = due && !withinOracleWindow(new Date(b.expiryIso), book)

            return (
              <div
                key={b.expiryIso}
                className="grid grid-cols-[1.1fr_0.9fr_0.9fr_0.8fr_1.1fr] gap-3 py-2.5 border-b border-line-light last:border-0 items-baseline"
              >
                <div>
                  <div className="font-mono text-caption text-ink">{b.expiryLabel}</div>
                  <div
                    className={`font-mono text-tiny ${closed ? 'text-accent-red' : 'text-ink-2'}`}
                  >
                    {closed
                      ? 'window closed'
                      : due
                        ? 'awaiting settlement'
                        : `in ${Math.ceil(b.daysToExpiry)}d · ${b.positions} position${b.positions === 1 ? '' : 's'}`}
                  </div>
                </div>
                <div className="num text-caption text-ink text-right">
                  {b.callCollateral > 0
                    ? amount(b.callCollateral, displayDecimalsOf(symbol))
                    : '—'}
                </div>
                <div className="num text-caption text-ink text-right">
                  {b.putCollateralUsd > 0 ? amount(b.putCollateralUsd) : '—'}
                </div>
                <div className="num text-caption text-accent-green text-right">
                  ${amount(b.premiumUsd, 4)}
                </div>
                <div className="num text-tiny text-ink-2 text-right">
                  {callPct === null && putPct === null ? (
                    'unknown'
                  ) : (
                    <>
                      calls {callPct?.toFixed(1) ?? '—'}% · puts{' '}
                      {putPct?.toFixed(1) ?? '—'}% full
                    </>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {buckets.some((b) => b.vault) && (
        <div className="font-mono text-tiny text-ink-2 mt-3">
          Vault load is every writer&apos;s collateral at that expiry against the
          contract&apos;s own per-expiry cap, read from contract state. It is not
          your share.
        </div>
      )}
    </Panel>
  )
}

/** Token-tagged, because which token arrived is the point of the whole line. */
function payoutAmount(payout: { amount: number; asset: string }): string {
  // Cash pays to four places; an underlying to whatever its own book shows.
  const digits = payout.asset === CASH.code ? 4 : displayDecimalsOf(payout.asset)
  return `${payout.amount.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: digits,
  })} ${payout.asset}`
}

/**
 * What settlement did, on the position it did it to.
 *
 * A settled covered call is the one place this product can hand back a
 * different token than it took, and the dashboard used to render that as
 * "settled: yes" — indistinguishable, to the writer looking for their
 * collateral, from the money having gone missing. It had not: the contract pays at
 * settlement, straight to the writer's wallet, in the same transaction that
 * closes the position. There is nothing to claim, so the honest fix is to say
 * what was paid and point at the transaction that paid it.
 *
 * The amount comes from the API, which computes it with the contract's own
 * integer arithmetic. The price and the hash come from the settle event and so
 * go missing once the RPC's retention window rolls past them — an old
 * settlement therefore shows what it paid without showing where, which is a
 * smaller loss than showing nothing.
 */
function Settlement({ position }: { position: Position }) {
  const payout = position.payout
  if (!payout) return null

  const assigned = position.outcome === 'assigned'
  const isCall = position.type === 'call'
  // A call gave up the book's own underlying, whatever it is; a put gave up
  // cash. Reading it off the position rather than naming a token means an
  // assigned BTC call is not reported as lumens the writer never held.
  const gaveUp = isCall ? position.asset : 'cash'
  const at =
    position.settlePrice != null
      ? ` at $${position.settlePrice.toFixed(4)}`
      : ''

  return (
    <div className="mt-4 pt-4 border-t border-line-light flex flex-wrap items-baseline gap-x-2 gap-y-1">
      <span className="font-mono text-caption text-ink-2">
        {assigned
          ? `Assigned${at}: the vault took your ${gaveUp} and paid you`
          : `Not assigned${at}: your collateral came back as`}
      </span>
      <span className="num text-caption text-accent-green font-semibold">
        {payoutAmount(payout)}
      </span>
      <span className="font-mono text-caption text-ink-2">
        , already in this wallet. Nothing to claim.
      </span>
      {position.settleHash && (
        <a
          href={explorerTxUrl(position.settleHash)}
          target="_blank"
          rel="noopener noreferrer"
          className="font-mono text-caption flex items-center gap-1 text-ink-2 hover:text-ink"
          title="View the settlement transaction"
        >
          settlement {position.settleHash.slice(0, 8)}…
          <ExternalLink size={11} />
        </a>
      )}
    </div>
  )
}

/**
 * Where an expired, unsettled position past the oracle's history window
 * stands; null for every other position. The server reads the instance; a
 * position it said nothing about is unknown rather than assumed lost.
 */
function pastWindowOf(p: Position): PastWindow | null {
  const asset = resolveUnderlying(p.asset)
  if (
    p.settled ||
    p.expiryIso === null ||
    !isExpired(p.expiryIso) ||
    // A book this build does not declare has no window to judge by; say
    // only what the server said.
    !asset
  ) {
    return p.settled ? null : (p.pastWindow ?? null)
  }
  if (withinOracleWindow(new Date(p.expiryIso), asset)) {
    return null
  }
  return p.pastWindow ?? { price: 'unknown', releaseAt: null }
}

/**
 * Past the window with no price to settle at.
 *
 * A recorded price still settles the position, late, so that one stays among
 * the open ones. Without it nothing settles it at its price any more: a v5+
 * instance releases it to its owner as kept thirty days after expiry, a v4
 * instance never does. Either way "awaiting settlement" would be a promise
 * nothing keeps, and counting it as open overstates what is still live.
 */
function isStranded(p: Position): boolean {
  const w = pastWindowOf(p)
  return w !== null && w.price !== 'recorded'
}

/**
 * Why a stranded position cannot settle, naming the window its book declares
 * rather than a figure from one network's feed.
 */
function strandedTitle(p: Position): string {
  const asset = resolveUnderlying(p.asset)
  const window = asset ? windowHours(asset.oracleHistorySecs) : null
  const held = window
    ? `The oracle keeps this expiry's price for ${window} after expiry.`
    : "The oracle keeps each expiry's price only for a limited time."
  return `${held} Past that it can no longer price this expiry, the contract refuses to settle without a price, and there is no admin path around it.`
}

const releaseDay = (iso: string) =>
  new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })

/** The short status and its explanation for a position the oracle no longer prices. */
function pastWindowLabel(w: PastWindow): { text: string; title: string } {
  switch (w.price) {
    case 'recorded':
      return {
        text: 'settles at recorded price',
        title:
          'The oracle no longer holds this expiry, but its price was recorded on chain, so the contract settles it at that price.',
      }
    case 'unrecorded':
      return {
        text: w.releaseAt ? `returned as kept ${releaseDay(w.releaseAt)}` : 'returned as kept',
        title:
          'No price was recorded for this expiry before the oracle dropped it. Thirty days after expiry the contract returns the collateral to you as kept, whatever the price was.',
      }
    case 'unsupported':
      return {
        text: 'collateral stuck',
        title:
          'This position is on a v4 instance, which has no recorded price and no release. The collateral stays escrowed.',
      }
    default:
      return {
        text: 'past oracle window',
        title:
          'Whether a price was recorded for this expiry could not be read. Refresh to check again.',
      }
  }
}

/**
 * One written position.
 *
 * Extracted so the open list and the closed one render the same row: a
 * position does not become a different thing by being finished, and two
 * copies of this markup would drift the first time only one of them was
 * touched.
 */
function PositionRow({ p }: { p: Position }) {
  const days = daysRemaining(p.expiryIso)
  const expired = isExpired(p.expiryIso)
  const stranded = isStranded(p)
  const past = pastWindowOf(p)
  const pastLabel = past ? pastWindowLabel(past) : null
  const isCall = p.type === 'call'
  /**
   * What the row is named after.
   *
   * A call escrows the underlying, a put escrows cash. A put funded through
   * the ramp is named after the stablecoin the writer actually handed over —
   * that is the transaction they remember making, and a row headed LUSD for
   * money they sent as USDC reads as somebody else's position. What comes back
   * is still cash, so the line underneath says so rather than letting the
   * heading imply a return in the asset that went in.
   */
  const shownAsset = p.fundedWith && p.fundedWith !== p.asset ? p.fundedWith : p.asset
  // The put leg's ticker is a stable rather than a book, which is what these
  // fallbacks answer for — neither stable is an underlying, so neither has a
  // registry entry to read a logo off.
  const iconSrc = logoOf(shownAsset, shownAsset === 'USDC' ? '/usdc.png' : '/lusd.png')
  return (
    <div className="light-card card-interactive p-5">
      <div className="grid grid-cols-1 md:grid-cols-[1.3fr_1fr_1fr_1fr_auto] gap-5 items-center">
        <div className="flex items-center gap-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={iconSrc}
            alt={shownAsset}
            className="w-10 h-10 rounded-full shrink-0"
          />
          <div>
            <div className="font-mono font-semibold text-ink">
              {shownAsset} {isCall ? 'Covered call' : 'Cash-secured put'}
            </div>
            <div className="font-mono text-tiny text-ink-2">
              strike ${formatStrike(p.strikePrice ?? 0)} · {p.expiryLabel}
            </div>
            {/* Never left implicit: the heading is the asset that went in, and
                settlement pays the asset the contract actually holds. Saying
                which is the difference between a converted position and a
                surprise at expiry. */}
            {shownAsset !== p.asset && (
              <div className="font-mono text-tiny text-ink-faint">
                funded via ramp · returns as {p.asset}
              </div>
            )}
          </div>
        </div>

        <div>
          <div className="label">
            Collateral
          </div>
          <div className="num text-body text-ink font-semibold mt-0.5">
            {isCall
              ? formatUnits(
                  p.collateralAmount,
                  p.asset,
                  displayDecimalsOf(p.asset),
                )
              : formatUsdc(p.collateralAmount)}
          </div>
        </div>

        <div>
          <div className="label">
            Upfront
          </div>
          <div className="num text-body text-accent-green font-semibold mt-0.5">
            ${p.premium.toFixed(4)}{' '}
            {/* A missing APR is not a zero one. The premium is on
                chain; the rate beside it never was, and printing
                0.00% for an absent number tells a writer their
                position earned nothing. */}
            <span
              className="text-ink-2 font-normal"
              title={
                p.apr === null
                  ? 'The rate was not recorded for this position and could not be reconstructed.'
                  : p.aprSource === 'derived'
                    ? 'Reconstructed: this premium against the underlying\u2019s close on the day the position was opened, annualized over its term.'
                    : 'Measured when the position was written, against the price the underlying had then.'
              }
            >
              {p.apr === null
                ? '(APR unknown)'
                : `(${p.apr.toFixed(2)}% APR${p.aprSource === 'derived' ? '*' : ''})`}
            </span>
          </div>
        </div>

        <div>
          <div className="label">
            {p.settled
              ? 'Settled'
              : stranded
                ? 'Cannot settle'
                : expired
                  ? 'Awaiting settlement'
                  : 'Expires in'}
          </div>
          <div
            className={`num text-body font-semibold mt-0.5 ${stranded ? 'text-accent-red' : 'text-ink'}`}
            title={stranded ? strandedTitle(p) : undefined}
          >
            {/* "yes" was the old answer to a settled position, and it
                was the wrong one: it confirms that something happened
                without saying what, and the two things that can happen
                pay out in different tokens. */}
            {p.settled
              ? (p.outcome ?? 'yes')
              : past?.price === 'unrecorded' && past.releaseAt
                ? `release ${releaseDay(past.releaseAt)}`
                : stranded
                  ? 'oracle window closed'
                  : expired
                  ? 'now'
                  : `${days}d`}
          </div>
        </div>

        <div className="flex items-center gap-3 justify-self-end">
          {/*
            Nothing to offer, and that is the finished state rather than
            a gap. A contract position settles on chain and needs
            nobody's permission. A position from the retired rail has
            already been paid: the book was settled in full from the
            distributor and closed, so no row here is waiting on us.
          */}
          {expired && !p.settled && p.positionId !== null && (
            <span
              className={`font-mono text-tiny ${stranded ? 'text-accent-red' : 'text-ink-2'}`}
              title={
                pastLabel?.title ??
                'Settled by the contract against the oracle price at expiry. Anyone can trigger it; a scheduled runner does.'
              }
            >
              {pastLabel?.text ?? 'settles on chain'}
            </span>
          )}
          <a
            href={explorerTxUrl(p.depositHash)}
            target="_blank"
            rel="noopener noreferrer"
            className="font-mono text-caption flex items-center gap-1 text-ink-2 hover:text-ink"
            title="View deposit on explorer"
          >
            {p.depositHash.slice(0, 8)}…
            <ExternalLink size={11} />
          </a>
        </div>
      </div>

      {p.settled && p.payout && <Settlement position={p} />}
    </div>
  )
}

export default function DashboardPage() {
  const { connected, connect, address } = useWalletContext()
  const [positions, setPositions] = useState<Position[]>([])
  const [portfolio, setPortfolio] = useState<Portfolio | null>(null)
  const [loading, setLoading] = useState(false)
  const [showArchive, setShowArchive] = useState(false)
  // Which book is being read. Positions, risk and every figure derived from
  // them belong to one instance — a position id is only unique within one, and
  // a net delta measured in lumens cannot have bitcoin added to it. So the screen
  // shows one book at a time rather than a total that means nothing.
  const books = enabledUnderlyings()
  // Opens on the first book the registry serves rather than on a spelling: the
  // tab strip only lists enabled books, so a hardcoded default that got gated
  // would leave the screen reading a book no tab can switch away from.
  const [book, setBook] = useState<UnderlyingSymbol>(books[0]?.symbol ?? 'XLM')

  const refresh = async () => {
    if (!address) {
      setPositions([])
      setPortfolio(null)
      return
    }
    setLoading(true)
    const q = encodeURIComponent(address)
    // Independent on purpose: the risk panel is priced against a live feed and
    // is the more fragile of the two. If it fails the position list still
    // renders, which is the part the user needs to act on.
    const [list, risk] = await Promise.allSettled([
      fetch(`/api/vault/positions?address=${q}&asset=${book}`).then((r) => r.json()),
      fetch(`/api/vault/portfolio?address=${q}&asset=${book}`).then((r) => r.json()),
    ])
    if (list.status === 'fulfilled' && list.value?.ok) {
      setPositions(list.value.positions as Position[])
    }
    setPortfolio(
      risk.status === 'fulfilled' && risk.value?.ok ? (risk.value as Portfolio) : null
    )
    setLoading(false)
  }

  useEffect(() => {
    refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address, book])

  // What is still live, and what is only history. Both are this wallet's
  // record; only one of them is a thing to watch.
  const archived = positions.filter((p) => p.settled || isStranded(p))
  const active = positions.filter((p) => !p.settled && !isStranded(p))
  // Only a v4 position is stuck for good; one awaiting its release comes back.
  const stuckCount = archived.filter((p) => pastWindowOf(p)?.price === 'unsupported').length
  const releasingCount = archived.filter((p) => pastWindowOf(p)?.price === 'unrecorded').length

  const totalPremium = positions.reduce((s, p) => s + p.premium, 0)
  const totalNotional = positions.reduce(
    (s, p) =>
      s +
      (p.type === 'call'
        ? p.collateralAmount * (p.strikePrice ?? 0)
        : p.collateralAmount),
    0
  )

  return (
    <div className="max-w-content mx-auto px-6 py-10">
      {/* Title on the left, the one action this page leads to on the right —
          from here, the only thing to do next is open another position. */}
      <PageHeader
        path="~/dashboard"
        title="Your positions"
        action={
          <Link href="/earn" className="btn btn-primary press">
            Earn upfront
            <ArrowRight size={14} />
          </Link>
        }
      />

      {/* Only worth showing once there is more than one book to switch between:
          a single-tab strip is a control that does nothing. */}
      {books.length > 1 && (
        <div role="tablist" className="inline-flex gap-1 p-1 rounded-sm bg-surface-2 mb-4">
          {books.map((b) => (
            <button
              key={b.symbol}
              role="tab"
              aria-selected={book === b.symbol}
              onClick={() => setBook(b.symbol)}
              className={
                'press press-sm font-mono text-caption px-3 py-1.5 rounded-inner ' +
                (book === b.symbol
                  ? 'bg-brand text-ink shadow-button'
                  : 'text-ink-2 hover:text-ink')
              }
            >
              {b.symbol}
            </button>
          ))}
        </div>
      )}

      {/* Book first, then the positions it summarises, then risk. The rail
          carries the figures you check; the main column carries the rows you
          act on. Below `lg` the rail simply stacks under it. */}
      <div className="grid grid-cols-1 lg:grid-cols-[1.9fr_1fr] gap-4 items-start">
        <div className="space-y-4 min-w-0">
      {!connected && (
        <div className="light-card">
          <EmptyState
            icon={Wallet}
            title="Connect a wallet to see your positions."
            hint="Nothing is stored locally. Positions are read from contract state, so they follow the wallet, not the browser."
            action={
              <button onClick={connect} className="btn btn-primary press">
                connect
              </button>
            }
          />
        </div>
      )}

      {connected && loading && positions.length === 0 && (
        <div className="light-card p-12 rounded-sm text-center">
          <div className="font-mono text-body text-ink-2 inline-flex items-center gap-2">
            <Loader2 size={14} className="animate-spin" /> Loading positions…
          </div>
        </div>
      )}

      {connected && !loading && active.length === 0 && (
        <div className="light-card">
          <EmptyState
            icon={LayoutList}
            title={
              archived.length > 0
                ? 'Nothing open right now.'
                : 'No active positions yet.'
            }
            hint={
              archived.length > 0
                ? 'Everything this wallet has written has closed. History is below.'
                : 'Pick a strike you would be happy to sell at, and the upfront lands in your wallet the moment you deposit.'
            }
            action={
              <Link href="/earn" className="btn btn-primary press">
                go to earn
                <ArrowRight size={14} />
              </Link>
            }
          />
        </div>
      )}

      {connected && active.length > 0 && (
        <div className="space-y-2">
          {active.map((p) => (
            <PositionRow key={p.id} p={p} />
          ))}
        </div>
      )}

      {/* Finished, and out of the way.
          A settled position has nothing left to do and a stranded one has
          nothing left that CAN be done, so neither belongs in a list of what
          is currently at risk — but both are the record of what this wallet
          wrote, so neither may simply vanish. Collapsed, counted, one click
          away. */}
      {connected && archived.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setShowArchive((v) => !v)}
            className="w-full flex items-center gap-2 py-2 font-mono text-caption text-ink-2 hover:text-ink"
            aria-expanded={showArchive}
          >
            <ChevronRight
              size={13}
              className={`transition-transform ${showArchive ? 'rotate-90' : ''}`}
            />
            History
            <span className="text-ink-faint">
              {archived.length} closed
              {releasingCount > 0 && ` \u00b7 ${releasingCount} awaiting release`}
              {stuckCount > 0 && ` \u00b7 ${stuckCount} stuck`}
            </span>
          </button>

          {showArchive && (
            <div className="space-y-2 mt-1">
              {archived.map((p) => (
                <PositionRow key={p.id} p={p} />
              ))}
            </div>
          )}
        </div>
      )}

          {/* Only while there is a starred row on screen to explain. */}
          {connected &&
            (active.some((p) => p.aprSource === 'derived') ||
              (showArchive && archived.some((p) => p.aprSource === 'derived'))) && (
            <div className="font-mono text-tiny text-ink-2">
              * Rate reconstructed from the premium the contract paid and the
              underlying&apos;s close on the day the position opened. Positions
              written before the vault recorded its own rate have no other
              record of one.
            </div>
          )}

          {connected && portfolio && positions.length > 0 && (
            <ExposurePanel portfolio={portfolio} symbol={book} />
          )}

          {/* This wallet's ledger history, streamed via Soroban RPC getEvents
              and scoped to the positions it owns. */}
          <OnChainActivity address={address} />
        </div>

        {/* The rail: what your book adds up to, and what it risks. */}
        <aside className="space-y-4 lg:sticky lg:top-24">
          {connected && positions.length > 0 && (
            <Panel title="Your book">
              <StatStrip
                stack
                stats={[
                  {
                    label: 'Open positions',
                    // Stranded positions are not open. Their collateral is
                    // not at work, and counting them here would say the
                    // wallet has more running than it does.
                    value: active.length,
                    sub:
                      stuckCount > 0
                        ? `${positions.length} written · ${stuckCount} stuck`
                        : `${positions.length} written in total`,
                  },
                  {
                    label: 'Upfront earned',
                    value: `$${totalPremium.toFixed(2)}`,
                    tone: 'green',
                    sub: 'paid at deposit, yours in every outcome',
                  },
                  {
                    label: 'Notional',
                    value: `$${totalNotional.toFixed(2)}`,
                    sub: 'value assigned if every position is called',
                  },
                ]}
              />
            </Panel>
          )}

          {connected && portfolio && positions.length > 0 && (
            <RiskPanel portfolio={portfolio} symbol={book} />
          )}

          <Panel title="Earn more">
            <p className="font-mono text-caption text-ink-2 mb-4">
              Three expiries are open at a time. Each one carries its own
              capacity and its own per-wallet allowance.
            </p>
            <Link href="/earn" className="btn btn-ghost press w-full">
              Open a position
              <ArrowRight size={14} />
            </Link>
          </Panel>
        </aside>
      </div>
    </div>
  )
}
