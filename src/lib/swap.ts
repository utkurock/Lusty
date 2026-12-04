import {
  Asset,
  Operation,
  TransactionBuilder,
  BASE_FEE,
  Horizon,
} from '@stellar/stellar-sdk'
import { HORIZON_URL, NETWORK_PASSPHRASE } from './stellar'

// Classic Stellar DEX swap via path payments.
//
// Uses Horizon's path-finding endpoints to get a live quote between two
// classic assets, then builds a pathPaymentStrictSend operation that the
// user signs with the Stellar Wallets Kit.

const horizon = new Horizon.Server(HORIZON_URL)

// LUSD asset identity — single source of truth shared with every server route
// (see lib/lusd.ts). Imported for local use and re-exported so existing
// imports of these from './swap' keep working.
import { LUSD_CODE, LUSD_ISSUER, LUSD_DISTRIBUTOR } from './lusd'
export { LUSD_CODE, LUSD_ISSUER, LUSD_DISTRIBUTOR }
import type { StellarAsset, UnderlyingAsset } from './assets'

/** LUSD as the registry spells an issued asset, so one shape covers both legs. */
const LUSD_TRUSTLINE: StellarAsset = {
  kind: 'issued',
  code: LUSD_CODE,
  issuer: LUSD_ISSUER,
}

/**
 * Every classic asset a position on this underlying can deliver to the writer.
 *
 * A trustline is permission to be paid, and both legs pay in two directions:
 * the premium always arrives in cash, and the underlying arrives when a call
 * expires out of the money and its escrow comes back, or when a put is
 * assigned and the vault buys. Miss one and the failure lands at settlement —
 * the contract call that pays the writer fails, and the position that could not
 * be paid is the one already holding their collateral.
 *
 * Native XLM is nobody's trustline, so an XLM book asks for nothing extra: this
 * is the whole reason it never came up before BTC.
 */
export function trustlinesRequired(asset: UnderlyingAsset): StellarAsset[] {
  const needed: StellarAsset[] = [
    { kind: 'issued', code: asset.cash.code, issuer: asset.cash.issuer },
  ]
  // Only what can actually be trusted. A half-configured entry — issued, no
  // issuer — is gated by the registry long before this, and returning it here
  // would hand the wallet a changeTrust to nothing.
  if (classicAsset(asset.stellarAsset)) needed.push(asset.stellarAsset)
  return needed
}

/** The classic asset a registry entry names, or null when it is native XLM. */
export function classicAsset(a: StellarAsset): Asset | null {
  if (a.kind === 'native') return null
  if (!a.issuer) return null
  return new Asset(a.code, a.issuer)
}

export type AssetCode = 'XLM' | 'LUSD'

/**
 * Build a changeTrust tx so the user can hold an asset. Must be signed and
 * submitted by the user's own wallet. Defaults to LUSD, which is what every
 * caller wanted while cash was the only issued asset in the protocol.
 */
export async function buildTrustlineTx(
  userAddress: string,
  asset: StellarAsset = LUSD_TRUSTLINE,
): Promise<string> {
  const classic = classicAsset(asset)
  if (!classic) throw new Error('this asset cannot be trusted: it is native, or has no issuer')
  const account = await horizon.loadAccount(userAddress)
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(Operation.changeTrust({ asset: classic }))
    .setTimeout(60)
    .build()
  return tx.toXDR()
}

/** Check whether `userAddress` can hold `asset`. Native is always holdable. */
/**
 * Horizon could not say whether the account holds a trustline. Not the same
 * answer as "it does not": during an outage that answer told writers to open a
 * trustline they already had.
 */
export class TrustlineCheckUnavailable extends Error {
  constructor() {
    super('Could not check your trustline — Horizon is unreachable. Please retry.')
    this.name = 'TrustlineCheckUnavailable'
  }
}

/**
 * Whether `userAddress` can hold `asset`. False when Horizon has never seen
 * the account, since an account that does not exist holds nothing. Throws
 * TrustlineCheckUnavailable when Horizon cannot be read at all.
 */
export async function hasTrustline(
  userAddress: string,
  asset: StellarAsset,
): Promise<boolean> {
  const classic = classicAsset(asset)
  if (!classic) return true
  let acc: Awaited<ReturnType<typeof horizon.loadAccount>>
  try {
    acc = await horizon.loadAccount(userAddress)
  } catch (e: any) {
    if (e?.response?.status === 404) return false
    throw new TrustlineCheckUnavailable()
  }
  return acc.balances.some(
    (b: any) =>
      b.asset_code === classic.getCode() && b.asset_issuer === classic.getIssuer()
  )
}

/**
 * How much of `asset` the account holds, 0 when it holds none or does not
 * exist. Throws TrustlineCheckUnavailable when Horizon cannot be read, so an
 * outage is never read as "holds nothing" or as "holds enough".
 */
export async function assetBalance(userAddress: string, asset: StellarAsset): Promise<number> {
  let acc: Awaited<ReturnType<typeof horizon.loadAccount>>
  try {
    acc = await horizon.loadAccount(userAddress)
  } catch (e: any) {
    if (e?.response?.status === 404) return 0
    throw new TrustlineCheckUnavailable()
  }
  const classic = classicAsset(asset)
  const line = acc.balances.find((b: any) =>
    classic
      ? b.asset_code === classic.getCode() && b.asset_issuer === classic.getIssuer()
      : b.asset_type === 'native',
  )
  const n = Number(line?.balance ?? 0)
  return isFinite(n) ? n : 0
}

/** Check whether `userAddress` already has a LUSD trustline. */
export async function hasLusdTrustline(userAddress: string): Promise<boolean> {
  return hasTrustline(userAddress, LUSD_TRUSTLINE)
}

export interface SwapQuote {
  source: AssetCode
  destination: AssetCode
  sourceAmount: string
  destAmount: string
  minDestAmount: string
  path: Asset[]
  priceImpactPct: number
}

