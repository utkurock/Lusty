import { Keypair } from '@stellar/stellar-sdk'
import { describe, expect, it } from 'vitest'
import { feeAccounts, feeBalanceAlert, spendableXlm, unnamedRunners, type FeeBalance } from '../monitor/fee-accounts'

const RUNNER = Keypair.random()
const BACKUP = Keypair.random().publicKey()
const floors = { warnXlm: 50, criticalXlm: 10 }
const bal = (spendableXlm: number | null, label = 'settlement runner'): FeeBalance => ({
  label,
  address: RUNNER.publicKey(),
  spendableXlm,
})

describe('feeAccounts', () => {
  it('names the runner by its secret and the backup by its public key', () => {
    expect(feeAccounts({ SETTLE_RUNNER_SECRET: RUNNER.secret(), BACKUP_SETTLE_ACCOUNT: ` ${BACKUP} ` })).toEqual([
      { label: 'settlement runner', address: RUNNER.publicKey() },
      { label: 'backup settlement runner', address: BACKUP },
    ])
    expect(feeAccounts({})).toEqual([])
  })

  it('refuses a key it cannot read rather than watching nothing', () => {
    expect(() => feeAccounts({ SETTLE_RUNNER_SECRET: 'SNOTAKEY' })).toThrow('SETTLE_RUNNER_SECRET')
    expect(() => feeAccounts({ BACKUP_SETTLE_ACCOUNT: RUNNER.secret() })).toThrow('BACKUP_SETTLE_ACCOUNT')
  })
})

describe('spendableXlm', () => {
  it('takes off the reserve its entries lock and what its offers committed', () => {
    const a = {
      balances: [
        { asset_type: 'credit_alphanum4', balance: '1000' },
        { asset_type: 'native', balance: '100', selling_liabilities: '10' },
      ],
      subentry_count: 3,
      num_sponsoring: 1,
      num_sponsored: 2,
    }
    // (2 + 3 + 1 − 2) × 0.5 = 2 locked; 10 committed.
    expect(spendableXlm(a)).toBeCloseTo(88)
    expect(spendableXlm({ balances: [], subentry_count: 0 })).toBe(0)
  })
})

describe('feeBalanceAlert', () => {
  it('is quiet above the warning floor', () => {
    expect(feeBalanceAlert([bal(50), bal(500, 'backup settlement runner')], floors)).toBeNull()
  })

  it('warns below it and names only the low account', () => {
    const a = feeBalanceAlert([bal(49.5), bal(500, 'backup settlement runner')], floors)
    expect(a?.severity).toBe('warning')
    expect(a?.fields).toEqual([{ label: 'settlement runner', value: '49.50 XLM' }])
  })

  it('pages below the critical floor, or when the account does not exist', () => {
    expect(feeBalanceAlert([bal(9.99)], floors)?.severity).toBe('critical')
    const missing = feeBalanceAlert([bal(null, 'backup settlement runner')], floors)
    expect(missing?.severity).toBe('critical')
    expect(missing?.message).toContain('does not exist')
  })

  it('warns about a runner whose account is not named, alongside any low balance', () => {
    const unnamed = unnamedRunners({ SETTLE_RUNNER_SECRET: RUNNER.secret(), BACKUP_SETTLE_ACCOUNT: '  ' })
    expect(unnamed).toEqual([{ label: 'backup settlement runner', key: 'BACKUP_SETTLE_ACCOUNT' }])

    const alone = feeBalanceAlert([bal(500)], floors, unnamed)
    expect(alone?.severity).toBe('warning')
    expect(alone?.title).toBe('Settlement fee account not watched')
    expect(alone?.message).toContain('BACKUP_SETTLE_ACCOUNT')

    const withLow = feeBalanceAlert([bal(5)], floors, unnamed)
    expect(withLow?.severity).toBe('critical')
    expect(withLow?.fields?.map((f) => f.value)).toEqual(['5.00 XLM', 'not named (BACKUP_SETTLE_ACCOUNT)'])
  })
})
