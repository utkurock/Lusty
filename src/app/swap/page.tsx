'use client'

import { useMemo, useState } from 'react'
import { ArrowDown, Loader2, Settings2 } from 'lucide-react'
import { useWalletContext } from '@/providers/WalletProvider'
import { useXlmPrice } from '@/hooks/useSpotPrice'
import {
  buildTrustlineTx,
  hasLusdTrustline,
  AssetCode,
  SwapQuote,
} from '@/lib/swap'
import { buildSwapPaymentTx, submitUserTx } from '@/lib/vault'
import { TransactionBuilder } from '@stellar/stellar-sdk'
import { HORIZON_URL, NETWORK_PASSPHRASE } from '@/lib/stellar'

const ASSETS: AssetCode[] = ['XLM', 'LUSD']

export default function SwapPage() {
  const { connected, connect, address, signTransaction, syncAddress } =
    useWalletContext()
  const { price: xlmPrice, loading: priceLoading } = useXlmPrice()

  const [fromAsset, setFromAsset] = useState<AssetCode>('XLM')
  const [toAsset, setToAsset] = useState<AssetCode>('LUSD')
  const [amount, setAmount] = useState('')
  const [slippageBps, setSlippageBps] = useState(50)
  const [showSlippage, setShowSlippage] = useState(false)

  const [submitting, setSubmitting] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const [txError, setTxError] = useState<string | null>(null)

  const parsed = useMemo(() => parseFloat(amount) || 0, [amount])

  // Quote is derived directly from the live XLM/USD spot price streamed from
  // Binance. Stellar testnet has no meaningful DEX liquidity for realistic
  // LUSD pricing, so we quote against the live reference price and submit
  // the classic path payment when the user confirms.
  const quote: SwapQuote | null = useMemo(() => {
    if (parsed <= 0 || fromAsset === toAsset || !xlmPrice) return null

    // Apply a 0.1% protocol-style spread so the rate isn't a perfect peg
    const spread = 0.001
    let destAmount: number
    if (fromAsset === 'XLM' && toAsset === 'LUSD') {
      destAmount = parsed * xlmPrice * (1 - spread)
    } else if (fromAsset === 'LUSD' && toAsset === 'XLM') {
      destAmount = (parsed / xlmPrice) * (1 - spread)
    } else {
      return null
    }

    const minDestAmount = (destAmount * (1 - slippageBps / 10_000)).toFixed(7)

    return {
      source: fromAsset,
      destination: toAsset,
      sourceAmount: parsed.toFixed(7),
      destAmount: destAmount.toFixed(7),
      minDestAmount,
      path: [],
      priceImpactPct: spread * 100,
    }
  }, [parsed, fromAsset, toAsset, xlmPrice, slippageBps])

  const flip = () => {
    setFromAsset(toAsset)
    setToAsset(fromAsset)
    setAmount(quote?.destAmount ?? '')
  }

  const handleSwap = async () => {
    setTxError(null)
    setStatus(null)
    if (!connected || !address) {
      await connect()
      return
    }
    if (!quote) return
    setSubmitting(true)
    try {
      // Which account is the wallet on? Same reason as the earn flow: the swap
      // sends from, and delivers to, one address, and ours is a remembered one.
      const live = await syncAddress()
      if (live && live !== address) {
        setStatus(null)
        setTxError(
          `Your wallet is on a different account now (${live.slice(0, 4)}…${live.slice(-4)}). ` +
            `Nothing was sent. Press again to swap from it.`
        )
        return
      }

      // Ask before paying: can the server price this and cover the payout?
      // The payment below is irreversible, so every reason it could be refused
      // afterwards is worth finding out first.
      const direction: 'xlm_to_lusd' | 'lusd_to_xlm' =
        fromAsset === 'XLM' ? 'xlm_to_lusd' : 'lusd_to_xlm'
      setStatus('Checking the protocol can cover this…')
      const pre = await fetch(
        // The address lets the server check this wallet's XLM credit and the
        // daily outflow cap now, rather than refusing after the LUSD is paid.
        `/api/swap?direction=${direction}&amount=${encodeURIComponent(parsed)}` +
          `&address=${encodeURIComponent(address)}`,
        { cache: 'no-store' }
      )
      const preData = await pre.json().catch(() => null)
      if (!pre.ok || !preData?.ready) {
        throw new Error(
          `${preData?.reason ?? preData?.error ?? 'the swap cannot be completed right now'}. ` +
            `Nothing was sent. Your ${fromAsset} is untouched.`
        )
      }

      // Preflight: if receiving LUSD, make sure the user has a trustline.
      if (toAsset === 'LUSD') {
        const hasTrust = await hasLusdTrustline(address)
        if (!hasTrust) {
          setStatus('Opening LUSD trustline: confirm in wallet')
          const trustXdr = await buildTrustlineTx(address)
          const signedTrust = await signTransaction(trustXdr)
          const tx = TransactionBuilder.fromXDR(signedTrust, NETWORK_PASSPHRASE)
          const res = await fetch(`${HORIZON_URL}/transactions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `tx=${encodeURIComponent(tx.toXDR())}`,
          })
          if (!res.ok) {
            const body = await res.json().catch(() => ({}))
            throw new Error(
              body?.extras?.result_codes?.operations?.[0] ??
                'Trustline submission failed'
            )
          }
        }
      }

      // 1. Build + sign a payment to the distributor (user sends source asset)
      setStatus('Sending payment: confirm in wallet')
      const payXdr = await buildSwapPaymentTx({
        user: address,
        type: fromAsset === 'XLM' ? 'call' : 'put',
        amount: quote.sourceAmount,
      })
      const signedPay = await signTransaction(payXdr)
      const payHash = await submitUserTx(signedPay)

      // 2. Ask the server to verify and send back the destination asset
      setStatus('Confirming swap…')
      const claim = (expectedDestAmount: number) =>
        fetch('/api/swap', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ address, txHash: payHash, direction, sourceAmount: parsed, expectedDestAmount }),
        })
      let swapRes = await claim(parseFloat(quote.destAmount))
      let swapData = await swapRes.json()
      // The rate moved below what was shown. The payment is already in, so the
      // same funding is claimed again at the new amount once the writer agrees;
      // nothing was reserved by the refusal.
      if (swapRes.status === 409 && swapData.code === 'quote_moved' && typeof swapData.destAmount === 'number') {
        const accept = window.confirm(
          `The rate moved: you would receive ${swapData.destAmount.toFixed(4)} ${toAsset} instead of ` +
            `${parseFloat(quote.destAmount).toFixed(4)}. Accept the new amount?`,
        )
        if (accept) {
          swapRes = await claim(swapData.destAmount)
          swapData = await swapRes.json()
        }
      }
      if (!swapRes.ok) {
        // The server puts the label in `error` and the reason in `detail`.
        // Showing only the label turned every failure into the same four
        // characterless words, while the payment that funded the swap had
        // already left the wallet — the one moment the user most needs to be
        // told what happened.
        const detail =
          typeof swapData.detail === 'string'
            ? swapData.detail
            : swapData.detail
              ? JSON.stringify(swapData.detail)
              : null
        const reason = [swapData.error ?? 'Swap failed', detail]
          .filter(Boolean)
          .join(': ')
        throw new Error(
          `${reason}. Your ${fromAsset} has already been sent and is held by the protocol; ` +
            `it has not been lost. Keep this transaction hash: ${payHash}`
        )
      }

      setStatus(`✓ Swapped ${parsed} ${fromAsset} → ${parseFloat(swapData.destAmount).toFixed(4)} ${toAsset}`)
      setAmount('')

      // Tell the leaderboard page (if mounted) to refetch immediately so
      // the user sees their updated volume / rank without waiting for the
      // 2-minute poll cycle.
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('lustyLeaderboardRefresh'))
      }
    } catch (e: any) {
      setTxError(e?.message ?? 'Swap failed')
    } finally {
      setSubmitting(false)
    }
  }

  const rate =
    quote && parsed > 0
      ? (parseFloat(quote.destAmount) / parsed).toFixed(6)
      : null

  return (
    <div className="max-w-content mx-auto px-6 py-10">
      <div className="max-w-xl mx-auto">
        <div className="mb-4 flex items-center justify-between">
          <div>
            <div className="font-mono text-caption text-brand">~/swap</div>
            <h1 className="font-display text-head-lg text-ink mt-1">Swap</h1>
            <p className="font-mono text-caption text-ink-2 mt-1">
              You pay the protocol&apos;s distributor and it sends the other asset back at the live XLM price.
            </p>
          </div>
          <button
            onClick={() => setShowSlippage((v) => !v)}
            className="press p-2 rounded-sm border border-line bg-card hover:bg-raised transition"
            aria-label="Slippage settings"
          >
            <Settings2 size={14} />
          </button>
        </div>

        {showSlippage && (
          <div className="mb-4 light-card rounded-sm p-4 font-mono text-caption">
            <div className="text-ink-2 uppercase tracking-wider mb-2">
              Max slippage
            </div>
            <div className="flex gap-2">
              {[10, 50, 100, 300].map((v) => (
                <button
                  key={v}
                  onClick={() => setSlippageBps(v)}
                  className={
                    'press px-3 py-1.5 rounded-sm border transition ' +
                    (slippageBps === v
                      ? 'bg-inverse text-brand border-ink'
                      : 'bg-card border-line text-ink hover:bg-raised')
                  }
                >
                  {(v / 100).toFixed(2)}%
                </button>
              ))}
            </div>
          </div>
        )}

        {/* From */}
        <div className="light-card rounded-sm p-5">
          <div className="label mb-2">
            You pay
          </div>
          <div className="flex items-center gap-3">
            <input
              type="text"
              inputMode="decimal"
              placeholder="0.00"
              value={amount}
              onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))}
              className="flex-1 bg-transparent text-3xl font-bold text-ink num outline-none min-w-0"
            />
            <AssetPicker value={fromAsset} onChange={setFromAsset} exclude={toAsset} />
          </div>
        </div>

        {/* Flip */}
        <div className="flex justify-center my-[-12px] relative z-10">
          <button
            onClick={flip}
            className="press w-9 h-9 rounded-full border border-line bg-surface text-ink flex items-center justify-center hover:bg-card transition"
            aria-label="Flip direction"
          >
            <ArrowDown size={14} />
          </button>
        </div>

        {/* To */}
        <div className="light-card rounded-sm p-5">
          <div className="label mb-2">
            You receive
          </div>
          <div className="flex items-center gap-3">
            <div className="flex-1 text-3xl font-bold text-ink num min-w-0 truncate">
              {priceLoading && parsed > 0 ? (
                <Loader2 size={20} className="animate-spin text-ink-2" />
              ) : quote ? (
                parseFloat(quote.destAmount).toFixed(toAsset === 'LUSD' ? 4 : 6)
              ) : (
                <span className="text-line">0.00</span>
              )}
            </div>
            <AssetPicker value={toAsset} onChange={setToAsset} exclude={fromAsset} />
          </div>
        </div>

        {/* Quote details */}
        <div className="mt-4 light-card rounded-sm p-4 font-mono text-caption space-y-2">
          <Row label="Rate">
            {rate ? `1 ${fromAsset} ≈ ${rate} ${toAsset}` : '—'}
          </Row>
          <Row label="Minimum received">
            {quote ? `${quote.minDestAmount} ${toAsset}` : '—'}
          </Row>
          <Row label="Max slippage">{(slippageBps / 100).toFixed(2)}%</Row>
          <Row label="Route">
            {quote
              ? quote.path.length === 0
                ? 'direct'
                : `${quote.path.length + 1} hops`
              : '—'}
          </Row>
          <Row label="Price impact">
            {quote ? `${quote.priceImpactPct.toFixed(2)}%` : '—'}
          </Row>
        </div>

        {txError && (
          <div className="notice notice-error mt-3">
            {txError}
          </div>
        )}
        {status && (
          <div className="notice notice-ok mt-3">
            {status}
          </div>
        )}

        <button
          onClick={handleSwap}
          disabled={submitting || (connected && (!quote || parsed <= 0))}
          className="press mt-6 w-full py-4 bg-inverse text-cream font-mono text-body rounded-sm hover:bg-line-2 transition disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
        >
          {submitting && <Loader2 size={14} className="animate-spin" />}
          {!connected
            ? 'Connect wallet to swap'
            : submitting
            ? 'Swapping…'
            : quote
            ? `Swap ${fromAsset} → ${toAsset}`
            : 'Enter an amount'}
        </button>
      </div>
    </div>
  )
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between">
      <span className="text-ink-2 uppercase tracking-wider">{label}</span>
      <span className="text-ink num">{children}</span>
    </div>
  )
}

function AssetPicker({
  value,
  onChange,
  exclude,
}: {
  value: AssetCode
  onChange: (v: AssetCode) => void
  exclude: AssetCode
}) {
  const [open, setOpen] = useState(false)
  return (
    <div className="relative shrink-0">
      <button
        onClick={() => setOpen((v) => !v)}
        className="press flex items-center gap-2 h-10 px-3 rounded-sm border border-line bg-card hover:bg-raised transition font-mono text-body text-ink"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={value === 'XLM' ? '/xlm.png' : '/lusd.png'}
          alt={value}
          className="w-5 h-5 rounded-full"
        />
        {value}
      </button>
      {open && (
        <div className="absolute right-0 top-full mt-1 z-20 min-w-[120px] raised-card py-1">
          {ASSETS.filter((a) => a !== exclude).map((a) => (
            <button
              key={a}
              onClick={() => {
                onChange(a)
                setOpen(false)
              }}
              className={
                'press w-full text-left px-3 py-1.5 font-mono text-caption transition ' +
                (a === value
                  ? 'bg-inverse text-brand'
                  : 'text-ink hover:bg-raised')
              }
            >
              {a}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
