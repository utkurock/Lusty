import { NextResponse } from 'next/server'
import { errorRef } from '@/lib/api-error'
import { Keypair, authorizeEntry, xdr } from '@stellar/stellar-sdk'
import { durableRateLimit } from '@/lib/rate-limit'
import { getClientIp } from '@/lib/anti-spam'
import { readJsonCapped, BodyTooLargeError } from '@/lib/request-body'
import { isValidStellarAddress } from '@/lib/utils'
import { credentialAddress, describeMismatch } from '@/lib/vault-auth'
import { quoteOptionLive } from '@/lib/pricing-server'
import { strikeOnLadder } from '@/lib/pricing'
import { getSpot } from '@/lib/spot'
import { pricingInputsFor } from '@/lib/quote-inputs'
import { isScheduledExpiry, minDaysToExpiry } from '@/lib/expiries'
import { assertQuoteAllowed, PolicyRejection, reserveQuote } from '@/lib/quote-policy'
import { launchPolicy } from '@/lib/launch-gate'
import { getBreakerState } from '@/lib/circuit-breaker'
import { requestedUnderlying, type StellarAsset } from '@/lib/assets'
import { limitsRefusal, pauseRefusal } from '@/lib/vault-limits'
import { assetBalance, hasTrustline } from '@/lib/swap'
import { NETWORK_PASSPHRASE } from '@/lib/stellar'
import {
  expectedOpenInvocation,
  vaultServer,
  coveredUnits,
  type OptionSide,
  getPositionsOf,
} from '@/lib/vault-contract'

export const dynamic = 'force-dynamic'

// The quoter co-signature — the protocol's half of the RFQ.
// ========================================================
// The vault contract requires auth from BOTH the writer and the quoter before
// it will escrow collateral and pay a premium, so neither side can set the
// price alone. This endpoint is the quoter: it re-derives the premium from the
// server's own pricing engine and signs the contract's authorization entry
// only if the transaction the caller actually built matches.
//
// What it cannot do is the point. It signs one authorization entry for one
// invocation of `open`. It holds no collateral, cannot move a position, and
// cannot settle. A caller who lies about the premium gets a refusal; a caller
// who sends a well-formed quote request but a different transaction underneath
// gets the same, because the entry itself is checked argument by argument.

const QUOTER_SECRET = process.env.VAULT_QUOTER_SECRET ?? ''

// How long a co-signature stays usable: one wallet prompt, and no longer.
//
// The premium is fixed when this route signs, and nothing on chain reprices it
// when `open` executes, so every ledger the signature stays valid is a ledger
// in which the writer can watch spot and decide whether to use it. At 100
// ledgers that was an eight-minute free option on the quote; a move of well
// under a percent inside it paid more than the slippage allowance below. A
// minute leaves the wallet room to prompt and spot little room to move.
//
// Not a bound on its own: the real fix is for the contract to check the spot
// the quoter signed against its oracle at open, which needs a redeploy.
const SIGNATURE_LEDGERS = 12 // ≈ 1 minute at 5s ledgers

// How long the reservation for a signature outlives it. The reservation is
// what the allowances count, and once it lapses it can be judged unused — so
// it must never lapse while the signature can still open a position. Ledgers
// are converted at a deliberately slow 10 s each, twice the usual close time,
// with two minutes of clock slack on top.
const SLOW_LEDGER_MS = 10_000
const RESERVATION_SLACK_MS = 120_000

// Per client, before anything is read or priced. The wallet budget below is
// keyed on the address a request names, which nobody proves here; on its own
// it let a stranger spend a writer's hour of quotes by naming them. Anonymous
// callers spend their own allowance instead, and the wallet budget is spent
// only from the client asking.
const CLIENT_LIMIT_PER_HOUR = 60
const WALLET_LIMIT_PER_HOUR = 30

// The premium a caller may request, relative to the engine's own quote.
//
// A quote is a snapshot and this endpoint reprices live, so the two readings of
// spot are never the same reading. A covered call's premium is linear in spot
// (capital = spot at the pinned rung), which made a float-rounding tolerance the
// wrong bound entirely: one downward tick between the ladder the UI rendered and
// the co-signature refused an honest deposit, and on a continuously-ticking feed
// that is roughly every other attempt.
//
// So the bound is a slippage allowance, in basis points of the quote — the same
// shape a swap uses, and for the same reason. It bounds the overpayment at the
// moment of signing, and only then: the premium stays fixed for as long as the
// signature is usable (SIGNATURE_LEDGERS), and spot moving against the quote in
// that window costs the protocol more than this. That window, not this number,
// is what decides the worst case — which is why it is kept to a wallet prompt.
//
// The absolute floor stays, because a dust premium's bps allowance rounds to
// less than the stroop the transaction actually encodes.
const PREMIUM_SLIPPAGE_BPS = Number(process.env.PREMIUM_SLIPPAGE_BPS ?? 25)
const PREMIUM_TOLERANCE_MIN = 1e-6

function premiumTolerance(quoted: number): number {
  const bps = isFinite(PREMIUM_SLIPPAGE_BPS) && PREMIUM_SLIPPAGE_BPS >= 0
    ? PREMIUM_SLIPPAGE_BPS
    : 25
  return Math.max(PREMIUM_TOLERANCE_MIN, (quoted * bps) / 10_000)
}

// The minimum tenor is the book's own, read off the asset rather than restated
// here: it decides which expiries the UI offers and which ones this route will
// still price, and those two must be the same number for the same book.
const MAX_DAYS_TO_EXPIRY = 365

// Concentration policy. The contract's own caps bound vault risk; these bound
// how much of it any one wallet or strike carries, and are enforced by
// declining to sign rather than by holding anything.
const MAX_USER_NOTIONAL_USD = Number(process.env.MAX_USER_NOTIONAL_USD ?? 50_000)
// The per-expiry allowances are the asset's own — see lib/assets. A wallet
// allowance of 10,000 means one thing against a 1.5M XLM book and something
// unrecognisable against a 5 BTC one, where it exceeds the whole instance.
const STRIKE_INVENTORY_LIMIT_USD = Number(process.env.STRIKE_INVENTORY_LIMIT_USD ?? 30_000)
// Two deposits count against the same strike when their prices are within this
// fraction of each other, so trivially-different strikes can't bypass the cap.
const STRIKE_BUCKET_PCT = 0.01

interface AuthorizeBody {
  address: string
  /** Which underlying is being written. Absent means XLM. */
  asset?: string
  side: OptionSide
  collateralAmount: number
  strikePrice: number
  expiryIso: string
  /** The premium encoded in the transaction, in cash units. */
  premium: number
  /** Base64 auth entries from simulating the `open` invocation. */
  authEntries: string[]
}

export async function POST(req: Request) {
  try {
    const ip = getClientIp(req) ?? 'anon'
    const clientRl = await durableRateLimit(`authorize:ip:${ip}`, 3600_000, CLIENT_LIMIT_PER_HOUR)
    if (!clientRl.ok) {
      return NextResponse.json(
        { error: `rate limited — retry after ${clientRl.retryAfter}s` },
        { status: 429 },
      )
    }

    let parsed: AuthorizeBody | null
    try {
      parsed = await readJsonCapped<AuthorizeBody>(req)
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return NextResponse.json({ error: 'request body too large' }, { status: 413 })
      }
      throw err
    }
    if (!parsed || typeof parsed !== 'object') {
      return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
    }
    const body = parsed

    if (!QUOTER_SECRET) {
      return NextResponse.json(
        { error: 'quoter key not configured on the server' },
        { status: 500 },
      )
    }
    // Resolved before anything is priced. Every reading below — spot, σ, the
    // forward, the instance the entry authorizes — belongs to this asset, and
    // a gated one must never fall through to XLM's.
    const asset = requestedUnderlying(body.asset)
    if (!asset) {
      return body.asset
        ? NextResponse.json(
            { error: `${body.asset} is not a tradeable underlying`, code: 'asset_unavailable' },
            { status: 400 },
          )
        : NextResponse.json(
            { error: 'vault contract not configured on the server' },
            { status: 500 },
          )
    }

    // A paused instance refuses every open; a quote or a signature for one is
    // a promise the contract will break. Settlement is untouched by this.
    const paused = await pauseRefusal(asset)
    if (paused) {
      return NextResponse.json({ error: paused, code: 'book_paused' }, { status: 503 })
    }

    // Same refusal the quote endpoint raises, repeated here because the money
    // path is reachable without one: a book whose limits do not reconcile with
    // its instance does not get written to.
    const unreconciled = await limitsRefusal(asset)
    if (unreconciled) {
      return NextResponse.json(
        { error: unreconciled, code: 'limits_unreconciled' },
        { status: 503 },
      )
    }
    if (!isValidStellarAddress(body.address)) {
      return NextResponse.json({ error: 'invalid address' }, { status: 400 })
    }
    if (body.side !== 'call' && body.side !== 'put') {
      return NextResponse.json({ error: 'invalid side' }, { status: 400 })
    }
    if (!Array.isArray(body.authEntries) || body.authEntries.length === 0) {
      return NextResponse.json({ error: 'missing authEntries' }, { status: 400 })
    }
    if (!positive(body.collateralAmount)) {
      return NextResponse.json({ error: 'invalid collateralAmount' }, { status: 400 })
    }
    if (!positive(body.strikePrice)) {
      return NextResponse.json({ error: 'invalid strikePrice' }, { status: 400 })
    }
    if (typeof body.premium !== 'number' || !isFinite(body.premium) || body.premium < 0) {
      return NextResponse.json({ error: 'invalid premium' }, { status: 400 })
    }

    // The writer has to be able to receive the underlying before the protocol
    // co-signs a position that will one day pay it to them: a call's escrow
    // returns to this account when it expires out of the money, and an assigned
    // put delivers the asset it just bought. Both are paid by `settle`, so a
    // missing trustline does not fail here — it fails weeks from now, on the
    // one call that releases collateral, for a position that is already open.
    //
    // Only for an issued underlying, and only ever one Horizon read: native
    // XLM is nobody's trustline, so the XLM book pays nothing for this check.
    if (asset.stellarAsset.kind === 'issued') {
      let trusted: boolean
      try {
        trusted = await hasTrustline(body.address, asset.stellarAsset)
      } catch {
        // Horizon unreadable is not "no trustline": telling the writer to open
        // one they may already hold is the wrong instruction. Refused either
        // way, so nothing is signed on an unanswered check.
        return NextResponse.json(
          { error: 'trustline check unavailable — please retry', code: 'trustline_check_unavailable' },
          { status: 503 },
        )
      }
      if (!trusted) {
        return NextResponse.json(
          {
            error: `Your account has no ${asset.stellarAsset.code} trustline — open one before writing ${asset.symbol}.`,
            code: 'trustline_required',
          },
          { status: 400 },
        )
      }
    }

    // The owner has to hold what the open will escrow. Without this a
    // signature, and the reservation it carries against the shared strike
    // inventory, cost nothing: throwaway addresses that could never open a
    // position held strikes closed to every honest writer. The client converts
    // USDC to cash before it asks for this signature, so a real writer holds
    // the escrow by now.
    const escrowAsset: StellarAsset =
      body.side === 'call'
        ? asset.stellarAsset
        : { kind: 'issued', code: asset.cash.code, issuer: asset.cash.issuer }
    let held: number
    try {
      held = await assetBalance(body.address, escrowAsset)
    } catch {
      return NextResponse.json(
        { error: 'balance check unavailable — please retry', code: 'balance_check_unavailable' },
        { status: 503 },
      )
    }
    if (held < body.collateralAmount) {
      return NextResponse.json(
        {
          error: `Your account holds ${held} and the position escrows ${body.collateralAmount} — fund it before writing.`,
          code: 'collateral_unfunded',
        },
        { status: 409 },
      )
    }

    const expiryMs = new Date(body.expiryIso).getTime()
    if (!isFinite(expiryMs) || expiryMs <= Date.now()) {
      return NextResponse.json({ error: 'invalid expiryIso' }, { status: 400 })
    }
    const daysToExpiry = (expiryMs - Date.now()) / 86400_000
    const minTenor = minDaysToExpiry(asset.expiry)
    if (daysToExpiry < minTenor) {
      return NextResponse.json(
        { error: `quotes close within ${minTenor} days of expiry` },
        { status: 409 },
      )
    }
    if (daysToExpiry > MAX_DAYS_TO_EXPIRY) {
      return NextResponse.json({ error: 'expiry too far out' }, { status: 400 })
    }
    if (!isScheduledExpiry(expiryMs, asset.expiry)) {
      return NextResponse.json(
        { error: 'that is not one of the open expiries', code: 'unscheduled_expiry' },
        { status: 400 },
      )
    }

    const rl = await durableRateLimit(
      `authorize:${ip}:${body.address}`,
      3600_000,
      WALLET_LIMIT_PER_HOUR,
    )
    if (!rl.ok) {
      return NextResponse.json(
        { error: `rate limited — retry after ${rl.retryAfter}s` },
        { status: 429 },
      )
    }

    // Same halt switch the old deposit rail honoured: when this book's
    // breaker or the desk's is tripped the protocol stops quoting, and without
    // a quoter signature no position can open. Fail closed if the state cannot
    // be read.
    try {
      const breaker = await getBreakerState(asset.symbol)
      if (breaker.tripped) {
        return NextResponse.json(
          {
            error: `quoting is paused${breaker.reason ? ` — ${breaker.reason}` : ''}`,
            code: 'circuit_breaker_open',
          },
          { status: 503 },
        )
      }
    } catch (breakerErr) {
      console.error('vault/authorize: breaker check unavailable', breakerErr)
      return NextResponse.json(
        { error: 'quote safety check unavailable — please retry', code: 'breaker_unavailable' },
        { status: 503 },
      )
    }

    // ---- re-derive the premium from the engine, never from the request
    let spot: number
    try {
      spot = (await getSpot(asset)).price
    } catch (priceErr) {
      console.error('vault/authorize: price feed unavailable', priceErr)
      return NextResponse.json(
        { error: 'price feed unavailable — please retry', code: 'price_feed_unavailable' },
        { status: 503 },
      )
    }

    // A strike the book does not offer is not signed: an off-ladder strike
    // quotes a zero premium and can reserve the whole pool (lib/pricing).
    if (!strikeOnLadder(body.side, body.strikePrice, spot, asset.strike)) {
      return NextResponse.json(
        { error: 'that strike is not on the offered ladder — refresh the quote', code: 'strike_off_ladder' },
        { status: 400 },
      )
    }

    // ---- concentration policy
    //
    // Checked here rather than at deposit time because this is the last point
    // at which the protocol can still say no: once the quote is signed the
    // position opens on chain, and no server has a say in it after that.
    const expiryIso = new Date(expiryMs).toISOString()
    const notionalUsd =
      body.side === 'call' ? body.collateralAmount * spot : body.collateralAmount
    try {
      // Inside the try: a launch ceiling that cannot be read is an allowance
      // that cannot be checked, and refuses like one.
      const launch = launchPolicy(asset.symbol)
      await assertQuoteAllowed({
        address: body.address,
        underlying: asset.symbol,
        type: body.side,
        collateralAmount: body.collateralAmount,
        notionalUsd,
        strikePrice: body.strikePrice,
        strikeBucketPct: STRIKE_BUCKET_PCT,
        expiryIso,
        maxUserNotionalUsd: MAX_USER_NOTIONAL_USD,
        launchWalletCapUsd: launch.walletCapUsd,
        strikeInventoryLimitUsd: STRIKE_INVENTORY_LIMIT_USD,
        maxUserEpochCallXlm: asset.userEpochCall,
        maxUserEpochPutUsd: asset.userEpochPutUsd,
        readPositions: () => getPositionsOf(body.address, 100, asset),
      })
    } catch (policyErr) {
      if (policyErr instanceof PolicyRejection) {
        return NextResponse.json(
          { error: policyErr.message, code: policyErr.code },
          { status: 409 },
        )
      }
      // An allowance we cannot read has not been satisfied — fail closed.
      console.error('vault/authorize: policy check unavailable', policyErr)
      return NextResponse.json(
        { error: 'deposit limit check unavailable — please retry', code: 'limit_check_unavailable' },
        { status: 503 },
      )
    }

    // Days and utilization both come off the expiry, through the same function
    // /api/vault/quote used to price what the caller was shown — so the only
    // input that can differ between the two is spot, which is what the
    // slippage allowance below is for.
    const { daysToExpiry: pricingDays, utilization } = await pricingInputsFor(
      body.side,
      expiryMs,
      Date.now(),
      asset,
    )
    const { quote } = await quoteOptionLive({
      side: body.side,
      spot,
      strike: body.strikePrice,
      daysToExpiry: pricingDays,
      utilization,
      asset,
    })

    const units = coveredUnits(body.side, body.collateralAmount, body.strikePrice)
    const quoted = quote.userPremium * units
    const tolerance = premiumTolerance(quoted)
    if (body.premium > quoted + tolerance) {
      return NextResponse.json(
        {
          error:
            `premium ${body.premium.toFixed(7)} exceeds the quote ` +
            `${quoted.toFixed(7)} by more than the ${PREMIUM_SLIPPAGE_BPS} bps ` +
            `slippage allowance — the market moved, refresh the quote`,
          code: 'premium_above_quote',
        },
        { status: 409 },
      )
    }

    // ---- prove the transaction matches what was just priced
    //
    // Everything above validated the request body. This validates the thing
    // actually being signed: same contract, same function, same arguments,
    // byte for byte. Without it a caller could ask for an honest quote and
    // hand over an entry authorizing something else entirely.
    const quoterKey = Keypair.fromSecret(QUOTER_SECRET)
    const quoterAddress = quoterKey.publicKey()

    const expected = expectedOpenInvocation(
      {
        owner: body.address,
        side: body.side,
        collateral: body.collateralAmount,
        strike: body.strikePrice,
        expiry: new Date(expiryMs),
        premium: body.premium,
        quoter: quoterAddress,
      },
      asset,
    )

    let entries: xdr.SorobanAuthorizationEntry[]
    try {
      entries = body.authEntries.map((e) =>
        xdr.SorobanAuthorizationEntry.fromXDR(e, 'base64'),
      )
    } catch {
      return NextResponse.json({ error: 'malformed authEntries' }, { status: 400 })
    }

    const target = entries.findIndex((e) => credentialAddress(e) === quoterAddress)
    if (target < 0) {
      return NextResponse.json(
        { error: 'no authorization entry for the quoter', code: 'quoter_entry_missing' },
        { status: 400 },
      )
    }

    const mismatch = describeMismatch(entries[target], expected)
    if (mismatch) {
      return NextResponse.json(
        { error: `authorization entry does not match the quote: ${mismatch}`, code: 'entry_mismatch' },
        { status: 409 },
      )
    }

    // ---- sign, and only this one entry
    const { sequence } = await vaultServer().getLatestLedger()
    const signed = await authorizeEntry(
      entries[target],
      quoterKey,
      sequence + SIGNATURE_LEDGERS,
      NETWORK_PASSPHRASE,
    )

    // ---- reserve it before it leaves
    //
    // The signature is what opens the position, so it is what the allowances
    // count — not the deposit row a client may or may not report afterwards.
    // No reservation, no signature.
    try {
      await reserveQuote({
        address: body.address,
        underlying: asset.symbol,
        type: body.side,
        collateralAmount: body.collateralAmount,
        notionalUsd,
        strikePrice: body.strikePrice,
        expiryIso,
        validUntil: new Date(
          Date.now() + SIGNATURE_LEDGERS * SLOW_LEDGER_MS + RESERVATION_SLACK_MS,
        ),
      })
    } catch (reserveErr) {
      console.error('vault/authorize: quote not reserved, signature withheld', reserveErr)
      return NextResponse.json(
        { error: 'deposit limit check unavailable — please retry', code: 'limit_check_unavailable' },
        { status: 503 },
      )
    }

    const out = entries.map((e, i) => (i === target ? signed : e))
    return NextResponse.json({
      ok: true,
      quoter: quoterAddress,
      premium: body.premium,
      quotedPremium: quoted,
      apr: quote.apr,
      validUntilLedger: sequence + SIGNATURE_LEDGERS,
      authEntries: out.map((e) => e.toXDR('base64')),
    })
  } catch (e: any) {
    console.error('vault/authorize failed', e)
    return NextResponse.json(
      { error: 'authorization failed', ref: errorRef('vault/authorize', e) },
      { status: 500 },
    )
  }
}

/**
 * Which quoter will co-sign. The contract takes the signing address as an
 * argument to `open` and checks it against its own set, so the transaction has
 * to name it before there is anything to co-sign — and only the holder of the
 * key can say which one that is. Reading `quoters()` off the contract would
 * give the set but not which member this server can actually sign for.
 *
 * The address is public: it is in the contract's registry either way.
 */
export async function GET() {
  if (!QUOTER_SECRET) {
    return NextResponse.json(
      { error: 'quoter key not configured on the server' },
      { status: 503 },
    )
  }
  return NextResponse.json({ quoter: Keypair.fromSecret(QUOTER_SECRET).publicKey() })
}

const positive = (n: unknown): n is number =>
  typeof n === 'number' && isFinite(n) && n > 0
