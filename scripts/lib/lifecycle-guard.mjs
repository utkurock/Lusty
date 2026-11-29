// The guard verify-lifecycle runs behind on the public network (M2-07).
//
// On testnet the script writes positions with keys and money that are worth
// nothing. On the public network the same commands move real collateral from
// the team's accounts into an instance that can only pay it back through
// settlement, so a run there has to say up front how much it may commit and
// be confirmed by the person at the keyboard:
//
//   • `--max-usd <n>` is required. Every write is priced before anything is
//     signed — collateral at the oracle's spot, cash at par — and a run that
//     would commit more than the ceiling is refused whole, not cut short.
//   • The plan is printed and the operator types the network's name. With no
//     terminal there is no one to type it, so a public run cannot be scripted
//     or piped into.
//
// A premium is paid to the writer, not by it, so it is not counted. A ceiling
// on testnet is honoured when given and never required.

/** `--name value` flags out of an argument list, and the positional rest. */
export function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) {
      positional.push(a)
      continue
    }
    const name = a.slice(2)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`)
    flags[name] = value
    i++
  }
  return { positional, flags }
}

/** A positive number out of a flag, or undefined when the flag is absent. */
export function numberFlag(flags, name) {
  if (flags[name] === undefined) return undefined
  const n = Number(flags[name])
  if (!(Number.isFinite(n) && n > 0)) throw new Error(`--${name} must be a positive number, got "${flags[name]}"`)
  return n
}

/**
 * What a run's writes commit, in USD.
 *
 * @param {{ leg: 'call' | 'underlying' | 'put' | 'cash', amount: number }[]} writes
 *   amounts in token units: underlying for a call or an underlying top-up,
 *   cash for a put or a cash top-up.
 * @param {number | null} spot the underlying's USD price from the oracle
 */
export function runCostUsd(writes, spot) {
  let total = 0
  for (const w of writes) {
    if (w.leg === 'call' || w.leg === 'underlying') {
      if (!(spot > 0)) throw new Error('no oracle price: cannot value the underlying this run commits')
      total += w.amount * spot
    } else {
      total += w.amount
    }
  }
  return total
}

/** Null when the run may go ahead, or why it may not. */
export function ceilingError({ network, maxUsd, costUsd }) {
  if (maxUsd === undefined) {
    return network === 'testnet'
      ? null
      : `a ${network} run needs --max-usd <n>: the most it may commit, in USD`
  }
  if (costUsd > maxUsd) {
    return `this run commits $${costUsd.toFixed(2)}, more than --max-usd ${maxUsd}`
  }
  return null
}

/**
 * Asks the operator to confirm a public-network run by typing the network's
 * name. Always true on testnet; false without a terminal.
 */
export async function confirmRun({ network, lines, isTTY, ask, print = console.log }) {
  if (network === 'testnet') return true
  for (const l of lines) print(l)
  if (!isTTY) {
    print(`\nrefused: a ${network} run is confirmed at a terminal, and stdin is not one.`)
    return false
  }
  const answer = (await ask(`\ntype "${network}" to sign and submit: `)).trim()
  if (answer !== network) {
    print('not confirmed; nothing was submitted.')
    return false
  }
  return true
}
