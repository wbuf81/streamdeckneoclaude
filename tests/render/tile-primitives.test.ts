import { describe, it, expect } from 'vitest'
import { renderKey, probe, KEY_SIZE } from '../../src/render/canvas.js'
import { keyHash, type KeySpec, type Rgb } from '../../src/render/specs.js'
import { canonicalKeySpec, SPARK_PULSE_DURATION_MS } from '../../src/render/motion.js'
import { theme } from '../../src/render/theme.js'

/** The primitives the stocks tile gained on 2026-12-04: the edge-to-edge
 * chart, the endpoint pulse, the range rail and the corner badge. */

const RISING = Array.from({ length: 48 }, (_, k) => 100 + k * 0.1)
const FALLING = [...RISING].reverse()

const near = (p: readonly number[], c: Rgb, tol = 60): boolean =>
  Math.abs(p[0]! - c[0]) + Math.abs(p[1]! - c[1]) + Math.abs(p[2]! - c[2]) < tol
const isBg = (p: readonly number[]): boolean => near(p, theme.bg, 12)

/** Pixels in a region that are not the background. A REGION (lesson 22). */
function ink(buf: Buffer, x0: number, y0: number, x1: number, y1: number): number {
  let n = 0
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (!isBg(probe(buf, x, y))) n++
  return n
}
function count(buf: Buffer, c: Rgb, x0: number, y0: number, x1: number, y1: number, tol = 60): number {
  let n = 0
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (near(probe(buf, x, y), c, tol)) n++
  return n
}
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

const line = (over: Partial<NonNullable<KeySpec['spark']>> = {}): KeySpec => ({
  kind: 'gauge', spark: { values: RISING, color: theme.green, style: 'line', ...over },
})

describe('spark bleed', () => {
  it('reaches the left edge and the bottom edge, which the padded spark leaves empty', () => {
    const padded = renderKey(line())
    const bleed = renderKey(line({ bleed: { top: 51 } }))
    // The left margin (columns 0 to 8) and the bottom rows (92 to 95).
    expect(ink(padded, 0, 40, 9, 96)).toBe(0)
    expect(ink(padded, 0, 92, 96, 96)).toBe(0)
    expect(ink(bleed, 0, 40, 9, 96)).toBeGreaterThan(60)
    expect(ink(bleed, 0, 92, 80, 96)).toBeGreaterThan(200)
  })

  it('never paints above `top`, less the end dot\'s halo, for a rising or a falling series', () => {
    for (const values of [RISING, FALLING]) {
      const buf = renderKey(line({ values, bleed: { top: 51 } }))
      // The halo is 5 px around a dot whose centre is at or below `top`.
      expect(ink(buf, 0, 0, 96, 45)).toBe(0)
    }
  })

  it('leaves the `right` gutter free of the line, its fill and its end dot', () => {
    // A rising series is the worst case: the line, the fill and the dot's
    // halo are all at the right end. Columns 88 on belong to the rail.
    const narrow = renderKey(line({ bleed: { top: 51, right: 12 } }))
    expect(ink(narrow, 88, 0, 96, 96)).toBe(0)
    expect(ink(narrow, 70, 50, 84, 96)).toBeGreaterThan(200)
    // Without the gutter the same series does reach those columns.
    const wide = renderKey(line({ bleed: { top: 51 } }))
    expect(ink(wide, 88, 0, 96, 96)).toBeGreaterThan(40)
  })

  it('is ignored for a sliced or full-height chart, which own their own geometry', () => {
    for (const extra of [{ slice: { index: 0, count: 3 } }, { fullHeight: true }]) {
      expect(renderKey(line({ ...extra, bleed: { top: 51 } })).equals(renderKey(line(extra)))).toBe(true)
    }
  })

  it('survives non-finite geometry without a panic', () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      expect(() => renderKey(line({ bleed: { top: bad, right: bad } }))).not.toThrow()
    }
  })
})

describe('spark pulse', () => {
  const at = (elapsed: number, over = {}): KeySpec => line({ bleed: { top: 51 }, pulse: { startedAtMs: 1000, nowMs: 1000 + elapsed }, ...over })
  const idle = line({ bleed: { top: 51 } })

  it('draws a ring and a white core while it runs', () => {
    const still = renderKey(idle)
    const running = renderKey(at(200))
    expect(running.equals(still)).toBe(false)
    // The dot is at the right end of a rising series, near the top.
    expect(count(running, theme.white, 80, 44, 96, 60, 40)).toBeGreaterThan(4)
    expect(count(still, theme.white, 80, 44, 96, 60, 40)).toBe(0)
  })

  it('costs nothing once finished, or before it starts: same hash, same pixels', () => {
    for (const elapsed of [SPARK_PULSE_DURATION_MS, SPARK_PULSE_DURATION_MS + 5000, -40]) {
      expect(keyHash(at(elapsed)), `elapsed ${elapsed}`).toBe(keyHash(idle))
      expect(renderKey(at(elapsed)).equals(renderKey(idle))).toBe(true)
      expect(canonicalKeySpec(at(elapsed)).spark).not.toHaveProperty('pulse')
    }
  })

  it('changes the hash while it runs, so the daemon redraws it (lesson 11)', () => {
    expect(keyHash(at(200))).not.toBe(keyHash(idle))
    expect(keyHash(at(200))).not.toBe(keyHash(at(600)))
    // Inside one 40 ms quantum the frame is the same frame.
    expect(keyHash(at(200))).toBe(keyHash(at(215)))
  })

  it('drops out for a clock that is not a finite number', () => {
    for (const bad of [NaN, Infinity]) {
      const spec = line({ bleed: { top: 51 }, pulse: { startedAtMs: bad, nowMs: bad } })
      expect(keyHash(spec)).toBe(keyHash(idle))
      expect(() => renderKey(spec)).not.toThrow()
    }
  })

  it('stays below the text rows at every step of the pulse', () => {
    // A rising series puts the dot at `top`, the worst case.
    for (let elapsed = 0; elapsed < SPARK_PULSE_DURATION_MS; elapsed += 40) {
      expect(ink(renderKey(at(elapsed)), 0, 0, 96, 41), `elapsed ${elapsed}`).toBe(0)
    }
  })

  it('also runs on the padded line style', () => {
    const padded = line()
    const pulsing = line({ pulse: { startedAtMs: 0, nowMs: 200 } })
    expect(renderKey(pulsing).equals(renderKey(padded))).toBe(false)
  })
})

describe('rail', () => {
  const rail = (value: number, lo = 10, hi = 20): KeySpec => ({ kind: 'gauge', rail: { lo, hi, value } })
  /** The rows of the white tick. */
  const tickRows = (spec: KeySpec): number[] => {
    const buf = renderKey(spec)
    const rows: number[] = []
    for (let y = 0; y < KEY_SIZE; y++) if (count(buf, theme.white, 84, y, 96, y + 1, 30) >= 6) rows.push(y)
    return rows
  }

  it('puts the tick at the top for the high, the bottom for the low, the middle for the middle', () => {
    const top = tickRows(rail(20))
    const mid = tickRows(rail(15))
    const bottom = tickRows(rail(10))
    expect(top.length).toBeGreaterThan(0)
    expect(Math.max(...top)).toBeLessThan(51)
    expect(Math.min(...bottom)).toBeGreaterThan(86)
    expect(mid[0]).toBeGreaterThan(64)
    expect(mid[0]).toBeLessThan(73)
  })

  it('clamps a value outside the range to the nearest end', () => {
    expect(tickRows(rail(99))).toEqual(tickRows(rail(20)))
    expect(tickRows(rail(-99))).toEqual(tickRows(rail(10)))
  })

  it('centres the tick for an empty or inverted range, and survives non-finite input', () => {
    expect(tickRows(rail(5, 10, 10))).toEqual(tickRows(rail(15)))
    expect(tickRows(rail(5, 20, 10))).toEqual(tickRows(rail(15)))
    for (const bad of [NaN, Infinity]) expect(() => renderKey(rail(bad, bad, bad))).not.toThrow()
  })

  it('is red at the bottom and green at the top, inside its own columns only', () => {
    const buf = renderKey(rail(15))
    expect(count(buf, theme.green, 90, 48, 93, 56, 110)).toBeGreaterThan(10)
    expect(count(buf, theme.red, 90, 82, 93, 90, 110)).toBeGreaterThan(10)
    expect(ink(buf, 0, 0, 86, 96)).toBe(0)
  })

  it('is part of the hash (lesson 11)', () => {
    expect(keyHash(rail(15))).not.toBe(keyHash(rail(16)))
    expect(keyHash(rail(15))).not.toBe(keyHash({ kind: 'gauge' }))
  })
})

describe('badge', () => {
  const badge = (text: string, color: Rgb = theme.green, over: Partial<KeySpec> = {}): KeySpec =>
    ({ kind: 'gauge', badge: { text, color }, ...over })

  it('draws in the bottom-left corner only, in its own colour', () => {
    const buf = renderKey(badge('HI'))
    expect(count(buf, theme.green, 6, 80, 40, 92, 80)).toBeGreaterThan(30)
    expect(ink(buf, 0, 0, 96, 79)).toBe(0)
    expect(ink(buf, 60, 0, 96, 96)).toBe(0)
  })

  it('sits on an opaque plate, so the chart under it does not show through', () => {
    // The same badge over nothing and over a red chart: the pill's interior
    // must be the same pixels either way.
    const chart: KeySpec['spark'] = { values: FALLING, color: theme.red, style: 'line', bleed: { top: 51 } }
    const alone = renderKey(badge('HI'))
    const over = renderKey(badge('HI', theme.green, { spark: chart }))
    for (let y = 81; y < 91; y++) {
      for (let x = 7; x < 20; x++) expect(probe(over, x, y), `${x},${y}`).toEqual(probe(alone, x, y))
    }
  })

  it('draws at most 8 characters, and nothing for an empty text', () => {
    expect(renderKey(badge('ABCDEFGHIJKLMNOP')).equals(renderKey(badge('ABCDEFGH')))).toBe(true)
    expect(ink(renderKey(badge('ABCDEFGHIJKLMNOP')), 70, 0, 96, 96)).toBe(0)
    expect(ink(renderKey(badge('')), 0, 0, 96, 96)).toBe(0)
  })

  it('dims with the key', () => {
    const bright = renderKey(badge('HI'))
    const dim = renderKey(badge('HI', theme.green, { dim: true }))
    expect(count(dim, theme.green, 6, 80, 40, 92, 80)).toBeLessThan(count(bright, theme.green, 6, 80, 40, 92, 80))
  })

  it('is part of the hash (lesson 11)', () => {
    expect(keyHash(badge('HI'))).not.toBe(keyHash(badge('LO')))
    expect(keyHash(badge('HI'))).not.toBe(keyHash(badge('HI', theme.red)))
  })
})

describe('the rows the pieces use', () => {
  it('a rail and a badge change nothing above row 46', () => {
    const base = line({ bleed: { top: 51, right: 12 } })
    const full: KeySpec = { ...base, rail: { lo: 1, hi: 2, value: 2 }, badge: { text: '52W HI', color: theme.amber } }
    const rows = changedRows(renderKey(base), renderKey(full))
    expect(rows.length).toBeGreaterThan(10)
    expect(Math.min(...rows)).toBeGreaterThanOrEqual(46)
  })
})
