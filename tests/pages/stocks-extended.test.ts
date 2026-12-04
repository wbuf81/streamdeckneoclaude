import { describe, it, expect } from 'vitest'
import { StocksPage, shownQuote, shownQuotes, breadth } from '../../src/pages/stocks-page.js'
import { renderKey, probe, KEY_SIZE } from '../../src/render/canvas.js'
import type { KeySpec } from '../../src/render/specs.js'
import type { ExtendedQuote, MarketState, Quote, YearlyState } from '../../src/sources/stocks.js'

/** 2026-08-12 15:46 UTC = 11:46 AM EDT. The fake source reports whatever
 * market state a test sets, so the wall time only fixes the Eastern DAY. */
const NOW = 1786549560
const NOW_MS = NOW * 1000
const DAY = 86400

const SIX = ['AAA', 'BBB', 'CCC', 'DDD', 'EEE', 'FFF'] as const

function ext(session: 'pre' | 'post', price: number, base = 100, over: Partial<ExtendedQuote> = {}): ExtendedQuote {
  return {
    session, price, changePercent: ((price - base) / base) * 100, asOf: NOW - 60,
    spark: Array.from({ length: 30 }, (_, k) => base + (price - base) * (k / 29)),
    ...over,
  }
}

/** A regular-session quote: closed at 100, up 2 % on the day from 98.04. */
function quote(symbol: string, over: Partial<Quote> = {}): Quote {
  return {
    symbol, name: `${symbol} Corp`, price: 100, previousClose: 100 / 1.02, changePercent: 2,
    spark: Array.from({ length: 78 }, (_, k) => 98 + 2 * (k / 77)),
    currency: 'USD', asOf: NOW - 3600, dayHigh: 101, dayLow: 97,
    week52High: 150, week52Low: 60, volume: 1_000_000,
    ...over,
  }
}

function build(quotes: Map<string, Quote>, marketState: MarketState) {
  const f = { marketState, quotes }
  const source = {
    getSymbols: () => SIX as readonly string[],
    getQuotes: () => f.quotes,
    getStatus: () => 'ok' as const,
    getMarketState: () => f.marketState,
    getNextBoundary: () => null,
    isSymbolStale: () => false,
    setVisible: () => {},
    getYearlyState: (): YearlyState => ({ status: 'unknown' }),
    setWatchedSymbol: () => {},
  }
  return { page: new StocksPage(source), f }
}

/** Every symbol up 2 % on the day and DOWN 3 % after hours, except DDD,
 * which has not traded since the close. */
function board(session: 'pre' | 'post'): Map<string, Quote> {
  const m = new Map<string, Quote>()
  for (const s of SIX) m.set(s, quote(s, s === 'DDD' ? {} : { ext: ext(session, 97) }))
  return m
}

describe('shownQuote', () => {
  const q = quote('AAA', { ext: ext('post', 97) })

  it('shows the extended trade while the market is in that same session, today', () => {
    const shown = shownQuote(q, 'post', NOW_MS)
    expect(shown.shownSession).toBe('post')
    expect(shown.price).toBe(97)
    expect(shown.changePercent).toBeCloseTo(-3, 6)
    expect(shown.spark).toEqual(q.ext!.spark)
    expect(shown.asOf).toBe(q.ext!.asOf)
    // The baseline of the shown move is the regular close, not yesterday's.
    expect(shown.previousClose).toBe(100)
  })

  it.each(['open', 'closed', 'unknown', 'pre'] as const)(
    'shows the regular quote, untouched, when the market state is %s', (state) => {
      expect(shownQuote(q, state, NOW_MS)).toBe(q)
    })

  it('does not replay an extended trade from another day', () => {
    // A quote kept across an outage: yesterday's after-hours, today's state.
    const old = quote('AAA', { ext: ext('post', 97, 100, { asOf: NOW - DAY }) })
    expect(shownQuote(old, 'post', NOW_MS)).toBe(old)
  })

  it('shows the regular quote when there is no extended trade at all', () => {
    for (const none of [quote('AAA'), quote('AAA', { ext: null })]) {
      expect(shownQuote(none, 'post', NOW_MS)).toBe(none)
    }
  })

  it('shows the regular quote when the regular price is unknown, so a press and a tile agree', () => {
    const noPrice = quote('AAA', { price: null, changePercent: null, ext: ext('post', 97) })
    expect(shownQuote(noPrice, 'post', NOW_MS)).toBe(noPrice)
  })

  it('never changes the quote it was given', () => {
    const before = JSON.stringify(q)
    shownQuote(q, 'post', NOW_MS)
    expect(JSON.stringify(q)).toBe(before)
  })
})

describe('the grid in extended hours', () => {
  it.each([['pre', 'PRE'], ['post', 'AFTER']] as const)(
    '%s: a tile shows the extended price and move, and says which session it is', (session, caption) => {
      const { page } = build(board(session), session)
      const tile = page.render(NOW, NOW_MS).keys[0]!
      expect(tile.lines).toEqual(['AAA', '97.00', '−3.00%', caption])
    })

  it('a symbol with no trade this session keeps its regular numbers and carries no caption', () => {
    const { page } = build(board('post'), 'post')
    const tile = page.render(NOW, NOW_MS).keys[3]! // DDD
    expect(tile.lines).toEqual(['DDD', '100.00', '+2.00%'])
  })

  it('shows no caption and the regular numbers while the market is open', () => {
    const { page } = build(board('post'), 'open')
    expect(page.render(NOW, NOW_MS).keys[0]!.lines).toEqual(['AAA', '100.00', '+2.00%'])
  })

  it('the breadth key, the strip and the tape count the same numbers the tiles show', () => {
    const { page } = build(board('post'), 'post')
    const frame = page.render(NOW, NOW_MS)
    // Five tiles show −3 %, one shows +2 %. On the regular numbers it would
    // be six up and none down.
    expect(frame.keys[6]!.lines!.slice(1, 3)).toEqual(['▲1', '▼5'])
    expect(frame.strip.lines[1]).toBe('1 up · 5 down')
    const tape = frame.strip.tape!.segments.map((s) => s.text)
    expect(tape).toContain('AAA 97.00 −3.00%')
    expect(tape).toContain('DDD 100.00 +2.00%')
    expect(breadth(shownQuotes(board('post'), 'post', NOW_MS).values())).toEqual({ up: 1, down: 5, counted: 6 })
  })

  it('the peek face stays on the regular session: its range and volume are the day\'s', () => {
    const { page } = build(board('post'), 'post')
    page.onKeyPress(0)
    const peek = page.render(NOW, NOW_MS).keys[0]!
    expect(peek.lines!.slice(0, 3)).toEqual(['AAA', '100.00', 'DAY RANGE'])
    expect(peek.range?.value).toBe(100)
  })

  it('the closing summary reports the DAY, not the minutes since the close', () => {
    const quotes = board('post')
    quotes.set('BBB', quote('BBB', { changePercent: 5, price: 105, previousClose: 100, ext: ext('post', 90, 105) }))
    const { page, f } = build(quotes, 'open')
    page.render(NOW, NOW_MS) // watched open …
    f.marketState = 'post'
    page.render(NOW + 1, NOW_MS + 1000) // … and watched it close: the bell.
    // Past the 4 s bell banner, inside the 10-minute summary, which shows
    // WORST and BEST in turn, 4 s each. BBB was the day's best at +5 %;
    // after hours it is the worst, at −14 %. The day's worst is any +2 %.
    expect(page.render(NOW + 6, NOW_MS + 6000).strip.lines[0]).toBe('CLOSED · WORST AAA +2.00%')
    expect(page.render(NOW + 9, NOW_MS + 9000).strip.lines[0]).toBe('CLOSED · BEST BBB +5.00%')
  })
})

describe('the detail view in extended hours', () => {
  function openDetail(marketState: MarketState) {
    const { page } = build(board('post'), marketState)
    page.onKeyPress(0)
    page.render(NOW, NOW_MS)
    page.onKeyPress(0)
    return page.render(NOW, NOW_MS)
  }

  it('keeps the regular close on the hero, and puts the extended trade on the strip, labelled', () => {
    const frame = openDetail('post')
    expect(frame.keys[0]!.lines!.slice(0, 3)).toEqual(['AAA', '100.00', '+2.00%'])
    expect(frame.strip.lines[1]).toBe('AFTER HOURS 97.00 −3.00%')
  })

  it('shows the plain state line when the session does not match', () => {
    expect(openDetail('open').strip.lines[1]).toMatch(/^MARKET OPEN · /)
  })
})

describe('the session caption has its own rows on the tile (lesson 14)', () => {
  /** The rows where two renders differ: the ink of whatever changed. */
  function changedRows(a: Buffer, b: Buffer): number[] {
    const rows: number[] = []
    for (let y = 0; y < KEY_SIZE; y++) {
      for (let x = 0; x < KEY_SIZE; x++) {
        const p = probe(a, x, y)
        const q = probe(b, x, y)
        if (p[0] !== q[0] || p[1] !== q[1] || p[2] !== q[2]) {
          rows.push(y)
          break
        }
      }
    }
    return rows
  }

  // The widest hero the tile is sized for, in both directions: a falling
  // series inks the bottom of the spark band and a rising one the top, and
  // the top is the edge the caption sits against. Then a short hero, which
  // draws at the largest size and so is the TALLEST one.
  it.each([
    ['pre', 87.66, '−12.34%'], ['pre', 112.34, '+12.34%'], ['pre', 103, '+3.00%'],
    ['post', 87.66, '−12.34%'], ['post', 112.34, '+12.34%'], ['post', 103, '+3.00%'],
  ] as const)('%s at %d: hero, caption and spark do not share a row', (session, price, heroText) => {
    const quotes = board(session)
    quotes.set('AAA', quote('AAA', { ext: ext(session, price) }))
    const { page } = build(quotes, session)
    const tile = page.render(NOW, NOW_MS).keys[0]!
    expect(tile.lines![2]).toBe(heroText)

    const without = (index: number): KeySpec => {
      const lines = [...tile.lines!]
      lines[index] = ''
      return { ...tile, lines }
    }
    const full = renderKey(tile)
    const top = changedRows(full, renderKey(without(0)))
    const hero = changedRows(full, renderKey(without(2)))
    const caption = changedRows(full, renderKey(without(3)))
    const { spark: _spark, ...noSpark } = tile
    const spark = changedRows(full, renderKey(noSpark))

    expect(hero.length).toBeGreaterThan(5)
    expect(caption.length).toBeGreaterThan(3)
    expect(spark.length).toBeGreaterThan(5)
    // At least one clear row between each pair.
    expect(Math.min(...hero) - Math.max(...top)).toBeGreaterThanOrEqual(2)
    expect(Math.min(...caption) - Math.max(...hero)).toBeGreaterThanOrEqual(2)
    expect(Math.min(...spark) - Math.max(...caption)).toBeGreaterThanOrEqual(2)
  })
})
