import { describe, expect, it, vi } from 'vitest'
import {
  ceilingError,
  confirmRun,
  numberFlag,
  parseArgs,
  runCostUsd,
} from '../../../scripts/lib/lifecycle-guard.mjs'

describe('parseArgs', () => {
  it('separates flags from positional arguments wherever they appear', () => {
    expect(parseArgs(['XLM', '--max-usd', '50', 'settle', '3', '--call', '40', '4'])).toEqual({
      positional: ['XLM', 'settle', '3', '4'],
      flags: { 'max-usd': '50', call: '40' },
    })
  })

  it('refuses a flag without a value rather than reading the next flag as one', () => {
    expect(() => parseArgs(['XLM', 'open', '--max-usd'])).toThrow('--max-usd needs a value')
    expect(() => parseArgs(['--max-usd', '--call', '1'])).toThrow('--max-usd needs a value')
  })
})

describe('numberFlag', () => {
  it('is undefined when absent and refuses anything but a positive number', () => {
    expect(numberFlag({}, 'max-usd')).toBeUndefined()
    expect(numberFlag({ 'max-usd': '12.5' }, 'max-usd')).toBe(12.5)
    for (const bad of ['0', '-1', 'ten', 'Infinity', '']) {
      expect(() => numberFlag({ 'max-usd': bad }, 'max-usd')).toThrow('positive number')
    }
  })
})

describe('runCostUsd', () => {
  it('values underlying at spot and cash at par, and leaves premiums out', () => {
    const writes = [
      { leg: 'call', amount: 100 },
      { leg: 'put', amount: 20 },
      { leg: 'underlying', amount: 10 },
      { leg: 'cash', amount: 5 },
    ] as const
    expect(runCostUsd([...writes], 0.25)).toBeCloseTo(25 + 20 + 2.5 + 5)
  })

  it('refuses to value underlying without a price, and needs none for cash', () => {
    expect(() => runCostUsd([{ leg: 'call', amount: 1 }], null)).toThrow('no oracle price')
    expect(() => runCostUsd([{ leg: 'underlying', amount: 1 }], 0)).toThrow('no oracle price')
    expect(runCostUsd([{ leg: 'put', amount: 7 }], null)).toBe(7)
  })
})

describe('ceilingError', () => {
  it('requires a ceiling on the public network and not on testnet', () => {
    expect(ceilingError({ network: 'public', maxUsd: undefined, costUsd: 1 })).toMatch(/needs --max-usd/)
    expect(ceilingError({ network: 'testnet', maxUsd: undefined, costUsd: 1e9 })).toBeNull()
  })

  it('refuses a run over the ceiling on either network and allows one at it', () => {
    expect(ceilingError({ network: 'public', maxUsd: 50, costUsd: 50.01 })).toMatch(/more than --max-usd 50/)
    expect(ceilingError({ network: 'testnet', maxUsd: 50, costUsd: 51 })).toMatch(/more than/)
    expect(ceilingError({ network: 'public', maxUsd: 50, costUsd: 50 })).toBeNull()
  })
})

describe('confirmRun', () => {
  const base = { lines: ['plan'], print: () => {} }

  it('does not ask on testnet', async () => {
    const ask = vi.fn()
    await expect(confirmRun({ ...base, network: 'testnet', isTTY: false, ask })).resolves.toBe(true)
    expect(ask).not.toHaveBeenCalled()
  })

  it('refuses a public run without a terminal, without asking', async () => {
    const ask = vi.fn()
    await expect(confirmRun({ ...base, network: 'public', isTTY: false, ask })).resolves.toBe(false)
    expect(ask).not.toHaveBeenCalled()
  })

  it('goes ahead only when the network is typed back', async () => {
    const run = (answer: string) =>
      confirmRun({ ...base, network: 'public', isTTY: true, ask: async () => answer })
    await expect(run('public')).resolves.toBe(true)
    await expect(run(' public \n')).resolves.toBe(true)
    for (const answer of ['y', 'yes', 'Public', 'testnet', '']) {
      await expect(run(answer)).resolves.toBe(false)
    }
  })

  it('shows the plan before asking', async () => {
    const printed: string[] = []
    await confirmRun({
      network: 'public',
      lines: ['open 2 calls', 'commits $40.00'],
      isTTY: true,
      ask: async () => {
        expect(printed).toEqual(['open 2 calls', 'commits $40.00'])
        return 'public'
      },
      print: (l: string) => printed.push(l),
    })
  })
})
