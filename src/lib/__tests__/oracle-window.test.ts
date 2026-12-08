import { describe, expect, it } from 'vitest'
import { shortestWindowSecs, windowHours } from '@/lib/oracle-window'
import { settleableUnderlyings } from '@/lib/assets'

describe('shortestWindowSecs', () => {
  it('takes the shortest measured window across the books', () => {
    expect(
      shortestWindowSecs([{ oracleHistorySecs: 76_551 }, { oracleHistorySecs: 39_600 }]),
    ).toBe(39_600)
  })

  it('ignores books whose window is not measured', () => {
    expect(shortestWindowSecs([{ oracleHistorySecs: 0 }, { oracleHistorySecs: 39_600 }])).toBe(39_600)
  })

  it('is zero when no book has a measured window', () => {
    expect(shortestWindowSecs([{ oracleHistorySecs: 0 }])).toBe(0)
    expect(shortestWindowSecs([])).toBe(0)
  })
})

describe('windowHours', () => {
  it('names the window in hours', () => {
    expect(windowHours(11 * 3600)).toBe('11 hours')
    expect(windowHours(76_551)).toBe('21.3 hours')
    expect(windowHours(3600)).toBe('1 hour')
  })

  it('has no words for a window that is not measured', () => {
    expect(windowHours(0)).toBeNull()
    expect(windowHours(Number.NaN)).toBeNull()
  })

  it('no longer reads as a day on the testnet books', () => {
    // The docs used to say "about a day"; the testnet books declare 11 hours.
    expect(windowHours(shortestWindowSecs(settleableUnderlyings()))).toBe('11 hours')
  })
})
