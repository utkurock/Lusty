// Measure how far back each Reflector feed still serves its period records.
//
//   node scripts/measure-oracle-history.mjs                  every book in release/<network>.json
//   node scripts/measure-oracle-history.mjs --oracle C… --feed XLM [--feed BTC]
//   node scripts/measure-oracle-history.mjs --max-hours 96   look further back (default 72)
//
// Reads only: free simulations, nothing signed, no account needed. Each book's
// reading is printed as an `oracleHistory` entry to record in the manifest
// beside the book (release/<network>.json); an asset's `oracleHistorySecs`
// (src/lib/assets/config.ts) is declared a little under it, so the monitor's
// probe at the far end of the window (monitor/oracle-health) has a margin.

import { readFileSync } from 'node:fs'
import { Account, BASE_FEE, Contract, StrKey, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk'
import { NETWORK, PASSPHRASE, RPC_URL } from './lib/network.mjs'
import { oldestServed } from './lib/oracle-history.mjs'

const args = process.argv.slice(2)
const values = (flag) => args.flatMap((a, i) => (a === flag && args[i + 1] ? [args[i + 1]] : []))
const maxHours = Number(values('--max-hours')[0] ?? 72)
if (!Number.isFinite(maxHours) || maxHours <= 0) {
  console.error(`--max-hours must be a positive number of hours`)
  process.exit(2)
}

let targets
if (values('--oracle').length > 0) {
  const oracle = values('--oracle')[0]
  const feeds = values('--feed')
  if (!StrKey.isValidContract(oracle) || feeds.length === 0) {
    console.error('--oracle takes a contract id and needs at least one --feed')
    process.exit(2)
  }
  targets = feeds.map((feed) => ({ oracle, feed }))
} else {
  const manifest = JSON.parse(readFileSync(`release/${NETWORK.name}.json`, 'utf8'))
  const seen = new Set()
  targets = Object.values(manifest.books)
    .map((b) => ({ oracle: b.config.oracle, feed: b.config.feed }))
    .filter((t) => !seen.has(`${t.oracle}/${t.feed}`) && seen.add(`${t.oracle}/${t.feed}`))
}

const server = new rpc.Server(RPC_URL, { allowHttp: RPC_URL.startsWith('http://') })
const PROBE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32))

async function call(oracle, method, ...callArgs) {
  const tx = new TransactionBuilder(new Account(PROBE, '0'), { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(oracle).call(method, ...callArgs))
    .setTimeout(30)
    .build()
  const sim = await server.simulateTransaction(tx)
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${method}: ${sim.error}`)
  return sim.result?.retval ? scValToNative(sim.result.retval) : undefined
}

const feedArg = (feed) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Other'), xdr.ScVal.scvSymbol(feed)])
const iso = (secs) => new Date(secs * 1000).toISOString()
let failed = false

console.log(`${NETWORK.name}, ${new Date().toISOString()}`)
for (const { oracle, feed } of targets) {
  const label = `${oracle.slice(0, 6)}…${oracle.slice(-4)} ${feed}`
  try {
    const resolution = Number(await call(oracle, 'resolution'))
    const last = Number(await call(oracle, 'last_timestamp'))
    if (!(resolution > 0) || !(last > 0)) throw new Error(`resolution ${resolution}, last_timestamp ${last}`)
    // The contract counts in seconds; an oracle counting in milliseconds would
    // be read a thousand times off, so it is refused rather than reported.
    if (last > 1e12) throw new Error(`last_timestamp ${last} looks like milliseconds; this script reads seconds`)
    const maxPeriods = Math.floor((maxHours * 3600) / resolution)
    const result = await oldestServed({
      maxPeriods,
      served: async (k) =>
        (await call(oracle, 'price', feedArg(feed), nativeToScVal(last - k * resolution, { type: 'u64' }))) != null,
    })
    if (result.periodsBack === null) throw new Error(`no record at the latest period ${iso(last)}`)
    const oldest = last - result.periodsBack * resolution
    const nowSecs = Math.floor(Date.now() / 1000)
    const hours = ((nowSecs - oldest) / 3600).toFixed(2)
    const gone = ((nowSecs - oldest + resolution) / 3600).toFixed(2)
    console.log(
      `${label}: resolution ${resolution}s, latest ${iso(last)}, oldest served ${iso(oldest)} ` +
        (result.capped
          ? `— at least ${hours}h, the whole --max-hours range (${result.probes} reads)`
          : `— served ${hours}h back, gone at ${gone}h (${result.probes} reads)`),
    )
    if (!result.capped) {
      const entry = { servedSecs: nowSecs - oldest, resolutionSecs: resolution, measuredAt: iso(nowSecs) }
      console.log(`  manifest: "oracleHistory": ${JSON.stringify(entry)}`)
    }
  } catch (e) {
    failed = true
    console.error(`${label}: FAILED ${e?.message ?? e}`)
  }
}
process.exit(failed ? 1 : 0)
