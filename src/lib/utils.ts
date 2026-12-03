
/**
 * A non-negative integer query parameter, or the fallback.
 *
 * Worth a named helper because the obvious inline version is wrong: a missing
 * parameter reads as `null`, and `Number(null)` is 0, which is finite and
 * non-negative and therefore passes every plausible guard. A caller that omits
 * the parameter silently gets a limit of zero instead of its default.
 */
export function intParam(
  params: URLSearchParams,
  name: string,
  fallback: number
): number {
  const raw = params.get(name)
  if (raw === null || raw.trim() === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

export function formatUsdc(amount: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  }).format(amount)
}

/**
 * An amount in an asset's own units.
 *
 * The decimals are a parameter because two decimal places is not a formatting
 * preference, it is a claim about the asset: it reads 0.001 BTC as zero, and a
 * minimum written as "0 BTC" is not a minimum anybody can meet.
 */
export function formatUnits(
  amount: number,
  symbol: string,
  decimals = 2,
): string {
  return `${amount.toLocaleString('en-US', { maximumFractionDigits: decimals })} ${symbol}`
}

/**
 * A strike, at a precision the price justifies.
 *
 * Four decimals is right for an asset that trades under a dollar and absurd for
 * one in the tens of thousands, where it pads every strike on screen with two
 * zeros that mean nothing.
 */
export function formatStrike(price: number): string {
  return price.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: price >= 100 ? 2 : 4,
  })
}

export function formatAPR(apr: number): string {
  return `${apr.toFixed(2)}%`
}

export function isValidStellarAddress(address: unknown): address is string {
  return (
    typeof address === 'string' &&
    address.length === 56 &&
    address.startsWith('G') &&
    /^G[A-Z2-7]{55}$/.test(address)
  )
}

export function formatAddress(address: string): string {
  if (!address) return ''
  return `${address.slice(0, 4)}...${address.slice(-4)}`
}

export function formatExpiry(date: Date): string {
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
}

export function cn(...classes: (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(' ')
}

/**
 * The amount a fill shortcut ("50%", "max") writes into an amount field.
 *
 * Rounded DOWN to the decimals the asset is shown in. Half of a spendable XLM
 * balance is a seven-decimal number, and a field that answers a button press
 * with 4746.1615853 reads as a glitch rather than a shortcut; rounding down
 * also keeps the result inside every bound that produced it, which rounding to
 * nearest does not.
 */
export function fillAmount(
  ceiling: number,
  fraction: number,
  decimals: number,
): number {
  const step = 10 ** decimals
  return Math.floor(ceiling * fraction * step) / step
}

/**
 * The URL, if it is a web address; null otherwise. For links whose text comes
 * from somewhere else — a feed, a record — before they become an `href`. React
 * renders a `javascript:` href as written, and the CSP allows inline script, so
 * one bad item in a third-party feed would run on this origin when clicked.
 */
export function safeHttpUrl(raw: string): string | null {
  try {
    const url = new URL(raw.trim())
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
  } catch {
    return null
  }
}
