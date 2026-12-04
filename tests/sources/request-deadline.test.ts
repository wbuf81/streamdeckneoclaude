import { describe, it, expect, vi, afterEach } from 'vitest'
import { REQUEST_TIMEOUT_MS } from '../../src/net.js'
import { StockSource } from '../../src/sources/stocks.js'
import { WeatherSource } from '../../src/sources/weather.js'
import { FootballSource } from '../../src/sources/football.js'
import { SpotifySource } from '../../src/sources/spotify.js'
import type { TeamPair } from '../../src/config.js'

/**
 * The invariant, for EVERY source that reaches the network: a request that
 * never settles cannot stop the source. Each source schedules its next poll
 * only after the current one settles, so one hung request used to end its
 * polling for good.
 *
 * One test per source, on the source's own public entry point, with a fetch
 * that never answers. Break `withTimeout` (make it return `fetchFn`
 * unchanged) and all of these fail: the awaited call never settles.
 */

const never = (): Promise<never> => new Promise(() => {})
const NOW = 1_755_000_000

const TEAMS: TeamPair = [
  { id: 'a', label: 'A', short: 'A', league: 'college-football', espnId: '1', fullName: 'A Team', logoUrl: 'https://example.test/a.png' },
  { id: 'b', label: 'B', short: 'B', league: 'nfl', espnId: '2', fullName: 'B Team', logoUrl: 'https://example.test/b.png' },
]

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** Runs `call` against the clock, and reports whether it settled in time. */
async function settlesWithin(call: () => Promise<unknown>, ms: number): Promise<boolean> {
  vi.useFakeTimers()
  vi.setSystemTime(NOW * 1000)
  let settled = false
  void call().then(() => { settled = true }, () => { settled = true })
  await vi.advanceTimersByTimeAsync(ms)
  return settled
}

describe('a request that never settles cannot stop a source', () => {
  // Several requests can run in sequence inside one refresh, each with its
  // own deadline, so allow a few of them.
  const BUDGET = REQUEST_TIMEOUT_MS * 4

  it('stocks: refresh settles', async () => {
    const src = new StockSource(['AAA', 'BBB'], never as never)
    expect(await settlesWithin(() => src.refresh(), BUDGET)).toBe(true)
  })

  it('weather: refresh settles', async () => {
    const src = new WeatherSource('00000', never as never)
    expect(await settlesWithin(() => src.refresh(), BUDGET)).toBe(true)
  })

  it('football: refresh settles', async () => {
    const src = new FootballSource(TEAMS, never as never)
    expect(await settlesWithin(() => src.refresh(), BUDGET)).toBe(true)
  })

  it('spotify: poll settles', async () => {
    const store = {
      load: () => ({ accessToken: 'x', refreshToken: 'y', expiresAt: NOW + 3600 }),
      save: () => {}, clear: () => {},
    }
    const src = new SpotifySource('cid', store as never, never as never)
    expect(await settlesWithin(() => src.poll(), BUDGET)).toBe(true)
  })

  it('spotify: poll settles when the TOKEN refresh is the request that hangs', async () => {
    // The refresh goes through the global fetch, not the injected one.
    vi.stubGlobal('fetch', never)
    const store = {
      load: () => ({ accessToken: 'x', refreshToken: 'y', expiresAt: NOW - 10 }),
      save: () => {}, clear: () => {},
    }
    const src = new SpotifySource('cid', store as never, never as never)
    expect(await settlesWithin(() => src.poll(), 60_000)).toBe(true)
  })

  it('stocks: one hung symbol does not cost the others their quotes, and polling goes on', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW * 1000)
    const body = {
      chart: { result: [{ meta: { symbol: 'AAA', regularMarketPrice: 5, previousClose: 4, regularMarketTime: NOW } }] },
    }
    const fetchFn = vi.fn((url: string) =>
      url.includes('BBB') ? never() : Promise.resolve({ ok: true, status: 200, json: async () => body }))
    const src = new StockSource(['AAA', 'BBB'], fetchFn as never)
    src.setVisible(true)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    // Measured before the fix: 2 calls and 0 quotes after a whole hour.
    expect(src.getQuotes().get('AAA')?.price).toBe(5)
    expect(fetchFn.mock.calls.length).toBeGreaterThanOrEqual(6)
    await src.stop()
  })
})
