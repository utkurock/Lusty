import { beforeEach, describe, expect, it, vi } from 'vitest'

// The backlog check read one page from id 0, so a position past the first two
// hundred never showed up in it however long it had waited.

const H = 3_600_000
const NOW = Date.now()
const book = vi.hoisted(() => ({ nextId: 450, open: new Map<number, Date>(), reads: [] as number[] }))

vi.mock('@/lib/vault-contract', () => ({
  getVaultStats: async () => ({
    escrowedCall: 0, escrowedPut: 0, owedCall: 0, owedPut: 0,
    cashBalance: 0, underlyingBalance: 0, nextId: book.nextId,
  }),
  getPosition: async (id: number) => {
    book.reads.push(id)
    const expiry = book.open.get(id)
    return {
      id, owner: 'GOWNER', side: 'put', strike: 0.3, collateral: 50, premium: 1,
      expiry: expiry ?? new Date(NOW - 40 * 24 * H),
      settled: !expiry, outcome: expiry ? 'open' : 'kept',
    }
  },
  getRecordedPrice: async () => 'unrecorded',
}))
vi.mock('@/lib/settlement-sweep', () => ({ settledBelow: () => 0 }))

const { XLM } = await import('@/lib/assets')
const { checkSettlementBacklog } = await import('@/lib/monitor/settlement-backlog')

beforeEach(() => {
  book.nextId = 450
  book.open = new Map()
  book.reads.length = 0
})

describe('checkSettlementBacklog pages through the book', () => {
  it('reports an unpriced position past the window on the second page', async () => {
    book.open.set(200, new Date(NOW - 2 * 24 * H))
    const alert = await checkSettlementBacklog(XLM)
    expect(alert?.severity).toBe('critical')
    expect(Math.max(...book.reads)).toBe(449)
  })

  it('reports a due position near the end of the book', async () => {
    book.open.set(420, new Date(NOW - 2 * H))
    expect(await checkSettlementBacklog(XLM)).not.toBeNull()
  })

  it('is quiet on a book with nothing due', async () => {
    expect(await checkSettlementBacklog(XLM)).toBeNull()
  })
})
