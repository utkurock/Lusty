// The declared underlyings.
// =========================
// Data, not code. Every asset the vault lists is written here in the shape
// schema.ts defines, and listing another one means adding an entry — no type
// to widen, no branch to extend, no env key read from somewhere else.
//
// Order is the order surfaces list them in.

import { LUSD_CODE, LUSD_ISSUER } from '../lusd'
import { CIRCLE_USDC, IS_TESTNET } from '../stellar'
import type {
  AssetDeclaration,
  CashAsset,
  ExpiryParams,
  InlinedEnv,
  StrikeParams,
} from './schema'

/**
 * Every `NEXT_PUBLIC_*` key the declarations below name, written out literally
 * so the bundler can substitute it into the browser build.
 *
 * It has to be spelled out here. The bundler rewrites the public keys it can
 * see in the source, and a declaration names its keys as data, which it cannot
 * see. Leave one out and that asset works on the server and is gated in the
 * browser — the page renders and then disagrees with itself on hydration.
 *
 * So: **an asset declared with a new `NEXT_PUBLIC_` key adds it here too.**
 * `asset-browser-env.test.ts` fails if one is missing, because nothing else
 * can catch it: the test runner and `next build` both have a real
 * `process.env`, and only the browser does not.
 *
 * Server-only keys stay out of this. They have never reached the browser, and
 * a cap that is not public falls back to its default there as it always has.
 */
export const BROWSER_ENV: InlinedEnv = {
  NEXT_PUBLIC_VAULT_CONTRACT: process.env.NEXT_PUBLIC_VAULT_CONTRACT,
  NEXT_PUBLIC_XLM_CONTRACT: process.env.NEXT_PUBLIC_XLM_CONTRACT,
  NEXT_PUBLIC_VAULT_CONTRACT_BTC: process.env.NEXT_PUBLIC_VAULT_CONTRACT_BTC,
  NEXT_PUBLIC_BTC_CONTRACT: process.env.NEXT_PUBLIC_BTC_CONTRACT,
  NEXT_PUBLIC_BTC_ANCHOR_CODE: process.env.NEXT_PUBLIC_BTC_ANCHOR_CODE,
  NEXT_PUBLIC_BTC_ANCHOR_ISSUER: process.env.NEXT_PUBLIC_BTC_ANCHOR_ISSUER,
  NEXT_PUBLIC_VAULT_CONTRACT_ETH: process.env.NEXT_PUBLIC_VAULT_CONTRACT_ETH,
  NEXT_PUBLIC_ETH_CONTRACT: process.env.NEXT_PUBLIC_ETH_CONTRACT,
  NEXT_PUBLIC_ETH_ANCHOR_CODE: process.env.NEXT_PUBLIC_ETH_ANCHOR_CODE,
  NEXT_PUBLIC_ETH_ANCHOR_ISSUER: process.env.NEXT_PUBLIC_ETH_ANCHOR_ISSUER,
}

/**
 * The cash every book pays premiums in and escrows puts in. Named once so the
 * declarations cannot drift apart, and still declared per asset so an asset
 * settling in something else stays a config change.
 *
 * On the public network it is Circle's USDC. Testnet has no Circle liquidity
 * worth settling against, so there it is LUSD, which this repository issues
 * (lib/lusd) and the faucet hands out.
 */
export const CASH: CashAsset = IS_TESTNET
  ? { code: LUSD_CODE, issuer: LUSD_ISSUER, logo: '/lusd.png' }
  : { ...CIRCLE_USDC, logo: '/usdc.png' }

// The ladder lib/pricing has always used, written down as a parameter instead
// of a module constant. Both assets declare the same rungs because that is
// what is in force today, not because a ladder has to be shared — M2-03 is
// where the ladder is derived from these and the two can diverge.
const DEFAULT_STRIKES: StrikeParams = {
  callOtm: [1.02, 1.06, 1.12, 1.2],
  putOtm: [0.98, 0.94, 0.88, 0.8],
  tickFraction: 0.01,
}

// Likewise the Friday ladder in lib/expiries: three rolling expiries a week
// apart, nothing written inside two days of settlement. `openExpiries` is the
// divisor that turns a monthly capacity into the per-expiry bucket reconciled
// against the contract, so it is per asset from here on.
const DEFAULT_EXPIRIES: ExpiryParams = {
  openExpiries: 3,
  minDaysToExpiry: 2,
  tenorDays: 7,
}

/**
 * How long the Reflector feeds keep a period record on this network.
 *
 * Reflector keeps a ring buffer, not a history: past this, `price(asset, t)`
 * for an expiry returns nothing and a position settles only at a price written
 * on chain while the feed still had it (lib/oracle-window). Every judgement of
 * whether an expired position is still settleable at its price, and every
 * alert threshold built on that, reads this number, so it is measured on
 * chain and written down with the measurement — and the monitor reads the
 * record at its far end on every run (oracle-health) in case the feed changes.
 *
 * Measured with scripts/measure-oracle-history.mjs and recorded beside each
 * book in release/<network>.json (`oracleHistory`), which the declaration may
 * not exceed (oracle-history-declared.test.ts). Testnet, oracle
 * CCYOZJCO…RN63, XLM and BTC feeds at a 300s resolution: on 2026-12-06 both
 * served 21.30h back and were gone at 21.39h — 256 periods. On 2026-12-03 a
 * single-record probe found the record 12h back missing, which a skipped
 * period would also explain; until a reading that short is ruled out, the
 * window is declared at 11h, under the shortest one ever seen. Declaring it
 * shorter than the feed only pages early; declaring it longer would call
 * positions settleable after their price is gone.
 *
 * The public network's feed has not been measured (decision D3 picks it), so
 * there it is null and the books stay gated until it is.
 */
const REFLECTOR_HISTORY_SECS: number | null = IS_TESTNET ? 11 * 60 * 60 : null

export const DECLARATIONS: AssetDeclaration[] = [
  {
    symbol: 'XLM',
    name: 'Stellar Lumens',
    slug: 'xlm',
    icon: '✦',
    logo: '/xlm.png',
    contracts: {
      // Keeps its Tranche 1 spelling: it named the only instance there was.
      vault: { env: ['NEXT_PUBLIC_VAULT_CONTRACT', 'VAULT_CONTRACT'], fallback: '' },
      token: {
        env: 'NEXT_PUBLIC_XLM_CONTRACT',
        fallback: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
      },
    },
    cash: CASH,
    feedSymbol: { env: 'REFLECTOR_FEED_SYMBOL', fallback: 'XLM' },
    oracleHistorySecs: REFLECTOR_HISTORY_SECS,
    binanceSymbol: 'XLMUSDT',
    coingeckoId: 'stellar',
    bitstampPair: 'xlmusd',
    collateral: { kind: 'native' },
    unitDecimals: 7,
    displayDecimals: 2,
    strike: DEFAULT_STRIKES,
    expiry: DEFAULT_EXPIRIES,
    envelope: {
      minSize: { env: 'VAULT_MIN_SIZE_XLM', fallback: 100 },
      maxSize: { env: 'VAULT_MAX_SIZE_XLM', fallback: 10_000 },
      userEpochCall: { env: 'MAX_USER_EPOCH_CALL_XLM', fallback: 10_000 },
      maxSizeCash: { env: 'VAULT_MAX_SIZE_CASH_XLM', fallback: 10_000 },
      userEpochPutUsd: { env: 'MAX_USER_EPOCH_PUT_USD', fallback: 10_000 },
      callMonthlyCap: { env: 'VAULT_CALL_MONTHLY_CAP_XLM', fallback: 1_500_000 },
      putMonthlyCapUsd: { env: 'VAULT_PUT_MONTHLY_CAP_USD', fallback: 150_000 },
      routedCapUsd: { env: 'ROUTING_CAP_USD_XLM', fallback: 50_000 },
    },
    // Read off CBJZGTCF…UCJZ on 2026-09-15. The expiry caps are ten times the
    // envelope's own per-expiry put bucket, which is deliberate: the contract
    // is the outer bound, the desk quotes inside it.
    onchainLimits: {
      maxPositionCall: 10_000,
      maxPositionPut: 10_000,
      maxExpiryCall: 500_000,
      maxExpiryPut: 500_000,
      maxPremiumBps: 2_000,
    },
  },
  {
    symbol: 'BTC',
    name: 'Bitcoin',
    slug: 'btc',
    icon: '₿',
    logo: '/btc.png',
    // No fallback on the vault: falling back to XLM's would put BTC's money in
    // XLM's contract.
    contracts: {
      vault: { env: 'NEXT_PUBLIC_VAULT_CONTRACT_BTC', fallback: '' },
      token: { env: 'NEXT_PUBLIC_BTC_CONTRACT', fallback: '' },
    },
    cash: CASH,
    feedSymbol: { env: 'REFLECTOR_FEED_SYMBOL_BTC', fallback: 'BTC' },
    oracleHistorySecs: REFLECTOR_HISTORY_SECS,
    binanceSymbol: 'BTCUSDT',
    coingeckoId: 'bitcoin',
    bitstampPair: 'btcusd',
    // The anchor that issues the wrapped BTC the vault accepts as collateral.
    // On testnet that is LBTC, issued by this repo (scripts/mint-lbtc.mjs) for
    // the same reason LUSD is: nobody anchors wrapped BTC to a network whose
    // BTC has no reserve behind it. Settlement is unaffected — the price comes
    // from the Reflector BTC/USD feed, never from the issuer. Mainnet replaces
    // this key with a real anchor's, and nothing else changes.
    collateral: {
      kind: 'issued',
      code: { env: 'NEXT_PUBLIC_BTC_ANCHOR_CODE', fallback: 'BTC' },
      issuer: { env: 'NEXT_PUBLIC_BTC_ANCHOR_ISSUER', fallback: null },
    },
    unitDecimals: 7,
    displayDecimals: 6,
    strike: DEFAULT_STRIKES,
    expiry: DEFAULT_EXPIRIES,
    envelope: {
      minSize: { env: 'VAULT_MIN_SIZE_BTC', fallback: 0.001 },
      // The deployed instance's own limits: 0.05 BTC a call position, 1,500
      // cash a put position. XLM's 10,000 would read as 10,000 BTC.
      maxSize: { env: 'VAULT_MAX_SIZE_BTC', fallback: 0.05 },
      userEpochCall: { env: 'MAX_USER_EPOCH_CALL_BTC', fallback: 0.05 },
      maxSizeCash: { env: 'VAULT_MAX_SIZE_CASH_BTC', fallback: 1_500 },
      userEpochPutUsd: { env: 'MAX_USER_EPOCH_PUT_USD_BTC', fallback: 1_500 },
      // BTC keeps its own books: its capacity is not a share of XLM's, and
      // filling one leaves the other untouched.
      callMonthlyCap: { env: 'VAULT_CALL_MONTHLY_CAP_BTC', fallback: 5 },
      putMonthlyCapUsd: { env: 'VAULT_PUT_MONTHLY_CAP_USD_BTC', fallback: 150_000 },
      routedCapUsd: { env: 'ROUTING_CAP_USD_BTC', fallback: 15_000 },
    },
    // Read off CBQEACXA…MVEU on 2026-09-15, the values scripts/deploy-vault.mjs
    // constructed it with.
    onchainLimits: {
      maxPositionCall: 0.05,
      maxPositionPut: 1_500,
      maxExpiryCall: 5,
      maxExpiryPut: 150_000,
      maxPremiumBps: 2_000,
    },
  },
  // The third book, and the only one added the way the framework is supposed
  // to take one: this entry is the whole change. No type was widened, no branch
  // extended, no rail taught a new symbol — M2-01 opened `UnderlyingSymbol`, and
  // this is what that bought.
  //
  // It ships gated on purpose. The Reflector ETH/USD feed is live on testnet at
  // the same scale and cadence as the other two, so the price half needs
  // nothing; what is missing is an instance to settle in and an anchor to
  // escrow. Both are env keys, and M2-02 reports exactly those two as the
  // reasons — which is the proof worth having. Listing ETH is a deploy and two
  // values, not a commit.
  {
    symbol: 'ETH',
    name: 'Ethereum',
    slug: 'eth',
    icon: 'Ξ',
    logo: '/eth.svg',
    contracts: {
      vault: { env: 'NEXT_PUBLIC_VAULT_CONTRACT_ETH', fallback: '' },
      token: { env: 'NEXT_PUBLIC_ETH_CONTRACT', fallback: '' },
    },
    cash: CASH,
    feedSymbol: { env: 'REFLECTOR_FEED_SYMBOL_ETH', fallback: 'ETH' },
    oracleHistorySecs: REFLECTOR_HISTORY_SECS,
    binanceSymbol: 'ETHUSDT',
    coingeckoId: 'ethereum',
    bitstampPair: 'ethusd',
    collateral: {
      kind: 'issued',
      code: { env: 'NEXT_PUBLIC_ETH_ANCHOR_CODE', fallback: 'ETH' },
      issuer: { env: 'NEXT_PUBLIC_ETH_ANCHOR_ISSUER', fallback: null },
    },
    unitDecimals: 7,
    // Five places is about three cents at four thousand dollars — the same
    // resolution BTC's six buys at seventy-seven thousand.
    displayDecimals: 5,
    strike: DEFAULT_STRIKES,
    expiry: DEFAULT_EXPIRIES,
    // Sized in ETH, at roughly the dollar scale BTC's book carries. Nothing is
    // deployed against these yet, so they are the numbers an instance would be
    // constructed with rather than a record of one that was.
    envelope: {
      minSize: { env: 'VAULT_MIN_SIZE_ETH', fallback: 0.01 },
      maxSize: { env: 'VAULT_MAX_SIZE_ETH', fallback: 1 },
      userEpochCall: { env: 'MAX_USER_EPOCH_CALL_ETH', fallback: 1 },
      maxSizeCash: { env: 'VAULT_MAX_SIZE_CASH_ETH', fallback: 1_500 },
      userEpochPutUsd: { env: 'MAX_USER_EPOCH_PUT_USD_ETH', fallback: 1_500 },
      callMonthlyCap: { env: 'VAULT_CALL_MONTHLY_CAP_ETH', fallback: 100 },
      putMonthlyCapUsd: { env: 'VAULT_PUT_MONTHLY_CAP_USD_ETH', fallback: 150_000 },
      routedCapUsd: { env: 'ROUTING_CAP_USD_ETH', fallback: 15_000 },
    },
    // What an instance would be deployed with, not what one was read back as —
    // there is no ETH instance. M2-05 reconciles this against the contract
    // before the book is quoted, and a gated book is never quoted, so nothing
    // reads these until the deploy makes them true.
    onchainLimits: {
      maxPositionCall: 1,
      maxPositionPut: 1_500,
      maxExpiryCall: 34,
      maxExpiryPut: 150_000,
      maxPremiumBps: 2_000,
    },
  },
]
