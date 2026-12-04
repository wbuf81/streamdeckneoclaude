import { describe, it, expect, vi, afterEach } from 'vitest'
import { withTimeout, REQUEST_TIMEOUT_MS } from '../src/net.js'

afterEach(() => {
  vi.useRealTimers()
})

const never = (): Promise<never> => new Promise(() => {})

/** Settles to a tag, so a test can tell "rejected" from "still pending". */
function outcome(p: Promise<unknown>): Promise<string> {
  return p.then(() => 'resolved', (e: unknown) => `rejected:${(e as Error).name}`)
}

describe('withTimeout', () => {
  it('rejects a request whose response never arrives', async () => {
    vi.useFakeTimers()
    const result = outcome(withTimeout(never as never)('https://example.test/a'))
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1)
    // Still pending one millisecond before the deadline.
    expect(await Promise.race([result, Promise.resolve('pending')])).toBe('pending')
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toBe('rejected:TimeoutError')
  })

  it('rejects a request whose BODY never arrives, on the same deadline', async () => {
    vi.useFakeTimers()
    const fetchFn = async () => ({ ok: true, status: 200, json: never, text: never, arrayBuffer: never })
    for (const method of ['json', 'text', 'arrayBuffer'] as const) {
      const res = await withTimeout(fetchFn)('https://example.test/a')
      const result = outcome(res[method]())
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
      expect(await result, method).toBe('rejected:TimeoutError')
    }
  })

  it('gives the headers and the body ONE budget, not one each', async () => {
    vi.useFakeTimers()
    const fetchFn = (): Promise<{ json: () => Promise<never> }> =>
      new Promise((resolve) => setTimeout(() => resolve({ json: never }), 6000))
    const pending = withTimeout(fetchFn)('https://example.test/a')
    await vi.advanceTimersByTimeAsync(6000)
    const result = outcome((await pending).json())
    // 6 s of the 10 s are spent. The body gets the remaining 4 s.
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 6000)
    expect(await result).toBe('rejected:TimeoutError')
  })

  it('aborts the real request, so its socket is released', async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    const fetchFn = (_url: string, init?: Record<string, unknown>): Promise<never> => {
      signal = init?.signal as AbortSignal
      return never()
    }
    const result = outcome(withTimeout(fetchFn)('https://example.test/a', { headers: { A: 'b' } }))
    expect(signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    await result
    expect(signal?.aborted).toBe(true)
  })

  it('passes a normal response through, and leaves no timer behind', async () => {
    vi.useFakeTimers()
    const headers = { get: (name: string) => (name === 'Retry-After' ? '7' : null) }
    const fetchFn = vi.fn(async () => ({
      ok: true, status: 200, headers, json: async () => ({ value: 42 }),
    }))
    const res = await withTimeout(fetchFn)('https://example.test/a', { headers: { A: 'b' } })
    expect(res.ok).toBe(true)
    expect(res.status).toBe(200)
    expect(res.headers.get('Retry-After')).toBe('7')
    expect(await res.json()).toEqual({ value: 42 })
    // The caller's own init survives beside the signal.
    expect(fetchFn.mock.calls[0]).toEqual([
      'https://example.test/a', { headers: { A: 'b' }, signal: expect.any(AbortSignal) },
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('works on a real Response', async () => {
    const fetchFn = async () => new Response('{"value":42}', { status: 201 })
    const res = await withTimeout(fetchFn)('https://example.test/a')
    expect(res.status).toBe(201)
    expect(res.ok).toBe(true)
    expect(await res.json()).toEqual({ value: 42 })
  })

  it('passes a fetch failure through unchanged, and leaves no timer behind', async () => {
    vi.useFakeTimers()
    const fetchFn = async (): Promise<never> => { throw new Error('ENOTFOUND') }
    await expect(withTimeout(fetchFn)('https://example.test/a')).rejects.toThrow('ENOTFOUND')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never puts the URL in the error, because a caller may log it', async () => {
    vi.useFakeTimers()
    const p = withTimeout(never as never)('https://example.test/a?token=SECRET')
    const caught = p.catch((e: unknown) => String(e))
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    const text = await caught
    expect(text).toContain('timed out')
    expect(text).not.toContain('SECRET')
    expect(text).not.toContain('example.test')
  })
})
