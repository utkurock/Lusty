import { beforeEach, describe, expect, it, vi } from 'vitest'

// /api/health reports the controlled launch.
// ==========================================
// Each servable book, gated with its per-wallet ceiling or cleared. A gate is
// a decision and leaves the probe green; a ceiling that cannot be read refuses
// every quote on the book, and turns it red.

let policies: Record<string, () => unknown>

vi.mock('@/lib/launch-gate', () => ({ launchPolicy: (book: string) => policies[book]() }))
vi.mock('@/lib/monitor/release-drift', () => ({
  readReleaseState: async () => ({ status: 'ok', reviewedWasmHash: 'h', books: [], drift: [] }),
}))
vi.mock('@/lib/admin-auth', () => ({ isAdminRequest: async () => false }))
vi.mock('@/lib/lusd', () => ({ LUSD_DISTRIBUTOR: 'GDISTRIBUTOR' }))
vi.mock('@stellar/stellar-sdk', async (orig) => {
  const real = await orig<typeof import('@stellar/stellar-sdk')>()
  class Server {
    async loadAccount() {
      return {}
    }
  }
  return { ...real, Horizon: { ...real.Horizon, Server } }
})
vi.mock('@/lib/db', () => ({ getPool: () => ({ query: async () => ({ rows: [] }) }) }))
vi.mock('@/lib/spot', () => ({ getSpot: async () => ({ price: 1, source: 'reflector' }), resetSpotCache: () => {} }))
vi.mock('@/lib/assets', () => {
  const books = [
    { symbol: 'XLM', enabled: true, issues: [] },
    { symbol: 'BTC', enabled: true, issues: [] },
  ]
  return { allUnderlyings: () => books, enabledUnderlyings: () => books }
})
vi.mock('@/lib/vault-limits', () => ({ reconcileAll: async () => [], readPause: async () => ({ paused: false }) }))
vi.mock('@/lib/routing/budget', () => ({ routingExposure: () => [] }))

async function probe() {
  vi.resetModules()
  const route = await import('@/app/api/health/route')
  const res = await route.GET(new Request('http://t/api/health'))
  return { status: res.status, body: await res.json() }
}

beforeEach(() => {
  policies = { XLM: () => ({ gated: true, walletCapUsd: 250 }), BTC: () => ({ gated: false }) }
})

describe('the controlled launch in /api/health', () => {
  it('names each book gated with its ceiling or cleared, and stays green', async () => {
    const { status, body } = await probe()
    expect(status).toBe(200)
    expect(body.components.launch).toEqual([
      { underlying: 'XLM', ok: true, gated: true, walletCapUsd: 250 },
      { underlying: 'BTC', ok: true, gated: false },
    ])
  })

  it('turns red when a book’s ceiling cannot be read, since that book quotes nothing', async () => {
    policies.XLM = () => {
      throw new Error('LAUNCH_WALLET_CAP_USD must be a positive number of USD, got "abc"')
    }
    const { status, body } = await probe()
    expect(status).toBe(503)
    expect(body.components.launch[0]).toMatchObject({ underlying: 'XLM', ok: false })
    expect(body.components.launch[0].error).toContain('LAUNCH_WALLET_CAP_USD')
  })
})
