import {
  getScopeState,
  setBreaker,
  type BreakerState,
} from '@/lib/circuit-breaker'
import { enabledUnderlyings, type UnderlyingAsset } from '@/lib/assets'
import { computeVolRatio, fetchCloses } from './checks'

/**
 * Automatic circuit-breaker triggers (P1-8 step 2). Evaluates the halt
 * conditions — volatility spike and oracle stress — and trips/clears the
 * breakers via `setBreaker(..., 'auto')`. Wired into the monitor cron.
 *
 * Both are a market's own, so each trips only the book of the asset that
 * moved; a thin market moved on purpose halts that book, not the desk. The
 * desk-wide switch is an admin's.
 *
 * There used to be a per-epoch loss cap on the desk switch. It summed claim
 * rows from the retired custodial rail, which nothing writes any more, and it
 * counted assignment as the loss when in the vault model an assigned position
 * is the vault's gain; it could never trip, so it was removed rather than
 * left looking like a control.
 *
 * Safety rule: this only ever touches breaker rows it owns. A breaker tripped
 * manually by an admin (`source = 'manual'`) is never auto-cleared, even once
 * conditions look normal again — a human has to release it.
 */

// Short-window vol this many times the 24h baseline → halt (vs. the lower
// MONITOR_VOL_SPIKE_MULT which only warns).
const VOL_HALT_MULT = Number(process.env.MONITOR_VOL_HALT_MULT ?? 3)
// A single recent 1-minute move beyond this percent is treated as oracle
// stress (feed dislocation / flash move) and halts deposits.
const ORACLE_JUMP_PCT = Number(process.env.MONITOR_ORACLE_JUMP_PCT ?? 10)

export interface AutoHaltEval {
  /** Which switch the reasons are for: a book's symbol. */
  scope: string
  halt: boolean
  reasons: string[]
}

async function volSpikeHalt(asset: UnderlyingAsset): Promise<string | null> {
  try {
    const ratio = await computeVolRatio(asset)
    if (ratio !== null && ratio >= VOL_HALT_MULT) {
      return `${asset.symbol} volatility spike ${ratio.toFixed(2)}× its 24h baseline (halt ≥ ${VOL_HALT_MULT}×)`
    }
  } catch {
    // Vol data unavailable is its own alert elsewhere; don't halt on it.
  }
  return null
}

async function oracleStressHalt(asset: UnderlyingAsset): Promise<string | null> {
  try {
    const closes = await fetchCloses('1m', 6, asset)
    let maxMovePct = 0
    for (let i = 1; i < closes.length; i++) {
      const movePct = Math.abs((closes[i] - closes[i - 1]) / closes[i - 1]) * 100
      if (movePct > maxMovePct) maxMovePct = movePct
    }
    if (maxMovePct >= ORACLE_JUMP_PCT) {
      return `${asset.symbol} oracle stress — ${maxMovePct.toFixed(1)}% 1m price move (halt ≥ ${ORACLE_JUMP_PCT}%)`
    }
    return null
  } catch {
    // Feed unreachable = we can't price settlements safely → halt.
    return `${asset.symbol} oracle stress — price feed unreachable`
  }
}

const evaluation = (scope: string, found: (string | null)[]): AutoHaltEval => {
  const reasons = found.filter((r): r is string => r !== null)
  return { scope, halt: reasons.length > 0, reasons }
}

/** Evaluate every auto-halt condition, one evaluation per enabled book. Never throws. */
export async function evaluateAutoHalt(): Promise<AutoHaltEval[]> {
  return Promise.all(
    enabledUnderlyings().map(async (asset) =>
      evaluation(asset.symbol, await Promise.all([volSpikeHalt(asset), oracleStressHalt(asset)]))
    ),
  )
}

export interface AutoBreakerChange {
  state: BreakerState
  evaluation: AutoHaltEval
}

/**
 * Trip or clear each switch based on its own conditions. Trips when a halt
 * condition appears and the switch is open; clears only an *auto* trip once
 * conditions are normal. Leaves manual trips untouched. Returns the switches
 * that changed.
 */
export async function applyAutoBreaker(): Promise<AutoBreakerChange[]> {
  const changes: AutoBreakerChange[] = []
  for (const ev of await evaluateAutoHalt()) {
    const state = await getScopeState(ev.scope)
    if (ev.halt && !state.tripped) {
      const next = await setBreaker({
        scope: ev.scope,
        tripped: true,
        reason: `auto-halt: ${ev.reasons.join('; ')}`,
        source: 'auto',
        updatedBy: 'monitor',
      })
      changes.push({ state: next, evaluation: ev })
    } else if (!ev.halt && state.tripped && state.source === 'auto') {
      const next = await setBreaker({
        scope: ev.scope,
        tripped: false,
        reason: 'auto-cleared: risk conditions back to normal',
        source: 'auto',
        updatedBy: 'monitor',
      })
      changes.push({ state: next, evaluation: ev })
    }
  }
  return changes
}
