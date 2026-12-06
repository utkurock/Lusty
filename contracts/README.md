# Lusty Soroban contracts

Trustless settlement layer for the Lusty options vault. The full money loop
runs on-chain: escrow, premium payout and oracle settlement are all enforced by
the contract. There is no custodial account and no server payout to trust.

## `vault`, the options vault (v4)

```
open(owner, kind, amount, strike, expiry, premium) → id
    escrow collateral + pay the premium in cash, one atomic tx
deposit(owner, amount, strike, expiry, premium) → id     covered-call alias for open
settle(id) → "kept" | "assigned"          permissionless, oracle-decided
fund(from, amount)                        cash pool top-up, permissionless
fund_underlying(from, amount)             underlying pool top-up, permissionless
set_limits(limits)                        admin-only, a raise waits 24h
request_withdrawal(pool, amount)          admin-only (v5), free liquidity only
execute_withdrawal(pool) → amount         admin-only, 24h after the request, to the treasury
cancel_withdrawal(pool)                   admin-only
pause()                                   guardian-only (v6), stops new positions only
unpause()                                 admin-only (v6)

position(id), position_count(owner), positions_of(owner, start, limit)
stats(), escrowed(kind), owed(kind), exposure(kind, expiry), limits(), config()
free_liquidity(pool), pending_withdrawal(pool)                                (v5)
paused()                                                                      (v6)
```

### Two legs, one machine

`kind` is `Call` (0) or `Put` (1). Both share the escrow, premium and
settlement machinery; they differ only in which token is escrowed and which
side of the strike assigns. The symmetry is the design:

| | Covered call | Cash-secured put |
| --- | --- | --- |
| Collateral escrowed | the underlying | cash, `strike × units` |
| Assigns when | `price > strike` | `price < strike` |
| Assignment pays the writer | cash `amount × strike / 10^dec` | `amount × 10^dec / strike` of the underlying |
| Paid out of | the cash pool | the underlying pool |

`amount` is always the collateral, in the escrowed token's units. A call covers
one unit of the underlying per unit escrowed; a put covers whatever its cash
buys at the strike.

Each kind's collateral is denominated in the token the *other* kind pays out
in. That is what lets the two pools be kept apart: a pool's free balance is
`balance − escrowed(other kind)`, never the raw balance, so one writer's escrow
can never fund another's payout.

### Settlement

`settle()` is permissionless — the outcome is deterministic, so the writer
never depends on the protocol being online.

- The settlement price comes from the Reflector feed at the expiry timestamp,
  normalized to the feed resolution. When the writer claims has no effect on
  the outcome. If Reflector skipped that period's record, v5 takes the first
  record after it, within one hour of expiry; v4 fell back to `lastprice`.
- On assignment the escrowed collateral goes to the treasury and the writer
  receives the other leg — the same payoff as transacting at the strike.
- Otherwise the position is kept and the collateral comes back whole. The
  writer keeps the premium either way.
- A stale or empty feed blocks settlement rather than settling at a wrong
  price.

### v6 (in this tree, not yet deployed)

The source here is v6, the release candidate for the public network. The live
testnet books run v5 (`docs/DEPLOYMENTS.md`); nothing changes for them until a
v6 instance is deployed. v6 adds `guardian` to the constructor, after `admin`.

- **A guardian can pause new positions.** `pause()` needs the guardian and
  `unpause()` needs the admin, so stopping the vault takes any one guardian
  signer and restarting it takes the admin's threshold. While paused, `open`
  and `deposit` are refused (`Paused`, 24) before anything moves. Nothing that
  closes a position is paused: `settle`, `record_price` and the thirty-day
  release keep working, so a pause can never be what holds a writer's
  collateral. `fund`, the limits, the quoter set and withdrawals are untouched.
  Each call emits a `pause` / `unpause` event; pausing a paused vault is not an
  error. The guardian cannot be the admin (`GuardianIsAdmin`, 25) or a quoter
  (`GuardianIsQuoter`, 26).
- **Open interest is capped per leg.** `Limits` gains `max_open_call` and
  `max_open_put`: the most collateral the vault holds across every expiry. The
  per-expiry cap spreads the book over dates but did not bound it, so each new
  expiry on the grid was fresh room. A position counts from open until it is
  settled, expired or not, which is exactly `escrowed(kind)`. A write that
  would pass the cap is refused (`OpenInterestFull`, 27). The cap must be at
  least the expiry cap (`InvalidLimit`), and a raise waits the same day as any
  other. Both events append the two fields: `limits` after `max_expiry_put`,
  `lim_raise` after `effective_at`, so a v5 reader reads the same positions.

### v5


- **The expiry price is recorded on chain.** The first `settle` on an expiry,
  or a call to the permissionless `record_price(expiry)`, stores the price it
  read, and every later position on that expiry settles at the stored price.
  A position whose own settlement keeps failing no longer runs out of time
  with the oracle's history (hours, measured per feed).
- **Nothing stays escrowed forever.** A position with no recorded price and
  none available from the oracle is released as kept 30 days after expiry.
  Before that the refusal stands, so a writer cannot wait out the oracle to
  avoid assignment.
- **A missing expiry record is replaced by the first record after it.** v4
  fell back to a fresh `lastprice`, including one from the period before
  expiry, so whoever settled first could choose between two prints. v5 first
  limited that to readings at or after expiry, which still let the first
  caller wait inside the hour for the print that suited them (reported
  2026-11-08). Settlement now reads only period records, never `lastprice`:
  the expiry period's, else the first one after it within
  `MAX_PRICE_STALENESS_SECS` (1 hour). A record never changes once written,
  so every caller gets the same price whenever they ask.
- **Expiries must be on the oracle's grid.** `write` refuses an expiry that is
  not a multiple of the feed resolution (`InvalidExpiry`, 3). Exposure is
  capped per expiry timestamp, and an off-grid expiry was a fresh cap bucket
  settling at the same print.
- **The oracle's decimals and resolution are pinned at construction**
  (`feed_params()`). A later change of decimals is rescaled instead of being
  read against strikes written at the old scale.
- **TTLs are extended.** The instance is extended on every state change, and
  each position's entries are kept alive past its release date, up to the
  network's maximum.
- **The admin cannot be a quoter** (`QuoterIsAdmin`, 19), and **the treasury
  cannot be the vault** (`InvalidTreasury`, 20). An oracle with an unusable
  scale or grid is refused at deploy (`InvalidOracle`, 21).
- **A raised limit waits a day.** `set_limits` applies every field that
  tightens at once. A field that is raised binds only after
  `LIMIT_RAISE_DELAY_SECS` (24h): until then the vault holds the tighter of
  the old and new value, `pending_limits()` returns the scheduled set, and a
  `lim_raise` event announces it with the time it binds. Each `set_limits`
  replaces whatever was scheduled, so an unwanted raise is withdrawn by
  setting the limits again. A limit raised and restored between two readings
  therefore never takes effect, and the monitor alerts a day before a raise
  can be used.
- **Free pool liquidity can be withdrawn, a day later.** Before v5 `fund` was
  one-way, so every migration to a new instance left the old pools locked for
  good. `request_withdrawal(pool, amount)` schedules a withdrawal of at most the
  pool's free balance: the balance less the other kind's escrow and this
  kind's outstanding payouts, which is exactly the margin the solvency guard
  checks. A `wd_req` event announces it, and `execute_withdrawal` pays it
  `WITHDRAW_DELAY_SECS` (24h) later, always to the treasury, capped again by
  the free balance at that moment so positions opened in between keep what
  they reserved. Collateral and reserved payouts can never leave this way.
  Both steps need the admin; `cancel_withdrawal` drops a request, and a new
  request replaces the old one and restarts the delay. The monitor alerts on
  every step (`WithdrawalNotDue` 22, `NoWithdrawal` 23).

### What the contract refuses

Checks run before any collateral moves, and a failure reverts the whole
deposit:

| Check | Error |
| --- | --- |
| Pool cannot cover this position's assignment payout | `InsufficientPool` (10) |
| Position above `Limits::max_position_{call,put}` | `PositionTooLarge` (11) |
| Limits that cannot both be satisfied | `InvalidLimit` (12) |
| Expiry at `Limits::max_expiry_{call,put}` | `ExpiryFull` (13) |
| Leg's collateral across all expiries above `Limits::max_open_{call,put}` | `OpenInterestFull` (27) |
| Premium above `Limits::max_premium_bps` of the collateral | `PremiumTooHigh` (14) |
| The guardian has paused new positions | `Paused` (24) |

The solvency check and the settlement payout are computed by the same
function, so the amount reserved at open is exactly the amount paid at
settlement — the guard cannot drift from what it guards.

### Roles

Pricing works like an RFQ. `open` requires auth from the writer and from one of
the protocol's quoter keys (the pricing engine), so neither side can set the
premium alone. Custody and settlement never depend on a quoter.

Which quoter is signing is an argument to `open`, not something the contract
looks up. Authorization has to be demanded of one specific address: requiring
every member of the set to sign would need all of them online, and the contract
cannot ask "did any of you sign?" after the fact. Naming the signer keeps the
check exact — the address must be in the set **and** must have authorized that
exact call.

The quoter prices inside a band it cannot widen. `Limits::max_premium_bps` caps
every premium at a share of the collateral escrowed against it, so the worst a
stolen pricing key can do is overpay that share on positions it also has to
collateralize — not empty the cash pool.

The collateral is valued at the **oracle price, never at the strike**. That
distinction is the whole guard: the strike is the quoter's own number, so a
strike-denominated ceiling would rise with it, and one stroop of XLM written at
a $10,000 strike could buy an arbitrarily large premium. Priced at spot,
raising the ceiling means escrowing more real collateral, which
`max_position_{call,put}` already bounds.

A put's collateral is cash — the token the premium is paid in — so it needs no
price, and the put leg keeps trading through a feed outage. A call cannot be
written against a stale or empty feed: with no current price there is no
honest way to value what is being escrowed, so the write fails closed.

`admin` sets the risk limits, maintains the quoter set and, on v5, can return
free pool liquidity to the treasury a day after announcing it. That is the
whole of its power: it cannot move collateral or a reserved payout, price an
option, or settle a position, and tightening a limit does not reach collateral
already escrowed under the old one.

`guardian` can pause new positions and nothing else (v6). It is the account
that acts first when a pricing key leaks or the oracle misbehaves: it stops
writes, then the admin removes the key or tightens the limits, then the admin
unpauses. It moves nothing, so its policy can be fast — any one signer —
without widening what a single stolen key can take.

`add_quoter` and `remove_quoter` are how a pricing key is rotated or revoked.
Rotation is add-then-remove: the contract refuses to empty the set (`LastQuoter`),
so there is no ledger in between where a writer would be turned away. Revocation
does not reach backwards — positions the revoked key priced keep their premium
and their escrow, and settle normally, because settlement never consults a
quoter. The set is bounded at 8: every member can price up to the premium
ceiling, so it is a trust surface rather than a capacity knob.

The premium ceiling is the one limit that also widens something — the band the
quoter prices in. The admin cannot pay a premium and the quoter cannot raise
its own ceiling, so the two keys bound each other and must be separate
accounts, as they are on testnet.

Units: strikes use the oracle's `decimals()` scale (Reflector: 14). Collateral
and cash amounts are 7-decimal token units, so
`strike_value = amount × strike / 10^14`.

### What is left to the account layer

The contract now bounds what a stolen pricing key is worth (`max_premium_bps`)
and gives the admin a way to revoke it (`remove_quoter`). Both are on-chain and
enforced.

What remains is deliberately outside the contract: how the admin account itself
is controlled. `add_quoter` is the one call that can widen who may set a
premium, so the admin belongs behind a multisig — a Stellar account change this
contract neither sees nor needs to, since it authorizes an address and does not
care how that address is controlled. That is now in place on testnet: the admin
is 2-of-3, so a single stolen key authorizes nothing. See
[Admin multisig, verified on chain](#admin-multisig-verified-on-chain-2026-08-09)
below and [`docs/SECURITY.md`](../docs/SECURITY.md#multisig-policy) for the
policy and its limits.

The contract does not record which quoter priced which position. Attribution
would make a post-compromise audit exact rather than time-bounded; it is a
`Position` field and a Tranche 3 item, not a safety gap.

### Out of scope (Tranche 3)

Position tokens, upgrade governance, and automated pool solvency management.
Today ops funds both pools through `fund` / `fund_underlying`.

## Build and test

```sh
cd contracts
cargo test                # 60 unit tests incl. a mock Reflector oracle
stellar contract build    # target/wasm32v1-none/release/lusty_vault.wasm
```

That build is for development. The wasm deployed to the public network is the
one `.github/workflows/release.yml` builds from a tag and attests; how to
rebuild it to the same hash is in
[`SECURITY-REVIEW.md` §5](../docs/SECURITY-REVIEW.md#5-building-and-reproducing-the-reviewed-artefact).

## Deploying

Every version so far has been a fresh instance, and has had to be: the contract
has no `upgrade` entrypoint (that is Tranche 3), so its code is fixed once
deployed. v3 added `admin` and `Limits` to the constructor; v4 adds
`max_premium_bps` to `Limits` and replaces the single `--quoter` with a
`--quoters` set, changing that constructor's shape again.

```sh
stellar contract deploy \
  --wasm target/wasm32v1-none/release/lusty_vault.wasm \
  --network testnet --source-account <key> \
  -- \
  --oracle CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63 \
  --feed XLM \
  --token <underlying SAC> \
  --cash <cash token SAC> \
  --treasury <treasury account> \
  --quoters '["<pricing engine key>"]' \
  --admin <admin account> \
  --guardian <guardian account> \
  --limits '{"max_position_call":"100000000000","max_position_put":"100000000000","max_expiry_call":"5000000000000","max_expiry_put":"5000000000000","max_open_call":"20000000000000","max_open_put":"20000000000000","max_premium_bps":2000}'
```

Position and expiry limits are in the kind's collateral units at 7 decimals —
the values above are 10,000 XLM and 10,000 cash per position, 500,000 per
expiry, 2,000,000 open across all expiries.

`max_premium_bps` is a share of collateral, not a token amount. 2000 (20%)
sits about 3.5× above anything the pricing engine can quote: the engine's own
ceiling is `MAX_APR` 120% scaled by tenor, so a 17-day position tops out near
5.6% of capital and a 27-day one near 8.9%. The gap is headroom for the
engine's knobs, not room the quoter is expected to use — tighten it toward the
engine's real maximum once the expiry ladder settles. Raising `MAX_APR` or
adding much longer expiries is what would push a legitimate quote into it.

Two things have to be set up before the vault can trade, and both fail late
rather than at deploy:

- **Fund both pools.** `fund` covers the cash that pays premiums and call
  assignments; `fund_underlying` covers the asset a put assignment delivers. A
  put cannot be opened against an empty underlying pool — the contract refuses
  rather than promise a delivery it cannot make.
- **Give the treasury a trustline for every asset it can be sent.** An assigned
  put sends its cash collateral to the treasury, and an assigned call sends the
  underlying — and a classic asset cannot be received without a trustline. Miss
  either and positions open normally but revert at settlement, from inside the
  token contract rather than the vault. On the XLM book only the cash side
  applied, because assigned calls route native XLM; an issued underlying makes
  the second one real.

The application reads the deployed instance from `NEXT_PUBLIC_VAULT_CONTRACT`
and co-signs with `VAULT_QUOTER_SECRET`.

### A second book

One underlying, one instance. `scripts/deploy-vault.mjs <SYMBOL>` deploys one:

```sh
node scripts/deploy-vault.mjs BTC --dry-run   # what it would construct
node scripts/deploy-vault.mjs BTC             # deploy, then read it back
node scripts/deploy-vault.mjs BTC --check     # what still has to be true
```

It does not rebuild or re-upload the wasm. It reads the hash the reference
instance (`NEXT_PUBLIC_VAULT_CONTRACT`) is running and deploys *that*, so the
two books provably run the same code rather than two binaries that ought to
match. Oracle, treasury, admin and the quoter set are copied from the reference
instance for the same reason: what differs between two books is then exactly
what the registry says differs — the feed, the collateral, and the limits.

Those three come off the environment by the same key convention
`lib/assets/config.ts` declares — `REFLECTOR_FEED_SYMBOL_<SYM>`,
`NEXT_PUBLIC_<SYM>_CONTRACT`, and the four `VAULT_ONCHAIN_MAX_*_<SYM>` caps — so
the script takes any symbol and there is no per-book table in it to fall behind
the registry. It refuses rather than defaulting when a cap is unset: the caps
are enforced on every write for the life of the instance, and one nobody stated
is not a looser cap. See [`docs/MULTI-ASSET.md`](../docs/MULTI-ASSET.md).

The deployer is `lusty-runner`, not the admin: the admin account is behind a
2-of-3 multisig and cannot source a single-signature transaction at all. It is
a constructor argument here, not a signer.

### Verifying a deployment

The Stellar CLI cannot open a position: `open` needs authorization from the
writer and the quoter, and only one of them is the transaction source, so the
quoter's entry has to be signed on its own. `scripts/verify-lifecycle.mjs` does
that round trip locally — the same one `/api/vault/authorize` performs in
production — and exercises both legs on both sides of the strike, for whichever
book it is pointed at:

```sh
node scripts/verify-lifecycle.mjs BTC fund 5000 0.5  # both pools, one-way
node scripts/verify-lifecycle.mjs BTC open           # 4 positions, prints ids
node scripts/verify-lifecycle.mjs BTC settle 2 3 4 5 # after expiry
node scripts/verify-lifecycle.mjs BTC stats          # pools, escrow, solvency
```

Strikes are placed around the price the oracle is publishing when `open` runs,
not around a number written into the script: one of each pair assigns and the
other is kept, so a single run exercises both settlement branches on both legs.
A fresh instance has to be funded first — the contract refuses to write against
an empty pool rather than promise a premium or a delivery it cannot make.

## Testnet deployment

The live instance runs **v4** — the premium ceiling and the quoter set are both
enforced on chain.

| What | Address |
| --- | --- |
| **Vault v4** (calls + puts, LUSD cash) | `CBJZGTCF2PJVHX2BNFTFZ2L2LX6DWD5JMTLHNCVYTSOD3BLVSXZRUCJZ` |
| Reflector oracle (external CEX/DEX feed) | `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63` |
| Feed asset | `Other("XLM")`, 14 decimals, 300 s resolution |
| Underlying — native XLM SAC | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| Cash — LUSD SAC | `CDTMNV7F7P3LUH6LLBTXY4EQYBUYGVGYRC7P73HMFV5PXLO5NE6A74QB` |
| Treasury | `GCXVANOIFHM7IAAZTDEEOYW7WUDO7ETVJYVEO74LA23JSXQJP4TAJVUX` |
| Quoter set — one member (pricing engine) | `GC7Z4LVQCUOU7FMRBX4WOGANARQGM4SZTACKMSQSMGIOO4KEAASHLOTX` |
| Admin (limits and the quoter set) | `GBDNJQDP4HJQH6WCJCYVYGTKDRYKZXQQSVEC4FOE24CVG4VRQU26IKEC` |

Limits at deploy: 10,000 per position on both legs; 500,000 per expiry on both
legs; premium ceiling 2,000 bps (20% of collateral at spot). Pools seeded with
20,000 LUSD and 100,000 XLM.

### The BTC book (2026-09-13)

Same code — deployed from wasm hash `ceb612f2…b35b`, the hash the XLM instance
runs — with its own escrow, exposure, limits and solvency guard.

| What | Address |
| --- | --- |
| **Vault v4, BTC** | `CBQEACXAOZMCU3YOUWDC3MWXDSQBWKNGKBA6XMRPY5D5JQRNP2HLMVEU` |
| Feed asset | `Other("BTC")`, 14 decimals, 300 s resolution — same oracle |
| Underlying — LBTC SAC | `CDLI2GIDMYZQHK2K3TIGV5O2HQQRT36C5MV3IQWO6LX22YFTF43X74LU` |
| LBTC issuer (ours, a test asset) | `GB6274FEMTPWDEZ47P2YCXQ6JZCPRTHB5NMSFVPIUFB6MK5RXNBWZ2E2` |
| Cash — LUSD SAC | same as the XLM book |
| Treasury, admin, quoter set | same as the XLM book |

Limits at deploy: 0.05 BTC per call position, 5 BTC per expiry; 1,500 LUSD per
put position, 150,000 per expiry; premium ceiling 2,000 bps. Sized in BTC
rather than ported from XLM — XLM's 10,000 would read as 10,000 BTC.

No anchor issues wrapped BTC on testnet, so the underlying is LBTC, issued by
`scripts/mint-lbtc.mjs` the way LUSD is: a test asset with no reserve, no
redemption and no custody claim. It changes nothing about settlement, which
prices off the Reflector BTC/USD feed rather than off the issuer. Mainnet
replaces one configuration key.

The v3 instance is retired but its pools are not recoverable: `fund` and
`fund_underlying` are one-way, and collateral leaves only through `settle`. A
retired instance keeps whatever is left in it, which is the standing cost of
having no `upgrade` entrypoint — worth pricing in before a deployment, not
after. v4 is the same. From v5 on, a retired instance's free liquidity can be
returned to the treasury with `request_withdrawal` / `execute_withdrawal`.

### Permissionless settlement, verified on chain (2026-07-30)

Four more positions (#4–#7) were written by the usual writer and then settled
by `GAF3A2PPHM5TB56YXBNYJNWCDI4UV75BP7WUIXJQHBOTPAOMGDD6LXIC` — a freshly
funded account with no relationship to the writer, the quoter, the admin or the
treasury. Settlement price $0.172147; all four outcomes correct, escrow and
obligations back to zero.

The writer settling their own position proves nothing about who *may* settle,
which is why this was run from a stranger. What the stranger got for it: the
account went from 10,000 XLM to 9,999.98777, the difference being transaction
fees. It received no payout, no fee share and no privilege. Settlement is a
public good the vault will accept from anyone and pay nobody for, so a stalled
operator cannot strand a position — any observer can close it, and the price it
closes at was fixed by the oracle at expiry either way.

**With one bound, established later.** "Any observer can close it" holds only
while the oracle can still price the expiry. Reflector serves about a day of
history — measured on testnet, the reading 20 hours back was still available and
the one 22 hours back was gone — and the fallback to the live price is gated to
within `MAX_PRICE_STALENESS_SECS` (1 hour) of expiry, deliberately, so that
settling late cannot mean settling at a chosen price. After that, `settle`
reverts with `StalePrice` for good: no admin path releases escrow and there is
no `upgrade` entrypoint, so the collateral stays locked.

Permissionless settlement removes the *permission* to close a position from the
operator; it does not remove the *obligation* that someone do it in time.
Anything writing options against this contract needs a settlement schedule well
inside a day. The durable fixes are a self-settle path for the writer, whose
collateral it is, and a settlement reward that would make strangers race to
claim it — both tracked for T3.

### Quoter rotation, verified on chain (2026-07-30)

Run against the live v4 instance, in order:

| Call | Source | Result |
| --- | --- | --- |
| `add_quoter` | admin | set goes to 2, `quoter`/`add` event |
| `remove_quoter` | non-admin | refused — the admin's signature is missing |
| `remove_quoter` | admin | set back to 1, `quoter`/`remove` event |
| `remove_quoter` on the last member | admin | refused, `Error(Contract, #17)` |

The last row is the one worth having: the guard that keeps rotation
add-then-remove is enforced by the contract, not by operator discipline.

### Admin multisig, verified on chain (2026-08-09)

Both admin calls — `set_limits` and `add_quoter`/`remove_quoter` — now require
two signatures. The contract is unchanged and unaware: the admin account carries
three signers of weight 1 and a medium threshold of 2, and Soroban authorizes a
`G…` address against that account's own signers.

| Attempt | Signatures | Result |
| --- | --- | --- |
| `set_limits` | admin master key alone, weight 1 | refused, `TxBadAuth` |
| `set_limits` | master key + the operating signer, weight 2 | applied, ledger 4056855 |
| `set_limits` | master key + the backup signer, weight 2 | applied, ledger 4057305 |

The first two attempts share one transaction hash,
`7b5142c405eb7496d05236c25342d407bca036546368c85f62ab22248fff9624` — the same
bytes and the same sequence number, differing only in the signature set. The
third used the backup signer specifically, because a recovery key that has never
signed anything is an assumption; two of the three pairs are now demonstrated.
Every call wrote back the limits already in force, so the ledger records the
authorization change and nothing else.

Confirm it without trusting this file:

```sh
curl -s https://horizon-testnet.stellar.org/accounts/GBDNJQDP4HJQH6WCJCYVYGTKDRYKZXQQSVEC4FOE24CVG4VRQU26IKEC \
  | jq '{signers, thresholds}'
```

**Making an admin call now takes four steps**, because `stellar contract invoke`
signs with one key and submits in the same breath, which can no longer succeed.
The order is what matters: assemble first, then collect signatures, because
assembling changes the transaction and invalidates any signature already on it.

```sh
stellar contract invoke --build-only --source <admin> -- <call>   > tx.xdr   # unassembled
stellar tx simulate --source-account <admin> < tx.xdr             > asm.xdr  # footprint + resource fee
# asm.xdr goes to the second signer; lab.stellar.org → Import → Sign → Wallet extension
stellar tx sign --sign-with-key <admin> < signed.xdr              > final.xdr
stellar tx send < final.xdr
```

Two traps, both hit in practice. Lab cannot assemble a Soroban transaction
itself here — hand it one that is already assembled, or its Sign step stays
disabled behind an "auto-assembly failed" warning. And once assembled, Lab's
`Record` auth mode rejects the transaction for already having an auth
footprint; skip simulation entirely, or switch the mode to `Enforce`.

### Verified on testnet (2026-07-30)

Four positions written and settled end to end against the live Reflector feed,
covering both legs on both sides of the strike. Settlement price at expiry:
$0.172713.

| Position | Strike | Outcome | Payout |
| --- | --- | --- | --- |
| call, 100 XLM | $0.20 | kept | collateral returned whole |
| call, 100 XLM | $0.15 | assigned | collateral to treasury, $15 cash to the writer |
| put, 20 LUSD | $0.15 | kept | collateral returned whole |
| put, 20 LUSD | $0.20 | assigned | cash to treasury, 100 XLM delivered to the writer |

Every premium arrived in the writer's wallet inside the opening transaction,
and every `open` named its quoter and carried that key's co-signature — the
v4 path, not a compatibility shim.

Escrow, outstanding obligations and per-expiry exposure all returned to zero
after the last settlement, and both sides reconcile to the stroop. The writer
nets −0.5 LUSD (premiums +4.5, put collateral −40, kept put +20, call
assignment +15) and zero XLM (200 escrowed, 100 returned, 100 to treasury, 100
delivered by the assigned put). The pools land where the payouts say they
should: cash 20,000 → 19,980.5 (premiums and the call's strike value),
underlying 100,000 → 99,900 (the put's delivery).

The treasury's trustline for the cash token is a standing prerequisite, found
the hard way on the v3 deployment: an assigned put sends its cash collateral
to the treasury, and without the trustline settlement reverts from inside the
LUSD contract rather than the vault. It carried over to v4 already in place.

### Superseded deployments

**Vault v3** — `CDNES2LSMDPISV6W3PT3KHZXCLGBU6FG2EK6S3V422V6ZYIMVRGXTHKG`. Both
legs, no premium ceiling, a single immutable quoter. Replaced by v4 on
2026-07-30 with no open positions outstanding, so nothing was stranded except
the pools themselves.

The ones below ran the v2 (call-only) contract against the previous testnet and
are kept for provenance; testnet resets have since cleared their state.

| What | Address |
| --- | --- |
| Vault v2, LUSD cash | `CAWDKJUH5WSXJVOOAUGULE4HY2TTYSXUSI5QXTDKUZ6J5L4UTXWPK2Y4` |
| Vault v2, USDC cash | `CASVHBJ7MOZ5YFSVAYXKZFWIYAR6Y3Q4JI2P6GGJMRFUJBZN6APTZEZD` |
| Vault v1 (escrow-only PoC) | `CDUHKBXJCIQCU4PCHBJRN5BNFGNLXGKXKA74YAJHF3B7XABIFMGURB4B` |
| Test USDC SAC | `CA7W4C26OTIHHFK3KMP7HGJH63ZD337534OPMGCKDZFNW62BCLRIQL6B` |

Verified end to end on 2026-06-12: ITM and OTM covered calls were opened and
settled against the live Reflector feed on both instances. The premium arrived
in the writer's wallet in the deposit transaction itself; the assigned position
paid exactly 50 XLM × $0.15 = $7.50 in cash and routed the collateral to the
treasury; the kept position returned its collateral whole.
