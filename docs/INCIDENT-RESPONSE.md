# Incident response

What to do when something goes wrong with a live book: how bad it is, who is reached and how,
and the steps for each incident the protocol was built to survive. It is written for the
person holding the pager at 3 a.m., so every section says what to do first.

Two facts shape every step below.

- **The contract holds the money.** No server, key or front end can move escrowed collateral or
  a reserved payout. An incident is about stopping new positions and getting expired ones
  settled, not about rescuing funds from the application.
- **Settlement is never paused and needs no one's permission.** `settle`, `record_price` and the
  thirty-day release work through a pause, a stopped server and a revoked quoter. Any funded
  account can settle any position on the same terms. The clock that matters is the oracle's
  history window after expiry, which each book declares as `oracleHistorySecs`
  ([`config.ts`](../src/lib/assets/config.ts)) under the feed's measurement in the release
  manifest: 11 hours on testnet, where the feed served 21.3; on the public network it is set once
  the feed is measured, and the books stay gated until then. The runner alerts name it as
  `oracle_window_h` ([`FAILURE-MODES.md`](./FAILURE-MODES.md#settlement-runner)).

---

## 1. Severities

The monitor's alert severities are the incident severities. An alert's title names the book.

| Severity | Monitor | Means | Response |
| --- | --- | --- | --- |
| **S1** | `critical` | Settlement is failing or at risk, a pool cannot cover what it owes, a role account or quoter changed outside a release, the release drifted, or the monitor itself is blind | Acknowledged within 15 minutes, at any hour. Pause first if in doubt (§3) |
| **S2** | `warning` | Something degraded that is not yet losing anyone money: a slow dependency, a book filling up, a runner running late, abnormal activity | Looked at the same day |
| **S3** | `info` | Context: a skipped check, a flaky price source | Next working day |

A silence is an S1 too. Every monitor and settlement run pings an external dead-man's switch
(`MONITOR_HEARTBEAT_URL`, `SETTLE_HEARTBEAT_URL`, `BACKUP_SETTLE_HEARTBEAT_URL`), and the switch
pages when the pings stop, because a monitor that is down sends no alerts.

---

## 2. Who is reached, and how

| Role | Who | Does |
| --- | --- | --- |
| **On-call engineer** | CTO | First responder for every alert. Trips the circuit breaker, runs the backup settlement by hand, rotates server secrets, redeploys |
| **Incident lead** | CEO | Owns any decision with an effect outside the team: a pause that lasts beyond the hour, what users are told, compensation |
| **Communications** | CMO | Posts to the official channels (site banner, X, Discord) from text the incident lead has approved, and keeps posting until it is closed |
| **Guardian signers** | Three people, on three devices | Any one of them may pause a book, without asking anyone first |
| **Admin signers** | Three people, on three devices | Two of them together unpause, rotate a quoter, change limits |

Who holds which guardian and admin key, and on which device, is recorded with the public-network
role accounts in [`SECURITY.md`](./SECURITY.md). Phone numbers are kept in the team's private
on-call list, not in this repository.

How an alert reaches them:

1. The monitor posts to the team's Slack channel (`MONITOR_SLACK_WEBHOOK_URL`) and emails the
   on-call list (`MONITOR_ALERT_EMAIL_TO`). The dead-man's switch pages the same list.
2. An S1 with no acknowledgement in the channel within 15 minutes: the next person to see it
   phones the on-call engineer, then the incident lead.
3. Anyone who can reach a guardian key and believes positions are being opened against the
   protocol pauses first and explains afterwards (§4.5). A pause costs writers an hour; a
   pricing key in the wrong hands costs the pools.

---

## 3. First moves, whatever the incident

1. **Say so.** Open a thread in the alert channel: what fired, when, who is on it. Everything
   decided goes there with a timestamp; it becomes the record in §5.
2. **Decide whether new positions must stop.** Two switches, for different cases:

   | | Circuit breaker | Guardian pause |
   | --- | --- | --- |
   | Where | This server: `POST /api/admin/circuit-breaker` with `{ "tripped": true, "scope": "XLM" \| "BTC" \| "all", "reason": "…" }` | On chain, per instance: `pause()` |
   | Stops | This server co-signing quotes | `open` and `deposit` on that instance, from anyone, with any quoter key |
   | Keys | An admin wallet session (`ADMIN_WALLETS`) | One guardian signer |
   | Use when | The problem is in this server's pricing or data | A quoter key may be outside this server, the oracle is wrong, or the server itself cannot be trusted |

   Neither stops settlement, and neither reaches collateral.
3. **Check settlement is still running.** `node scripts/settle-due.mjs --dry-run` lists what is
   expired and unsettled on every book in the release manifest, from any machine, signing
   nothing.

---

## 4. Playbooks

### 4.1 Oracle outage

*Seen as:* the oracle-health alert (a feed's last period record older than two resolutions, a
period missing near an open expiry, or a price outside the exchange band), then settlement
failures reported as transient, then the settlement backlog.

1. Confirm it on Reflector itself, not only through our RPC: read the feed's `lastprice` and
   the period at the expiry with `stellar contract invoke` against the oracle in the release
   manifest. If our RPC is the problem, this is §4.3, not an oracle outage.
2. **Feed stale, no expiry near:** trip the breaker for the book, so nothing new is written
   against a feed that may not price its expiry. Quoting falls back to Binance spot, but a
   position is only as good as its settlement price.
3. **Feed far from the exchange price:** pause the book (§4.5). A wrong price at an expiry
   settles positions wrongly, and a pause is the only thing that stops new exposure to it.
4. **An expiry is inside the outage:** nothing to do on chain until the oracle publishes. The
   runner retries every run while the position is inside its window. As soon as the oracle has
   priced the expiry, have the price recorded on the instance (`record_price(expiry)`, which
   the sweep calls) so the positions no longer depend on the oracle's history.
5. **The oracle never priced the expiry:** the positions are released to their writers as kept,
   thirty days after expiry. Tell the affected writers, through the incident lead, what
   happened and when the release is due.
6. Unpause or reset the breaker once the feed has published two clean periods in a row.

### 4.2 Leaked quoter key

*Seen as:* a quoter key found outside the server, positions opened that this server never
signed (a quote reservation with no match, abnormal activity, premiums at the ceiling), or a
server compromise (§4.4).

The damage is bounded: a stolen quoter key prices positions inside `max_premium_bps`, and the
attacker must escrow the collateral for each one ([`SECURITY.md`](./SECURITY.md#if-a-key-is-lost)).
It is still the pools' money, so act at once.

1. **Pause every book the key is a quoter on** (§4.5). The breaker does not help: the attacker
   does not need this server.
2. Generate the replacement quoter key on the operator's machine. Two admin signers sign
   `add_quoter(new)` and then `remove_quoter(old)` on each instance. Add first: the contract
   refuses to leave the set empty (`LastQuoter`).
3. Put the new key in `VAULT_QUOTER_SECRET`, redeploy the application, and commit the new quoter
   to `release/<network>.json`. Until that commit lands, the drift check alerts on the
   difference, as it should.
4. List the positions opened while the key was out (each instance's `open` events since the
   earliest possible leak) and what premium each paid. They keep their premium and escrow and
   settle normally; settlement never consults a quoter.
5. Two admin signers unpause. The monitor alerts on the quoter and unpause events (M3-05);
   confirm they are the ones you made.

### 4.3 Stopped runner

*Seen as:* "Settlement runner is late", then "has stopped", the settle heartbeat going silent, or
the settlement backlog.

1. The backup runner ([`backup-settle.yml`](../.github/workflows/backup-settle.yml)) runs on
   GitHub's hosts twice an hour on its own fee key and settles anything expired for more than
   `BACKUP_SETTLE_GRACE_MINUTES` (default 60). Check its latest run is green.
2. If it is not, or a position is close to the end of its oracle window, settle by hand from any
   machine: `BACKUP_SETTLE_SECRET=<any funded key> node scripts/settle-due.mjs`. The key needs
   no standing with the contract; it pays only fees.
3. Then find out why the primary stopped: the application is down, the cron is not calling
   `/api/cron/settle`, `SETTLE_RUNNER_SECRET`'s account is out of XLM for fees, or the RPC is
   refusing it. The run log (`settlement_runs`) records the last outcome and its detail.
4. A position that failed as permanent (past its window, or refused by the contract) needs a
   person: read the contract error in the settle-failure alert before trying again.

### 4.4 Compromised front end

*Seen as:* a report of the site asking users to sign something unusual, or a change to the
deployment nobody made.

The front end cannot move escrow. What it can do is ask a user to sign a transaction that is not
what the page says it is, and the server behind it holds the quoter key, the runner key and
`CRON_SECRET`.

1. **Take the site offline** (stop the application in Coolify, or point the domain at a static
   maintenance page). A front end that may be lying to users must not stay up while it is
   investigated.
2. Treat the quoter key as leaked: §4.2, starting with the pause.
3. Rotate every server secret: `VAULT_QUOTER_SECRET` (through §4.2), `SETTLE_RUNNER_SECRET` (a
   new fee-only account), `CRON_SECRET`, `DATABASE_URL`'s password, the Slack and email
   credentials. Settlement does not wait for this: the backup runner is on another host with
   its own key.
4. Communications posts, from the incident lead's text: which address is the real site, that
   users should sign nothing on it until told, and that open positions are safe and settle on
   schedule.
5. Redeploy from a known commit on `main`. Before reopening, `/api/health` must report the
   release's network and wasm hash with no drift, and the drift check must be clean.

### 4.5 Pausing and unpausing a book

A pause stops `open` and `deposit` on one instance (`Paused`, error 24). It does not touch
settlement, `record_price`, the thirty-day release, a withdrawal or anyone's collateral. Pause
each instance the incident reaches; one book's pause says nothing about the other's.

**Pause: one guardian signer.** The guardian account authorizes the call, so the transaction is
built with the guardian as its source and signed by one of its signers:

```sh
stellar contract invoke --network public --id <vault> \
  --source-account <guardian G… address> --build-only -- pause > pause.xdr
stellar tx simulate --network public < pause.xdr > pause.sim.xdr
stellar tx sign --network public --sign-with-key <your guardian signer> < pause.sim.xdr > pause.signed.xdr
stellar tx send --network public < pause.signed.xdr
```

Then confirm it: `stellar contract invoke --network public --id <vault> --source-account <any> -- paused`
returns `true`, the monitor posts the pause event, and the application shows the book as paused.

**Unpause: two admin signers**, once the cause is fixed and the incident lead agrees. Same
steps with `unpause` and the admin account as the source, signed by two admin signers in turn.

`node scripts/pause-drill.mjs` prints these commands for every book with the instance, the
guardian and the admin read off the chain, after simulating `pause` as the guardian and
`unpause` as the admin and checking that each asks for that account and no other. It signs
nothing. Run it before a drill and at the start of a real pause.

Pause exists only from v6, which is not deployed yet: the testnet instances run v5 and have no
pause, and the drill script says so. The commands are first run for real at the pause drill on
each public instance, recorded in `docs/MAINNET-EVIDENCE.md` (M2-09).

### 4.6 Fee account running low

*Seen as:* "Settlement fee account running low", "nearly empty" or "not watched"
([`fee-accounts.ts`](../src/lib/monitor/fee-accounts.ts)).

1. "Not watched" means the deployment does not name a runner's account: set
   `SETTLE_RUNNER_SECRET` or `BACKUP_SETTLE_ACCOUNT` (the backup's public key, never its secret)
   and redeploy. Nothing is failing yet; nothing is being checked either.
2. Otherwise send XLM to the account the alert names from the operations wallet. A month of
   settling should leave it above the warning floor (`MONITOR_FEE_WARN_XLM`, default 50).
3. If it reached zero, settles may already have failed for want of a fee. Look at the settle
   failure alerts and the backlog, and settle anything near the end of its oracle window by hand
   as in §4.3.

### 4.7 Instance nearing archival

*Seen as:* "vault instance nearing archival" (S2, under 30 days) or "about to be archived" (S1,
under 7 days) ([`storage-ttl.ts`](../src/lib/monitor/storage-ttl.ts)).

A book in use extends itself on every call. One that is quiet, or retired and waiting out its
last positions, does not, and once its instance or code is archived it answers nothing,
settlement included, until someone pays to restore it. Extending is permissionless and costs only
the fee, so do it from the operations wallet:

```sh
# The instance (no key means the instance itself)
stellar contract extend --network public --id <vault> --ledgers-to-extend 518400 \
  --source-account <funded key>
# The code it runs; the wasm hash is in /api/health under components.release.books
stellar contract extend --network public --wasm-hash <wasm hash> --ledgers-to-extend 518400 \
  --source-account <funded key>
```

518,400 ledgers is thirty days at five seconds a ledger. The alert names which entry is nearer
(storage or code); extend both. The next monitor run should be quiet. If the entry is already
archived, restore it (`stellar contract restore`) before anything else, then extend.

### 4.8 Issuer deauthorized a settlement balance

*Seen as:* "issuer deauthorized a settlement balance" (S1) or "settlement balance authorization
unknown" (S2) ([`issuer-auth.ts`](../src/lib/monitor/issuer-auth.ts)).

The issuer of USDC or of the bitcoin has frozen the vault's or the treasury's balance. A frozen
balance can neither pay nor be paid, so every position settling on that leg fails until it is
authorized again. The protocol has no lever over an issuer; this is an accepted risk
([`SECURITY-REVIEW.md` §6](./SECURITY-REVIEW.md)).

1. Pause the book (§4.5). Settlement keeps being attempted; it is the new positions that must
   stop.
2. Confirm it on chain: the asset's contract answers `authorized(<holder>)` with `false`
   (the alert links the contract).
3. The incident lead contacts the issuer through its published support channel, with the vault
   and treasury addresses, and communications posts that positions on the affected leg are
   delayed, not lost: the collateral stays escrowed in the vault.
4. "Unknown" is usually a treasury with no trustline to the token. Add the trustline from the
   treasury account; an assignment paying it would otherwise fail the same way.

---

## 5. Afterwards

Within two working days of closing an S1, the incident lead writes the record: the timeline from
the thread, what was paused and for how long, which positions were affected and how each
settled, what was rotated, and the change that stops it happening again. A finding in the
contract or the money path goes through the review's change log
([`SECURITY-REVIEW.md` §8](./SECURITY-REVIEW.md#8-changes-since-the-review)).

Vulnerabilities reported from outside follow [`SECURITY.md`](./SECURITY.md#reporting-a-vulnerability).
