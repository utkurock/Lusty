'use client'

import { useEffect, useState, useCallback, useRef } from 'react'
import { useWalletContext } from '@/providers/WalletProvider'
import { formatAddress } from '@/lib/utils'
import {
  Shield,
  X,
  Users,
  ArrowRightLeft,
  BarChart3,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Activity,
  MessageSquare,
  Star,
  ShieldAlert,
  Hourglass,
} from 'lucide-react'
import { ATTACK_CLASSES, SEVERITY_LABEL, reportRef, type ReportSeverity } from '@/lib/adversarial'
import { explorerTxUrl } from '@/lib/stellar'

type Tab = 'overview' | 'users' | 'transactions' | 'analytics' | 'feedback' | 'reports' | 'payouts'

// An idempotency row reserved and never confirmed (lib/idempotency).
interface UnconfirmedRow {
  actionType: 'deposit' | 'claim' | 'swap'
  sourceHash: string
  payoutHash: string | null
  reservedAt: string
  resolvable: boolean
}

interface Stats {
  totalUsers: number
  totalTransactions: number
  totalDeposited: number
  totalPremium: number
  last24hUsers: number
  last24hTransactions: number
}

interface UserRow {
  address: string
  firstSeen: string
  lastSeen: string
  connectCount: number
  totalDeposited: number
  totalPremium: number
  points: number
  depositCount: number
}

interface TxRow {
  id: number
  address: string
  type: string
  subtype: string | null
  amount: number
  asset: string
  txHash: string | null
  premiumAmount: number | null
  metadata: any
  createdAt: string
}

interface AnalyticsSummary {
  totalEvents: number
  pageViews: number
  uniqueSessions: number
  uniqueVisitors24h: number
  walletConnects: number
  eventsByName: { event: string; count: number }[]
  topPaths: { path: string; count: number }[]
  actions: {
    deposits: number
    claims: number
    faucet: number
    swaps: number
    uniqueDepositors: number
  }
  daily: { day: string; pageViews: number; sessions: number }[]
}

interface FeedbackRow {
  id: number
  address: string | null
  rating: number | null
  category: string | null
  message: string
  path: string | null
  ip: string | null
  createdAt: string
}

interface SecurityReportRow {
  id: number
  severity: ReportSeverity
  attackClass: number | null
  book: string | null
  summary: string
  reproduction: string
  transactions: string | null
  expected: string
  actual: string
  contact: string
  credit: string | null
  address: string | null
  ip: string | null
  createdAt: string
}

const SEVERITY_TONE: Record<ReportSeverity, string> = {
  critical: 'bg-accent-red text-white',
  high: 'bg-accent-red/20 text-accent-red',
  medium: 'bg-brand/20 text-ink',
  low: 'bg-ink-2/15 text-ink-2',
}

interface FeedbackSummary {
  total: number
  avgRating: number | null
  ratedCount: number
}

export function AdminOverlay() {
  const { connected, address, signTransaction } = useWalletContext()
  const [sessionToken, setSessionToken] = useState<string | null>(null)
  const [isAdmin, setIsAdmin] = useState(false)
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<Tab>('overview')
  const [stats, setStats] = useState<Stats | null>(null)
  const [users, setUsers] = useState<UserRow[]>([])
  const [usersTotal, setUsersTotal] = useState(0)
  const [usersPage, setUsersPage] = useState(0)
  const [txs, setTxs] = useState<TxRow[]>([])
  const [txsTotal, setTxsTotal] = useState(0)
  const [txsPage, setTxsPage] = useState(0)
  const [txTypeFilter, setTxTypeFilter] = useState('')
  const [analytics, setAnalytics] = useState<AnalyticsSummary | null>(null)
  const [feedback, setFeedback] = useState<FeedbackRow[]>([])
  const [feedbackTotal, setFeedbackTotal] = useState(0)
  const [feedbackPage, setFeedbackPage] = useState(0)
  const [feedbackSummary, setFeedbackSummary] = useState<FeedbackSummary | null>(null)
  const [reports, setReports] = useState<SecurityReportRow[]>([])
  const [reportsTotal, setReportsTotal] = useState(0)
  const [reportsUrgent, setReportsUrgent] = useState(0)
  const [reportsPage, setReportsPage] = useState(0)
  const [expandedReport, setExpandedReport] = useState<number | null>(null)
  const [unconfirmed, setUnconfirmed] = useState<UnconfirmedRow[]>([])
  const [resolveNote, setResolveNote] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const authInProgress = useRef(false)

  const PAGE_SIZE = 20

  // End the session on the server whenever this one is dropped — the wallet
  // disconnected or switched, or the page went away — instead of leaving a
  // live token behind for the rest of its hour.
  useEffect(() => {
    if (!sessionToken) return
    return () => {
      fetch('/api/admin/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-token': sessionToken },
        body: JSON.stringify({ action: 'logout' }),
        keepalive: true,
      }).catch(() => {})
    }
  }, [sessionToken])

  // Authenticate admin via wallet signature when wallet connects
  useEffect(() => {
    if (!connected || !address || !signTransaction) {
      setIsAdmin(false)
      setSessionToken(null)
      setOpen(false)
      return
    }
    if (authInProgress.current) return
    authInProgress.current = true

    ;(async () => {
      try {
        // Step 1: Request challenge
        const challengeRes = await fetch('/api/admin/auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'challenge', address }),
        })
        if (challengeRes.status === 403) {
          // Not an admin wallet — silently ignore
          setIsAdmin(false)
          return
        }
        const challengeData = await challengeRes.json()
        if (!challengeData.ok) {
          setIsAdmin(false)
          return
        }

        // Step 2: Sign the challenge transaction with wallet
        const signedXdr = await signTransaction(challengeData.xdr)

        // Step 3: Verify signature and get session token
        const verifyRes = await fetch('/api/admin/auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'verify',
            challengeId: challengeData.challengeId,
            signedXdr,
          }),
        })
        const verifyData = await verifyRes.json()
        if (verifyData.ok && verifyData.token) {
          setSessionToken(verifyData.token)
          setIsAdmin(true)
        } else {
          setIsAdmin(false)
        }
      } catch (e: any) {
        // User rejected wallet signing or network error — silently ignore
        setIsAdmin(false)
      } finally {
        authInProgress.current = false
      }
    })()
  }, [connected, address, signTransaction])

  const adminHeaders: Record<string, string> = sessionToken
    ? { 'x-admin-token': sessionToken }
    : {}

  // Fetch users
  const fetchUsers = useCallback(
    (page: number) => {
      if (!sessionToken) return
      setLoading(true)
      fetch(`/api/admin/users?limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`, {
        headers: adminHeaders,
      })
        .then((r) => r.json())
        .then((data) => {
          if (data.ok) {
            setUsers(data.rows)
            setUsersTotal(data.total)
          }
        })
        .catch(() => {})
        .finally(() => setLoading(false))
    },
    [sessionToken]
  )

  // Fetch transactions
  const fetchTxs = useCallback(
    (page: number, type: string) => {
      if (!sessionToken) return
      setLoading(true)
      const params = new URLSearchParams({
        limit: String(PAGE_SIZE),
        offset: String(page * PAGE_SIZE),
      })
      if (type) params.set('type', type)
      fetch(`/api/admin/transactions?${params}`, {
        headers: adminHeaders,
      })
        .then((r) => r.json())
        .then((data) => {
          if (data.ok) {
            setTxs(data.rows)
            setTxsTotal(data.total)
          }
        })
        .catch(() => {})
        .finally(() => setLoading(false))
    },
    [sessionToken]
  )

  // Fetch analytics summary
  const fetchAnalytics = useCallback(() => {
    if (!sessionToken) return
    setLoading(true)
    fetch('/api/admin/analytics', { headers: adminHeaders })
      .then((r) => r.json())
      .then((data) => {
        if (data.ok) setAnalytics(data.summary)
      })
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [sessionToken])

  // Fetch feedback
  const fetchFeedback = useCallback(
    (page: number) => {
      if (!sessionToken) return
      setLoading(true)
      fetch(`/api/admin/feedback?limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`, {
        headers: adminHeaders,
      })
        .then((r) => r.json())
        .then((data) => {
          if (data.ok) {
            setFeedback(data.rows)
            setFeedbackTotal(data.total)
            setFeedbackSummary(data.summary)
          }
        })
        .catch(() => {})
        .finally(() => setLoading(false))
    },
    [sessionToken]
  )

  // Fetch security reports
  const fetchReports = useCallback(
    (page: number) => {
      if (!sessionToken) return
      setLoading(true)
      fetch(`/api/admin/security-reports?limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`, {
        headers: adminHeaders,
      })
        .then((r) => r.json())
        .then((data) => {
          if (data.ok) {
            setReports(data.rows)
            setReportsTotal(data.total)
            setReportsUrgent(data.urgent)
          }
        })
        .catch(() => {})
        .finally(() => setLoading(false))
    },
    [sessionToken]
  )

  // Rows whose payout outcome nobody confirmed
  const fetchUnconfirmed = useCallback(() => {
    if (!sessionToken) return
    setLoading(true)
    fetch('/api/admin/unconfirmed-actions', { headers: adminHeaders })
      .then((r) => r.json())
      .then((data) => {
        if (data.ok) setUnconfirmed(data.rows)
      })
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [sessionToken])

  // A payout with its hash is decided by the ledger; `decision` is only sent
  // where there is nothing to look up, and only after the admin says which.
  const resolveRow = useCallback(
    async (row: UnconfirmedRow, decision?: 'paid' | 'not_paid') => {
      if (!sessionToken) return
      const what =
        decision === 'paid'
          ? 'Mark this as paid? The guard stays and the user cannot be paid again.'
          : decision === 'not_paid'
            ? 'Mark this as NOT paid? The guard is released and the user can send the same funding again.'
            : row.actionType === 'deposit'
              ? 'Release this deposit so its owner can index it again?'
              : 'Look this payout up on the ledger and resolve it by what it says?'
      if (!window.confirm(what)) return
      setResolveNote(null)
      try {
        const res = await fetch('/api/admin/unconfirmed-actions', {
          method: 'POST',
          headers: { ...adminHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({ actionType: row.actionType, sourceHash: row.sourceHash, decision }),
        })
        const data = await res.json().catch(() => null)
        setResolveNote(
          data?.ok
            ? `${row.sourceHash.slice(0, 16)}… ${data.resolution} (${data.basis})`
            : `${row.sourceHash.slice(0, 16)}… ${data?.error ?? `failed (${res.status})`}${data?.ledger ? `; ledger says ${data.ledger}` : ''}`,
        )
      } catch {
        setResolveNote('request failed')
      }
      fetchUnconfirmed()
    },
    [sessionToken, fetchUnconfirmed],
  )

  // Refresh stats when panel opens
  useEffect(() => {
    if (open && sessionToken && tab === 'overview') {
      fetch('/api/admin/stats', { headers: adminHeaders })
        .then((r) => r.json())
        .then((data) => {
          if (data?.ok) setStats(data.stats)
        })
        .catch(() => {})
    }
  }, [open, sessionToken, tab])

  useEffect(() => {
    if (open && tab === 'users') fetchUsers(usersPage)
  }, [open, tab, usersPage, fetchUsers])

  useEffect(() => {
    if (open && tab === 'transactions') fetchTxs(txsPage, txTypeFilter)
  }, [open, tab, txsPage, txTypeFilter, fetchTxs])

  useEffect(() => {
    if (open && tab === 'analytics') fetchAnalytics()
  }, [open, tab, fetchAnalytics])

  useEffect(() => {
    if (open && tab === 'feedback') fetchFeedback(feedbackPage)
  }, [open, tab, feedbackPage, fetchFeedback])

  useEffect(() => {
    if (open && tab === 'reports') fetchReports(reportsPage)
  }, [open, tab, reportsPage, fetchReports])

  useEffect(() => {
    if (open && tab === 'payouts') fetchUnconfirmed()
  }, [open, tab, fetchUnconfirmed])

  // Close on Escape
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  if (!isAdmin) return null

  return (
    <>
      {/* Floating trigger — subtle shield icon, bottom-right above the report button (bottom-6, h-10) */}
      {!open && (
        <button
          onClick={() => setOpen(true)}
          className="press fixed bottom-[4.5rem] right-6 z-50 w-10 h-10 rounded-full bg-inverse text-brand flex items-center justify-center shadow-lg hover:scale-110 transition opacity-60 hover:opacity-100"
          title="Admin panel"
        >
          <Shield size={18} />
        </button>
      )}

      {/* Overlay panel */}
      {open && (
        <>
          {/* Backdrop */}
          <div
            className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm"
            onClick={() => setOpen(false)}
          />

          {/* Panel — slides from right */}
          <div className="scroll-slim fixed top-0 right-0 z-50 h-full w-full max-w-3xl bg-card shadow-2xl overflow-y-auto">
            {/* Header */}
            <div className="sticky top-0 bg-inverse px-6 py-4 flex items-center justify-between z-10">
              <div className="flex items-center gap-3">
                <Shield size={20} className="text-brand" />
                <span className="font-mono text-body text-cream font-semibold">
                  Admin panel
                </span>
              </div>
              <button
                onClick={() => setOpen(false)}
                className="press text-cream/60 hover:text-cream transition"
              >
                <X size={20} />
              </button>
            </div>

            <div className="p-6 space-y-6">
              {/* Tabs */}
              <div className="flex flex-wrap gap-2 font-mono text-body">
                {([
                  { key: 'overview' as Tab, label: 'Overview', icon: BarChart3 },
                  { key: 'analytics' as Tab, label: 'Analytics', icon: Activity },
                  { key: 'users' as Tab, label: 'Users', icon: Users },
                  { key: 'transactions' as Tab, label: 'Transactions', icon: ArrowRightLeft },
                  { key: 'feedback' as Tab, label: 'Feedback', icon: MessageSquare },
                  { key: 'reports' as Tab, label: 'Reports', icon: ShieldAlert },
                  { key: 'payouts' as Tab, label: 'Payouts', icon: Hourglass },
                ]).map(({ key, label, icon: Icon }) => (
                  <button
                    key={key}
                    onClick={() => setTab(key)}
                    className={`press flex items-center gap-2 px-4 py-2 rounded-sm border transition ${
                      tab === key
                        ? 'bg-inverse text-cream border-ink'
                        : 'bg-card text-ink-2 border-line hover:bg-raised'
                    }`}
                  >
                    <Icon size={14} />
                    {label}
                  </button>
                ))}
              </div>

              {/* Overview */}
              {tab === 'overview' && stats && (
                <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                  {[
                    { label: 'Total Users', value: stats.totalUsers.toLocaleString(), color: 'text-ink' },
                    { label: 'Total Transactions', value: stats.totalTransactions.toLocaleString(), color: 'text-ink' },
                    { label: 'Total Deposited', value: `$${stats.totalDeposited.toLocaleString()}`, color: 'text-ink' },
                    { label: 'Total Premium Paid', value: `$${stats.totalPremium.toLocaleString()}`, color: 'text-accent-green' },
                    { label: 'Users (24h)', value: stats.last24hUsers.toLocaleString(), color: 'text-brand' },
                    { label: 'Transactions (24h)', value: stats.last24hTransactions.toLocaleString(), color: 'text-brand' },
                  ].map((s) => (
                    <div key={s.label} className="light-card rounded-sm p-5">
                      <div className="label mb-1">
                        {s.label}
                      </div>
                      <div className={`font-mono text-head-md font-bold ${s.color}`}>{s.value}</div>
                    </div>
                  ))}
                </div>
              )}

              {/* Users */}
              {tab === 'users' && (
                <div className="scroll-slim overflow-x-auto">
                  <div className="min-w-[700px] space-y-2">
                    <div className="label grid grid-cols-[1fr_90px_90px_60px_90px_90px_70px] px-5">
                      <div>wallet</div>
                      <div className="text-right">first seen</div>
                      <div className="text-right">last seen</div>
                      <div className="text-right">visits</div>
                      <div className="text-right">deposited</div>
                      <div className="text-right">premium</div>
                      <div className="text-right">points</div>
                    </div>
                    {loading && (
                      <div className="px-5 py-10 flex justify-center">
                        <Loader2 size={20} className="animate-spin text-ink-2" />
                      </div>
                    )}
                    {!loading && users.map((u) => (
                      <div
                        key={u.address}
                        className="light-card card-interactive grid grid-cols-[1fr_90px_90px_60px_90px_90px_70px] items-center px-5 py-3"
                      >
                        <div className="font-mono text-caption text-ink truncate">
                          {formatAddress(u.address)}
                        </div>
                        <div className="text-right font-mono text-tiny text-ink-2">
                          {new Date(u.firstSeen).toLocaleDateString()}
                        </div>
                        <div className="text-right font-mono text-tiny text-ink-2">
                          {new Date(u.lastSeen).toLocaleDateString()}
                        </div>
                        <div className="text-right num text-caption text-ink-2">
                          {u.connectCount}
                        </div>
                        <div className="text-right num text-caption text-ink">
                          ${u.totalDeposited.toLocaleString()}
                        </div>
                        <div className="text-right num text-caption text-accent-green">
                          ${u.totalPremium.toLocaleString()}
                        </div>
                        <div className="text-right num text-caption font-semibold text-ink">
                          {u.points.toLocaleString()}
                        </div>
                      </div>
                    ))}
                    {!loading && users.length === 0 && (
                      <div className="px-5 py-10 text-center font-mono text-caption text-ink-2">
                        No users yet
                      </div>
                    )}
                  </div>
                  <Pagination page={usersPage} setPage={setUsersPage} total={usersTotal} pageSize={PAGE_SIZE} />
                </div>
              )}

              {/* Transactions */}
              {tab === 'transactions' && (
                <div>
                  <div className="flex items-center gap-3 mb-3">
                    <select
                      value={txTypeFilter}
                      onChange={(e) => {
                        setTxTypeFilter(e.target.value)
                        setTxsPage(0)
                      }}
                      className="font-mono text-caption px-3 py-1.5 rounded-sm border border-line bg-card text-ink"
                    >
                      <option value="">All types</option>
                      <option value="deposit">Deposits</option>
                      <option value="claim">Claims</option>
                      <option value="faucet">Faucet</option>
                    </select>
                  </div>
                  <div className="scroll-slim overflow-x-auto">
                    <div className="min-w-[700px] space-y-2">
                      <div className="label grid grid-cols-[90px_1fr_70px_50px_90px_60px_100px] px-5">
                        <div>time</div>
                        <div>wallet</div>
                        <div>type</div>
                        <div>side</div>
                        <div className="text-right">amount</div>
                        <div>asset</div>
                        <div>tx hash</div>
                      </div>
                      {loading && (
                        <div className="px-5 py-10 flex justify-center">
                          <Loader2 size={20} className="animate-spin text-ink-2" />
                        </div>
                      )}
                      {!loading && txs.map((tx) => (
                        <div
                          key={tx.id}
                          className="light-card card-interactive grid grid-cols-[90px_1fr_70px_50px_90px_60px_100px] items-center px-5 py-3"
                        >
                          <div className="font-mono text-tiny text-ink-2">
                            {new Date(tx.createdAt).toLocaleString('tr-TR', {
                              month: '2-digit',
                              day: '2-digit',
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </div>
                          <div className="font-mono text-caption text-ink truncate">
                            {formatAddress(tx.address)}
                          </div>
                          <div className="font-mono text-caption">
                            <span
                              className={`px-1.5 py-0.5 rounded-sm text-micro uppercase ${
                                tx.type === 'deposit'
                                  ? 'bg-accent-green/15 text-accent-green'
                                  : tx.type === 'claim'
                                  ? 'bg-brand/15 text-brand'
                                  : 'bg-ink-2/15 text-ink-2'
                              }`}
                            >
                              {tx.type}
                            </span>
                          </div>
                          <div className="font-mono text-tiny text-ink-2">
                            {tx.subtype ?? '—'}
                          </div>
                          <div className="text-right num text-caption text-ink">
                            {tx.amount.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                          </div>
                          <div className="font-mono text-tiny text-ink-2">{tx.asset}</div>
                          <div className="font-mono text-tiny text-ink-2 truncate">
                            {tx.txHash ? (
                              <a
                                href={explorerTxUrl(tx.txHash)}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="hover:text-ink underline"
                              >
                                {tx.txHash.slice(0, 8)}...
                              </a>
                            ) : (
                              '—'
                            )}
                          </div>
                        </div>
                      ))}
                      {!loading && txs.length === 0 && (
                        <div className="px-5 py-10 text-center font-mono text-caption text-ink-2">
                          No transactions yet
                        </div>
                      )}
                    </div>
                    <Pagination page={txsPage} setPage={setTxsPage} total={txsTotal} pageSize={PAGE_SIZE} />
                  </div>
                </div>
              )}

              {/* Analytics */}
              {tab === 'analytics' && (
                <div className="space-y-6">
                  {loading && !analytics && (
                    <div className="px-5 py-10 flex justify-center">
                      <Loader2 size={20} className="animate-spin text-ink-2" />
                    </div>
                  )}
                  {analytics && (
                    <>
                      {/* Top-line usage metrics */}
                      <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                        {[
                          { label: 'Page Views', value: analytics.pageViews.toLocaleString(), color: 'text-ink' },
                          { label: 'Unique Sessions', value: analytics.uniqueSessions.toLocaleString(), color: 'text-ink' },
                          { label: 'Visitors (24h)', value: analytics.uniqueVisitors24h.toLocaleString(), color: 'text-brand' },
                          { label: 'Wallet Connects', value: analytics.walletConnects.toLocaleString(), color: 'text-ink' },
                          { label: 'Unique Depositors', value: analytics.actions.uniqueDepositors.toLocaleString(), color: 'text-accent-green' },
                          { label: 'Total Events', value: analytics.totalEvents.toLocaleString(), color: 'text-ink-2' },
                        ].map((s) => (
                          <div key={s.label} className="light-card rounded-sm p-5">
                            <div className="label mb-1">
                              {s.label}
                            </div>
                            <div className={`font-mono text-head-md font-bold ${s.color}`}>{s.value}</div>
                          </div>
                        ))}
                      </div>

                      {/* Daily page views (last 14 days) */}
                      <div className="light-card rounded-sm p-5">
                        <div className="label mb-4">
                          Page views · last 14 days
                        </div>
                        <div className="flex items-end gap-1.5 h-32">
                          {analytics.daily.map((d) => {
                            const max = Math.max(1, ...analytics.daily.map((x) => x.pageViews))
                            const pct = (d.pageViews / max) * 100
                            return (
                              <div key={d.day} className="flex-1 flex flex-col items-center gap-1 group">
                                <div className="relative w-full flex items-end h-full">
                                  <div
                                    className="w-full bg-brand/70 group-hover:bg-brand rounded-t-sm transition"
                                    style={{ height: `${pct}%`, minHeight: d.pageViews > 0 ? '4px' : '0' }}
                                    title={`${d.day}: ${d.pageViews} views, ${d.sessions} sessions`}
                                  />
                                </div>
                                <div className="font-mono text-micro text-ink-2">
                                  {d.day.slice(5)}
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      </div>

                      {/* Action funnel + events split */}
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div className="light-card rounded-sm p-5">
                          <div className="label mb-3">
                            On-chain actions
                          </div>
                          <div className="space-y-2 font-mono text-body">
                            {[
                              { label: 'Deposits', value: analytics.actions.deposits },
                              { label: 'Claims', value: analytics.actions.claims },
                              { label: 'Swaps', value: analytics.actions.swaps },
                              { label: 'Faucet', value: analytics.actions.faucet },
                            ].map((a) => (
                              <div key={a.label} className="flex items-center justify-between">
                                <span className="text-ink-2">{a.label}</span>
                                <span className="num text-ink font-semibold">{a.value.toLocaleString()}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                        <div className="light-card rounded-sm p-5">
                          <div className="label mb-3">
                            Top events
                          </div>
                          <div className="space-y-2 font-mono text-body">
                            {analytics.eventsByName.slice(0, 6).map((e) => (
                              <div key={e.event} className="flex items-center justify-between">
                                <span className="text-ink-2 truncate">{e.event}</span>
                                <span className="num text-ink font-semibold">{e.count.toLocaleString()}</span>
                              </div>
                            ))}
                            {analytics.eventsByName.length === 0 && (
                              <span className="text-ink-2">No events yet</span>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Top paths */}
                      {analytics.topPaths.length > 0 && (
                        <div className="light-card rounded-sm p-5">
                          <div className="label mb-3">
                            Top pages
                          </div>
                          <div className="space-y-2 font-mono text-body">
                            {analytics.topPaths.map((p) => (
                              <div key={p.path} className="flex items-center justify-between">
                                <span className="text-ink-2 truncate">{p.path}</span>
                                <span className="num text-ink font-semibold">{p.count.toLocaleString()}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {/* Feedback */}
              {tab === 'feedback' && (
                <div className="space-y-4">
                  {feedbackSummary && (
                    <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                      <div className="light-card rounded-sm p-5">
                        <div className="label mb-1">
                          Total Feedback
                        </div>
                        <div className="font-mono text-head-md font-bold text-ink">
                          {feedbackSummary.total.toLocaleString()}
                        </div>
                      </div>
                      <div className="light-card rounded-sm p-5">
                        <div className="label mb-1">
                          Avg Rating
                        </div>
                        <div className="font-mono text-head-md font-bold text-brand flex items-center gap-1">
                          {feedbackSummary.avgRating ?? '—'}
                          {feedbackSummary.avgRating !== null && (
                            <Star size={18} className="fill-[#eab308] text-brand" />
                          )}
                        </div>
                      </div>
                      <div className="light-card rounded-sm p-5">
                        <div className="label mb-1">
                          Rated
                        </div>
                        <div className="font-mono text-head-md font-bold text-ink">
                          {feedbackSummary.ratedCount.toLocaleString()}
                        </div>
                      </div>
                    </div>
                  )}

                  <div className="light-card rounded-sm">
                    {loading && (
                      <div className="px-5 py-10 flex justify-center">
                        <Loader2 size={20} className="animate-spin text-ink-2" />
                      </div>
                    )}
                    {!loading && feedback.map((f) => (
                      <div key={f.id} className="light-card px-5 py-4">
                        <div className="flex items-center justify-between mb-1.5">
                          <div className="flex items-center gap-2">
                            {f.rating && (
                              <div className="flex items-center gap-0.5">
                                {Array.from({ length: f.rating }).map((_, i) => (
                                  <Star key={i} size={12} className="fill-[#eab308] text-brand" />
                                ))}
                              </div>
                            )}
                            {f.category && (
                              <span className="label px-1.5 py-0.5 rounded-sm bg-ink-2/15">
                                {f.category}
                              </span>
                            )}
                          </div>
                          <span className="font-mono text-tiny text-ink-2">
                            {new Date(f.createdAt).toLocaleString()}
                          </span>
                        </div>
                        <p className="text-body text-ink whitespace-pre-wrap break-words">{f.message}</p>
                        <div className="font-mono text-tiny text-ink-2 mt-1.5">
                          {f.address ? formatAddress(f.address) : 'anonymous'}
                          {f.path && <span> · {f.path}</span>}
                          {f.ip && <span> · {f.ip}</span>}
                        </div>
                      </div>
                    ))}
                    {!loading && feedback.length === 0 && (
                      <div className="px-5 py-10 text-center font-mono text-caption text-ink-2">
                        No feedback yet
                      </div>
                    )}
                    <Pagination page={feedbackPage} setPage={setFeedbackPage} total={feedbackTotal} pageSize={PAGE_SIZE} />
                  </div>
                </div>
              )}

              {/* Security reports — the adversarial window's private intake */}
              {tab === 'reports' && (
                <div className="space-y-4">
                  <div className="grid grid-cols-2 gap-4">
                    <div className="light-card rounded-sm p-5">
                      <div className="label mb-1">Reports</div>
                      <div className="font-mono text-head-md font-bold text-ink">
                        {reportsTotal.toLocaleString()}
                      </div>
                    </div>
                    <div className="light-card rounded-sm p-5">
                      <div className="label mb-1">Critical / High claimed</div>
                      <div className={`font-mono text-head-md font-bold ${reportsUrgent > 0 ? 'text-accent-red' : 'text-ink'}`}>
                        {reportsUrgent.toLocaleString()}
                      </div>
                    </div>
                  </div>

                  <div className="light-card rounded-sm">
                    {loading && (
                      <div className="px-5 py-10 flex justify-center">
                        <Loader2 size={20} className="animate-spin text-ink-2" />
                      </div>
                    )}
                    {!loading && reports.map((r) => {
                      const expanded = expandedReport === r.id
                      return (
                        <div key={r.id} className="light-card px-5 py-4">
                          <button
                            onClick={() => setExpandedReport(expanded ? null : r.id)}
                            className="w-full text-left"
                          >
                            <div className="flex items-center justify-between mb-1.5 gap-3">
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="font-mono text-tiny text-ink-2">{reportRef(r.id)}</span>
                                <span className={`label px-1.5 py-0.5 rounded-sm ${SEVERITY_TONE[r.severity]}`}>
                                  {SEVERITY_LABEL[r.severity]}
                                </span>
                                {r.attackClass && (
                                  <span className="label px-1.5 py-0.5 rounded-sm bg-ink-2/15 truncate">
                                    {r.attackClass}. {ATTACK_CLASSES[r.attackClass - 1]}
                                  </span>
                                )}
                                {r.book && (
                                  <span className="label px-1.5 py-0.5 rounded-sm bg-ink-2/15">{r.book}</span>
                                )}
                              </div>
                              <span className="font-mono text-tiny text-ink-2 shrink-0">
                                {new Date(r.createdAt).toLocaleString()}
                              </span>
                            </div>
                            <p className="text-body text-ink break-words">{r.summary}</p>
                          </button>
                          {expanded && (
                            <div className="mt-3 space-y-3">
                              {([
                                ['Reproduction', r.reproduction],
                                ['Transactions', r.transactions],
                                ['Expected', r.expected],
                                ['Actual', r.actual],
                              ] as const).map(([label, value]) =>
                                value ? (
                                  <div key={label}>
                                    <div className="label mb-1">{label}</div>
                                    <p className="font-mono text-caption text-ink whitespace-pre-wrap break-words">{value}</p>
                                  </div>
                                ) : null
                              )}
                            </div>
                          )}
                          <div className="font-mono text-tiny text-ink-2 mt-1.5">
                            {r.contact}
                            {r.credit && <span> · credit as {r.credit}</span>}
                            {r.address && <span> · {formatAddress(r.address)}</span>}
                            {r.ip && <span> · {r.ip}</span>}
                          </div>
                        </div>
                      )
                    })}
                    {!loading && reports.length === 0 && (
                      <div className="px-5 py-10 text-center font-mono text-caption text-ink-2">
                        No reports yet
                      </div>
                    )}
                    <Pagination page={reportsPage} setPage={setReportsPage} total={reportsTotal} pageSize={PAGE_SIZE} />
                  </div>
                </div>
              )}

              {/* Payouts — idempotency rows reserved and never confirmed */}
              {tab === 'payouts' && (
                <div className="space-y-4">
                  <p className="font-mono text-caption text-ink-2">
                    Reserved and never confirmed. A payout with a hash is resolved by the ledger. Without one,
                    check the distributor&apos;s payments on the explorer and say which.
                  </p>
                  {resolveNote && (
                    <div className="light-card rounded-sm px-5 py-3 font-mono text-caption text-ink break-words">
                      {resolveNote}
                    </div>
                  )}
                  <div className="light-card rounded-sm">
                    {loading && (
                      <div className="px-5 py-10 flex justify-center">
                        <Loader2 size={20} className="animate-spin text-ink-2" />
                      </div>
                    )}
                    {!loading && unconfirmed.map((r) => {
                      const ledgerDecides = r.actionType === 'swap' && r.payoutHash
                      const adminDecides = !ledgerDecides && r.actionType !== 'deposit'
                      return (
                        <div key={`${r.actionType}:${r.sourceHash}`} className="light-card px-5 py-4 space-y-2">
                          <div className="flex items-center justify-between gap-3">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="label px-1.5 py-0.5 rounded-sm bg-ink-2/15">{r.actionType}</span>
                              {r.actionType === 'swap' ? (
                                <a
                                  href={explorerTxUrl(r.sourceHash)}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="font-mono text-caption text-ink underline truncate"
                                >
                                  {r.sourceHash.slice(0, 16)}…
                                </a>
                              ) : (
                                <span className="font-mono text-caption text-ink truncate">{r.sourceHash}</span>
                              )}
                            </div>
                            <span className="font-mono text-tiny text-ink-2 shrink-0">
                              {new Date(r.reservedAt).toLocaleString()}
                            </span>
                          </div>
                          <div className="font-mono text-tiny text-ink-2">
                            {r.payoutHash ? (
                              <>
                                payout{' '}
                                <a href={explorerTxUrl(r.payoutHash)} target="_blank" rel="noreferrer" className="underline">
                                  {r.payoutHash.slice(0, 16)}…
                                </a>
                              </>
                            ) : r.actionType === 'swap' ? (
                              'no payout hash recorded'
                            ) : (
                              'indexing stopped midway'
                            )}
                          </div>
                          {!r.resolvable ? (
                            <div className="font-mono text-tiny text-ink-2">Too recent: the payout may still land.</div>
                          ) : (
                            <div className="flex flex-wrap gap-2 font-mono text-caption">
                              {adminDecides ? (
                                <>
                                  <button
                                    onClick={() => resolveRow(r, 'paid')}
                                    className="press px-3 py-1.5 rounded-sm border border-line hover:bg-raised"
                                  >
                                    Was paid
                                  </button>
                                  <button
                                    onClick={() => resolveRow(r, 'not_paid')}
                                    className="press px-3 py-1.5 rounded-sm border border-line hover:bg-raised"
                                  >
                                    Was not paid
                                  </button>
                                </>
                              ) : (
                                <button
                                  onClick={() => resolveRow(r)}
                                  className="press px-3 py-1.5 rounded-sm border border-line hover:bg-raised"
                                >
                                  {ledgerDecides ? 'Resolve from ledger' : 'Release for re-index'}
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })}
                    {!loading && unconfirmed.length === 0 && (
                      <div className="px-5 py-10 text-center font-mono text-caption text-ink-2">
                        Nothing unconfirmed
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </>
  )
}

function Pagination({
  page,
  setPage,
  total,
  pageSize,
}: {
  page: number
  setPage: (p: number) => void
  total: number
  pageSize: number
}) {
  if (total <= pageSize) return null
  return (
    <div className="px-5 py-3 flex items-center justify-end gap-3 font-mono text-tiny text-ink-2">
      <button
        onClick={() => setPage(Math.max(0, page - 1))}
        disabled={page === 0}
        className="press w-8 h-8 flex items-center justify-center rounded-sm border border-line bg-card text-ink hover:bg-raised disabled:opacity-30 disabled:cursor-not-allowed transition"
      >
        <ChevronLeft size={14} />
      </button>
      <span className="num">
        {page * pageSize + 1}–{Math.min((page + 1) * pageSize, total)} of {total}
      </span>
      <button
        onClick={() => setPage(Math.min(Math.ceil(total / pageSize) - 1, page + 1))}
        disabled={(page + 1) * pageSize >= total}
        className="press w-8 h-8 flex items-center justify-center rounded-sm border border-line bg-card text-ink hover:bg-raised disabled:opacity-30 disabled:cursor-not-allowed transition"
      >
        <ChevronRight size={14} />
      </button>
    </div>
  )
}
