import { describe, it, expect } from 'vitest'
import { StocksPage, tileBadge } from '../../src/pages/stocks-page.js'
import { StockMoments, TICK_FLASH_MS, OBSERVATION_GAP_MS } from '../../src/pages/stocks-moments.js'
import { renderKey, probe, KEY_SIZE } from '../../src/render/canvas.js'
import { keyHash, type KeySpec } from '../../src/render/specs.js'
import { theme } from '../../src/render/theme.js'
import type { MarketState, Quote, YearlyState } from '../../src/sources/stocks.js'

/** 2026-08-12 11:46 AM EDT. */
const NOW = 1786549560
const NOW_MS = NOW * 1000
const SIX = ['AAA', 'BBB', 'CCC', 'DDD', 'EEE', 'FFF'] as const

/** Mid-range, mid-year: a quote that has earned no badge. */
function quote(symbol: string, over: Partial<Quote> = {}): Quote {
  return {
    symbol, name: `${symbol} Corp`, price: 100, previousClose: 98, changePercent: 2.04,
    spark: Array.from({ length: 40 }, (_, k) => 98 + 2 * (k / 39)),
    currency: 'USD', asOf: NOW, dayHigh: 102, dayLow: 97,
    week52High: 150, week52Low: 60, volume: 1_000_000,
    ...over,
  }
}

function build(quotes: Map<string, Quote>, marketState: MarketState = 'open') {
  const f = { marketState, quotes, stale: new Set<string>() }
  const source = {
    getSymbols: () => SIX as readonly string[],
    getQuotes: () => f.quotes,
    getStatus: () => 'ok' as const,
    getMarketState: () => f.marketState,
    getNextBoundary: () => null,
    isSymbolStale: (s: string) => f.stale.has(s),
    setVisible: () => {},
    getYearlyState: (): YearlyState => ({ status: 'unknown' }),
    setWatchedSymbol: () => {},
  }
  return { page: new StocksPage(source), f }
}
const boardOf = (first: Quote): Map<string, Quote> => {
  const m = new Map<string, Quote>()
  SIX.forEach((s, i) => m.set(s, i === 0 ? first : quote(s)))
  return m
}

describe('tileBadge', () => {
  const badge = (over: Partial<Quote>, state: MarketState = 'open', stale = false) =>
    tileBadge(quote('AAA', over), state, stale)?.text ?? null

  it('gives nothing to a price in the middle of both ranges', () => {
    expect(badge({})).toBeNull()
  })

  it('marks the day\'s high and low, within 0.05 percent', () => {
    expect(badge({ dayHigh: 100 })).toBe('HI')
    expect(badge({ dayHigh: 100.04 })).toBe('HI')
    expect(badge({ dayHigh: 100.06 })).toBeNull()
    expect(badge({ dayLow: 100 })).toBe('LO')
    expect(badge({ dayLow: 99.96 })).toBe('LO')
    expect(badge({ dayLow: 99.94 })).toBeNull()
  })

  it('ranks the 52-week ends above the day\'s', () => {
    expect(badge({ dayHigh: 100, week52High: 100 })).toBe('52W HI')
    expect(badge({ dayLow: 100, week52Low: 100 })).toBe('52W LO')
  })

  it('waits for 30 minutes of bars before a day range means anything', () => {
    const five = Array.from({ length: 5 }, () => 100)
    expect(badge({ dayHigh: 100, spark: five })).toBeNull()
    expect(badge({ dayHigh: 100, spark: [...five, 100] })).toBe('HI')
    // A 52-week high is a 52-week high at 9:31 too.
    expect(badge({ week52High: 100, spark: five })).toBe('52W HI')
  })

  it.each(['pre', 'post', 'closed', 'unknown'] as const)('gives nothing while the market is %s', (state) => {
    expect(badge({ dayHigh: 100, week52High: 100 }, state)).toBeNull()
  })

  it('gives nothing to a stale quote, an extended-hours price, or an unknown one', () => {
    expect(badge({ dayHigh: 100 }, 'open', true)).toBeNull()
    expect(tileBadge({ ...quote('AAA', { dayHigh: 100 }), shownSession: 'post' }, 'open', false)).toBeNull()
    expect(badge({ price: null, dayHigh: 100 })).toBeNull()
    expect(tileBadge(undefined, 'open', false)).toBeNull()
  })

  it('treats a missing or empty range as no range, never as a high', () => {
    expect(badge({ dayHigh: null, dayLow: null })).toBeNull()
    expect(badge({ dayHigh: 100, dayLow: 100 })).toBeNull()
    expect(badge({ week52High: null, week52Low: null })).toBeNull()
  })
})

describe('the tile: chart, rail and badge', () => {
  const tile = (q: Quote, state: MarketState = 'open'): KeySpec => build(boardOf(q), state).page.render(NOW, NOW_MS).keys[0]!

  it('draws the chart edge to edge, and narrower when the rail is there', () => {
    const key = tile(quote('AAA'))
    expect(key.spark?.bleed).toEqual({ top: 51, right: 12 })
    expect(key.rail).toEqual({ lo: 97, hi: 102, value: 100 })
  })

  it('draws no rail without a real day range, and gives the chart the full width', () => {
    for (const over of [{ dayHigh: null }, { dayLow: null }, { dayHigh: 97, dayLow: 97 }, { dayHigh: 90, dayLow: 97 }]) {
      const key = tile(quote('AAA', over))
      expect(key.rail, JSON.stringify(over)).toBeUndefined()
      expect(key.spark?.bleed).toEqual({ top: 51 })
    }
  })

  it('draws no rail and no badge for an extended-hours price, which can sit outside the day\'s range', () => {
    const q = quote('AAA', {
      dayHigh: 100,
      ext: { session: 'post', price: 105, changePercent: 5, asOf: NOW, spark: [100, 105] },
    })
    const key = tile(q, 'post')
    expect(key.lines?.[3]).toBe('AFTER')
    expect(key.rail).toBeUndefined()
    expect(key.badge).toBeUndefined()
    expect(key.spark?.bleed).toEqual({ top: 54 })
  })

  it('carries the badge the quote earned', () => {
    expect(tile(quote('AAA', { dayHigh: 100 })).badge).toEqual({ text: 'HI', color: theme.green })
    expect(tile(quote('AAA', { dayLow: 100 })).badge).toEqual({ text: 'LO', color: theme.red })
    expect(tile(quote('AAA')).badge).toBeUndefined()
  })

  /** The rows where two renders differ. */
  function changedRows(a: Buffer, b: Buffer): number[] {
    const rows: number[] = []
    for (let y = 0; y < KEY_SIZE; y++) {
      for (let x = 0; x < KEY_SIZE; x++) {
        const p = probe(a, x, y)
        const q = probe(b, x, y)
        if (p[0] !== q[0] || p[1] !== q[1] || p[2] !== q[2]) { rows.push(y); break }
      }
    }
    return rows
  }

  // A short hero draws at the largest size and is the tallest; the widest
  // one steps down. A rising series puts the end dot at the chart's top.
  it.each([
    ['+2.04%', 100, 98], ['−12.34%', 87.66, 100], ['+12.34%', 112.34, 100],
  ] as const)('hero %s: the text rows, the chart, the rail and the badge share no row', (heroText, price, prev) => {
    const q = quote('AAA', {
      price, previousClose: prev, changePercent: ((price - prev) / prev) * 100,
      spark: Array.from({ length: 40 }, (_, k) => prev + (price - prev) * (k / 39)),
      dayHigh: Math.max(price, prev), dayLow: Math.min(price, prev) - 1,
    })
    const key = tile(q)
    expect(key.lines?.[2]).toBe(heroText)
    const full = renderKey(key)
    const blank = (i: number): KeySpec => { const lines = [...key.lines!]; lines[i] = ''; return { ...key, lines } }
    const top = changedRows(full, renderKey(blank(0)))
    const hero = changedRows(full, renderKey(blank(2)))
    const { spark: _s, rail: _r, badge: _b, ...textOnly } = key
    const below = changedRows(full, renderKey(textOnly))
    expect(hero.length).toBeGreaterThan(8)
    expect(below.length).toBeGreaterThan(20)
    expect(Math.min(...hero) - Math.max(...top)).toBeGreaterThanOrEqual(2)
    expect(Math.min(...below) - Math.max(...hero)).toBeGreaterThanOrEqual(2)
  })
})

describe('StockMoments ticks', () => {
  const obs = (m: StockMoments, nowMs: number, price: number | null, stale = false): void => {
    const quotes = new Map([['AAA', quote('AAA', { price })]])
    m.observe({ nowMs, state: 'open', boundary: null, quotes, symbols: ['AAA'], isStale: () => stale })
  }

  it('flashes nothing for the first price it sees', () => {
    const m = new StockMoments()
    obs(m, NOW_MS, 100)
    expect(m.recentTicks.size).toBe(0)
  })

  it('records a change, with its direction, and nothing for an unchanged price', () => {
    const m = new StockMoments()
    obs(m, NOW_MS, 100)
    obs(m, NOW_MS + 1000, 100)
    expect(m.recentTicks.size).toBe(0)
    obs(m, NOW_MS + 2000, 100.5)
    expect(m.recentTicks.get('AAA')).toEqual({ kind: 'up', atMs: NOW_MS + 2000 })
    obs(m, NOW_MS + 2500, 99)
    expect(m.recentTicks.get('AAA')).toEqual({ kind: 'down', atMs: NOW_MS + 2500 })
  })

  it('forgets the tick after one second', () => {
    const m = new StockMoments()
    obs(m, NOW_MS, 100)
    obs(m, NOW_MS + 1000, 101)
    obs(m, NOW_MS + 1000 + TICK_FLASH_MS - 1, 101)
    expect(m.recentTicks.has('AAA')).toBe(true)
    obs(m, NOW_MS + 1000 + TICK_FLASH_MS, 101)
    expect(m.recentTicks.has('AAA')).toBe(false)
  })

  it('does not flash for a change it did not watch happen', () => {
    // The page was hidden, or the Mac slept: the price moved meanwhile.
    const m = new StockMoments()
    obs(m, NOW_MS, 100)
    obs(m, NOW_MS + OBSERVATION_GAP_MS + 1, 105)
    expect(m.recentTicks.size).toBe(0)
    // But the new price is the baseline for the next watched change.
    obs(m, NOW_MS + OBSERVATION_GAP_MS + 1000, 106)
    expect(m.recentTicks.get('AAA')?.kind).toBe('up')
  })

  it('never ticks on a stale quote, and does not use it as a baseline', () => {
    const m = new StockMoments()
    obs(m, NOW_MS, 100)
    obs(m, NOW_MS + 1000, 105, true)
    expect(m.recentTicks.size).toBe(0)
    obs(m, NOW_MS + 2000, 105)
    expect(m.recentTicks.size).toBe(0)
  })

  it('reads the SHOWN price when one is given, not the regular one', () => {
    const m = new StockMoments()
    const regular = new Map([['AAA', quote('AAA', { price: 100 })]])
    const see = (nowMs: number, shownPrice: number): void => m.observe({
      nowMs, state: 'post', boundary: null, quotes: regular, symbols: ['AAA'], isStale: () => false,
      shown: new Map([['AAA', quote('AAA', { price: shownPrice })]]),
    })
    see(NOW_MS, 101)
    see(NOW_MS + 1000, 102)
    expect(m.recentTicks.get('AAA')?.kind).toBe('up')
  })
})

describe('the tile: tick flash', () => {
  function ticked(newPrice: number, state: MarketState = 'open') {
    const quotes = boardOf(quote('AAA'))
    const { page, f } = build(quotes, state)
    const before = page.render(NOW, NOW_MS).keys[0]!
    f.quotes = boardOf(quote('AAA', { price: newPrice }))
    const during = page.render(NOW + 1, NOW_MS + 1000).keys[0]!
    return { page, before, during }
  }

  it('tints the price digits by direction and pulses the end dot, for one second', () => {
    const up = ticked(100.5)
    expect(up.before.lineColors?.[1]).toEqual(theme.textDim)
    expect(up.before.spark?.pulse).toBeUndefined()
    expect(up.during.lineColors?.[1]).toEqual(theme.green)
    expect(up.during.spark?.pulse).toEqual({ startedAtMs: NOW_MS + 1000, nowMs: NOW_MS + 1000 })
    expect(ticked(99.5).during.lineColors?.[1]).toEqual(theme.red)

    const late = up.page.render(NOW + 2, NOW_MS + 1000 + TICK_FLASH_MS).keys[0]!
    expect(late.lineColors?.[1]).toEqual(theme.textDim)
    expect(late.spark?.pulse).toBeUndefined()
  })

  it('touches the price digits and the dot only: the symbol, the hero and the background keep their colours', () => {
    const { during } = ticked(100.5)
    expect(during.lineColors?.[0]).toEqual(theme.text)
    expect(during.lineColors?.[2]).toEqual(theme.green) // the day's direction, as before.
    // The same price on a page that never saw it change: the resting tile.
    const resting = build(boardOf(quote('AAA', { price: 100.5 }))).page.render(NOW + 1, NOW_MS + 1000).keys[0]!
    expect(during.bg).toEqual(resting.bg)
    expect(during.effects).toBeUndefined()
    expect({ ...during, lineColors: resting.lineColors, spark: resting.spark }).toEqual(resting)
  })

  it('flashes for a change in the SHOWN price: after hours, that is the extended one', () => {
    // The regular price never moves here. Only the after-hours trade does.
    const post = (price: number): Map<string, Quote> => boardOf(quote('AAA', {
      ext: { session: 'post', price, changePercent: price - 100, asOf: NOW, spark: [100, price] },
    }))
    const { page, f } = build(post(101), 'post')
    expect(page.render(NOW, NOW_MS).keys[0]!.lineColors?.[1]).toEqual(theme.textDim)
    f.quotes = post(100.5)
    const during = page.render(NOW + 1, NOW_MS + 1000).keys[0]!
    expect(during.lines?.[1]).toBe('100.50')
    expect(during.lineColors?.[1]).toEqual(theme.red)
  })

  it('leaves the other tiles alone', () => {
    const quotes = boardOf(quote('AAA'))
    const { page, f } = build(quotes)
    const before = keyHash(page.render(NOW, NOW_MS).keys[1]!)
    f.quotes = boardOf(quote('AAA', { price: 101 }))
    expect(keyHash(page.render(NOW + 1, NOW_MS + 1000).keys[1]!)).toBe(before)
  })

  it('runs the fast tick while a flash is on, so the ring animates', () => {
    // A closed market crawls at 200 ms. Only the flash can ask for 40.
    const { page } = ticked(100.5, 'closed')
    expect(page.tickMs).toBe(40)
    page.render(NOW + 3, NOW_MS + 1000 + TICK_FLASH_MS)
    expect(page.tickMs).toBe(200)
  })

  it('an idle tile hashes the same on every frame, so the daemon writes nothing', () => {
    const { page } = build(boardOf(quote('AAA')))
    const a = keyHash(page.render(NOW, NOW_MS).keys[0]!)
    const b = keyHash(page.render(NOW + 1, NOW_MS + 1040).keys[0]!)
    expect(b).toBe(a)
  })
})
