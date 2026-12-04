// Black-76 option pricing in TypeScript
// Mirrors the Soroban contract logic but uses JS floats

import type { StrikeParams } from './assets'

// The strike grid's tick, as a fraction of spot, for a caller that names none.
const DEFAULT_TICK_FRACTION = 0.01

export function normalCDF(x: number): number {
  // Standard normal CDF via the Abramowitz-Stegun 7.1.26 erf approximation:
  //   Φ(x) = ½ · (1 + erf(x / √2))
  // The /√2 rescale is essential — erf alone is the CDF of N(0, ½), not the
  // standard normal. Without it every Black-76 d1/d2 probability is pushed
  // toward 0/1 (as if σ were ~√2 larger) and fair premiums come out inflated.
  const a1 =  0.254829592
  const a2 = -0.284496736
  const a3 =  1.421413741
  const a4 = -1.453152027
  const a5 =  1.061405429
  const p  =  0.3275911

  const sign = x < 0 ? -1 : 1
  const z = Math.abs(x) / Math.SQRT2

  const t = 1.0 / (1.0 + p * z)
  const erf = 1.0 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-z * z)

  return 0.5 * (1.0 + sign * erf)
}

// ────────────────────────────────────────────────────────────────────────────
// Black-76 — forward-based option pricing. THE canonical pricer for Lusty.
//
// Unlike Black-Scholes it prices off the forward F (carry baked in via the perp
// funding rate — see forward.ts) instead of spot + an assumed risk-free rate.
// The discount factor e^(-rT) is negligible for the short-dated weeklies every
// book here writes, so we
// default the discount rate to 0: the carry lives in F, not in a rate we don't
// actually have. This removes the arbitrary r=0.05 the old BS path assumed.
//
//   d1 = [ln(F/K) + (σ²/2)·T] / (σ·√T)
//   d2 = d1 − σ·√T
//   Call = e^(−rT)·[F·N(d1) − K·N(d2)]
//   Put  = e^(−rT)·[K·N(−d2) − F·N(−d1)]
//
// Put-call parity sanity check: Call − Put = e^(−rT)·(F − K).
// ────────────────────────────────────────────────────────────────────────────

export const DISCOUNT_RATE = 0 // carry is in the forward; short-dated → e^(-rT)≈1

export function black76Call(
  forward: number,
  strike: number,
  timeYears: number,
  vol: number,
  rate: number = DISCOUNT_RATE
): number {
  if (timeYears <= 0) return Math.max(forward - strike, 0)
  const sqrtT = vol * Math.sqrt(timeYears)
  if (sqrtT <= 0) return Math.max(forward - strike, 0) * Math.exp(-rate * timeYears)
  const d1 = (Math.log(forward / strike) + 0.5 * vol * vol * timeYears) / sqrtT
  const d2 = d1 - sqrtT
  return Math.exp(-rate * timeYears) * (forward * normalCDF(d1) - strike * normalCDF(d2))
}

export function black76Put(
  forward: number,
  strike: number,
  timeYears: number,
  vol: number,
  rate: number = DISCOUNT_RATE
): number {
  if (timeYears <= 0) return Math.max(strike - forward, 0)
  const sqrtT = vol * Math.sqrt(timeYears)
  if (sqrtT <= 0) return Math.max(strike - forward, 0) * Math.exp(-rate * timeYears)
  const d1 = (Math.log(forward / strike) + 0.5 * vol * vol * timeYears) / sqrtT
  const d2 = d1 - sqrtT
  return Math.exp(-rate * timeYears) * (strike * normalCDF(-d2) - forward * normalCDF(-d1))
}

// ────────────────────────────────────────────────────────────────────────────
// Black-76 Greeks — sensitivities of the FAIR value priced above.
//
// Analytic derivatives of the same two formulas, evaluated at whatever σ the
// caller passes in. Lusty passes the per-strike σ off the smile, so vega here
// is ∂P/∂σ_K: the response to THIS strike's vol moving with the rest of the
// curve held still. It is not ∂P/∂σ_atm, which would need the smile's own
// derivative as well. Sticky-strike is the right convention at this book size,
// but reading one number for the other overstates a parallel vol shock.
//
//   d1    = [ln(F/K) + (σ²/2)·T] / (σ·√T)
//   Δcall = e^(−rT)·N(d1)          Δput = e^(−rT)·[N(d1) − 1]
//   ν     = e^(−rT)·F·φ(d1)·√T     identical for calls and puts
//
// SIGN: these are the option's Greeks from the HOLDER's side. A Lusty writer is
// short the option, so their exposure is the negative of what these return.
// Nothing in this file flips that sign — the negation happens once, in the
// layer that knows whose book it is describing.
// ────────────────────────────────────────────────────────────────────────────

/** Standard normal PDF φ(x). */
export function normalPDF(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI)
}

function black76D1(forward: number, strike: number, timeYears: number, vol: number): number {
  const sqrtT = vol * Math.sqrt(timeYears)
  return (Math.log(forward / strike) + 0.5 * vol * vol * timeYears) / sqrtT
}

// True when the pricing inputs cannot produce a finite d1 (expired, zero vol,
// non-positive forward or strike). Callers fall back to the degenerate case.
function degenerate(forward: number, strike: number, timeYears: number, vol: number): boolean {
  return !(timeYears > 0) || !(vol > 0) || !(forward > 0) || !(strike > 0)
}

/**
 * ∂P/∂F. Call delta runs 0..1, put delta −1..0.
 *
 * At expiry (or zero vol) the option is a step function of the forward, so
 * delta collapses to its intrinsic side: 1/0 for a call, 0/−1 for a put.
 * Exactly at the strike the derivative does not exist — the step is there — and
 * 0 is returned rather than picking a side the position does not have.
 */
export function black76Delta(
  side: 'call' | 'put',
  forward: number,
  strike: number,
  timeYears: number,
  vol: number,
  rate: number = DISCOUNT_RATE
): number {
  if (degenerate(forward, strike, timeYears, vol)) {
    if (!(forward > 0) || !(strike > 0)) return 0
    const itm = side === 'call' ? forward > strike : forward < strike
    if (!itm) return 0
    return side === 'call' ? 1 : -1
  }
  const df = Math.exp(-rate * timeYears)
  const nd1 = normalCDF(black76D1(forward, strike, timeYears, vol))
  return side === 'call' ? df * nd1 : df * (nd1 - 1)
}

/**
 * ∂P/∂σ, per unit of σ (1.00 = 100 vol points) and per unit notional — the same
 * basis the premiums above are quoted on. Divide by 100 for a per-vol-point
 * figure. Positive for both legs: an option is worth more when vol rises,
 * whichever side it is. A writer is short this.
 */
export function black76Vega(
  forward: number,
  strike: number,
  timeYears: number,
  vol: number,
  rate: number = DISCOUNT_RATE
): number {
  if (degenerate(forward, strike, timeYears, vol)) return 0
  const df = Math.exp(-rate * timeYears)
  const d1 = black76D1(forward, strike, timeYears, vol)
  return df * forward * normalPDF(d1) * Math.sqrt(timeYears)
}

// NOTE: the pricers above take σ as given and apply no smile of their own. The
// old `iv_eff = iv_base × (1 + SMILE_K × ln(K/S)²)` hack was invented and is
// gone. A fitted shape now lives in smile.ts — borrowed in standardised
// moneyness from surfaces that actually trade — and the server engine applies
// it per strike before calling in here. Keeping that choice out of the pricer
// is what lets the Greeks be evaluated at exactly the σ the caller priced at.

// Round a strike to a Deribit-style "nice" tick size based on the spot price.
// The tick is chosen from a 1-2-5 ladder so strikes like $0.23, $42, $1500
// always look clean instead of $0.1768 / $41.7 / $1497.3.
//
// `tickFraction` is the asset's own `strike.tickFraction` — what fraction of
// spot a rung should move by before the 1-2-5 rounding. It is a fraction and
// not an absolute step because an absolute one is either meaningless at $0.19
// or meaningless at $81,000. Absent, it is the 1% every book used when there
// was only one book.
export function niceStrikeStep(spot: number, tickFraction: number = DEFAULT_TICK_FRACTION): number {
  if (spot <= 0) return 1
  const frac = isFinite(tickFraction) && tickFraction > 0 ? tickFraction : DEFAULT_TICK_FRACTION
  const target = spot * frac
  const exp = Math.floor(Math.log10(target))
  const base = Math.pow(10, exp)
  const norm = target / base
  let mult: number
  if (norm < 1.5) mult = 1
  else if (norm < 3.5) mult = 2
  else if (norm < 7.5) mult = 5
  else mult = 10
  return mult * base
}

export function roundStrike(
  strike: number,
  spot: number,
  tickFraction: number = DEFAULT_TICK_FRACTION,
): number {
  const step = niceStrikeStep(spot, tickFraction)
  return Math.round(strike / step) * step
}

export function calculateAPR(
  premiumUsdc: number,
  assetValueUsdc: number,
  daysToExpiry: number
): number {
  if (assetValueUsdc === 0 || daysToExpiry === 0) return 0
  return (premiumUsdc / assetValueUsdc) * (365 / daysToExpiry) * 100
}

// Strike ladders. The rungs are the asset's own `strike.callOtm` /
// `strike.putOtm`, read off the registry rather than written here: how far an
// underlying travels in a week is a question about that underlying, and a
// ladder that answers it for a lumen answers nothing at $81,000. The canonical
// pricing/APR for each rung still comes from the server engine (pricing-server
// via /api/vault/quote) using real realized vol + forward, so what the user
// sees equals what the vault pays.
//
// Order is load-bearing: index 0 is the rung nearest the money, and
// pricing-server normalizes the whole ladder against it. `lib/assets/validate`
// refuses a declaration whose rungs sit on the wrong side of the money or turn
// back toward it, so a ladder that reaches here is already ordered.
export function strikeRungs(side: 'call' | 'put', params: StrikeParams): number[] {
  return side === 'call' ? params.callOtm : params.putOtm
}

/** The rung the ladder is normalized against: nearest the money. */
export function nearestRung(side: 'call' | 'put', params: StrikeParams): number {
  return strikeRungs(side, params)[0]
}

// How far spot may move between the ladder a writer was shown and the
// co-signature, as a fraction of the ladder's end rungs. A quote is a few
// minutes old at most; 5% covers that on every book with room to spare.
const LADDER_BAND_SLACK = 0.05

/**
 * Whether a strike lies on the asset's offered ladder, give or take spot
 * moving since it was shown: between the nearest and the farthest rung, each
 * widened by LADDER_BAND_SLACK.
 *
 * SECURITY: the vault reserves `amount × strike` of cash for a call and
 * `amount ÷ strike` of underlying for a put, and bounds neither, while every
 * cap it does enforce counts collateral. A dust call at an absurd strike, or a
 * dust put at a tiny one, quotes a premium of zero and would otherwise be
 * co-signed, reserving the whole free pool until expiry and refusing every
 * premium-paying open and the admin's withdrawal meanwhile. The quoter's
 * signature is the only gate in front of the contract, so this is where the
 * strike is bounded.
 */
export function strikeOnLadder(
  side: 'call' | 'put',
  strike: number,
  spot: number,
  params: StrikeParams,
): boolean {
  if (!(strike > 0) || !(spot > 0)) return false
  const rungs = strikeRungs(side, params)
  const lo = Math.min(...rungs) * (1 - LADDER_BAND_SLACK)
  const hi = Math.max(...rungs) * (1 + LADDER_BAND_SLACK)
  const ratio = strike / spot
  return ratio >= lo && ratio <= hi
}

export function callStrikeLabel(mult: number): string {
  return `+${((mult - 1) * 100).toFixed(0)}% OTM`
}
export function putStrikeLabel(mult: number): string {
  return `-${((1 - mult) * 100).toFixed(0)}% OTM`
}

