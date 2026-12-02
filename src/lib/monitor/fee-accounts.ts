import { Horizon, Keypair, StrKey } from '@stellar/stellar-sdk'
import { HORIZON_URL, IS_TESTNET, explorerAccountUrl } from '@/lib/stellar'
import type { Alert } from './notify'

/**
 * Whether the accounts that pay settlement's fees can still pay them.
 *
 * `settle` and `record_price` take no authorization, but every one is a
 * transaction, and on the public network its fee and the rent on the entries
 * it touches are real XLM. A runner whose account cannot pay fails every
 * settle it attempts, and the runner watch sees runs that completed — with
 * failures it cannot tell apart from a contract refusing. By the time the
 * settlement backlog says so, positions are ageing out of the oracle's window.
 * So the balance is watched directly, against what a month of settling costs,
 * long before it reaches zero.
 *
 * The accounts are the primary runner (from `SETTLE_RUNNER_SECRET`) and the
 * backup runner (`BACKUP_SETTLE_ACCOUNT`, its public key: its secret lives on
 * the backup's own host and never in this application). What counts is what
 * the account can spend: its native balance less the base reserve its
 * entries lock and less what open offers have committed.
 *
 * On the public network both runners must be named. A runner left out of the
 * environment is not watched, and nothing else would say so: the backup's
 * account in particular lives on another host, and a deployment that forgot
 * it would report every balance it knows as healthy.
 */

const WARN_XLM = Number(process.env.MONITOR_FEE_WARN_XLM ?? 50)
const CRITICAL_XLM = Number(process.env.MONITOR_FEE_CRITICAL_XLM ?? 10)
const BASE_RESERVE_XLM = 0.5

export interface FeeAccount {
  label: string
  address: string
}

export interface FeeBalance extends FeeAccount {
  /** What the account can spend on fees, or null when it does not exist. */
  spendableXlm: number | null
}

/** The fee accounts this deployment names. Throws on one it cannot read. */
export function feeAccounts(env: Record<string, string | undefined>): FeeAccount[] {
  const out: FeeAccount[] = []
  const runner = env.SETTLE_RUNNER_SECRET?.trim()
  if (runner) {
    let address: string
    try {
      address = Keypair.fromSecret(runner).publicKey()
    } catch {
      throw new Error('SETTLE_RUNNER_SECRET is not a valid secret key')
    }
    out.push({ label: 'settlement runner', address })
  }
  const backup = env.BACKUP_SETTLE_ACCOUNT?.trim()
  if (backup) {
    if (!StrKey.isValidEd25519PublicKey(backup)) {
      throw new Error(`BACKUP_SETTLE_ACCOUNT is not a public key: "${backup}"`)
    }
    out.push({ label: 'backup settlement runner', address: backup })
  }
  return out
}

const RUNNERS = [
  { label: 'settlement runner', key: 'SETTLE_RUNNER_SECRET' },
  { label: 'backup settlement runner', key: 'BACKUP_SETTLE_ACCOUNT' },
] as const

/** The runners whose fee account this deployment does not name, with the key that would. */
export function unnamedRunners(env: Record<string, string | undefined>): { label: string; key: string }[] {
  return RUNNERS.filter((r) => !env[r.key]?.trim())
}

interface HorizonAccount {
  balances: { asset_type: string; balance: string; selling_liabilities?: string }[]
  subentry_count: number
  num_sponsoring?: number
  num_sponsored?: number
}

/** Native balance less the reserve its entries lock and what offers committed. */
export function spendableXlm(a: HorizonAccount): number {
  const native = a.balances.find((b) => b.asset_type === 'native')
  if (!native) return 0
  const entries = 2 + a.subentry_count + (a.num_sponsoring ?? 0) - (a.num_sponsored ?? 0)
  return Number(native.balance) - entries * BASE_RESERVE_XLM - Number(native.selling_liabilities ?? 0)
}

/**
 * One alert for every fee account below its floor and every runner whose
 * account is not named, or null. Pure.
 */
export function feeBalanceAlert(
  balances: FeeBalance[],
  floors: { warnXlm: number; criticalXlm: number } = { warnXlm: WARN_XLM, criticalXlm: CRITICAL_XLM },
  unnamed: { label: string; key: string }[] = [],
): Alert | null {
  const low = balances.filter((b) => b.spendableXlm === null || b.spendableXlm < floors.warnXlm)
  if (low.length === 0 && unnamed.length === 0) return null
  const critical = low.some((b) => b.spendableXlm === null || b.spendableXlm < floors.criticalXlm)
  const describe = (b: FeeBalance) =>
    b.spendableXlm === null
      ? `the ${b.label} account ${b.address} does not exist`
      : `the ${b.label} can spend ${b.spendableXlm.toFixed(2)} XLM`
  const parts: string[] = []
  if (low.length > 0) {
    parts.push(
      `${low.map(describe).join('; ')} (warn below ${floors.warnXlm}, critical below ${floors.criticalXlm}). ` +
        `A runner that cannot pay its fee fails every settle it tries. Top it up: ` +
        low.map((b) => explorerAccountUrl(b.address)).join(' '),
    )
  }
  if (unnamed.length > 0) {
    parts.push(
      `The fee account of the ${unnamed.map((u) => `${u.label} (${u.key})`).join(' and ')} is not named on this ` +
        `deployment, so its balance is not watched. Name it.`,
    )
  }
  return {
    severity: critical ? 'critical' : 'warning',
    title: critical
      ? 'Settlement fee account nearly empty'
      : low.length > 0
        ? 'Settlement fee account running low'
        : 'Settlement fee account not watched',
    message: parts.join(' '),
    fields: [
      ...low.map((b) => ({
        label: b.label,
        value: b.spendableXlm === null ? 'missing' : `${b.spendableXlm.toFixed(2)} XLM`,
      })),
      ...unnamed.map((u) => ({ label: u.label, value: `not named (${u.key})` })),
    ],
  }
}

export async function checkFeeAccounts(): Promise<Alert | null> {
  try {
    const accounts = feeAccounts(process.env)
    // Testnet runs with whichever runners an operator has set up; the public
    // network runs with both.
    const unnamed = IS_TESTNET ? [] : unnamedRunners(process.env)
    const server = new Horizon.Server(HORIZON_URL)
    const balances = await Promise.all(
      accounts.map(async (a): Promise<FeeBalance> => {
        try {
          return { ...a, spendableXlm: spendableXlm(await server.loadAccount(a.address)) }
        } catch (e: any) {
          if (e?.response?.status === 404 || e?.name === 'NotFoundError') return { ...a, spendableXlm: null }
          throw e
        }
      }),
    )
    return feeBalanceAlert(balances, undefined, unnamed)
  } catch (e: any) {
    return {
      severity: 'critical',
      title: 'Fee account check blind',
      message: `Could not read the settlement fee accounts: ${e?.message ?? 'unknown'}. Whether the runners can pay their fees is unknown.`,
    }
  }
}
