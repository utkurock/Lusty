/**
 * Server start-up hook. Next.js calls `register` once per server process,
 * before the first request is handled.
 *
 * The settlement sweep starts here rather than from a route, because a route
 * only runs when someone visits and settlement cannot wait for traffic.
 */
export async function register() {
  // Next also compiles this file for the edge runtime, where there is no
  // signing and no timer worth keeping alive. The work has to sit inside this
  // condition rather than after an early return: the bundler replaces
  // NEXT_RUNTIME with a constant and drops a dead branch's imports, but it
  // follows the imports after a return, and the edge build then tries to
  // bundle pg (through the sweep's run log) and fails on `fs`, which in
  // development turns every page into a 500.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // Before anything signs: a deployment holding an issuer or deploy key, or a
    // secret behind NEXT_PUBLIC_, does not start on the public network.
    const { assertEnvExposure } = await import('@/lib/env-guard')
    const { NETWORK } = await import('@/lib/stellar')
    assertEnvExposure(process.env, NETWORK.name === 'public')

    const { startSettlementScheduler } = await import('@/lib/settlement-scheduler')
    startSettlementScheduler()
  }
}
