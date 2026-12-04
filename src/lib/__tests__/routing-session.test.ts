import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../routing/quote', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../routing/quote')>()
  return { ...actual, quoteRoute: vi.fn() }
})
vi.mock('../routing/execute', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../routing/execute')>()
  return { ...actual, buildSwapTx: vi.fn() }
})

import { XLM } from '../assets'
import { LUSD_CODE, LUSD_ISSUER } from '../lusd'
import { USDC_CODE, USDC_ISSUER } from '../usdc'
import { quoteRoute, parRefusal, RouteRefused, type RouteQuote } from '../routing/quote'
import { buildSwapTx } from '../routing/execute'
import { inFlight, reserve, resetRoutingBudget } from '../routing/budget'
import { recent, resetRoutingJournal } from '../routing/journal'
import {
  cashRoute,
  fillRefusal,
  LedgerUnreadable,
  prepareRoutedSwap,
  resetRoutedSwaps,
  RoutedSwapRefused,
  settleRoutedSwap,
  type LedgerPathPayment,
} from '../routing/session'

const WRITER = 'GBAIN6CHZJGBL365JNXSRQEKALXYTWKXANQZ3RBM7AGUEYYKLJJ6SNR6'
/** The hash of the transaction prepare builds, which is what settle is held to. */
const PREPARED_HASH = 'a'.repeat(64)
const NOW = 1_800_000_000_000
const ROUTE = cashRoute()

function quote(sendAmount = 100.2, destAmount = 100): RouteQuote {
  return { route: ROUTE, destAmount, sendAmount, hops: [], quotedAt: NOW }
}

/** The path payment a correct fill leaves on the ledger. */
function ledgerOp(over: Partial<LedgerPathPayment> = {}): LedgerPathPayment {
  return {
    successful: true,
    type: 'path_payment_strict_receive',
    from: WRITER,
    to: WRITER,
    amount: '100.0000000',
    source_amount: '100.3000000',
    asset_code: LUSD_CODE,
    asset_issuer: LUSD_ISSUER,
    source_asset_code: USDC_CODE,
    source_asset_issuer: USDC_ISSUER as string,
    ...over,
  }
}

beforeEach(() => {
  resetRoutingBudget()
  resetRoutingJournal()
  resetRoutedSwaps()
  vi.mocked(quoteRoute).mockReset()
  vi.mocked(buildSwapTx).mockReset()
  vi.mocked(buildSwapTx).mockResolvedValue({ xdr: 'XDR', hash: PREPARED_HASH })
})

describe('a stablecoin route holds its price to par, not only to the quote', () => {
  it('refuses the testnet path as it stood on 2026-10-03: 3.37 USDC per LUSD', () => {
    expect(parRefusal(ROUTE, 33.6519045, 10)).toMatch(/from par/)
  })

  it('refuses a price as far below par as one above it', () => {
    expect(parRefusal(ROUTE, 95, 100)).toMatch(/from par/)
  })

  it('accepts a price inside the bound', () => {
    expect(parRefusal(ROUTE, 100.5, 100)).toBeNull()
    expect(parRefusal(ROUTE, 99.5, 100)).toBeNull()
  })

  it('has no par to hold a route to that declares none', () => {
    expect(parRefusal({ ...ROUTE, maxParDeviationBps: undefined }, 300, 100)).toBeNull()
  })
})

describe('prepare quotes, reserves and builds, or refuses before anything is signed', () => {
  it('returns the transaction and holds the book capacity while it is out', async () => {
    vi.mocked(quoteRoute).mockResolvedValue(quote())
    const prepared = await prepareRoutedSwap({ address: WRITER, book: XLM, destAmount: 100, now: NOW })

    expect(prepared.xdr).toBe('XDR')
    expect(prepared.destAmount).toBe(100)
    expect(prepared.sendMax).toBeGreaterThan(prepared.quoted)
    expect(inFlight(XLM.symbol, NOW)).toBe(100)
  })

  it('journals a route refusal and reserves nothing', async () => {
    vi.mocked(quoteRoute).mockRejectedValue(new RouteRefused('usdc->lusd: off par', 'off_par'))

    await expect(
      prepareRoutedSwap({ address: WRITER, book: XLM, destAmount: 100, now: NOW }),
    ).rejects.toMatchObject({ code: 'off_par' })
    expect(inFlight(XLM.symbol, NOW)).toBe(0)
    expect(recent(60_000, NOW)).toMatchObject([{ kind: 'refused', code: 'off_par', book: 'XLM' }])
    expect(buildSwapTx).not.toHaveBeenCalled()
  })

  it('refuses once swaps already out fill the book in-flight bound', async () => {
    // One swap cannot reach the bound on its own (the per-swap ceiling is
    // lower), so the book is filled the way it would be: by swaps in flight.
    reserve(XLM, XLM.routedCapUsd - 50, NOW)
    vi.mocked(quoteRoute).mockResolvedValue(quote())

    const err = await prepareRoutedSwap({ address: WRITER, book: XLM, destAmount: 100, now: NOW }).catch((e) => e)
    expect(err).toBeInstanceOf(RoutedSwapRefused)
    expect(err.code).toBe('routing_cap')
    // Nothing beyond the swaps already out is held for the refused one.
    expect(inFlight(XLM.symbol, NOW)).toBe(XLM.routedCapUsd - 50)
  })

  it('refuses an account that cannot pay, before holding any capacity', async () => {
    vi.mocked(quoteRoute).mockResolvedValue(quote())
    vi.mocked(buildSwapTx).mockRejectedValue(new RouteRefused('the account does not hold the USDC', 'unfunded'))
    const err = await prepareRoutedSwap({ address: WRITER, book: XLM, destAmount: 100, now: NOW }).catch((e) => e)
    expect(err).toBeInstanceOf(RoutedSwapRefused)
    expect(err.code).toBe('unfunded')
    expect(inFlight(XLM.symbol, NOW)).toBe(0)
  })

  it('holds one prepare per address: a new one replaces the last instead of stacking', async () => {
    vi.mocked(quoteRoute).mockResolvedValue(quote())
    await prepareRoutedSwap({ address: WRITER, book: XLM, destAmount: 100, now: NOW })
    await prepareRoutedSwap({ address: WRITER, book: XLM, destAmount: 100, now: NOW })
    await prepareRoutedSwap({ address: WRITER, book: XLM, destAmount: 100, now: NOW })
    expect(inFlight(XLM.symbol, NOW)).toBe(100)
  })

  it('gives the capacity back if the transaction cannot be built', async () => {
    vi.mocked(quoteRoute).mockResolvedValue(quote())
    vi.mocked(buildSwapTx).mockRejectedValue(new Error('account not found'))

    await expect(
      prepareRoutedSwap({ address: WRITER, book: XLM, destAmount: 100, now: NOW }),
    ).rejects.toThrow('account not found')
    expect(inFlight(XLM.symbol, NOW)).toBe(0)
  })
})

describe('settle believes the ledger, not the caller', () => {
  async function prepared() {
    vi.mocked(quoteRoute).mockResolvedValue(quote())
    return prepareRoutedSwap({ address: WRITER, book: XLM, destAmount: 100, now: NOW })
  }

  it('records a fill at what the ledger says it cost, and releases', async () => {
    const { id } = await prepared()
    const settled = await settleRoutedSwap({ id, txHash: 'a'.repeat(64), now: NOW, read: async () => ledgerOp() })

    expect(settled).toEqual({ filled: true, destAmount: 100, spent: 100.3, quoted: 100.2 })
    expect(inFlight(XLM.symbol, NOW)).toBe(0)
    expect(recent(60_000, NOW)).toMatchObject([{ kind: 'filled', spent: 100.3, quoted: 100.2 }])
  })

  it('settles a swap once: the second call finds nothing', async () => {
    const { id } = await prepared()
    await settleRoutedSwap({ id, txHash: 'a'.repeat(64), now: NOW, read: async () => ledgerOp() })
    const again = await settleRoutedSwap({ id, txHash: 'a'.repeat(64), now: NOW, read: async () => ledgerOp() })

    expect(again.filled).toBe(false)
    expect(recent(60_000, NOW).filter((e) => e.kind === 'filled')).toHaveLength(1)
  })

  it('records an abandoned swap as not filled and releases', async () => {
    const { id } = await prepared()
    const settled = await settleRoutedSwap({ id, reason: 'op_over_source_max', now: NOW })

    expect(settled).toEqual({ filled: false, reason: 'op_over_source_max' })
    expect(inFlight(XLM.symbol, NOW)).toBe(0)
    expect(recent(60_000, NOW)).toMatchObject([{ kind: 'refused', code: 'not_filled' }])
  })

  it('does not record a fill for a transaction that is not the prepared swap', async () => {
    const { id } = await prepared()
    const settled = await settleRoutedSwap({
      id,
      txHash: 'a'.repeat(64),
      now: NOW,
      read: async () => ledgerOp({ to: 'GBCMRD6NDL2RAJUOFQ25EHZVO3IRIGNESWE4QDRFB4AVFIP7IT5BRCJ6' }),
    })
    expect(settled.filled).toBe(false)
    expect(recent(60_000, NOW).filter((e) => e.kind === 'filled')).toHaveLength(0)
  })
})

describe('settle accepts only the transaction prepare built', () => {
  // The fill used to be matched by shape. Any successful path payment of the
  // right ends and amount closed the swap and journaled what it cost, so a
  // caller could name an old payment, an expensive one, or one payment for
  // several ids, and the monitor read the slippage off whichever they chose.
  async function prepared() {
    vi.mocked(quoteRoute).mockResolvedValue(quote())
    return prepareRoutedSwap({ address: WRITER, book: XLM, destAmount: 100, now: NOW })
  }
  const fills = () => recent(60_000, NOW).filter((e) => e.kind === 'filled')

  it('refuses a different transaction hash without asking the ledger', async () => {
    const { id } = await prepared()
    const read = vi.fn(async () => ledgerOp())
    const settled = await settleRoutedSwap({ id, txHash: 'b'.repeat(64), now: NOW, read })

    expect(settled).toMatchObject({ filled: false, reason: expect.stringMatching(/not the transaction prepared/) })
    expect(read).not.toHaveBeenCalled()
    expect(fills()).toHaveLength(0)
    expect(inFlight(XLM.symbol, NOW)).toBe(0)
  })

  it('takes the prepared hash in either case', async () => {
    const { id } = await prepared()
    const settled = await settleRoutedSwap({ id, txHash: 'A'.repeat(64), now: NOW, read: async () => ledgerOp() })
    expect(settled.filled).toBe(true)
  })

  it('refuses a payment that spent more than the prepared bound', async () => {
    const { id, sendMax } = await prepared()
    const settled = await settleRoutedSwap({
      id,
      txHash: PREPARED_HASH,
      now: NOW,
      read: async () => ledgerOp({ source_amount: (sendMax + 0.0000001).toFixed(7) }),
    })
    expect(settled).toMatchObject({ filled: false, reason: expect.stringMatching(/above the .* bound/) })
    expect(fills()).toHaveLength(0)
  })

  it('lets one transaction close one swap, settled one after the other', async () => {
    // Two prepares for one account in one second build the same transaction,
    // so they share a hash; the ledger holds one fill, not two. The second
    // prepare replaced the first, so only it can be settled.
    const first = await prepared()
    const second = await prepared()
    const b = await settleRoutedSwap({ id: second.id, txHash: PREPARED_HASH, now: NOW, read: async () => ledgerOp() })
    const a = await settleRoutedSwap({ id: first.id, txHash: PREPARED_HASH, now: NOW, read: async () => ledgerOp() })

    expect(b.filled).toBe(true)
    expect(a.filled).toBe(false)
    expect(fills()).toHaveLength(1)
    expect(inFlight(XLM.symbol, NOW)).toBe(0)
  })

  it('lets one transaction close one swap, settled concurrently', async () => {
    const ids = await Promise.all([prepared(), prepared(), prepared()]).then((ps) => ps.map((p) => p.id))
    // Every read is held until all three settles are waiting on it, so each
    // one passes everything before the read with the others still in flight.
    let open!: () => void
    const gate = new Promise<void>((r) => (open = r))
    const read = async () => {
      await gate
      return ledgerOp()
    }
    const settling = ids.map((id) => settleRoutedSwap({ id, txHash: PREPARED_HASH, now: NOW, read }))
    open()
    const results = await Promise.all(settling)

    expect(results.filter((r) => r.filled)).toHaveLength(1)
    expect(fills()).toHaveLength(1)
    expect(inFlight(XLM.symbol, NOW)).toBe(0)
  })

  it('journals one outcome when the same id is settled twice at once', async () => {
    const { id } = await prepared()
    let open!: () => void
    const gate = new Promise<void>((r) => (open = r))
    const read = async () => {
      await gate
      return ledgerOp()
    }
    const settling = [1, 2].map(() => settleRoutedSwap({ id, txHash: PREPARED_HASH, now: NOW, read }))
    open()
    const results = await Promise.all(settling)

    expect(results.filter((r) => r.filled)).toHaveLength(1)
    expect(recent(60_000, NOW)).toHaveLength(1)
  })
})

describe('settle with Horizon down', () => {
  async function prepared() {
    vi.mocked(quoteRoute).mockResolvedValue(quote())
    return prepareRoutedSwap({ address: WRITER, book: XLM, destAmount: 100, now: NOW })
  }

  it('keeps the swap open when the ledger cannot be read, instead of journaling it unfilled', async () => {
    // An outage says nothing about what the writer's path payment did. It used
    // to be read as "no payment", which closed the swap, released its capacity
    // and wrote a refusal for what may have been a fill.
    const { id } = await prepared()
    const down = await settleRoutedSwap({
      id,
      txHash: 'a'.repeat(64),
      now: NOW,
      read: async () => {
        throw new LedgerUnreadable('Request failed with status code 503')
      },
    })

    expect(down).toMatchObject({ filled: false, retry: true })
    expect(inFlight(XLM.symbol, NOW)).toBe(100)
    expect(recent(60_000, NOW)).toHaveLength(0)

    // Horizon back: the same swap settles from the ledger as it would have.
    const back = await settleRoutedSwap({ id, txHash: 'a'.repeat(64), now: NOW, read: async () => ledgerOp() })
    expect(back).toEqual({ filled: true, destAmount: 100, spent: 100.3, quoted: 100.2 })
    expect(inFlight(XLM.symbol, NOW)).toBe(0)
  })

  it('still closes the swap when Horizon answers that the transaction is not there', async () => {
    const { id } = await prepared()
    const settled = await settleRoutedSwap({ id, txHash: 'a'.repeat(64), now: NOW, read: async () => null })

    expect(settled).toEqual({ filled: false, reason: 'no path payment in that transaction' })
    expect(inFlight(XLM.symbol, NOW)).toBe(0)
  })
})

describe('fillRefusal names what is wrong with a ledger operation', () => {
  const swap = { quote: quote(), sendMax: 100.71, destAmount: 100, destination: WRITER }

  it('accepts the payment that was prepared', () => {
    expect(fillRefusal(swap, WRITER, ledgerOp())).toBeNull()
  })

  it.each([
    ['missing', null, /no path payment/],
    ['failed', ledgerOp({ successful: false }), /failed/],
    ['a plain payment', ledgerOp({ type: 'payment' }), /strict-receive/],
    ['another account', ledgerOp({ from: 'GBCMRD6NDL2RAJUOFQ25EHZVO3IRIGNESWE4QDRFB4AVFIP7IT5BRCJ6' }), /writer/],
    ['a lookalike USDC', ledgerOp({ source_asset_issuer: 'GBCMRD6NDL2RAJUOFQ25EHZVO3IRIGNESWE4QDRFB4AVFIP7IT5BRCJ6' }), /different asset/],
    ['a short delivery', ledgerOp({ amount: '99.0000000' }), /delivered 99/],
    ['a cost past the send maximum', ledgerOp({ source_amount: '100.7100001' }), /above the 100.71 bound/],
  ])('refuses %s', (_label, op, why) => {
    expect(fillRefusal(swap, WRITER, op as any)).toMatch(why)
  })
})
