import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { Keypair, StrKey } from '@stellar/stellar-sdk'
import { upcomingExpiryDates } from '../expiries'
import { XLM } from '../assets'

// The quoter co-signs scheduled expiries only, so the request names one.
const scheduledExpiry = () => upcomingExpiryDates(new Date(), XLM.expiry)[0].toISOString()

// The money routes, asked which underlying they are operating on.
//
// BTC is declared in the registry but gated — no anchor, no instance — so
// every request below that names it is asking for something the rails cannot
// deliver. What matters is that they say so, rather than serving XLM.

const XLM_VAULT = StrKey.encodeContract(Buffer.alloc(32, 0x11))
const WRITER = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 0x66))

const getPosition = vi.fn()
const getSpot = vi.fn()
const logTransaction = vi.fn()
const reserveAction = vi.fn(async (..._a: any[]) => ({ alreadyProcessed: false }))

vi.mock('@/lib/swap', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../swap')>()),
  hasTrustline: async () => true,
  assetBalance: async () => 1e9,
}))
vi.mock('@/lib/vault-contract', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../vault-contract')>()),
  getVaultPaused: async () => false,
  getPosition: (...a: any[]) => getPosition(...a),
  // A healthy book answers `limits()` with what the registry says it holds.
  // Both routes reconcile the two before they write, so leaving this to the
  // real reader would refuse every request below for want of an RPC.
  getVaultLimits: async (asset: any) => asset.onchainLimits,
}))
vi.mock('@/lib/spot', () => ({
  getSpot: (...a: any[]) => getSpot(...a),
  fetchXlmUsd: async () => 0.25,
}))
// The open transaction is verified against the ledger's deposit event, and a
// call is priced off the quote that opened it. Both answer healthily here:
// what these tests ask is which book the routes operate on.
vi.mock('@/lib/contract-events', () => ({
  findOpenEvent: async () => ({ at: Date.now() - 60_000 }),
}))
vi.mock('@/lib/quote-policy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../quote-policy')>()),
  reservedOpenPrice: async () => 0.25,
  markReservationIndexed: async () => {},
}))
vi.mock('@/lib/db-queries', () => ({
  logTransaction: (...a: any[]) => logTransaction(...a),
}))
vi.mock('@/lib/idempotency', () => ({
  reserveAction: (...a: any[]) => reserveAction(...a),
  releaseAction: async () => {},
  confirmAction: async () => {},
}))
vi.mock('@/lib/rate-limit', () => ({
  rateLimit: () => ({ ok: true }),
  durableRateLimit: async () => ({ ok: true }),
}))
// Both gate on the database; neither question is about the underlying.
vi.mock('@/lib/circuit-breaker', () => ({
  getBreakerState: async () => ({ tripped: false }),
}))

let deposit: typeof import('@/app/api/vault/deposit/route')
let authorize: typeof import('@/app/api/vault/authorize/route')

beforeAll(async () => {
  process.env.NEXT_PUBLIC_VAULT_CONTRACT = XLM_VAULT
  process.env.VAULT_QUOTER_SECRET = Keypair.random().secret()
  deposit = await import('@/app/api/vault/deposit/route')
  authorize = await import('@/app/api/vault/authorize/route')
})

beforeEach(() => {
  getPosition.mockReset()
  getSpot.mockReset()
  logTransaction.mockReset()
})

const post = (handler: any, body: unknown) =>
  handler(new Request('http://t/api', { method: 'POST', body: JSON.stringify(body) }))

const depositBody = (extra: object = {}) => ({
  address: WRITER,
  txHash: 'e'.repeat(64),
  positionId: 3,
  type: 'call',
  collateralAmount: 100,
  strikePrice: 0.25,
  daysToExpiry: 7,
  ...extra,
})

const authorizeBody = (extra: object = {}) => ({
  address: WRITER,
  side: 'call',
  collateralAmount: 100,
  strikePrice: 0.25,
  expiryIso: scheduledExpiry(),
  premium: 1,
  authEntries: ['AAAA'],
  ...extra,
})

describe('deposit resolves the underlying from the request', () => {
  it('refuses a gated asset instead of indexing another vault s position', async () => {
    const res = await post(deposit.POST, depositBody({ asset: 'BTC' }))

    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe('asset_unavailable')
    // The point of refusing early: position #3 exists in XLM's vault and
    // belongs to someone. It must never be read on BTC's behalf.
    expect(getPosition).not.toHaveBeenCalled()
    expect(logTransaction).not.toHaveBeenCalled()
  })

  it('refuses an underlying that does not exist at all', async () => {
    const res = await post(deposit.POST, depositBody({ asset: 'DOGE' }))
    expect(res.status).toBe(400)
    expect(getPosition).not.toHaveBeenCalled()
  })

  it('reads XLM s instance when no underlying is named', async () => {
    getPosition.mockRejectedValue(new Error('stop here'))
    const res = await post(deposit.POST, depositBody())

    // Past the asset gate and into the ledger read — which is as far as this
    // test needs to go. The asset it carried is the assertion.
    expect(res.status).toBe(404)
    expect(getPosition).toHaveBeenCalledWith(3, expect.objectContaining({ symbol: 'XLM' }))
  })

  it('guards replay on the position it read, never on the caller s hash', async () => {
    // The intake index is shared with the swap desk: a caller-chosen key could
    // be someone else's funding hash, refused there as already processed.
    getSpot.mockResolvedValue({ price: 0.25 })
    getPosition.mockResolvedValue({
      id: 3,
      owner: WRITER,
      side: 'call',
      collateral: 100,
      strike: 0.3,
      expiry: new Date(Date.now() + 7 * 86_400_000),
      premium: 1,
      settled: false,
      outcome: 'open',
    })
    reserveAction.mockClear()
    await post(deposit.POST, depositBody({ txHash: 'f'.repeat(64) }))

    expect(reserveAction).toHaveBeenCalledWith('deposit', 'XLM:3')
    expect(reserveAction).not.toHaveBeenCalledWith('deposit', 'f'.repeat(64))
  })
})

describe('authorize resolves the underlying from the request', () => {
  it('refuses to co-sign for a gated asset', async () => {
    const res = await post(authorize.POST, authorizeBody({ asset: 'BTC' }))

    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe('asset_unavailable')
    // Refused before a price is fetched, so nothing downstream ever saw a
    // request it would have priced off XLM's market.
    expect(getSpot).not.toHaveBeenCalled()
  })

  it('prices XLM when no underlying is named', async () => {
    getSpot.mockRejectedValue(new Error('feed down'))
    const res = await post(authorize.POST, authorizeBody())

    expect(res.status).toBe(503)
    expect(getSpot).toHaveBeenCalledWith(expect.objectContaining({ symbol: 'XLM' }))
  })
})
