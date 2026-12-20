import { readFileSync } from 'node:fs'
import { X509Certificate } from 'node:crypto'
import { Pool } from 'pg'
import { SUPABASE_ROOT_CA_2021 } from './db-ca'

// Single pooled connection shared across route invocations.
// Node caches module state per process, so this is effectively a singleton.
declare global {
  // eslint-disable-next-line no-var
  var __pgPool: Pool | undefined
  // eslint-disable-next-line no-var
  var __pgSchemaReady: boolean | undefined
  // eslint-disable-next-line no-var
  var __pgSchemaInFlight: Promise<void> | undefined
}

/**
 * TLS for the database connection.
 *
 * Supabase's pooler presents a self-signed chain, so verifying it against the
 * system trust store fails and the usual workaround is
 * DB_SSL_REJECT_UNAUTHORIZED=false. That keeps the connection encrypted but
 * stops authenticating the server, which is the half that resists an attacker
 * sitting in the path — every credential and every row in this database
 * crosses that connection.
 *
 * The way out is to verify against Supabase's own CA instead of the system's:
 * download prod-ca-2021.crt from Project Settings → Database → SSL
 * Configuration and give it to the app as DB_SSL_CA (the PEM text) or
 * DB_SSL_CA_FILE (a path). Verification then stays on and the self-signed
 * chain is no longer a problem.
 *
 * Without a CA, the flag still decides. Both of its settings are announced at
 * startup, because both have been got wrong: verification off passes unnoticed
 * and leaves the server unauthenticated, and verification on with no CA fails
 * every query against a Supabase pooler with 'self-signed certificate in
 * certificate chain' — a message that surfaces as a 500 on whichever endpoint
 * happened to ask, and says nothing about the setting that caused it.
 */
/**
 * A PEM as it arrives from an environment variable, put back into PEM shape.
 *
 * A dashboard that stores env values on one line hands the certificate over
 * with its line breaks turned into spaces, or into the two characters `\n`,
 * or wrapped in quotes. Node's TLS stack does not reject a certificate like
 * that; it silently finds nothing in it, verifies against an empty set, and
 * fails every query with 'self-signed certificate in certificate chain' —
 * the same message as having no CA at all, which sends you looking in the
 * wrong place. So the body is rebuilt from the base64 between the markers.
 */
export function normalizePem(raw: string): string {
  const text = raw.trim().replace(/^['"]|['"]$/g, '').replace(/\\n/g, '\n')
  const blocks = [...text.matchAll(/-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/g)]
  if (blocks.length === 0) return text
  return blocks
    .map(([, label, body]) => {
      const b64 = body.replace(/[^A-Za-z0-9+/=]/g, '')
      const lines = b64.match(/.{1,64}/g) ?? []
      return [`-----BEGIN ${label}-----`, ...lines, `-----END ${label}-----`].join('\n')
    })
    .join('\n') + '\n'
}

/** The certificates in a PEM bundle that actually parse. */
function parseableCerts(pem: string): string[] {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? []
  return blocks.filter((b) => {
    try {
      new X509Certificate(b)
      return true
    } catch {
      return false
    }
  })
}

/**
 * Supabase's root ships with the app, so verification does not hang on a
 * dashboard storing a multi-line value correctly. That is how production lost
 * its database on 2026-10-06: DB_SSL_CA was set, held nothing that parsed, and
 * a CA list with nothing in it fails exactly like having no CA. The bundled
 * root is a public certificate; shipping it is shipping a trust anchor, the
 * same thing a browser does, not a secret.
 *
 * DB_SSL_CA still adds to the list, for a rotated root or a non-Supabase host,
 * and one that does not parse is named in the log and left out rather than
 * allowed to replace the root that works.
 */
export function sslConfig() {
  const caFile = process.env.DB_SSL_CA_FILE
  const raw = process.env.DB_SSL_CA ?? (caFile ? readFileSync(caFile, 'utf8') : undefined)
  const configured = raw ? parseableCerts(normalizePem(raw)) : []
  if (raw && configured.length === 0) {
    console.error('db: DB_SSL_CA is set but holds no certificate that parses; ignoring it.')
  }

  const supabase = /\.supabase\.(com|co)(:|\/|$)/.test(
    (process.env.DATABASE_URL ?? '').replace(/^[^@]*@/, ''),
  )
  const ca = supabase ? [...configured, SUPABASE_ROOT_CA_2021.trim() + '\n'] : configured
  if (ca.length > 0) return { ca, rejectUnauthorized: true }

  const verify = process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false'
  if (!verify && process.env.NODE_ENV === 'production') {
    console.warn(
      'db: TLS certificate verification is OFF (DB_SSL_REJECT_UNAUTHORIZED=false). ' +
        'The connection is encrypted but the server is not authenticated. ' +
        'Set DB_SSL_CA or DB_SSL_CA_FILE to the server\u2019s CA certificate to turn it back on.'
    )
  }
  return { rejectUnauthorized: verify }
}

/**
 * The connection string with its TLS parameters removed. node-postgres merges
 * `sslmode`, `ssl` and `sslrootcert` from the URL over the `ssl` object passed
 * beside it, so `?sslmode=no-verify` on a pasted URL would silently turn
 * certificate verification off, and `?sslmode=require` would drop the bundled
 * CA. How this pool verifies its server is decided by `sslConfig` alone.
 */
export function withoutUrlTls(connectionString: string): string {
  let url: URL
  try {
    url = new URL(connectionString)
  } catch {
    return connectionString
  }
  for (const k of ['sslmode', 'ssl', 'sslcert', 'sslkey', 'sslrootcert', 'uselibpqcompat']) {
    url.searchParams.delete(k)
  }
  return url.toString()
}

export function getPool(): Pool {
  if (!global.__pgPool) {
    const connectionString = process.env.DATABASE_URL
    if (!connectionString) throw new Error('DATABASE_URL not set')
    global.__pgPool = new Pool({
      connectionString: withoutUrlTls(connectionString),
      ssl: sslConfig(),
      max: 3,
      // Supabase transaction pooler kills idle connections aggressively;
      // keep the pool small and timeouts tight so we fail fast instead of
      // hanging requests that would otherwise return 500.
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 8_000,
    })
    global.__pgPool.on('error', (err) => {
      console.error('pg pool error:', err)
    })
  }
  return global.__pgPool
}

/**
 * Create the schema once per process, however many callers ask for it at once.
 *
 * The ready flag is only set when the whole batch finishes, so a cold start
 * used to let every request that arrived in the meantime run the DDL itself.
 * Most of it is `if not exists` and survives being run twice — but the
 * leaderboard view has to be dropped and recreated, because Postgres has no
 * `create view if not exists` and the column list changes over time. Whichever
 * racer lost then failed with `relation "leaderboard_view" already exists` and
 * took its request down with it.
 *
 * That surfaced as sporadic multi-second 500s on any database-backed route, and
 * as false 403s from the admin check, which denies when its lookup throws — so
 * a real admin was told they were not one, for a few seconds after every boot.
 *
 * Callers now share one in-flight promise. A failed run is not cached, so the
 * next caller retries instead of inheriting the error for the life of the
 * process. This serialises within a process, which is what a dev server or one
 * serverless instance needs; two instances booting simultaneously can still
 * collide, which is why the view step below tolerates losing that race.
 */
export function ensureSchema(): Promise<void> {
  if (global.__pgSchemaReady) return Promise.resolve()
  if (!global.__pgSchemaInFlight) {
    global.__pgSchemaInFlight = createSchema()
      .then(() => {
        global.__pgSchemaReady = true
      })
      .finally(() => {
        global.__pgSchemaInFlight = undefined
      })
  }
  return global.__pgSchemaInFlight
}

/**
 * What a deposit's collateral was worth in dollars, at the moment it was
 * written.
 *
 * The leaderboard summed `amount` and called the result USD — the view said
 * so in a comment and the page printed it behind a dollar sign — but `amount`
 * is a quantity of whatever was escrowed. That was already wrong with one
 * underlying, where it overstated a lumen as a dollar. With two it stops being
 * a rounding argument and becomes a ranking one: half a bitcoin scores half a
 * point while half a million lumens scores half a million, so the writer who
 * risked more money places last.
 *
 * A put escrows cash, which is dollars already. A call escrows the underlying,
 * so its dollar value is the amount times the price the deposit route recorded
 * at open — the only price anyone kept, and the same figure the APR is measured
 * against.
 *
 * Null when that price was never recorded, which sums to nothing rather than
 * to the raw amount. This repo already refuses to print an unmeasured APR as
 * 0.00%; a collateral figure nobody priced is the same kind of unknown, and
 * counting its units as dollars would be inventing the number rather than
 * missing it.
 */
const COLLATERAL_USD_SQL = `
        case
          when t.type != 'deposit' then null
          when t.subtype = 'swap' then null
          when t.subtype = 'put' then t.amount
          when jsonb_typeof(t.metadata->'spotAtOpen') = 'number'
            then t.amount * (t.metadata->>'spotAtOpen')::numeric
        end`

export { COLLATERAL_USD_SQL }

async function createSchema(): Promise<void> {
  const pool = getPool()
  console.log('ensureSchema: creating tables and views…')
  await pool.query(`
    create table if not exists desk_notes (
      id            bigserial primary key,
      generated_at  timestamptz not null default now(),
      price         numeric     not null,
      change_24h    numeric     not null,
      bias          text        not null check (bias in ('bullish','bearish','neutral')),
      headline      text        not null,
      bullets       jsonb       not null,
      suggestion    text        not null,
      source        text        not null default 'gemini'
    );
    create index if not exists desk_notes_generated_at_idx
      on desk_notes (generated_at desc);

    -- Users: track wallet connections
    create table if not exists users (
      address       text primary key,
      first_seen    timestamptz not null default now(),
      last_seen     timestamptz not null default now(),
      connect_count integer not null default 1
    );

    -- Transactions: all user actions (deposit, claim, faucet)
    create table if not exists transactions (
      id              bigserial primary key,
      address         text not null,
      type            text not null check (type in ('deposit','claim','faucet')),
      subtype         text,
      amount          numeric not null,
      asset           text not null,
      tx_hash         text,
      premium_hash    text,
      premium_amount  numeric,
      metadata        jsonb,
      created_at      timestamptz not null default now()
    );
    create index if not exists transactions_address_idx on transactions(address);
    create index if not exists transactions_created_at_idx on transactions(created_at desc);
    create index if not exists transactions_type_idx on transactions(type);

    -- The underlying an option was written on. The asset column cannot answer
    -- this: it names the token the amount is in, which for a put is the cash
    -- and for an assigned call is the payout — never the underlying.
    --
    -- Backfilled once, inside the branch that creates the column, so it can
    -- never run again and quietly relabel a later row. Rows that are not
    -- options keep null: a faucet payout has no underlying, and writing 'XLM'
    -- there would invent a fact nobody recorded.
    do $$
    begin
      if not exists (
        select 1 from information_schema.columns
         where table_name = 'transactions' and column_name = 'underlying'
      ) then
        alter table transactions add column underlying text;
        update transactions set underlying = 'XLM' where subtype in ('call','put');
      end if;
    end $$;
    -- Structural, not hoped-for: a position row without an underlying would be
    -- silently dropped from its own book's exposure, which understates the
    -- haircut and overpays.
    alter table transactions
      drop constraint if exists transactions_underlying_present;
    alter table transactions
      add constraint transactions_underlying_present
      check (subtype not in ('call','put') or underlying is not null);
    create index if not exists transactions_underlying_idx
      on transactions(underlying, subtype);

    -- One row per position, per book.
    --
    -- The deposit route reads the position back off the ledger, so it cannot be
    -- lied to about what a position is. What it had no answer for was being
    -- told about the same position twice: its only replay key was the caller's
    -- own txHash string, which nothing verifies on chain, so the same real
    -- position could be indexed again under any number of invented hashes.
    --
    -- That is not a cosmetic duplicate. computeExpirySold SUMS these rows to
    -- decide how much of an expiry's capacity is gone, so extra rows raise the
    -- utilization every quote is haircut against — the APR offered to everyone
    -- falls, and at the top of the range the book reads as full and the screen
    -- closes it. The leaderboard sums them too.
    --
    -- Ids restart from zero on each instance, so the book is half of the key.
    create unique index if not exists transactions_position_uniq
      on transactions (underlying, ((metadata->>'positionId')::bigint))
      where type = 'deposit'
        and underlying is not null
        and metadata ? 'positionId';

    -- Admin users whitelist
    create table if not exists admin_users (
      address  text primary key,
      added_at timestamptz not null default now(),
      label    text
    );

    -- Idempotency ledger: prevents the same on-chain source hash from being
    -- processed twice by the deposit, claim or swap endpoints. The composite
    -- primary key guards same-endpoint replay. 'deposit' and 'swap' are both
    -- INTAKE actions (they consume the user's payment tx), so they are
    -- additionally mutually exclusive on source_hash via a partial unique
    -- index below — one on-chain payment can fund a deposit OR a swap, never
    -- both. 'claim' legitimately reuses the deposit's hash (it settles that
    -- position), so it is excluded from the intake index.
    create table if not exists processed_actions (
      action_type   text not null check (action_type in ('deposit','claim','swap','move','move-fee')),
      source_hash   text not null,
      reserved_at   timestamptz not null default now(),
      confirmed_at  timestamptz,
      payout_hash   text,
      primary key (action_type, source_hash)
    );
    -- Migrate pre-existing tables whose CHECK predates the 'deposit' type.
    -- 'move' and 'move-fee' are Lusty Pro's (its USDC moves between networks,
    -- each burn and fee hash counted once): the database is shared, and a
    -- list without them would refuse Pro's rows until Pro next applied its own.
    alter table processed_actions
      drop constraint if exists processed_actions_action_type_check;
    alter table processed_actions
      add constraint processed_actions_action_type_check
      check (action_type in ('deposit','claim','swap','move','move-fee'));
    create unique index if not exists processed_actions_intake_hash_uniq
      on processed_actions (source_hash)
      where action_type in ('deposit','swap');
    create index if not exists processed_actions_reserved_at_idx
      on processed_actions (reserved_at desc);
    -- How each row nobody confirmed was resolved (lib/idempotency): a released
    -- row is deleted, so this is the only record of who decided what, and on
    -- what basis.
    create table if not exists action_resolutions (
      id            bigserial primary key,
      action_type   text not null,
      source_hash   text not null,
      payout_hash   text,
      reserved_at   timestamptz not null,
      resolution    text not null check (resolution in ('confirmed','released')),
      basis         text not null check (basis in ('ledger','admin','reindex')),
      decided_by    text not null,
      resolved_at   timestamptz not null default now()
    );

    -- What the quoter has signed (lib/quote-policy). The concentration limits
    -- used to read only indexed deposits, which a writer's own client reports —
    -- or does not. A signature is the one step no position can skip, so each
    -- one reserves its allowance until it is accounted for: 'indexed' once its
    -- deposit row exists, 'opened' when found on chain unreported, 'unused'
    -- when its signature lapsed and no such position exists.
    create table if not exists quote_reservations (
      id            bigserial primary key,
      address       text not null,
      underlying    text not null,
      subtype       text not null check (subtype in ('call','put')),
      collateral    numeric not null,
      notional_usd  numeric not null,
      strike_price  float8 not null,
      expiry_iso    text not null,
      signed_at     timestamptz not null default now(),
      valid_until   timestamptz not null,
      state         text not null default 'pending'
                    check (state in ('pending','opened','indexed','unused'))
    );
    create index if not exists quote_reservations_owner_idx
      on quote_reservations (address, underlying, state);
    create index if not exists quote_reservations_strike_idx
      on quote_reservations (underlying, state, strike_price);
    -- the monitor's lapsed-reservation sweep, and the open-time price lookup
    create index if not exists quote_reservations_lapse_idx
      on quote_reservations (state, valid_until);
    create index if not exists quote_reservations_signed_idx
      on quote_reservations (address, underlying, subtype, signed_at desc);

    -- Circuit breaker: a single-row kill-switch for new deposits (P1-8).
    -- When tripped, the deposit endpoint fails closed (503). Can be set
    -- manually by an admin or automatically by a risk trigger
    -- (vol spike / oracle stress).
    create table if not exists circuit_breaker (
      id          integer primary key default 1 check (id = 1),
      tripped     boolean not null default false,
      reason      text,
      source      text not null default 'manual' check (source in ('manual','auto')),
      updated_by  text,
      updated_at  timestamptz not null default now()
    );
    insert into circuit_breaker (id, tripped) values (1, false)
      on conflict (id) do nothing;

    -- Circuit breakers, one per scope: 'all' for the whole desk, or a book's
    -- symbol. Replaces the single row above, whose state carries over as the
    -- desk-wide switch the first time this runs. The old table is left in
    -- place so a rollback reads the state it last had.
    create table if not exists circuit_breakers (
      scope       text primary key,
      tripped     boolean not null default false,
      reason      text,
      source      text not null default 'manual' check (source in ('manual','auto')),
      updated_by  text,
      updated_at  timestamptz not null default now()
    );
    insert into circuit_breakers (scope, tripped, reason, source, updated_by, updated_at)
      select 'all', tripped, reason, source, updated_by, updated_at
        from circuit_breaker where id = 1
      on conflict (scope) do nothing;

    -- Analytics: lightweight client-fired usage events (page_view,
    -- wallet_connect, etc.). Action-level analytics (deposits, claims,
    -- faucet) are derived from the transactions table, so the core
    -- on-chain flows stay untouched. address/session_id are best-effort
    -- and may be null for anonymous visitors.
    create table if not exists analytics_events (
      id          bigserial primary key,
      event       text not null,
      address     text,
      path        text,
      session_id  text,
      metadata    jsonb,
      created_at  timestamptz not null default now()
    );
    create index if not exists analytics_events_event_idx on analytics_events(event);
    create index if not exists analytics_events_created_at_idx on analytics_events(created_at desc);
    create index if not exists analytics_events_session_idx on analytics_events(session_id);

    -- User feedback: in-app widget submissions. rating is an optional
    -- 1–5 star score; message is required. address/path are best-effort
    -- context captured at submit time.
    create table if not exists feedback (
      id          bigserial primary key,
      address     text,
      rating      integer check (rating between 1 and 5),
      category    text,
      message     text not null,
      path        text,
      ip          text,
      created_at  timestamptz not null default now()
    );
    -- Migrate pre-existing feedback tables created before the ip column.
    alter table feedback add column if not exists ip text;
    create index if not exists feedback_created_at_idx on feedback(created_at desc);
    -- Supports the duplicate-suppression lookup in the anti-spam guard:
    -- "same ip + same message in the last N minutes".
    create index if not exists feedback_ip_created_at_idx on feedback(ip, created_at desc);

    -- Security reports from the adversarial window's on-site form. Private:
    -- read only through /api/admin/security-reports. severity is the level the
    -- reporter claims, not the one triage assigns; contact is how the
    -- acknowledgement reaches them.
    create table if not exists security_reports (
      id            bigserial primary key,
      severity      text not null check (severity in ('critical', 'high', 'medium', 'low')),
      attack_class  integer check (attack_class between 1 and 19),
      book          text,
      summary       text not null,
      reproduction  text not null,
      transactions  text,
      expected      text not null,
      actual        text not null,
      contact       text not null,
      credit        text,
      address       text,
      ip            text,
      created_at    timestamptz not null default now()
    );
    create index if not exists security_reports_created_at_idx on security_reports(created_at desc);

    -- Durable rate limits: one counter per key per fixed window, read as a
    -- sliding window by lib/rate-limit. Shared by every process, so a limit
    -- survives a deploy and holds across replicas.
    create table if not exists rate_limits (
      key         text    not null,
      bucket      bigint  not null,
      hits        integer not null,
      expires_at  timestamptz not null,
      primary key (key, bucket)
    );
    create index if not exists rate_limits_expires_at_idx on rate_limits(expires_at);

    -- The swap's XLM flow ledger (lib/idempotency): one row per funding hash,
    -- reserved before the payout is signed. lusd_to_xlm may pay an address no
    -- more XLM than it paid in through xlm_to_lusd, and everyone together no
    -- more than a daily ceiling; 'pending' rows count against both, because a
    -- payout whose outcome is unknown may have landed.
    create table if not exists swap_flows (
      funding_hash  text primary key,
      address       text not null,
      direction     text not null check (direction in ('xlm_to_lusd','lusd_to_xlm')),
      xlm_in        numeric not null default 0,
      xlm_out       numeric not null default 0,
      status        text not null default 'pending' check (status in ('pending','settled')),
      created_at    timestamptz not null default now()
    );
    create index if not exists swap_flows_address_idx on swap_flows(address);
    create index if not exists swap_flows_created_at_idx on swap_flows(created_at desc);

    -- Where each event watcher stopped reading the ledger, so a deploy resumes
    -- the scan instead of re-reading (and re-alerting) its lookback window.
    create table if not exists event_cursors (
      name        text primary key,
      cursor      text not null,
      updated_at  timestamptz not null default now()
    );

    -- Every settlement run: opened before it starts, closed when it ends. A
    -- row left open is a run that died mid-sweep, and the absence of a recent
    -- closed row is a runner that has stopped — neither of which the sweep's
    -- own log can say, because a runner that is not running logs nothing.
    create table if not exists settlement_runs (
      id          bigserial primary key,
      source      text not null,
      started_at  timestamptz not null default now(),
      finished_at timestamptz,
      outcome     text,
      settled     int not null default 0,
      failed      int not null default 0,
      due         int not null default 0,
      detail      jsonb
    );
    create index if not exists settlement_runs_started_at_idx
      on settlement_runs(started_at desc);
    create index if not exists settlement_runs_finished_at_idx
      on settlement_runs(finished_at desc);
  `)

  // (Re)create leaderboard view.
  // PostgreSQL's `CREATE OR REPLACE VIEW` cannot add/rename/reorder columns
  // — it only allows changing the underlying query as long as the column
  // shape is identical. We add columns over time (total_swapped, swap_count,
  // etc.), so we have to DROP first to avoid:
  //   "cannot change name of view column ... to ..."
  // CASCADE so any dependent objects (none today, but be safe) are dropped too.
  //
  // Tolerated: another process may recreate the view between our drop and our
  // create. The definition is this file's, identical in both, so losing that
  // race is harmless — what is not harmless is failing the request that
  // happened to trigger the boot. See the note on ensureSchema.
  await pool.query(`drop view if exists leaderboard_view cascade`)

  // Points formula:
  //   Vault deposits (non-swap): 1× deposited USD + 3× premium earned
  //   Swaps: 0.5× swap volume USD
  await pool.query(`
    create view leaderboard_view as
    select
      address,
      coalesce(sum(case when is_deposit then collateral_usd end), 0) as total_deposited,
      coalesce(sum(case when is_deposit then premium_amount end), 0) as total_premium,
      coalesce(sum(case when subtype = 'swap' then amount end), 0) as total_swapped,
      count(*) filter (where is_deposit) as deposit_count,
      count(*) filter (where subtype = 'swap') as swap_count,
      count(*) filter (where type = 'claim') as claim_count,
      count(*) filter (where type = 'faucet') as faucet_count,
      round(
        coalesce(sum(case when is_deposit then collateral_usd end), 0) +
        3 * coalesce(sum(case when is_deposit then premium_amount end), 0) +
        0.5 * coalesce(sum(case when subtype = 'swap' then amount end), 0)
      ) as points
    from (
      select
        t.address, t.type, t.subtype, t.amount, t.premium_amount,
        (t.type = 'deposit' and (t.subtype is null or t.subtype != 'swap')) as is_deposit,
        ${COLLATERAL_USD_SQL} as collateral_usd
      from transactions t
    ) rows
    group by address
  `).catch((err: any) => {
    // 42P07 = duplicate_table: another instance recreated the view in the gap
    // above. Its definition came from this same file, so the schema is correct
    // either way and there is nothing to do but carry on.
    if (err?.code === '42P07') {
      console.warn('ensureSchema: leaderboard_view created concurrently, continuing')
      return
    }
    throw err
  })

  // Security hardening (idempotent). The app connects as the privileged owner
  // role, which bypasses RLS — but Supabase also exposes a public PostgREST API
  // through the `anon`/`authenticated` roles. Every table here is server-only,
  // so enable RLS (deny-all, no policies) on all public tables and strip those
  // roles' grants (tables + the leaderboard view) so nothing leaks through the
  // public API. Re-applied on every boot so freshly-created tables stay locked.
  await pool.query(`
    do $$
    declare r record;
    begin
      for r in select tablename from pg_tables where schemaname = 'public' loop
        execute format('alter table public.%I enable row level security', r.tablename);
      end loop;
      if exists (select 1 from pg_roles where rolname = 'anon') then
        for r in select tablename from pg_tables where schemaname = 'public' loop
          execute format('revoke all on public.%I from anon', r.tablename);
        end loop;
        execute 'revoke all on public.leaderboard_view from anon';
      end if;
      if exists (select 1 from pg_roles where rolname = 'authenticated') then
        for r in select tablename from pg_tables where schemaname = 'public' loop
          execute format('revoke all on public.%I from authenticated', r.tablename);
        end loop;
        execute 'revoke all on public.leaderboard_view from authenticated';
      end if;
    end $$;
  `)

  global.__pgSchemaReady = true
}
