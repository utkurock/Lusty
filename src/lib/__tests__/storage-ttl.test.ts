import { Address, StrKey, xdr } from '@stellar/stellar-sdk'
import { describe, expect, it } from 'vitest'
import { XLM } from '../assets'
import { readTtl, ttlAlert } from '../monitor/storage-ttl'

const VAULT = StrKey.encodeContract(Buffer.alloc(32, 0x21))
const book = { ...XLM, contracts: { ...XLM.contracts, vault: VAULT } }
const DAY = 86_400 / 5 // ledgers in a day at five seconds each
const limits = { warnDays: 30, criticalDays: 7 }

describe('ttlAlert', () => {
  it('is quiet while both the instance and its code have a month', () => {
    expect(ttlAlert(book, { instanceLedgers: 90 * DAY, codeLedgers: 30 * DAY }, limits)).toBeNull()
  })

  it('warns inside the month and pages inside the week, on whichever entry is nearer', () => {
    const warn = ttlAlert(book, { instanceLedgers: 29 * DAY, codeLedgers: 90 * DAY }, limits)
    expect(warn?.severity).toBe('warning')
    expect(warn?.message).toContain('storage')

    const page = ttlAlert(book, { instanceLedgers: 90 * DAY, codeLedgers: 6 * DAY }, limits)
    expect(page?.severity).toBe('critical')
    expect(page?.message).toContain('code')
    expect(page?.title).toMatch(/^XLM:/)
  })

  it('treats an entry already past its TTL as the most urgent case', () => {
    expect(ttlAlert(book, { instanceLedgers: -10, codeLedgers: 90 * DAY }, limits)?.severity).toBe('critical')
  })
})

describe('readTtl', () => {
  const wasm = Buffer.alloc(32, 0x07)
  const instance = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: new xdr.ExtensionPoint(0),
      contract: Address.fromString(VAULT).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(wasm), storage: null }),
      ),
    }),
  )

  it("reads the instance's TTL and that of the code it runs, from the latest ledger", async () => {
    const asked: Buffer[] = []
    const server = {
      getLatestLedger: async () => ({ sequence: 1_000 }),
      getContractData: async (id: string) => {
        expect(id).toBe(VAULT)
        return { val: instance, liveUntilLedgerSeq: 1_500 }
      },
      getLedgerEntries: async (key: xdr.LedgerKey) => {
        asked.push(key.contractCode().hash())
        return { entries: [{ liveUntilLedgerSeq: 1_200 }] }
      },
    }
    await expect(readTtl(server as any, VAULT)).resolves.toEqual({ instanceLedgers: 500, codeLedgers: 200 })
    expect(asked).toEqual([wasm])
  })

  it('refuses a reading with no TTL rather than reporting the instance healthy', async () => {
    const server = {
      getLatestLedger: async () => ({ sequence: 1_000 }),
      getContractData: async () => ({ val: instance, liveUntilLedgerSeq: 1_500 }),
      getLedgerEntries: async () => ({ entries: [] }),
    }
    await expect(readTtl(server as any, VAULT)).rejects.toThrow('no live code entry')
  })
})
