import { describe, expect, it, vi } from 'vitest'

// A refused caller costs nothing.
// =============================
// /api/vault/quote reads the instance's pause flag and limits from the chain,
// and utilization from the database, before it prices. Its per-client limit
// used to come after those reads, so a caller already over the limit still
// drove them on every request.

const reads = vi.hoisted(() => ({ pause: 0, limits: 0, inputs: 0 }))

vi.mock('@/lib/rate-limit', () => ({
  clientRateLimit: () => ({ ok: false, retryAfter: 42 }),
}))
vi.mock('@/lib/vault-limits', () => ({
  pauseRefusal: async () => {
    reads.pause++
    return null
  },
  limitsRefusal: async () => {
    reads.limits++
    return null
  },
}))
vi.mock('@/lib/quote-inputs', () => ({
  pricingInputsFor: async () => {
    reads.inputs++
    return { daysToExpiry: 7, utilization: 0 }
  },
}))

const { GET } = await import('@/app/api/vault/quote/route')

describe('GET /api/vault/quote', () => {
  it('refuses an over-limit caller before reading the chain or the database', async () => {
    const expiry = new Date(Date.now() + 7 * 86400_000).toISOString()
    const res = await GET(new Request(`http://t/api/vault/quote?side=call&expiry=${expiry}`))
    expect(res.status).toBe(429)
    expect(reads).toEqual({ pause: 0, limits: 0, inputs: 0 })
  })
})
