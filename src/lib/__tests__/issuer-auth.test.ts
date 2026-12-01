import { describe, expect, it, vi } from 'vitest'
import { StrKey, nativeToScVal } from '@stellar/stellar-sdk'
import { BTC, XLM } from '../assets'

const answers = new Map<string, boolean | Error>()
const TREASURY = 'GCXVANOIFHM7IAAZTDEEOYW7WUDO7ETVJYVEO74LA23JSXQJP4TAJVUX'
// BTC is declared without an instance here; give it one to be asked about.
const BTC_BOOK = {
  ...BTC,
  contracts: {
    ...BTC.contracts,
    vault: StrKey.encodeContract(Buffer.alloc(32, 0x31)),
    token: StrKey.encodeContract(Buffer.alloc(32, 0x32)),
  },
}

vi.mock('@/lib/vault-contract', () => ({
  getVaultConfig: async () => ({ treasury: TREASURY }),
  // Answers `authorized(holder)` per token contract and holder, from `answers`.
  vaultServer: () => ({
    simulateTransaction: async (tx: any) => {
      const call = tx.operations[0].func.invokeContract()
      const { Address } = await import('@stellar/stellar-sdk')
      const sac = Address.fromScAddress(call.contractAddress()).toString()
      const holder = Address.fromScVal(call.args()[0]).toString()
      const a = answers.get(`${sac}|${holder}`)
      if (a instanceof Error) return { error: a.message, events: [] }
      return { result: { retval: nativeToScVal(a ?? true) }, transactionData: {}, minResourceFee: '0', events: [] }
    },
  }),
}))

import { checkIssuerAuth, issuerAuthAlert, type AuthReading } from '../monitor/issuer-auth'

const reading = (over: Partial<AuthReading>): AuthReading => ({
  holder: 'vault',
  address: 'C…',
  code: 'USDC',
  sac: BTC.contracts.cash,
  authorized: true,
  ...over,
})

describe('issuerAuthAlert', () => {
  it('is quiet when every balance is authorized', () => {
    expect(issuerAuthAlert(BTC, [reading({}), reading({ holder: 'treasury' })])).toBeNull()
  })

  it('pages on a deauthorized balance, naming whose and which token', () => {
    const a = issuerAuthAlert(BTC, [reading({}), reading({ holder: 'treasury', code: 'BTC', authorized: false })])
    expect(a?.severity).toBe('critical')
    expect(a?.message).toContain("the treasury's BTC")
    expect(a?.fields).toContainEqual({ label: 'treasury_BTC', value: 'deauthorized' })
  })

  it('warns when a balance cannot be read, and a revocation outranks it', () => {
    const unknown = reading({ holder: 'treasury', authorized: null, error: 'trustline entry is missing' })
    expect(issuerAuthAlert(BTC, [unknown])?.severity).toBe('warning')
    expect(issuerAuthAlert(BTC, [unknown, reading({ authorized: false })])?.severity).toBe('critical')
  })
})

describe('checkIssuerAuth', () => {
  it("asks each issued token's contract about the vault and the treasury", async () => {
    answers.clear()
    answers.set(`${BTC_BOOK.contracts.token}|${TREASURY}`, false)
    const a = await checkIssuerAuth(BTC_BOOK)
    expect(a?.severity).toBe('critical')
    expect(a?.fields?.filter((f) => f.value === 'deauthorized')).toEqual([
      { label: 'treasury_BTC', value: 'deauthorized' },
    ])
  })

  it('skips native XLM, which has no issuer, and reports an unreadable holder', async () => {
    answers.clear()
    answers.set(`${XLM.contracts.token}|${TREASURY}`, false)
    answers.set(`${XLM.contracts.cash}|${TREASURY}`, new Error('trustline entry is missing'))
    const a = await checkIssuerAuth(XLM)
    expect(a?.severity).toBe('warning')
    expect(a?.fields?.map((f) => f.label)).toEqual(['underlying', `treasury_${XLM.cash.code}`])
  })
})
