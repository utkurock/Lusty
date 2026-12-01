import { rpc, xdr } from '@stellar/stellar-sdk'
import type { UnderlyingAsset } from '@/lib/assets'
import { explorerContractUrl } from '@/lib/stellar'
import { vaultServer } from '@/lib/vault-contract'
import type { Alert } from './notify'

/**
 * How long each vault instance, and the code it runs, stays live.
 *
 * Contract storage on Stellar has a time to live. The vault tops its instance
 * up to the network's longest TTL whenever a call finds it below half of that
 * (`extend_instance`), and the code with it, so a book in use never comes
 * close. A book nobody calls does: a retired instance waiting out its last
 * positions, or a live one through a quiet stretch. When the TTL runs out the
 * entry is archived, and the instance — its config, limits, quoters and pool
 * totals — answers nothing until someone pays to restore it. Settlement
 * included.
 *
 * Extending is permissionless and costs only the fee (an ExtendFootprintTTL
 * operation, `stellar contract extend`), so the remedy is cheap and the only
 * thing needed is to know in time. Every instance the runner settles on is
 * read, retired ones included.
 */

// Ledgers are converted at five seconds each, shorter than the network's real
// close time, so the time left it reports errs short and the alert early.
const LEDGER_SECS = 5
const WARN_DAYS = Number(process.env.MONITOR_TTL_WARN_DAYS ?? 30)
const CRITICAL_DAYS = Number(process.env.MONITOR_TTL_CRITICAL_DAYS ?? 7)

export interface TtlReading {
  /** Ledgers until the instance entry is archived. */
  instanceLedgers: number
  /** Ledgers until its code is archived. */
  codeLedgers: number
}

const days = (ledgers: number) => (ledgers * LEDGER_SECS) / 86_400

/** The alert for one instance, or null when both entries have time. Pure. */
export function ttlAlert(
  book: UnderlyingAsset,
  r: TtlReading,
  limits: { warnDays: number; criticalDays: number } = { warnDays: WARN_DAYS, criticalDays: CRITICAL_DAYS },
): Alert | null {
  const left = Math.min(days(r.instanceLedgers), days(r.codeLedgers))
  if (left >= limits.warnDays) return null
  const critical = left < limits.criticalDays
  const vault = book.contracts.vault
  return {
    severity: critical ? 'critical' : 'warning',
    title: `${book.symbol}: vault instance ${critical ? 'about to be archived' : 'nearing archival'}`,
    message:
      `The ${book.symbol} instance ${vault} has about ${left.toFixed(1)} days before its ` +
      `${days(r.codeLedgers) < days(r.instanceLedgers) ? 'code' : 'storage'} is archived, after which it answers ` +
      `nothing, settlement included, until it is restored. Anyone can extend it for the fee ` +
      `(stellar contract extend); any call that writes to it does so too. ${explorerContractUrl(vault)}`,
    fields: [
      { label: 'underlying', value: book.symbol },
      { label: 'vault', value: vault },
      { label: 'instance_days', value: days(r.instanceLedgers).toFixed(1) },
      { label: 'code_days', value: days(r.codeLedgers).toFixed(1) },
    ],
  }
}

/** Reads an instance's TTL and its code's, in ledgers from the latest one. */
export async function readTtl(server: rpc.Server, contractId: string): Promise<TtlReading> {
  const [latest, instance] = await Promise.all([
    server.getLatestLedger(),
    server.getContractData(contractId, xdr.ScVal.scvLedgerKeyContractInstance(), rpc.Durability.Persistent),
  ])
  if (instance.liveUntilLedgerSeq === undefined) throw new Error('the RPC reported no TTL for the instance')
  const wasmHash = instance.val.contractData().val().instance().executable().wasmHash()
  const code = await server.getLedgerEntries(
    xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: wasmHash })),
  )
  const codeUntil = code.entries[0]?.liveUntilLedgerSeq
  if (codeUntil === undefined) throw new Error('the RPC returned no live code entry')
  return {
    instanceLedgers: instance.liveUntilLedgerSeq - latest.sequence,
    codeLedgers: codeUntil - latest.sequence,
  }
}

export async function checkStorageTtl(book: UnderlyingAsset): Promise<Alert | null> {
  try {
    return ttlAlert(book, await readTtl(vaultServer(), book.contracts.vault))
  } catch (e: any) {
    return {
      severity: 'critical',
      title: `${book.symbol}: storage TTL check blind`,
      message: `Could not read the time to live of ${book.contracts.vault}: ${e?.message ?? 'unknown'}. Whether the instance is close to archival is unknown.`,
    }
  }
}
