import { describe, expect, it, vi } from 'vitest'
import { isBackupDue, isUnpricedRefusal, runBackup } from '../../../scripts/lib/backup-settle.mjs'

// The backup settlement runner.
// =============================
// It runs from another host on its own key, and settles only what the primary
// left: positions expired for longer than the grace. A settle that fails gets
// its expiry's price recorded, once per expiry, so it can still be settled
// after the oracle prunes it. One vault or one position it cannot read does not
// stop the rest.

const NOW = 1_800_000_000
const HOUR = 3600
const V1 = 'CVAULTONE'
const V2 = 'CVAULTTWO'

function world(books: Record<string, { settled: boolean; expiry: number }[]>) {
  const settle = vi.fn(async (vault: string, id: number) => {
    books[vault][id].settled = true
    return { hash: `${vault}-${id}`, outcome: 'kept' }
  })
  const recordPrice = vi.fn(async () => 'recorded' as const)
  return {
    settle,
    recordPrice,
    io: {
      vaults: Object.keys(books),
      nextId: async (v: string) => books[v].length,
      readPosition: async (v: string, id: number) => books[v][id],
      settle,
      recordPrice,
      nowSecs: NOW,
      graceSecs: HOUR,
    },
  }
}

describe('isBackupDue', () => {
  it('leaves a position inside the grace to the primary', () => {
    expect(isBackupDue({ settled: false, expiry: NOW - HOUR + 1 }, NOW, HOUR)).toBe(false)
    expect(isBackupDue({ settled: false, expiry: NOW - HOUR }, NOW, HOUR)).toBe(true)
  })

  it('never takes a settled or an unexpired position, and reads a u64 expiry', () => {
    expect(isBackupDue({ settled: true, expiry: NOW - 10 * HOUR }, NOW, HOUR)).toBe(false)
    expect(isBackupDue({ settled: false, expiry: BigInt(NOW + HOUR) }, NOW, HOUR)).toBe(false)
    expect(isBackupDue({ settled: false, expiry: BigInt(NOW - 2 * HOUR) }, NOW, HOUR)).toBe(true)
  })
})

describe('isUnpricedRefusal', () => {
  it("matches the contract's StalePrice and nothing else", () => {
    expect(isUnpricedRefusal('settle: HostError: Error(Contract, #8)')).toBe(true)
    expect(isUnpricedRefusal('settle: HostError: Error(Contract, #7)')).toBe(false)
    expect(isUnpricedRefusal('settle: HostError: Error(Contract, #80)')).toBe(false)
    expect(isUnpricedRefusal('fetch failed')).toBe(false)
  })
})

describe('runBackup', () => {
  it('settles only what the primary left, in every vault', async () => {
    const w = world({
      [V1]: [
        { settled: true, expiry: NOW - 5 * HOUR },
        { settled: false, expiry: NOW - 3 * HOUR },
        { settled: false, expiry: NOW - 60 },
        { settled: false, expiry: NOW + HOUR },
      ],
      [V2]: [{ settled: false, expiry: NOW - 2 * HOUR }],
    })
    const r = await runBackup(w.io)
    expect(w.settle.mock.calls).toEqual([
      [V1, 1],
      [V2, 0],
    ])
    expect(r.settled.map((s: any) => s.hash)).toEqual([`${V1}-1`, `${V2}-0`])
    expect(r.failed).toEqual([])
    expect(w.recordPrice).not.toHaveBeenCalled()
  })

  it('signs nothing on a dry run, and still lists what is due', async () => {
    const w = world({ [V1]: [{ settled: false, expiry: NOW - 3 * HOUR }] })
    const r = await runBackup({ ...w.io, settle: null })
    expect(r.due).toEqual([{ vault: V1, id: 0, expiry: NOW - 3 * HOUR }])
    expect(w.settle).not.toHaveBeenCalled()
  })

  it('records the price once per expiry when settles fail, so they can be settled later', async () => {
    const expiry = NOW - 3 * HOUR
    const w = world({
      [V1]: [
        { settled: false, expiry },
        { settled: false, expiry },
      ],
    })
    w.io.settle = vi.fn(async () => {
      throw new Error('Error(Contract, #10)')
    }) as any
    const r = await runBackup(w.io)
    expect(r.failed).toHaveLength(2)
    expect(w.recordPrice.mock.calls).toEqual([[V1, expiry]])
    expect(r.pricesRecorded).toEqual([{ vault: V1, expiry }])
  })

  // Past the window with nothing recorded, the contract refuses every settle
  // until its thirty-day release. That is the backlog alarm's to report; as a
  // failure it would hold the backup red, and its heartbeat back, for a month.
  it('lists a position the contract refuses for want of a price apart from failures', async () => {
    const stale = NOW - 30 * HOUR
    const w = world({
      [V1]: [
        { settled: false, expiry: stale },
        { settled: false, expiry: NOW - 3 * HOUR },
      ],
    })
    w.io.settle = vi.fn(async (_v: string, id: number) => {
      throw new Error(id === 0 ? 'settle: HostError: Error(Contract, #8)' : 'settle: HostError: Error(Contract, #10)')
    }) as any
    const r = await runBackup(w.io)
    expect(r.unpriced).toEqual([{ vault: V1, id: 0, expiry: stale }])
    expect(r.failed.map((f: { id: number }) => f.id)).toEqual([1])
    // Only the expiry that can still be priced gets a record_price.
    expect(w.recordPrice.mock.calls).toEqual([[V1, NOW - 3 * HOUR]])
    // Still unsettled, so the next pass starts at it again.
    expect(r.cursors).toEqual({ [V1]: 0 })
  })

  it('keeps going past a vault or a position it cannot read, and reports both', async () => {
    const w = world({ [V1]: [{ settled: false, expiry: NOW - 3 * HOUR }], [V2]: [{ settled: false, expiry: NOW - 3 * HOUR }] })
    const r = await runBackup({
      ...w.io,
      vaults: ['CDOWN', V1, V2],
      nextId: async (v: string) => {
        if (v === 'CDOWN') throw new Error('RPC 503')
        return 1
      },
      readPosition: async (v: string, id: number) => {
        if (v === V2) throw new Error('simulation failed')
        return w.io.readPosition(v, id)
      },
    })
    expect(r.readErrors.map((e: any) => e.vault)).toEqual(['CDOWN', V2])
    expect(r.settled.map((s: any) => s.vault)).toEqual([V1])
  })

  it('remembers the first id not settled and starts the next pass there', async () => {
    const books: Record<string, { settled: boolean; expiry: number }[]> = {
      [V1]: [
        { settled: true, expiry: NOW - 9 * HOUR },
        { settled: false, expiry: NOW - 3 * HOUR },
        { settled: false, expiry: NOW + HOUR },
        { settled: true, expiry: NOW - 2 * HOUR },
      ],
    }
    const w = world(books)
    const first = await runBackup(w.io)
    // #1 settled in this pass, so the walk stops at #2, still open.
    expect(first.cursors).toEqual({ [V1]: 2 })

    const read = vi.fn(async (v: string, id: number) => books[v][id])
    const second = await runBackup({ ...w.io, readPosition: read, from: first.cursors })
    expect(read.mock.calls.map(([, id]) => id)).toEqual([2, 3])
    expect(second.vaults).toMatchObject([{ from: 2 }])
    expect(second.cursors).toEqual({ [V1]: 2 })
  })

  it('does not move the cursor past a position it could not read or settle', async () => {
    const w = world({
      [V1]: [
        { settled: false, expiry: NOW - 3 * HOUR },
        { settled: true, expiry: NOW - 3 * HOUR },
      ],
    })
    w.io.settle = vi.fn(async () => {
      throw new Error('Error(Contract, #10)')
    }) as any
    expect((await runBackup(w.io)).cursors).toEqual({ [V1]: 0 })

    const unreadable = await runBackup({
      ...world({ [V1]: [{ settled: true, expiry: NOW - 3 * HOUR }, { settled: true, expiry: NOW }] }).io,
      readPosition: async (_v: string, id: number) => {
        if (id === 0) throw new Error('simulation failed')
        return { settled: true, expiry: NOW }
      },
    })
    expect(unreadable.cursors).toEqual({ [V1]: 0 })
  })

  it('walks the whole vault when the remembered id is past its end or not a number', async () => {
    for (const bad of [5, -1, Number.NaN]) {
      const w = world({ [V1]: [{ settled: false, expiry: NOW - 3 * HOUR }] })
      const r = await runBackup({ ...w.io, from: { [V1]: bad } })
      expect(r.vaults).toMatchObject([{ from: 0 }])
      expect(w.settle).toHaveBeenCalledWith(V1, 0)
    }
  })
})
