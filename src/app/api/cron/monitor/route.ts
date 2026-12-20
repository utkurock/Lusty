import { NextResponse } from 'next/server'
import { cronAuthorized } from '@/lib/cron-auth'
import { runMonitorChecks } from '@/lib/monitor/checks'
import { sendAlert } from '@/lib/monitor/notify'
import { pingHeartbeat } from '@/lib/monitor/heartbeat'
import { applyAutoBreaker } from '@/lib/monitor/triggers'
import { ALL_BOOKS } from '@/lib/circuit-breaker'
import { purgeOldIps } from '@/lib/db-queries'
import { purgeOldAnalyticsEvents, purgeOldSettlementRuns } from '@/lib/retention'
import { sweepLapsedReservations } from '@/lib/quote-policy'
import { getPositionsOf } from '@/lib/vault-contract'
import { settleableUnderlying } from '@/lib/assets'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const CRON_SECRET = process.env.CRON_SECRET ?? ''

/**
 * Scheduled risk-monitor sweep (P1-7). Driven by the deployment's own
 * scheduler, not by anything in this repository — the schedule is recorded in
 * the README. It used to name a `vercel.json` cron entry, which this deployment
 * never read; see /api/cron/settle for the longer version of that mistake.
 *
 * Auth: requires CRON_SECRET, supplied either as `Authorization: Bearer <s>`
 * (what most schedulers send) or, deprecated and logged, `?secret=<s>`. If CRON_SECRET is unset we fail
 * closed (403) rather than expose an unauthenticated endpoint that anyone
 * could spam to blast the alert channels.
 *
 * Only warning/critical alerts are delivered; info-level results are returned
 * in the response for debugging but not pushed, to keep the channels quiet.
 */
async function handle(req: Request) {
  if (!CRON_SECRET) {
    return NextResponse.json(
      { error: 'monitor disabled — CRON_SECRET not configured' },
      { status: 403 }
    )
  }
  if (!cronAuthorized(req, CRON_SECRET)) {
    return NextResponse.json({ error: 'not authorized' }, { status: 403 })
  }

  const alerts = await runMonitorChecks()
  const toDeliver = alerts.filter((a) => a.severity !== 'info')

  // Auto circuit breakers: trip/clear quoting per book based on the halt conditions
  // (vol spike, oracle stress). A state change is itself
  // a critical alert so operators see the kill-switch flip in real time.
  const breakers = await applyAutoBreaker()
  for (const { state, evaluation } of breakers) {
    const which = state.scope === ALL_BOOKS ? 'every book' : `the ${state.scope} book`
    toDeliver.push({
      severity: 'critical',
      title: state.tripped ? `Quoting auto-halted on ${which}` : `Quoting auto-resumed on ${which}`,
      message: state.tripped
        ? `Circuit breaker tripped automatically. ${state.reason ?? ''}`
        : 'Risk conditions normalized — quoting resumed automatically.',
      fields: evaluation.reasons.map((r, i) => ({
        label: `reason_${i + 1}`,
        value: r,
      })),
    })
  }

  // Housekeeping that rides on the same timer: client addresses on feedback and
  // security reports are kept for IP_RETENTION_DAYS and no longer. A failure
  // here is logged and never stops the risk sweep.
  const purged = await purgeOldIps().catch((e) => {
    console.error('monitor: ip retention purge failed', e)
    return null
  })
  // Anonymous analytics events are kept for ANALYTICS_RETENTION_DAYS, in
  // bounded batches, so the table cannot grow without limit in the database the
  // replay ledger and quote reservations share.
  const analyticsPurged = await purgeOldAnalyticsEvents().catch((e) => {
    console.error('monitor: analytics retention purge failed', e)
    return null
  })
  // Finished settlement runs are kept for SETTLEMENT_RUN_RETENTION_DAYS; the
  // open one and the latest finished one always stay for the runner watch.
  const runsPurged = await purgeOldSettlementRuns().catch((e) => {
    console.error('monitor: settlement run retention purge failed', e)
    return null
  })

  // Lapsed quote reservations, for every wallet rather than only the ones
  // that come back to authorize: until it is settled against the chain a
  // lapsed signature still holds shared strike inventory, so one made under an
  // address nobody names again would hold it for the whole 14-day window. The
  // same fail-closed rule as at authorize time — a wallet whose positions
  // cannot be read keeps its reservations counting — and, like the purge
  // above, never allowed to stop the risk sweep.
  const reservations = await sweepLapsedReservations(async (address, underlying) => {
    const asset = settleableUnderlying(underlying)
    if (!asset) throw new Error(`no vault to read ${underlying} positions from`)
    return getPositionsOf(address, 100, asset)
  }).catch((e) => {
    console.error('monitor: lapsed reservation sweep failed', e)
    return null
  })

  const deliveries = await Promise.all(toDeliver.map((a) => sendAlert(a)))
  const delivered = deliveries.filter((d) => d.delivered).length

  // The dead-man's switch: silence from here is an outage only a service
  // outside this deployment can see. An alert that reached no channel is a
  // monitor nobody hears, so that run does not ping either.
  const heartbeat =
    delivered === toDeliver.length
      ? await pingHeartbeat('monitor')
      : { status: 'skipped' as const, reason: `${toDeliver.length - delivered} alert(s) undelivered` }

  return NextResponse.json({
    ok: true,
    checkedAt: new Date().toISOString(),
    triggered: alerts.length,
    delivered,
    breakersChanged: breakers.map(({ state }) => ({
      scope: state.scope,
      tripped: state.tripped,
      source: state.source,
    })),
    alerts: alerts.map((a) => ({ severity: a.severity, title: a.title })),
    ...(purged ? { ipsPurged: purged } : {}),
    ...(analyticsPurged ? { analyticsPurged } : {}),
    ...(runsPurged ? { runsPurged } : {}),
    ...(reservations ? { reservationsSwept: reservations } : {}),
    heartbeat: heartbeat.status,
  })
}

// Vercel cron issues GET; allow POST too for manual curl.
export const GET = handle
export const POST = handle
