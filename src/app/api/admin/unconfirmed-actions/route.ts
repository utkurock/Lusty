import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin-auth'
import { listUnconfirmed, resolveUnconfirmed, type ActionType } from '@/lib/idempotency'
import { payoutOutcome } from '@/lib/payout-submit'
import { HORIZON_URL } from '@/lib/stellar'

export const dynamic = 'force-dynamic'

/**
 * Idempotency rows reserved and never confirmed (M3-16's alert), and the one
 * way to resolve them without editing the database.
 * GET  → every such row, oldest first, with whether it is old enough to resolve.
 * POST → { actionType, sourceHash, decision?: 'paid' | 'not_paid' }. A payout
 *        with its hash is decided by the ledger; the decision is needed only
 *        where nothing can be looked up. See lib/idempotency.
 * Both admin-gated (x-admin-token).
 */
export async function GET(req: Request) {
  const auth = await requireAdmin(req)
  if (auth instanceof NextResponse) return auth
  try {
    return NextResponse.json({ ok: true, rows: await listUnconfirmed() })
  } catch (e: any) {
    return NextResponse.json(
      { error: 'failed to read unconfirmed actions', detail: e?.message ?? 'unknown' },
      { status: 500 }
    )
  }
}

const ACTION_TYPES: ActionType[] = ['deposit', 'claim', 'swap']

const REFUSAL: Record<string, { status: number; error: string }> = {
  not_found: { status: 404, error: 'no unconfirmed row for that action' },
  too_recent: { status: 409, error: 'the payout may still land; try again in a few minutes' },
  decision_required: {
    status: 409,
    error: 'no payout hash to look up: check the distributor\'s payments and pass decision',
  },
  decision_conflicts: { status: 409, error: 'the ledger disagrees with the decision' },
  changed: { status: 409, error: 'the row changed while it was being resolved; reload' },
}

export async function POST(req: Request) {
  const auth = await requireAdmin(req)
  if (auth instanceof NextResponse) return auth

  let body: { actionType?: unknown; sourceHash?: unknown; decision?: unknown }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
  }
  const actionType = body.actionType as ActionType
  if (!ACTION_TYPES.includes(actionType)) {
    return NextResponse.json({ error: `actionType must be one of ${ACTION_TYPES.join(', ')}` }, { status: 400 })
  }
  if (typeof body.sourceHash !== 'string' || !body.sourceHash || body.sourceHash.length > 128) {
    return NextResponse.json({ error: 'sourceHash required' }, { status: 400 })
  }
  if (body.decision !== undefined && body.decision !== 'paid' && body.decision !== 'not_paid') {
    return NextResponse.json({ error: "decision must be 'paid' or 'not_paid'" }, { status: 400 })
  }

  try {
    const result = await resolveUnconfirmed({
      actionType,
      sourceHash: body.sourceHash,
      decidedBy: auth,
      decision: body.decision as 'paid' | 'not_paid' | undefined,
      lookup: (hash) => payoutOutcome(hash, HORIZON_URL),
    })
    if (result.ok) return NextResponse.json(result)
    const refusal = REFUSAL[result.code]
    return NextResponse.json(
      { ...refusal, code: result.code, ...('ledger' in result ? { ledger: result.ledger } : {}) },
      { status: refusal.status }
    )
  } catch (e: any) {
    // Horizon could not say whether the payout landed: nothing was changed.
    return NextResponse.json(
      { error: 'could not resolve; nothing was changed', detail: e?.message ?? 'unknown' },
      { status: 503 }
    )
  }
}
