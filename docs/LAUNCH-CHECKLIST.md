# Production launch checklist

Everything that has to be true before the public network takes real positions, each item linked
to the evidence that it is. An item is ticked only when the evidence exists and can be read by
someone outside the team: a commit, a file, a transaction on chain, a test. An item whose
evidence is still to come names the document it will go into.

The order is the order they happen in: the review, the release, the deployment, the operations
around it, then the launch itself. Nothing in a later section is started on the public network
while an item above it is open, except where an item says otherwise.

`[x]` evidence exists · `[ ]` not yet

---

## 1. Security review

- [x] The review scope is published: the contract and the money path mapped to files and
  functions, the threat model, the severities, how to build and reproduce.
  [`SECURITY-REVIEW.md` §2–§5](./SECURITY-REVIEW.md)
- [ ] The release candidate is tagged (`rc1`) and its wasm built from the tag by
  [`release.yml`](../.github/workflows/release.yml), with a provenance attestation.
  Evidence: the GitHub release and `SECURITY-REVIEW.md` §1.
- [ ] Every finding is recorded with its severity, its fix commit, its regression test and the
  reviewer's retest. [`SECURITY-REVIEW.md` §7](./SECURITY-REVIEW.md#7-findings)
- [ ] No Critical or High finding is open. Every Medium is fixed or has a dated mitigation plan.
  [`SECURITY-REVIEW.md` §7](./SECURITY-REVIEW.md#7-findings)
- [ ] The security summary is published with the reviewer's report.
  [`SECURITY-REVIEW.md` §9](./SECURITY-REVIEW.md#9-summary)
- [x] A change to the contract or the money path after the reviewed tag fails CI unless it is in
  the review's change log. `review-diff` in [`ci.yml`](../.github/workflows/ci.yml),
  [`release/review-scope.json`](../release/review-scope.json),
  [`review-diff.test.ts`](../src/lib/__tests__/review-diff.test.ts)

## 2. Release and deployment

- [x] The network is one setting, and the app refuses a value it does not know.
  [`src/lib/network.mjs`](../src/lib/network.mjs), [`scripts/lib/network.mjs`](../scripts/lib/network.mjs)
- [x] The faucet, the test-token mints, the swap desk and the bridge answer 404 on the public
  network. [`testnet-only-surfaces.test.ts`](../src/lib/__tests__/testnet-only-surfaces.test.ts)
- [x] A public declaration whose cash is not Circle's USDC, or whose underlying this repository
  issues, is refused. [`src/lib/assets/validate.ts`](../src/lib/assets/validate.ts)
- [ ] The public books are declared: XLM and BTC on Circle's USDC, the BTC asset chosen with its
  issuer flags recorded, the Reflector feeds, and starting limits. Evidence: `release/public.json`
  and `src/lib/assets/config.ts` (M2-02).
- [ ] Each public feed's history window is measured with `scripts/measure-oracle-history.mjs`,
  recorded as its book's `oracleHistory` in `release/public.json`, and declared under it as
  `oracleHistorySecs`; until then the books stay gated and `deploy-vault` refuses them.
  [`oracle-history-declared.test.ts`](../src/lib/__tests__/oracle-history-declared.test.ts),
  [`deploy-guard.test.ts`](../src/lib/__tests__/deploy-guard.test.ts)
- [x] `deploy-vault` refuses the public network unless the wasm is the reviewed hash, the admin,
  guardian and treasury are multisig with the documented thresholds, and the oracle is the
  manifest's. [`scripts/lib/deploy-guard.mjs`](../scripts/lib/deploy-guard.mjs),
  [`deploy-guard.test.ts`](../src/lib/__tests__/deploy-guard.test.ts)
- [ ] Each instance was deployed from the released wasm, not a local build.
  [`SECURITY-REVIEW.md` §5](./SECURITY-REVIEW.md#5-building-and-reproducing-the-reviewed-artefact)
  explains the check. Evidence: `docs/DEPLOYMENTS-MAINNET.md` (M2-04).
- [ ] Every role account is a new public-network account, its signers held by different people on
  different devices, verified by a transaction refused with one signature and accepted with the
  threshold. Evidence: `SECURITY.md`, mainnet section (M2-03).
- [ ] No distributor or issuer role exists on the public network, and none is configured on an
  instance. Evidence: `SECURITY.md`, mainnet section (M2-03).
- [ ] The deployment manifest is published: both instances, the wasm hash, the oracle and feeds
  as read from the chain, the SACs, the role accounts, the limits as the instances enforce them.
  Evidence: `docs/DEPLOYMENTS-MAINNET.md` (M2-04).
- [ ] The drift check against the public manifest shows no difference.
  Evidence: `docs/DEPLOYMENTS-MAINNET.md` §Drift (M2-06).
- [x] `/api/health` reports the network, the deployed wasm hash and the drift check's result.
  [`src/app/api/health/route.ts`](../src/app/api/health/route.ts),
  [`health-release.test.ts`](../src/lib/__tests__/health-release.test.ts)
- [ ] `/api/health` on the production deployment is green with the public network and the
  manifest's hash. Evidence: `docs/DEPLOYMENTS-MAINNET.md` (M2-04).

## 3. Controlled cycles on the public network

- [x] `verify-lifecycle` runs on the public network only under a USD ceiling and a typed
  confirmation, with keys that are never the testnet ones.
  [`scripts/lib/lifecycle-guard.mjs`](../scripts/lib/lifecycle-guard.mjs),
  [`lifecycle-guard.test.ts`](../src/lib/__tests__/lifecycle-guard.test.ts)
- [ ] An XLM and a BTC covered call and an XLM and a BTC cash-secured put have each gone from
  deposit and premium through expiry, oracle settlement and distribution, and at least one was
  settled by an account outside the runner. Evidence: `docs/MAINNET-EVIDENCE.md` (M2-08).
- [ ] The guardian has paused each instance and the admin has unpaused it, with settlement
  working throughout. Evidence: `docs/MAINNET-EVIDENCE.md` §Pause drill (M2-09). Before it,
  [`scripts/pause-drill.mjs`](../scripts/pause-drill.mjs) passes against the public manifest.

## 4. Monitoring and operations

- [x] The monitor watches solvency, caps, volatility, routing, oracle health, the settlement
  backlog and failures, the runner, abnormal activity, limit and withdrawal requests, quoter and
  pause events, role-account signers, release drift, unconfirmed payouts and lapsed
  reservations. [`src/lib/monitor/checks.ts`](../src/lib/monitor/checks.ts) (`runMonitorChecks`)
- [x] What each dependency's outage stops and what keeps working is pinned by a test.
  [`FAILURE-MODES.md`](./FAILURE-MODES.md), [`failure-modes.test.ts`](../src/lib/__tests__/failure-modes.test.ts)
- [ ] On the production deployment, alerts reach Slack and email, and the monitor and settlement
  heartbeats are wired to the dead-man's switch. Evidence: a test alert
  (`/api/admin/test-alert`) and a missed-ping page, recorded in `docs/MAINNET-EVIDENCE.md`.
- [x] A backup settlement runner runs from another host on its own fee key.
  [`backup-settle.yml`](../.github/workflows/backup-settle.yml),
  [`backup-settle.test.ts`](../src/lib/__tests__/backup-settle.test.ts)
- [ ] The backup runner is configured for the public network (`BACKUP_SETTLE_SECRET`,
  `STELLAR_NETWORK`, `RPC_URL`) and its runs are green.
- [ ] The backup drill: the primary stopped, the backup settling a due position, and a manual
  CLI settle from a third account. Evidence: `docs/MAINNET-EVIDENCE.md` §Backup settlement (M3-10).
- [x] The incident runbook names the severities, who is reached and how, and the steps for each
  incident the protocol plans for. [`INCIDENT-RESPONSE.md`](./INCIDENT-RESPONSE.md)
- [ ] Every person named in the runbook's roles has read it, holds the key it says they hold, and
  is on the on-call list.
- [ ] The fee accounts (primary runner, backup runner) hold enough XLM for a month of settlement
  and storage-rent fees, and the monitor watches both
  ([`fee-accounts.ts`](../src/lib/monitor/fee-accounts.ts); `BACKUP_SETTLE_ACCOUNT` set).

## 5. Launch

- [x] Opening a position is gated per wallet until a book's first settlement cycles are clean.
  [`src/lib/launch-gate.ts`](../src/lib/launch-gate.ts),
  [`launch-gate.test.ts`](../src/lib/__tests__/launch-gate.test.ts)
- [ ] At launch, `LAUNCH_CLEARED_BOOKS` is empty and the instances' own limits are the
  conservative starting limits in the manifest. Read it from the deployment: `/api/health`
  lists every book under `components.launch` with `gated: true` and its wallet ceiling.
- [ ] User and acceptance testing is done: who tested, what was covered, what was found and how
  each finding was closed. Evidence: `docs/UAT.md` (M3-13).
- [ ] The pools are seeded and the amounts are in the manifest. Evidence:
  `docs/MAINNET-EVIDENCE.md` §First cycles (M3-14).
- [ ] Each book's first two expiries settled at their period records with nothing stranded.
  Only then is the book named in `LAUNCH_CLEARED_BOOKS`, and only then is any limit raised (on
  the contract's one-day delay). Evidence: `docs/MAINNET-EVIDENCE.md` §First cycles (M3-14).
- [ ] The adversarial testnet window is closed and reporting points at the public network, with
  no Critical or High finding open at launch. [`ADVERSARIAL.md`](./ADVERSARIAL.md),
  [`SECURITY.md`](./SECURITY.md#reporting-a-vulnerability) (M3-15)

## 6. Carried over from testnet

Not part of the review's scope, but open questions should not reach the public network unanswered.

- [ ] The retired XLM v4 instance's last open position (#29, expired 2026-11-13) is settled or
  released, and the decision on positions #8 to #18, stranded in Tranche 1, is recorded.
  [`DEPLOYMENTS.md` retired instances](./DEPLOYMENTS.md#retired-instances),
  [`ADVERSARIAL-REPORT.md`](./ADVERSARIAL-REPORT.md)
- [ ] The v5 instances deployed and replaced on 2026-11-08 that still hold pool funds have had
  what can be withdrawn sent back to the treasury.
