import { describe, it, expect } from 'vitest'
import {
  normalCDF,
  strikeOnLadder,
  normalPDF,
  black76Call,
  black76Put,
  black76Delta,
  black76Vega,
  niceStrikeStep,
  roundStrike,
  calculateAPR,
  strikeRungs,
  nearestRung,
  callStrikeLabel,
  putStrikeLabel,
} from '../pricing'
import { XLM, BTC } from '../assets'

describe('normalCDF (Abramowitz-Stegun)', () => {
  it('is 0.5 at zero', () => {
    expect(normalCDF(0)).toBeCloseTo(0.5, 7)
  })

  it('matches known quantiles', () => {
    // Φ(1.96) ≈ 0.9750, Φ(1) ≈ 0.8413, Φ(2.5758) ≈ 0.9950
    expect(normalCDF(1.96)).toBeCloseTo(0.975, 3)
    expect(normalCDF(1)).toBeCloseTo(0.8413, 3)
    expect(normalCDF(2.5758)).toBeCloseTo(0.995, 3)
  })

  it('is symmetric: Φ(-x) = 1 - Φ(x)', () => {
    for (const x of [0.3, 1, 2.2, 4]) {
      expect(normalCDF(-x)).toBeCloseTo(1 - normalCDF(x), 6)
    }
  })

  it('saturates in the tails', () => {
    expect(normalCDF(8)).toBeCloseTo(1, 6)
    expect(normalCDF(-8)).toBeCloseTo(0, 6)
  })
})

describe('Black-76', () => {
  const F = 0.23
  const T = 7 / 365
  const VOL = 0.9

  it('satisfies put-call parity: C - P = F - K (r=0)', () => {
    for (const K of [0.18, 0.22, 0.23, 0.25, 0.3]) {
      const c = black76Call(F, K, T, VOL)
      const p = black76Put(F, K, T, VOL)
      expect(c - p).toBeCloseTo(F - K, 8)
    }
  })

  it('returns intrinsic value at expiry (T=0)', () => {
    expect(black76Call(0.25, 0.23, 0, VOL)).toBeCloseTo(0.02, 10)
    expect(black76Call(0.21, 0.23, 0, VOL)).toBe(0)
    expect(black76Put(0.21, 0.23, 0, VOL)).toBeCloseTo(0.02, 10)
    expect(black76Put(0.25, 0.23, 0, VOL)).toBe(0)
  })

  it('returns intrinsic value at zero vol', () => {
    expect(black76Call(0.25, 0.23, T, 0)).toBeCloseTo(0.02, 10)
    expect(black76Put(0.25, 0.23, T, 0)).toBe(0)
  })

  it('premium increases with vol (vega > 0)', () => {
    const lo = black76Call(F, 0.25, T, 0.5)
    const hi = black76Call(F, 0.25, T, 1.5)
    expect(hi).toBeGreaterThan(lo)
  })

  it('premium increases with time', () => {
    const week = black76Put(F, 0.21, 7 / 365, VOL)
    const month = black76Put(F, 0.21, 30 / 365, VOL)
    expect(month).toBeGreaterThan(week)
  })

  it('call premium never exceeds the forward, put never exceeds strike', () => {
    for (const K of [0.1, 0.23, 0.5]) {
      expect(black76Call(F, K, 1, 3)).toBeLessThanOrEqual(F)
      expect(black76Put(F, K, 1, 3)).toBeLessThanOrEqual(K)
    }
  })

  it('OTM premium is below ITM premium for same distance', () => {
    const otmCall = black76Call(F, F * 1.1, T, VOL)
    const itmCall = black76Call(F, F * 0.9, T, VOL)
    expect(itmCall).toBeGreaterThan(otmCall)
  })
})

describe('normalPDF', () => {
  it('peaks at zero with the 1/√(2π) height', () => {
    expect(normalPDF(0)).toBeCloseTo(1 / Math.sqrt(2 * Math.PI), 10)
  })

  it('is symmetric and decays in the tails', () => {
    expect(normalPDF(-1.3)).toBeCloseTo(normalPDF(1.3), 12)
    expect(normalPDF(8)).toBeCloseTo(0, 10)
  })
})

describe('Black-76 Greeks', () => {
  const F = 0.23
  const T = 7 / 365
  const VOL = 0.9

  // The claim these Greeks have to earn: they are the derivatives of the
  // pricer sitting next to them, not of some other model. Everything else in
  // this block is a property; this is the identity.
  describe('agree with a finite difference of the pricer', () => {
    const strikes = [F * 0.85, F * 0.95, F, F * 1.05, F * 1.2]

    it('delta is dP/dF', () => {
      const h = F * 1e-5
      for (const K of strikes) {
        const fdCall = (black76Call(F + h, K, T, VOL) - black76Call(F - h, K, T, VOL)) / (2 * h)
        const fdPut = (black76Put(F + h, K, T, VOL) - black76Put(F - h, K, T, VOL)) / (2 * h)
        expect(black76Delta('call', F, K, T, VOL)).toBeCloseTo(fdCall, 4)
        expect(black76Delta('put', F, K, T, VOL)).toBeCloseTo(fdPut, 4)
      }
    })

    it('vega is dP/dσ, and calls and puts share it', () => {
      const h = 1e-5
      for (const K of strikes) {
        const fdCall = (black76Call(F, K, T, VOL + h) - black76Call(F, K, T, VOL - h)) / (2 * h)
        const fdPut = (black76Put(F, K, T, VOL + h) - black76Put(F, K, T, VOL - h)) / (2 * h)
        expect(black76Vega(F, K, T, VOL)).toBeCloseTo(fdCall, 4)
        expect(black76Vega(F, K, T, VOL)).toBeCloseTo(fdPut, 4)
      }
    })
  })

  it('satisfies put-call parity: Δcall − Δput = 1 (r=0)', () => {
    for (const K of [F * 0.8, F, F * 1.25]) {
      const dc = black76Delta('call', F, K, T, VOL)
      const dp = black76Delta('put', F, K, T, VOL)
      expect(dc - dp).toBeCloseTo(1, 10)
    }
  })

  it('is roughly 0.5 delta at the money', () => {
    // Not exactly 0.5: d1 = σ√T/2 > 0 when F = K, so a call sits just above it.
    expect(black76Delta('call', F, F, T, VOL)).toBeCloseTo(0.5, 1)
    expect(black76Delta('put', F, F, T, VOL)).toBeCloseTo(-0.5, 1)
  })

  it('keeps delta inside its bounds and saturates in the wings', () => {
    for (const K of [F * 0.5, F * 0.9, F, F * 1.1, F * 2]) {
      const dc = black76Delta('call', F, K, T, VOL)
      const dp = black76Delta('put', F, K, T, VOL)
      expect(dc).toBeGreaterThan(0)
      expect(dc).toBeLessThan(1)
      expect(dp).toBeGreaterThan(-1)
      expect(dp).toBeLessThan(0)
    }
    expect(black76Delta('call', F, F * 0.05, T, VOL)).toBeCloseTo(1, 3)
    expect(black76Delta('call', F, F * 20, T, VOL)).toBeCloseTo(0, 3)
    expect(black76Delta('put', F, F * 20, T, VOL)).toBeCloseTo(-1, 3)
  })

  it('peaks vega at the money and keeps it positive everywhere', () => {
    const atm = black76Vega(F, F, T, VOL)
    for (const mult of [0.7, 0.85, 1.15, 1.4]) {
      const away = black76Vega(F, F * mult, T, VOL)
      expect(away).toBeGreaterThan(0)
      expect(away).toBeLessThan(atm)
    }
  })

  it('grows vega with tenor', () => {
    const week = black76Vega(F, F, 7 / 365, VOL)
    const month = black76Vega(F, F, 28 / 365, VOL)
    expect(month).toBeGreaterThan(week)
  })

  it('collapses to the intrinsic step at expiry and at zero vol', () => {
    for (const T0 of [0, -1]) {
      expect(black76Delta('call', F, F * 0.9, T0, VOL)).toBe(1)
      expect(black76Delta('call', F, F * 1.1, T0, VOL)).toBe(0)
      expect(black76Delta('put', F, F * 1.1, T0, VOL)).toBe(-1)
      expect(black76Delta('put', F, F * 0.9, T0, VOL)).toBe(0)
      expect(black76Vega(F, F, T0, VOL)).toBe(0)
    }
    expect(black76Delta('call', F, F * 0.9, T, 0)).toBe(1)
    expect(black76Vega(F, F, T, 0)).toBe(0)
  })

  it('fails soft on non-positive forward or strike', () => {
    expect(black76Delta('call', 0, F, T, VOL)).toBe(0)
    expect(black76Delta('put', F, 0, T, VOL)).toBe(0)
    expect(black76Vega(0, F, T, VOL)).toBe(0)
    expect(black76Vega(F, -1, T, VOL)).toBe(0)
  })
})

describe('strike rounding (1-2-5 ladder)', () => {
  it('picks a tick near 1% of spot from the 1-2-5 family', () => {
    // spot 0.23 → target 0.0023 → 0.002
    expect(niceStrikeStep(0.23)).toBeCloseTo(0.002, 10)
    // spot 100 → target 1 → 1
    expect(niceStrikeStep(100)).toBe(1)
    // spot 420 → target 4.2 → 5
    expect(niceStrikeStep(420)).toBe(5)
    // spot 1500 → target 15 → 20
    expect(niceStrikeStep(1500)).toBe(20)
  })

  it('guards non-positive spot', () => {
    expect(niceStrikeStep(0)).toBe(1)
    expect(niceStrikeStep(-5)).toBe(1)
  })

  it('rounds strikes onto the tick grid', () => {
    const spot = 0.23
    const step = niceStrikeStep(spot)
    const k = roundStrike(spot * 1.06, spot)
    expect(k / step).toBeCloseTo(Math.round(k / step), 8)
  })
})

describe('calculateAPR', () => {
  it('annualizes the premium yield', () => {
    // 1% premium over ~36.5 days → 10% APR
    expect(calculateAPR(1, 100, 36.5)).toBeCloseTo(10, 6)
  })

  it('guards division by zero', () => {
    expect(calculateAPR(1, 0, 7)).toBe(0)
    expect(calculateAPR(1, 100, 0)).toBe(0)
  })
})

describe('strike ladders', () => {
  it('call rungs go up, put rungs go down, nearest first', () => {
    for (const asset of [XLM, BTC]) {
      const calls = strikeRungs('call', asset.strike)
      expect(calls[0]).toBeGreaterThan(1)
      expect([...calls]).toEqual([...calls].sort((a, b) => a - b))
      const puts = strikeRungs('put', asset.strike)
      expect(puts[0]).toBeLessThan(1)
      expect([...puts]).toEqual([...puts].sort((a, b) => b - a))
    }
  })

  it('the nearest rung is index 0, which is what the engine normalizes against', () => {
    expect(nearestRung('call', XLM.strike)).toBe(XLM.strike.callOtm[0])
    expect(nearestRung('put', XLM.strike)).toBe(XLM.strike.putOtm[0])
  })

  // The point of the parameter: a book declaring a tighter tick gets a tighter
  // tick, and the same nominal rung lands on a different strike because of it.
  it('the tick is the asset\'s own fraction of spot', () => {
    expect(niceStrikeStep(100, 0.01)).toBe(1)
    expect(niceStrikeStep(100, 0.05)).toBe(5)
    expect(niceStrikeStep(81_000, 0.01)).toBe(1000)
    expect(niceStrikeStep(0.19, 0.01)).toBeCloseTo(0.002, 10)
    // A tick that is not a positive number is not a ladder; fall back rather
    // than round every strike to the same number.
    expect(niceStrikeStep(100, 0)).toBe(niceStrikeStep(100))
    expect(niceStrikeStep(100, NaN)).toBe(niceStrikeStep(100))
  })

  it('rounds a rung to the asset\'s own tick', () => {
    const spot = 81_000
    expect(roundStrike(spot * 1.02, spot, 0.01)).toBe(83_000)
    expect(roundStrike(spot * 1.02, spot, 0.002)).toBe(82_600)
  })

  it('labels render the OTM distance', () => {
    expect(callStrikeLabel(1.06)).toBe('+6% OTM')
    expect(putStrikeLabel(0.94)).toBe('-6% OTM')
  })
})

describe('strikeOnLadder', () => {
  const ladder = { callOtm: [1.02, 1.06, 1.12, 1.2], putOtm: [0.98, 0.94, 0.88, 0.8], tickFraction: 0.01 }

  it('accepts every rung, and each rung after spot moves up to 5%', () => {
    for (const m of ladder.callOtm) {
      expect(strikeOnLadder('call', 100 * m, 100, ladder)).toBe(true)
      expect(strikeOnLadder('call', 100 * m, 100 * 1.045, ladder)).toBe(true)
      expect(strikeOnLadder('call', 100 * m, 100 * 0.955, ladder)).toBe(true)
    }
    for (const m of ladder.putOtm) {
      expect(strikeOnLadder('put', 100 * m, 100, ladder)).toBe(true)
    }
  })

  it('refuses strikes far off the ladder on either leg', () => {
    expect(strikeOnLadder('call', 999, 0.2, ladder)).toBe(false)
    expect(strikeOnLadder('call', 50, 100, ladder)).toBe(false)
    expect(strikeOnLadder('put', 0.0001, 0.2, ladder)).toBe(false)
    expect(strikeOnLadder('put', 150, 100, ladder)).toBe(false)
  })

  it('refuses a non-positive strike or spot', () => {
    expect(strikeOnLadder('call', 0, 100, ladder)).toBe(false)
    expect(strikeOnLadder('call', 102, 0, ladder)).toBe(false)
    expect(strikeOnLadder('call', NaN, 100, ladder)).toBe(false)
  })
})
