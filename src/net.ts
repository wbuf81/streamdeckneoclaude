/**
 * One deadline for every network request the daemon makes.
 *
 * The invariant: **no request can hold a poll loop for longer than the
 * deadline.** Every source schedules its next poll only after the current
 * one settles. A request that never settles therefore stops that source for
 * good. Measured on 2026-12-04 with a fetch that never answers: the stocks
 * source made 2 requests in a simulated hour, held 0 quotes, and did not
 * recover when the page was left and shown again.
 *
 * Node's own `fetch` gives up only after about five minutes, and an injected
 * fetch has no limit at all. So the deadline lives here, in one wrapper that
 * each source applies to whatever fetch it was given. A source cannot forget
 * it at one call site, because the source never holds the unwrapped function.
 *
 * The deadline covers the whole request: the wait for the response AND the
 * read of its body. A server can send headers and then stall the body, which
 * a deadline on the first step alone would miss.
 */

/** Long enough for a slow reply, short enough that one poll interval hides it. */
export const REQUEST_TIMEOUT_MS = 10_000

type FetchFn<R> = (url: string, init?: Record<string, unknown>) => Promise<R>

/** The response methods that read the body. Each one can stall. */
const BODY_METHODS: ReadonlySet<string> = new Set([
  'json', 'text', 'arrayBuffer', 'blob', 'bytes', 'formData',
])

/**
 * Wraps `fetchFn` so that each call rejects with a `TimeoutError` when the
 * response and its body have not both arrived within `timeoutMs`.
 *
 * - It races the deadline itself, so it holds even for a fetch that ignores
 *   the abort signal (a test fake, for example).
 * - It also passes an abort signal, so the real request is cancelled and its
 *   socket is released.
 * - The error message carries no URL, header or body. A caller may log it,
 *   and some requests carry a credential.
 */
export function withTimeout<R extends object>(
  fetchFn: FetchFn<R>, timeoutMs: number = REQUEST_TIMEOUT_MS,
): FetchFn<R> {
  return async (url, init) => {
    const controller = new AbortController()
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`request timed out after ${timeoutMs} ms`)
        err.name = 'TimeoutError'
        reject(err)
        controller.abort(err)
      }, timeoutMs)
      // A pending deadline must not keep the process alive at shutdown.
      timer.unref?.()
    })
    // The deadline can fire after a caller stopped listening: a response
    // whose body nobody read. That must not become an unhandled rejection.
    // The race below also subscribes to it, so this is a second guard for
    // the day that code is restructured.
    deadline.catch(() => {})
    const done = (): void => clearTimeout(timer)

    let res: R
    try {
      res = await Promise.race([fetchFn(url, { ...init, signal: controller.signal }), deadline])
    } catch (e) {
      done()
      throw e
    }

    return new Proxy(res, {
      get(target, prop) {
        // Read with the real response as `this`, never the proxy: a
        // platform object is entitled to reject a receiver it did not make.
        const value: unknown = Reflect.get(target, prop, target)
        if (typeof value !== 'function') return value
        const fn = value as (...args: unknown[]) => unknown
        if (typeof prop === 'string' && BODY_METHODS.has(prop)) {
          return (...args: unknown[]) =>
            Promise.race([
              new Promise((resolve) => resolve(fn.apply(target, args))),
              deadline,
            ]).finally(done)
        }
        return fn.bind(target)
      },
    })
  }
}
