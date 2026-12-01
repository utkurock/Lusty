import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  TransactionBuilder,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk'
import type { UnderlyingAsset } from '@/lib/assets'
import { NETWORK_PASSPHRASE, explorerContractUrl } from '@/lib/stellar'
import { getVaultConfig, vaultServer } from '@/lib/vault-contract'
import type { Alert } from './notify'

/**
 * Whether the issuers still let the vault and the treasury hold what they hold.
 *
 * The settlement assets are issued by someone else — USDC by Circle, the
 * bitcoin by its anchor — and an issuer whose asset is `auth_revocable` can
 * deauthorize any holder's balance. A deauthorized balance cannot be sent or
 * received. If it is the vault's, nothing escrowed in that token can be paid
 * out and every position settling on that leg fails; if it is the treasury's,
 * every assignment that pays it fails the same way. This is an accepted risk
 * (SECURITY-REVIEW.md §6) — the protocol has no defence but the choice of
 * asset — and the least it can do is not be the last to know.
 *
 * Asked of each token's own contract, `authorized(holder)`, for the vault and
 * the treasury the instance was constructed with. Native XLM has no issuer
 * and is skipped. A holder whose authorization cannot be read — a treasury
 * with no trustline is the usual cause — is reported too, since an assignment
 * paying it would fail for the same reason.
 */

const NULL_ACCOUNT = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'

export interface AuthReading {
  holder: 'vault' | 'treasury'
  address: string
  /** The token's code, for the message. */
  code: string
  sac: string
  /** Null when it could not be read; then `error` says why. */
  authorized: boolean | null
  error?: string
}

/** The alert for one book's readings, or null when every balance is authorized. Pure. */
export function issuerAuthAlert(book: UnderlyingAsset, readings: AuthReading[]): Alert | null {
  const revoked = readings.filter((r) => r.authorized === false)
  const unknown = readings.filter((r) => r.authorized === null)
  if (revoked.length === 0 && unknown.length === 0) return null
  const name = (r: AuthReading) => `the ${r.holder}'s ${r.code}`
  const fields = [
    { label: 'underlying', value: book.symbol },
    ...revoked.map((r) => ({ label: `${r.holder}_${r.code}`, value: 'deauthorized' })),
    ...unknown.map((r) => ({ label: `${r.holder}_${r.code}`, value: `unreadable: ${r.error ?? 'unknown'}` })),
  ]
  if (revoked.length > 0) {
    return {
      severity: 'critical',
      title: `${book.symbol}: issuer deauthorized a settlement balance`,
      message:
        `The issuer has deauthorized ${revoked.map(name).join(' and ')} on the ${book.symbol} book. ` +
        `That balance can neither pay nor be paid, so every position settling on that leg fails ` +
        `until it is authorized again. Pause new positions and contact the issuer. ` +
        revoked.map((r) => explorerContractUrl(r.sac)).join(' '),
      fields,
    }
  }
  return {
    severity: 'warning',
    title: `${book.symbol}: settlement balance authorization unknown`,
    message:
      `Could not read whether ${unknown.map(name).join(' and ')} on the ${book.symbol} book is authorized. ` +
      `A missing trustline fails an assignment the same way a deauthorized one does.`,
    fields,
  }
}

/** The token contract's own answer to `authorized(holder)`. */
export async function readAuthorized(server: rpc.Server, sac: string, holder: string): Promise<boolean> {
  const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, '0'), {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(new Contract(sac).call('authorized', Address.fromString(holder).toScVal()))
    .setTimeout(30)
    .build()
  const sim = await server.simulateTransaction(tx)
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error)
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result?.retval) throw new Error('no answer')
  return Boolean(scValToNative(sim.result.retval))
}

export async function checkIssuerAuth(book: UnderlyingAsset): Promise<Alert | null> {
  try {
    const server = vaultServer()
    const { treasury } = await getVaultConfig(book)
    const tokens = [
      { code: book.cash.code, sac: book.contracts.cash },
      ...(book.stellarAsset.kind === 'native' ? [] : [{ code: book.symbol, sac: book.contracts.token }]),
    ]
    const holders = [
      { holder: 'vault' as const, address: book.contracts.vault },
      { holder: 'treasury' as const, address: treasury },
    ]
    const readings = await Promise.all(
      tokens.flatMap((t) =>
        holders.map(async (h): Promise<AuthReading> => {
          try {
            return { ...h, ...t, authorized: await readAuthorized(server, t.sac, h.address) }
          } catch (e: any) {
            return { ...h, ...t, authorized: null, error: String(e?.message ?? e).slice(0, 200) }
          }
        }),
      ),
    )
    return issuerAuthAlert(book, readings)
  } catch (e: any) {
    return {
      severity: 'critical',
      title: `${book.symbol}: issuer authorization check blind`,
      message: `Could not read the ${book.symbol} instance's treasury: ${e?.message ?? 'unknown'}. Whether its settlement balances are authorized is unknown.`,
    }
  }
}
