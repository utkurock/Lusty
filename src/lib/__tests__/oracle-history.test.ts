import { describe, expect, it } from 'vitest'
import { oldestServed } from '../../../scripts/lib/oracle-history.mjs'

// Measuring a Reflector feed's history window.
// ===========================================
// The feed serves the records of its latest N periods and nothing before. The
// search has to find N in a handful of reads, not mistake a single skipped
// period for the end of the buffer, and say so when the buffer reaches past
// the range it was asked to look in.

function feed(retained: number, holes: number[] = []) {
  const reads: number[] = []
  return {
    reads,
    served: async (k: number) => {
      reads.push(k)
      return k < retained && !holes.includes(k)
    },
  }
}

describe('oldestServed', () => {
  it('finds the oldest period still served, in a logarithmic number of reads', async () => {
    for (const retained of [1, 2, 3, 141, 256, 500]) {
      const f = feed(retained)
      const r = await oldestServed({ served: f.served, maxPeriods: 864 })
      expect(r).toMatchObject({ periodsBack: retained - 1, capped: false })
      expect(r.probes).toBeLessThan(30)
    }
  })

  it('does not take a skipped period for the end of the buffer', async () => {
    // A probe that lands on the hole at 141 alone would report about half the window.
    const f = feed(256, [141])
    expect(await oldestServed({ served: f.served, maxPeriods: 864 })).toMatchObject({ periodsBack: 255 })

    const twoHoles = feed(256, [128, 129])
    expect(await oldestServed({ served: twoHoles.served, maxPeriods: 864 })).toMatchObject({ periodsBack: 255 })
  })

  it('says the window reaches past the range when everything in it is served', async () => {
    const f = feed(10_000)
    expect(await oldestServed({ served: f.served, maxPeriods: 864 })).toMatchObject({ periodsBack: 864, capped: true })
  })

  it('answers null when the feed serves not even its latest period', async () => {
    const f = feed(0)
    expect(await oldestServed({ served: f.served, maxPeriods: 864 })).toMatchObject({ periodsBack: null })
  })
})
