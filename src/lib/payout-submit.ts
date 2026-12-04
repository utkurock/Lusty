// Submitting a distributor payout, and knowing what a failure means.
// =================================================================
// The swap and the bridge both pay out against a payment the caller already
// made, behind a replay guard keyed on that payment's hash. Both used to
// release the guard on ANY submit error, so the caller could retry.
//
// That is right only when the network has said no. Horizon answers a
// submission it could not confirm in time with a 504, and a connection that
// drops mid-request answers with nothing at all; in both cases the signed
// payout may already be in a ledger, or may still land before its time bound.
// Releasing the guard then lets the same funding hash be paid a second time,
// out of the same float, by a retry that sees nothing wrong.
//
// So a failure is split in two. A 400 carrying result codes is the network's
// final word: the transaction was refused or failed, nothing moved, and the
// guard can go. Anything else is unknown, and the guard stays where it is with
// the payout's hash written beside it, so the one transaction that may have
// paid can be looked up rather than paid again.

import { AccountRequiresMemoError } from '@stellar/stellar-sdk'

export type PayoutSubmission =
  | { kind: 'landed'; hash: string }
  | { kind: 'rejected'; error: unknown }
  | { kind: 'unknown'; hash: string; error: unknown }

/**
 * True only when Horizon reported a final result for the transaction and that
 * result was not success. Every other failure, including a timeout, a 5xx and
 * no response at all, leaves the outcome open.
 */
export function rejectedByNetwork(err: any): boolean {
  const res = err?.response
  return res?.status === 400 && !!res?.data?.extras?.result_codes?.transaction
}

export async function submitPayout(
  submit: () => Promise<{ hash: string }>,
  payoutHash: string,
): Promise<PayoutSubmission> {
  try {
    const res = await submit()
    return { kind: 'landed', hash: res.hash }
  } catch (error) {
    if (rejectedByNetwork(error)) return { kind: 'rejected', error }
    // Refused by the SDK before anything was sent: SEP-29's memo check runs
    // ahead of the POST. Nothing can land, so the guard can go.
    if (error instanceof AccountRequiresMemoError) return { kind: 'rejected', error }
    return { kind: 'unknown', hash: payoutHash, error }
  }
}

/**
 * What the ledger says, after the fact, about a payout whose submission was
 * never confirmed: 'paid' when it is in a ledger and succeeded, 'not_paid' when
 * Horizon has no such transaction or holds it as failed (a failed transaction
 * moves nothing but its fee). Throws when Horizon cannot answer, so an outage
 * is never read as "not paid" and released into a second payout.
 *
 * Only final once the payout's time bound has passed: before that, a missing
 * transaction may still land. Callers wait that out first.
 */
export async function payoutOutcome(
  payoutHash: string,
  horizonUrl: string,
): Promise<'paid' | 'not_paid'> {
  if (!/^[0-9a-f]{64}$/.test(payoutHash)) throw new Error('payout hash must be 64 lowercase hex characters')
  const res = await fetch(`${horizonUrl}/transactions/${payoutHash}`, {
    signal: AbortSignal.timeout(10_000),
  })
  if (res.status === 404) return 'not_paid'
  if (!res.ok) throw new Error(`horizon: ${res.status}`)
  const tx = await res.json()
  if (tx?.hash !== payoutHash) throw new Error('horizon answered for a different transaction')
  return tx.successful === true ? 'paid' : 'not_paid'
}
