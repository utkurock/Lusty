import { beforeEach, describe, expect, it, vi } from 'vitest'

let answer: (sql: string) => { rows: any[] } = () => ({ rows: [] })

vi.mock('../db', async (importOriginal) => ({
  COLLATERAL_USD_SQL: (await importOriginal<typeof import('../db')>()).COLLATERAL_USD_SQL,
  ensureSchema: async () => {},
  getPool: () => ({ query: async (sql: string) => answer(sql) }),
}))

import { clearedBooks, launchPolicyFor } from '../launch-gate'
import { assertQuoteAllowed, type PolicyInput } from '../quote-policy'

const pub = (env: Record<string, string> = {}) => ({ testnet: false, env })

describe('launchPolicyFor', () => {
  it('gates every public book at the default ceiling until it is cleared', () => {
    expect(launchPolicyFor('XLM', pub())).toEqual({ gated: true, walletCapUsd: 250 })
    expect(launchPolicyFor('BTC', pub({ LAUNCH_WALLET_CAP_USD: '100' }))).toEqual({
      gated: true,
      walletCapUsd: 100,
    })
  })

  it('lifts the gate only for the books named as cleared', () => {
    const env = { LAUNCH_CLEARED_BOOKS: ' xlm , ' }
    expect(launchPolicyFor('XLM', pub(env))).toEqual({ gated: false })
    expect(launchPolicyFor('BTC', pub(env)).gated).toBe(true)
    expect([...clearedBooks(env)]).toEqual(['XLM'])
  })

  it('never gates testnet', () => {
    expect(launchPolicyFor('XLM', { testnet: true, env: { LAUNCH_WALLET_CAP_USD: 'nonsense' } })).toEqual({
      gated: false,
    })
  })

  it('refuses a ceiling it cannot read instead of quoting without one', () => {
    for (const bad of ['0', '-5', 'ten', 'Infinity']) {
      expect(() => launchPolicyFor('XLM', pub({ LAUNCH_WALLET_CAP_USD: bad }))).toThrow(
        'LAUNCH_WALLET_CAP_USD',
      )
    }
  })
})

describe('the launch ceiling in the quote policy', () => {
  const input = (over: Partial<PolicyInput> = {}): PolicyInput => ({
    address: 'GWRITER',
    underlying: 'XLM',
    type: 'call',
    collateralAmount: 100,
    notionalUsd: 60,
    strikePrice: 0.3,
    strikeBucketPct: 0.01,
    expiryIso: '2026-12-11T08:00:00.000Z',
    maxUserNotionalUsd: 50_000,
    strikeInventoryLimitUsd: 50_000,
    maxUserEpochCallXlm: 50_000,
    maxUserEpochPutUsd: 50_000,
    ...over,
  })
  // $200 already deposited and signed between them.
  beforeEach(() => {
    answer = (sql) => {
      if (sql.includes('from quote_reservations')) {
        return { rows: [{ user_notional: 80, epoch_call: 0, epoch_put: 0, strike_notional: 0 }] }
      }
      if (sql.includes('from transactions t') && sql.includes('t.address = $1')) return { rows: [{ sum: 120 }] }
      return { rows: [] }
    }
  })

  it('refuses a position that takes the wallet past the launch ceiling', async () => {
    await expect(assertQuoteAllowed(input({ launchWalletCapUsd: 250 }))).rejects.toMatchObject({
      code: 'launch_wallet_cap',
    })
  })

  it('allows one that reaches it exactly', async () => {
    await expect(assertQuoteAllowed(input({ launchWalletCapUsd: 260 }))).resolves.toBeUndefined()
  })

  it('leaves the ordinary allowance alone once the book is out of its launch', async () => {
    await expect(assertQuoteAllowed(input())).resolves.toBeUndefined()
  })
})
