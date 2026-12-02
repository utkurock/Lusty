// The pause drill, checked before anyone signs it.
//
//   node scripts/pause-drill.mjs              every book in the release manifest
//   node scripts/pause-drill.mjs --book XLM   one book
//
// For each instance this reads, from the chain, who the guardian and the admin
// are and whether new positions are paused now. It then simulates `pause` with
// the guardian as the transaction's source and `unpause` with the admin as
// its source, and checks that each simulation asks for that account's
// authorization and nobody else's. Last it prints the runbook's commands
// (docs/INCIDENT-RESPONSE.md §4.5) with the instance and the accounts filled
// in, so the drill, or a real pause, starts from addresses read off the chain
// instead of typed from memory.
//
// It signs nothing and changes nothing. Pausing an instance that is already
// paused, and unpausing one that is not, are both valid calls, so both are
// simulated whatever the current state.
//
// Exit 0 when every simulation passed, 1 when one failed, asked for the wrong
// account or found an instance that has no pause, 2 when it is not configured
// to run.

import { readFileSync } from 'node:fs'
import { Account, BASE_FEE, Contract, TransactionBuilder, rpc, scValToNative, xdr } from '@stellar/stellar-sdk'
import { NETWORK, PASSPHRASE, RPC_URL } from './lib/network.mjs'

const bookArg = process.argv.indexOf('--book')
const only = bookArg >= 0 ? process.argv[bookArg + 1]?.toUpperCase() : null

const manifestPath = `release/${NETWORK.name}.json`
let manifest
try {
  manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
} catch (e) {
  console.error(`Cannot read ${manifestPath}: ${e.message}`)
  process.exit(2)
}
const books = Object.entries(manifest.books).filter(([symbol]) => !only || symbol === only)
if (books.length === 0) {
  console.error(`${manifestPath} declares no book ${only}.`)
  process.exit(2)
}

const server = new rpc.Server(RPC_URL, { allowHttp: RPC_URL.startsWith('http://') })
// Reads need a well-formed source account, not a funded one.
const PROBE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'

function simulate(vault, source, method) {
  const tx = new TransactionBuilder(new Account(source, '0'), { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(vault).call(method))
    .setTimeout(30)
    .build()
  return server.simulateTransaction(tx)
}

async function read(vault, method) {
  const sim = await simulate(vault, PROBE, method)
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${method}: ${sim.error}`)
  return scValToNative(sim.result.retval)
}

/**
 * Who a simulated call asks to authorize it. The transaction's source signs
 * for itself, so an account that is also the source appears as `source`.
 */
function authorizers(sim, source) {
  return (sim.result?.auth ?? []).map((entry) => {
    const creds = entry.credentials()
    if (creds.switch() === xdr.SorobanCredentialsType.sorobanCredentialsSourceAccount()) return source
    return scValToNative(xdr.ScVal.scvAddress(creds.address().address()))
  })
}

/** Simulates `method` from `source` and checks that only `source` is asked. */
async function rehearse(vault, method, role, source) {
  const sim = await simulate(vault, source, method)
  if (rpc.Api.isSimulationError(sim)) return { ok: false, line: `${method} as the ${role}: ${sim.error}` }
  const asked = authorizers(sim, source)
  const ok = asked.length === 1 && asked[0] === source
  return {
    ok,
    line: ok
      ? `${method} as the ${role} ${source}: simulates, asks only the ${role}`
      : `${method} as the ${role} ${source}: asks ${asked.join(', ') || 'nobody'}, expected only the ${role}`,
  }
}

const net = NETWORK.name
let failed = false

for (const [symbol, book] of books) {
  console.log(`\n${symbol}  ${book.vault}  (${net})`)
  let config, paused
  try {
    ;[config, paused] = await Promise.all([read(book.vault, 'config'), read(book.vault, 'paused')])
  } catch (e) {
    // An instance built before v6 has neither `paused` nor a guardian, and
    // answers the read the way any missing function does.
    console.log(
      /MissingValue|non-?existent/i.test(e.message)
        ? '  FAIL  this instance runs a wasm without pause (built before v6): it cannot be paused'
        : `  FAIL  cannot read the instance: ${e.message}`,
    )
    failed = true
    continue
  }
  console.log(`  now   ${paused ? 'paused' : 'accepting new positions'}`)
  for (const step of [
    await rehearse(book.vault, 'pause', 'guardian', config.guardian),
    await rehearse(book.vault, 'unpause', 'admin', config.admin),
  ]) {
    console.log(`  ${step.ok ? 'ok  ' : 'FAIL'}  ${step.line}`)
    if (!step.ok) failed = true
  }

  console.log(`
  Pause, one guardian signer:
    stellar contract invoke --network ${net} --id ${book.vault} --source-account ${config.guardian} --build-only -- pause > pause.xdr
    stellar tx simulate --network ${net} < pause.xdr > pause.sim.xdr
    stellar tx sign --network ${net} --sign-with-key <guardian signer> < pause.sim.xdr > pause.signed.xdr
    stellar tx send --network ${net} < pause.signed.xdr

  Unpause, two admin signers in turn:
    stellar contract invoke --network ${net} --id ${book.vault} --source-account ${config.admin} --build-only -- unpause > unpause.xdr
    stellar tx simulate --network ${net} < unpause.xdr > unpause.sim.xdr
    stellar tx sign --network ${net} --sign-with-key <admin signer 1> < unpause.sim.xdr > unpause.1.xdr
    stellar tx sign --network ${net} --sign-with-key <admin signer 2> < unpause.1.xdr > unpause.signed.xdr
    stellar tx send --network ${net} < unpause.signed.xdr

  Confirm: stellar contract invoke --network ${net} --id ${book.vault} --source-account <any> -- paused`)
}

process.exit(failed ? 1 : 0)
