import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { StockSource, parseQuote } from '../../src/sources/stocks.js'

/**
 * A REAL response, captured on 2026-12-04 at 12:57 PM EST with the market
 * open: `chart/MSFT?range=1d&interval=5m&includePrePost=true`. It holds 111
 * bars: 65 pre-market (04:00 to 09:25) and 46 regular (09:30 on), one of
 * them a `null` hole. `regularMarketPrice` is 449.583.
 *
 * The pre-market and after-hours responses were NOT captured: the market was
 * open. The tests for those states cut or extend this real body by
 * timestamp, which is the only thing the parser reads. They prove the
 * classification, not what Yahoo sends in those states.
 */
const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'stocks', 'msft-1d-5m-prepost-open.json')
const REGULAR_START = 1796394600
const REGULAR_END = 1796418000
const POST_END = 1796432400

type Body = {
  chart: { result: [{
    meta: Record<string, unknown>
    timestamp: number[]
    indicators: { quote: [Record<string, (number | null)[]>] }
  }] }
}

function real(): Body {
  return JSON.parse(readFileSync(FIXTURE, 'utf8')) as Body
}

/** The real body, cut to the bars before `t`: what a response holds when the
 * newest bar is older than `t`. */
function cutBefore(t: number): Body {
  const body = real()
  const r = body.chart.result[0]
  const keep = r.timestamp.filter((s) => s < t).length
  r.timestamp = r.timestamp.slice(0, keep)
  for (const k of Object.keys(r.indicators.quote[0])) {
    r.indicators.quote[0][k] = r.indicators.quote[0][k]!.slice(0, keep)
  }
  return body
}

/** The real body with a full regular session's end and `closes` appended as
 * after-hours bars, five minutes apart from the close. */
function withAfterHours(closes: (number | null)[]): Body {
  const body = real()
  const r = body.chart.result[0]
  closes.forEach((c, i) => {
    r.timestamp.push(REGULAR_END + i * 300)
    for (const k of Object.keys(r.indicators.quote[0])) r.indicators.quote[0][k]!.push(c)
  })
  return body
}

afterEach(() => {
  vi.useRealTimers()
})

describe('parseQuote with extended-hours bars', () => {
  it('real open-market body: the spark is the regular session only, and there is no extended quote', () => {
    const q = parseQuote('MSFT', real())!
    // 46 regular bars, one of them a null hole. None of the 65 pre-market bars.
    expect(q.spark).toHaveLength(45)
    expect(q.spark[0]).toBe(456.375) // the 09:30 bar, not the 04:00 one.
    expect(q.spark[q.spark.length - 1]).toBeCloseTo(449.583, 3)
    expect(q.ext).toBeNull()
    // The regular fields are untouched by the flag.
    expect(q.price).toBe(449.583)
    expect(q.previousClose).toBe(467.11)
  })

  it('pre-market: the newest pre-market bar is the extended quote, measured from the last regular price', () => {
    const q = parseQuote('MSFT', cutBefore(REGULAR_START))!
    expect(q.spark).toEqual([]) // no regular bar exists yet today.
    expect(q.ext?.session).toBe('pre')
    expect(q.ext?.price).toBe(458.28) // the 09:25 bar.
    expect(q.ext?.asOf).toBe(REGULAR_START - 300)
    expect(q.ext?.spark).toHaveLength(65)
    expect(q.ext?.changePercent).toBeCloseTo(((458.28 - 449.583) / 449.583) * 100, 6)
    // The day's own change still comes from the regular fields.
    expect(q.changePercent).toBeCloseTo(((449.583 - 467.11) / 467.11) * 100, 6)
  })

  it('after-hours: the newest after-hours bar is the extended quote, and its spark continues the day', () => {
    const q = parseQuote('MSFT', withAfterHours([450, null, 452.5]))!
    expect(q.spark).toHaveLength(45) // the regular session, unchanged.
    expect(q.ext?.session).toBe('post')
    expect(q.ext?.price).toBe(452.5)
    expect(q.ext?.asOf).toBe(REGULAR_END + 600)
    expect(q.ext?.spark).toHaveLength(47) // 45 regular + the 2 non-null after-hours bars.
    expect(q.ext?.spark.slice(-2)).toEqual([450, 452.5])
    expect(q.ext?.changePercent).toBeCloseTo(((452.5 - 449.583) / 449.583) * 100, 6)
  })

  it('counts an after-hours point that sits exactly on the window end', () => {
    const body = withAfterHours([450])
    body.chart.result[0].timestamp[body.chart.result[0].timestamp.length - 1] = POST_END
    expect(parseQuote('MSFT', body)!.ext?.price).toBe(450)
  })

  it('classifies by tradingPeriods, the day the BARS cover, not by currentTradingPeriod', () => {
    // A weekend response: the bars are Friday's, and `currentTradingPeriod`
    // already names Monday. Classifying by the latter would empty the spark
    // for the whole weekend.
    const body = real()
    const meta = body.chart.result[0].meta
    const shift = 3 * 86400
    const cur = meta.currentTradingPeriod as Record<string, { start: number; end: number }>
    for (const k of ['pre', 'regular', 'post']) {
      cur[k]!.start += shift
      cur[k]!.end += shift
    }
    expect(parseQuote('MSFT', body)!.spark).toHaveLength(45)
  })

  it('accepts the plain tradingPeriods shape, a bare list of regular windows', () => {
    const body = real()
    body.chart.result[0].meta.tradingPeriods = [[{ start: REGULAR_START, end: REGULAR_END }]]
    const q = parseQuote('MSFT', body)!
    expect(q.spark).toHaveLength(45)
    expect(q.ext).toBeNull() // no pre or post window was reported, so nothing is one.
  })

  it.each([
    ['no tradingPeriods', (b: Body) => { delete b.chart.result[0].meta.tradingPeriods }],
    ['no timestamps', (b: Body) => { delete (b.chart.result[0] as Record<string, unknown>).timestamp }],
    ['timestamps shorter than the closes', (b: Body) => { b.chart.result[0].timestamp.pop() }],
    ['tradingPeriods with no usable regular window', (b: Body) => {
      b.chart.result[0].meta.tradingPeriods = { pre: [[{ start: 1, end: 2 }]], regular: [[{ start: 'x' }]], post: [] }
    }],
  ])('cannot classify (%s): keeps every close and claims no session', (_name, damage) => {
    const body = real()
    damage(body)
    const q = parseQuote('MSFT', body)!
    expect(q.spark).toHaveLength(110) // all 111 bars less the null hole.
    expect(q.ext).toBeNull()
  })

  it('gives a null extended change, never NaN, when the regular price is unknown', () => {
    const body = cutBefore(REGULAR_START)
    delete body.chart.result[0].meta.regularMarketPrice
    const q = parseQuote('MSFT', body)!
    expect(q.ext?.price).toBe(458.28)
    expect(q.ext?.changePercent).toBeNull()
  })
})

describe('StockSource with extended hours', () => {
  const respond = (body: unknown) => async (_url: string) => ({ ok: true, status: 200, json: async () => body })

  it('asks for the extended-hours bars on the intraday request only', async () => {
    const fetchFn = vi.fn(respond(real()))
    const src = new StockSource(['MSFT'], fetchFn as never, () => REGULAR_START + 60)
    await src.refresh()
    expect(fetchFn.mock.calls[0]![0]).toContain('range=1d&interval=5m&includePrePost=true')
    src.requestYearly('MSFT')
    expect(fetchFn.mock.calls[1]![0]).toContain('range=1y&interval=1d')
    expect(fetchFn.mock.calls[1]![0]).not.toContain('includePrePost')
  })

  it('hands out a copy of the extended spark, so a caller cannot change the cache', async () => {
    const src = new StockSource(['MSFT'], respond(cutBefore(REGULAR_START)) as never, () => REGULAR_START - 60)
    await src.refresh()
    const first = src.getQuotes().get('MSFT')!
    first.ext!.spark.length = 0
    first.ext!.price = -1
    const second = src.getQuotes().get('MSFT')!
    expect(second.ext!.spark).toHaveLength(65)
    expect(second.ext!.price).toBe(458.28)
  })

  it.each([
    ['pre-market', REGULAR_START - 3600],
    ['after-hours', REGULAR_END + 3600],
  ])('polls every minute in %s, because the board shows those prices', async (_name, at) => {
    vi.useFakeTimers()
    vi.setSystemTime(at * 1000)
    const fetchFn = vi.fn(respond(real()))
    const src = new StockSource(['MSFT'], fetchFn as never)
    src.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    // One a minute. At the old closed-market rate this would still be 1.
    expect(fetchFn.mock.calls.length).toBeGreaterThanOrEqual(5)
    await src.stop()
  })

  it('still polls every 15 minutes when the market is closed', async () => {
    vi.useFakeTimers()
    vi.setSystemTime((POST_END + 3600) * 1000) // 9 PM, after every window.
    const fetchFn = vi.fn(respond(real()))
    const src = new StockSource(['MSFT'], fetchFn as never)
    src.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    await src.stop()
  })
})
