import { existsSync, readFileSync } from 'fs'
import { describe, expect, it } from 'vitest'
import { underlying, type UnderlyingSymbol } from '../assets'
import { NETWORK } from '../stellar'

// The declared window against the measured one.
// ==============================================
// Each book declares how long its feed serves an expiry's record
// (`oracleHistorySecs`) and the release manifest records how long it did when
// measured. Declared shorter, the monitor pages early; declared longer, the app
// calls a position settleable after its price is gone. So the declaration may
// never reach past the measurement it rests on.

const path = `release/${NETWORK.name}.json`
const manifest = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
const books = Object.entries<any>(manifest?.books ?? {})

describe.skipIf(!manifest)(`declared oracle history on ${NETWORK.name}`, () => {
  it('has a measurement for every book the manifest releases', () => {
    for (const [symbol, book] of books) {
      expect(book.oracleHistory?.servedSecs, `${symbol}'s oracleHistory`).toBeGreaterThan(0)
    }
  })

  it('never declares a window past what the feed was measured to serve', () => {
    for (const [symbol, book] of books) {
      const declared = underlying(symbol as UnderlyingSymbol).oracleHistorySecs
      expect(declared, `${symbol} declares ${declared}s against ${book.oracleHistory.servedSecs}s measured`).toBeLessThanOrEqual(
        book.oracleHistory.servedSecs,
      )
    }
  })
})
