import { beforeEach, describe, expect, it, vi } from 'vitest'

// Resolving a row nobody confirmed.
// =================================
// The monitor pages about an idempotency row reserved and never confirmed; this
// is what an admin does about it instead of editing the database. A payout
// with its hash is decided by the ledger, never by the admin's word; a released
// row gives its swap flow back; every resolution leaves an audit row.

type Action = { payout_hash: string | null; confirmed: boolean; old: boolean }
const actions = new Map<string, Action>()
const flows = new Map<string, 'pending' | 'settled'>()
const audit: any[][] = []
let beforeLock: (() => void) | null = null

const key = (type: string, hash: string) => `${type}|${hash}`

async function query(sql: string, params: any[] = []) {
  const s = sql.replace(/\s+/g, ' ').trim()
  if (s.includes('admin_users where address')) return { rows: [{ '?column?': 1 }] }
  if (s === 'begin' || s === 'commit' || s === 'rollback') return { rows: [] }
  if (s.includes('from processed_actions') && s.includes('for update')) {
    beforeLock?.()
    const a = actions.get(key(params[0], params[1]))
    return { rows: a && !a.confirmed ? [{ payout_hash: a.payout_hash, reserved_at: '2026-12-04T10:00:00Z' }] : [] }
  }
  if (s.startsWith('select payout_hash, reserved_at < now()')) {
    const a = actions.get(key(params[0], params[1]))
    return { rows: a && !a.confirmed ? [{ payout_hash: a.payout_hash, resolvable: a.old }] : [] }
  }
  if (s.startsWith('update processed_actions set confirmed_at')) {
    actions.get(key(params[0], params[1]))!.confirmed = true
    return { rows: [] }
  }
  if (s.startsWith('delete from processed_actions')) {
    actions.delete(key(params[0], params[1]))
    return { rows: [] }
  }
  if (s.startsWith("update swap_flows set status = 'settled'")) {
    if (flows.get(params[0]) === 'pending') flows.set(params[0], 'settled')
    return { rows: [] }
  }
  if (s.startsWith('delete from swap_flows')) {
    if (flows.get(params[0]) === 'pending') flows.delete(params[0])
    return { rows: [] }
  }
  if (s.startsWith('insert into action_resolutions')) {
    audit.push(params)
    return { rows: [] }
  }
  throw new Error(`unexpected query: ${s}`)
}

vi.mock('@/lib/db', () => ({
  ensureSchema: async () => {},
  getPool: () => ({ query, connect: async () => ({ query, release: () => {} }) }),
}))

const validate = vi.hoisted(() => vi.fn<(token: string) => string | null>())
vi.mock('@/lib/admin-sessions', () => ({ validateSession: validate, revokeSession: () => {} }))

const { resolveUnconfirmed } = await import('../idempotency')
const { payoutOutcome } = await import('../payout-submit')

const FUNDING = 'a'.repeat(64)
const PAYOUT = 'b'.repeat(64)
const ADMIN = 'GADMIN'

function swapRow(payout: string | null = PAYOUT, old = true) {
  actions.set(key('swap', FUNDING), { payout_hash: payout, confirmed: false, old })
  flows.set(FUNDING, 'pending')
}

beforeEach(() => {
  actions.clear()
  flows.clear()
  audit.length = 0
  beforeLock = null
})

describe('resolveUnconfirmed', () => {
  it('confirms a payout the ledger has, and settles its flow', async () => {
    swapRow()
    const lookup = vi.fn(async () => 'paid' as const)
    const res = await resolveUnconfirmed({ actionType: 'swap', sourceHash: FUNDING, decidedBy: ADMIN, lookup })
    expect(res).toEqual({ ok: true, resolution: 'confirmed', basis: 'ledger' })
    expect(lookup).toHaveBeenCalledWith(PAYOUT)
    expect(actions.get(key('swap', FUNDING))?.confirmed).toBe(true)
    expect(flows.get(FUNDING)).toBe('settled')
    expect(audit[0]).toEqual(['swap', FUNDING, PAYOUT, '2026-12-04T10:00:00Z', 'confirmed', 'ledger', ADMIN])
  })

  it('releases a payout the ledger does not have, so the user can retry, and gives the flow back', async () => {
    swapRow()
    const res = await resolveUnconfirmed({
      actionType: 'swap',
      sourceHash: FUNDING,
      decidedBy: ADMIN,
      lookup: async () => 'not_paid',
    })
    expect(res).toEqual({ ok: true, resolution: 'released', basis: 'ledger' })
    expect(actions.has(key('swap', FUNDING))).toBe(false)
    expect(flows.has(FUNDING)).toBe(false)
    expect(audit[0][4]).toBe('released')
  })

  it('changes nothing when the ledger cannot answer', async () => {
    swapRow()
    await expect(
      resolveUnconfirmed({
        actionType: 'swap',
        sourceHash: FUNDING,
        decidedBy: ADMIN,
        lookup: async () => {
          throw new Error('horizon: 503')
        },
      }),
    ).rejects.toThrow('horizon: 503')
    expect(actions.get(key('swap', FUNDING))?.confirmed).toBe(false)
    expect(flows.get(FUNDING)).toBe('pending')
    expect(audit).toEqual([])
  })

  it("refuses an admin's decision the ledger contradicts", async () => {
    swapRow()
    const res = await resolveUnconfirmed({
      actionType: 'swap',
      sourceHash: FUNDING,
      decidedBy: ADMIN,
      decision: 'not_paid',
      lookup: async () => 'paid',
    })
    expect(res).toEqual({ ok: false, code: 'decision_conflicts', ledger: 'paid' })
    expect(actions.has(key('swap', FUNDING))).toBe(true)
    expect(audit).toEqual([])
  })

  it('needs the admin to decide a swap with no payout hash, and records that it was theirs', async () => {
    swapRow(null)
    const lookup = vi.fn()
    expect(
      await resolveUnconfirmed({ actionType: 'swap', sourceHash: FUNDING, decidedBy: ADMIN, lookup }),
    ).toEqual({ ok: false, code: 'decision_required' })

    const res = await resolveUnconfirmed({
      actionType: 'swap',
      sourceHash: FUNDING,
      decidedBy: ADMIN,
      decision: 'not_paid',
      lookup,
    })
    expect(res).toEqual({ ok: true, resolution: 'released', basis: 'admin' })
    expect(lookup).not.toHaveBeenCalled()
    expect(audit[0][5]).toBe('admin')
  })

  it('releases a deposit so the owner can index it again, whatever is passed', async () => {
    actions.set(key('deposit', 'XLM:42'), { payout_hash: null, confirmed: false, old: true })
    const res = await resolveUnconfirmed({
      actionType: 'deposit',
      sourceHash: 'XLM:42',
      decidedBy: ADMIN,
      decision: 'paid',
      lookup: vi.fn(),
    })
    expect(res).toEqual({ ok: true, resolution: 'released', basis: 'reindex' })
    expect(actions.has(key('deposit', 'XLM:42'))).toBe(false)
  })

  it('waits out the payout time bound before deciding anything', async () => {
    swapRow(PAYOUT, false)
    const lookup = vi.fn()
    expect(
      await resolveUnconfirmed({ actionType: 'swap', sourceHash: FUNDING, decidedBy: ADMIN, lookup }),
    ).toEqual({ ok: false, code: 'too_recent' })
    expect(lookup).not.toHaveBeenCalled()
  })

  it('says so when there is no such unconfirmed row', async () => {
    expect(
      await resolveUnconfirmed({ actionType: 'swap', sourceHash: FUNDING, decidedBy: ADMIN, lookup: vi.fn() }),
    ).toEqual({ ok: false, code: 'not_found' })
  })

  it('leaves a row the payout route confirmed while the ledger was being read', async () => {
    swapRow()
    beforeLock = () => {
      actions.get(key('swap', FUNDING))!.confirmed = true
    }
    const res = await resolveUnconfirmed({
      actionType: 'swap',
      sourceHash: FUNDING,
      decidedBy: ADMIN,
      lookup: async () => 'not_paid',
    })
    expect(res).toEqual({ ok: false, code: 'changed' })
    expect(actions.has(key('swap', FUNDING))).toBe(true)
    expect(audit).toEqual([])
  })
})

describe('payoutOutcome', () => {
  const answer = (status: number, body?: unknown) =>
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(body === undefined ? null : JSON.stringify(body), { status }),
    )

  it('reads a successful transaction as paid', async () => {
    answer(200, { hash: PAYOUT, successful: true })
    expect(await payoutOutcome(PAYOUT, 'https://horizon')).toBe('paid')
  })

  it('reads a missing or failed transaction as not paid', async () => {
    answer(404)
    expect(await payoutOutcome(PAYOUT, 'https://horizon')).toBe('not_paid')
    answer(200, { hash: PAYOUT, successful: false })
    expect(await payoutOutcome(PAYOUT, 'https://horizon')).toBe('not_paid')
  })

  it('throws rather than read an outage as not paid', async () => {
    answer(503)
    await expect(payoutOutcome(PAYOUT, 'https://horizon')).rejects.toThrow('horizon: 503')
  })

  it('refuses anything but a canonical hash', async () => {
    await expect(payoutOutcome(PAYOUT.toUpperCase(), 'https://horizon')).rejects.toThrow()
  })
})

describe('POST /api/admin/unconfirmed-actions', () => {
  const post = async (body: unknown, token?: string) => {
    const { POST } = await import('@/app/api/admin/unconfirmed-actions/route')
    return POST(
      new Request('http://localhost/api/admin/unconfirmed-actions', {
        method: 'POST',
        headers: token ? { 'x-admin-token': token } : {},
        body: JSON.stringify(body),
      }),
    )
  }

  it('refuses anyone without an admin session, before touching a row', async () => {
    swapRow()
    const res = await post({ actionType: 'swap', sourceHash: FUNDING, decision: 'not_paid' })
    expect(res.status).toBe(403)
    expect(actions.has(key('swap', FUNDING))).toBe(true)
  })

  it('answers 503 and changes nothing when Horizon is down', async () => {
    validate.mockReturnValue(ADMIN)
    swapRow()
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 504 }))
    const res = await post({ actionType: 'swap', sourceHash: FUNDING }, 'tok')
    expect(res.status).toBe(503)
    expect(actions.get(key('swap', FUNDING))?.confirmed).toBe(false)
    expect(flows.get(FUNDING)).toBe('pending')
  })

  it('says what the admin has to do for a swap with no payout hash', async () => {
    validate.mockReturnValue(ADMIN)
    swapRow(null)
    const res = await post({ actionType: 'swap', sourceHash: FUNDING }, 'tok')
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('decision_required')
  })
})
