import { createServer, type Server } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync, unlinkSync, mkdirSync, chmodSync } from 'node:fs'
import { dirname } from 'node:path'
import { execFile } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import { paths } from '../paths.js'
import { log } from '../log.js'
import { withTimeout } from '../net.js'

/** The deadline for one token request. See `postForm`. */
const TOKEN_TIMEOUT_MS = 30_000
export const AUTH_PORT = 8888
/** Spotify allows plain HTTP only on a loopback IP. It rejects `localhost`. */
export const REDIRECT_URI = `http://127.0.0.1:${AUTH_PORT}/callback`
export const SCOPES = [
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-read-currently-playing',
]

const TOKEN_URL = 'https://accounts.spotify.com/api/token'
const AUTHORIZE_URL = 'https://accounts.spotify.com/authorize'

export interface Tokens {
  accessToken: string
  refreshToken: string
  /** Unix seconds. */
  expiresAt: number
}

/** Makes a PKCE code verifier of 64 unreserved characters. */
export function makeVerifier(): string {
  return randomBytes(48).toString('base64url').slice(0, 64)
}

/** Derives the S256 code challenge from a verifier. */
export function challengeFor(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

export function buildAuthUrl(
  clientId: string,
  redirectUri: string,
  challenge: string,
  state: string,
): string {
  const u = new URL(AUTHORIZE_URL)
  u.searchParams.set('client_id', clientId)
  u.searchParams.set('response_type', 'code')
  u.searchParams.set('redirect_uri', redirectUri)
  u.searchParams.set('code_challenge_method', 'S256')
  u.searchParams.set('code_challenge', challenge)
  u.searchParams.set('state', state)
  u.searchParams.set('scope', SCOPES.join(' '))
  return u.toString()
}

/** Turns a token response into absolute-expiry `Tokens`. */
export function parseTokenResponse(
  body: Record<string, unknown>,
  previousRefresh: string,
  now: number,
): Tokens {
  const accessToken = body.access_token
  if (typeof accessToken !== 'string' || !accessToken) {
    // C1: never embed the response body (or any fragment of it) here. A
    // token-endpoint body can carry a rotated `refresh_token` even when
    // `access_token` is absent, and this error travels straight to
    // `spotify.ts`'s `log.once`, which appends it to `deckd.log`. The
    // invariant this closes: no function in the auth path may put a
    // token-endpoint response body, or any substring of one, into a string a
    // caller could log. A short, fixed description carries everything a
    // reader needs to diagnose this.
    throw new Error('Spotify token endpoint response has no usable access token')
  }
  const refresh = typeof body.refresh_token === 'string' ? body.refresh_token : previousRefresh
  if (!refresh) {
    throw new Error('token response has no refresh token')
  }
  const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : 3600
  return { accessToken, refreshToken: refresh, expiresAt: now + expiresIn }
}

/** Stores the tokens on disk with mode 0600. */
export class TokenStore {
  constructor(private readonly file: string = paths.spotifyFile) {}

  load(): Tokens | null {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Tokens>
      if (!raw.accessToken || !raw.refreshToken) return null
      return {
        accessToken: raw.accessToken,
        refreshToken: raw.refreshToken,
        expiresAt: typeof raw.expiresAt === 'number' ? raw.expiresAt : 0,
      }
    } catch {
      return null
    }
  }

  save(t: Tokens): void {
    // The `mode` option applies only when the call creates the target. An
    // existing directory or file keeps its old permissions, and no error
    // reports it. So chmod both without a condition. This file holds a
    // refresh token.
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    chmodSync(dirname(this.file), 0o700)
    writeFileSync(this.file, JSON.stringify(t), { mode: 0o600 })
    chmodSync(this.file, 0o600)
  }

  clear(): void {
    try {
      unlinkSync(this.file)
    } catch {
      // Already absent. Nothing to do.
    }
  }
}

async function postForm(
  body: URLSearchParams,
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, unknown>> {
  // The deadline from `src/net.ts`. A token refresh runs inside the Spotify
  // poll loop, so a refresh that never settles would stop that loop. The
  // limit is longer here than for a read: Spotify rotates the refresh token,
  // so abandoning a slow reply that did succeed would lose the new token.
  const timed = withTimeout(
    (url: string, init?: Record<string, unknown>) => fetchImpl(url, init as RequestInit),
    TOKEN_TIMEOUT_MS,
  )
  const res = await timed(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  })
  let parsed: Record<string, unknown>
  try {
    parsed = (await res.json()) as Record<string, unknown>
  } catch (e) {
    // I6: `res.json()`'s own `SyntaxError` message can embed a fragment of
    // the body it failed to parse (undici's shape is `Unexpected token 'x',
    // "...{"access_to"... is not valid JSON`) — and the body here is a token
    // response. Same class C1 closes above and the same guard `codex.ts`
    // already uses for its own `JSON.parse` failures: name the failure kind,
    // never quote the error's own message.
    const detail = e instanceof SyntaxError ? 'malformed JSON' : 'response body could not be read'
    throw new Error(`Spotify token endpoint returned invalid JSON: ${detail}`)
  }
  if (res.ok === false) {
    const code = typeof parsed.error === 'string' ? `: ${parsed.error}` : ''
    throw new Error(`Spotify token endpoint returned HTTP ${res.status}${code}`)
  }
  return parsed
}

/** Exchanges a refresh token for a new access token. */
export async function refreshTokens(
  clientId: string,
  refreshToken: string,
  now: () => number = () => Math.floor(Date.now() / 1000),
): Promise<Tokens> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
  })
  return parseTokenResponse(await postForm(body), refreshToken, now())
}

/**
 * Closes the loopback server AND destroys any connections already open on
 * it. `close()` alone only stops the server accepting NEW connections — an
 * EXISTING one (the browser's keep-alive socket on the callback response)
 * stays open and keeps the event loop alive. Measured on the live process
 * with `lsof`: after a successful authorization, the browser held an
 * `ESTABLISHED` socket back to this server long after `close()` ran, so the
 * process never exited on its own. `closeAllConnections()` (Node 18.2+)
 * destroys it immediately, on every settle path: success, error, state
 * mismatch, bind failure, and timeout.
 */
function closeServer(server: Server): void {
  server.close()
  server.closeAllConnections()
}

/** Opens the URL in the default browser, macOS-style. A failed open is fine, because the URL is also printed to the terminal. */
function defaultOpenUrl(url: string): void {
  execFile('/usr/bin/open', [url], () => {
    // A failure here is fine. The user has the URL printed above.
  })
}

export interface RunAuthFlowOptions {
  /** The port to bind the loopback listener on. Defaults to `AUTH_PORT`. A test passes `0` for an OS-assigned port, so it never binds 8888. */
  port?: number
  /** Opens the authorize URL. Defaults to macOS's `open`. A test injects a fake, so no real browser opens. */
  openUrl?: (url: string) => void
  /** The fetch implementation for the token exchange. Defaults to the global `fetch`. A test injects a fake, so it never calls Spotify's real API. */
  fetchFn?: typeof fetch
  /** How long to wait for the callback before giving up. Defaults to 5 minutes. A test injects a short one, only to identify its timer; the test still lets the flow finish long before it would fire. */
  timeoutMs?: number
  /** Reports the bound port once the server is listening. A test uses this to learn the OS-assigned port. */
  onListening?: (port: number) => void
}

/**
 * Runs the full authorization flow once. It starts a loopback listener, opens
 * the browser, and waits for the redirect. It rejects on a state mismatch,
 * because that indicates a forged callback.
 */
export async function runAuthFlow(
  clientId: string,
  opts: RunAuthFlowOptions = {},
): Promise<Tokens> {
  const port = opts.port ?? AUTH_PORT
  const timeoutMs = opts.timeoutMs ?? 5 * 60 * 1000
  const openUrl = opts.openUrl ?? defaultOpenUrl
  const fetchImpl = opts.fetchFn ?? fetch

  const verifier = makeVerifier()
  const state = randomBytes(16).toString('hex')
  const url = buildAuthUrl(clientId, REDIRECT_URI, challengeFor(verifier), state)

  const code = await new Promise<string>((resolve, reject) => {
    // Declared before the server, because the request handler and the error
    // handler both close over it. It is assigned below, before either
    // handler can possibly run, since both fire only once the event loop
    // gets a chance to process I/O after this synchronous setup finishes.
    let timer: NodeJS.Timeout

    // `closeServer` itself tolerates being called more than once (`close()`
    // on an already-closed server is a no-op). But this flow can now trigger
    // it from two independent events for the very same request -- the
    // response's flush callback AND its `'close'` event, see below -- so
    // `closed` keeps the teardown itself a single, well-defined action
    // rather than something that happens to be safe to repeat.
    let closed = false
    const closeOnce = (): void => {
      if (closed) return
      closed = true
      closeServer(server)
    }

    const server = createServer((req, res) => {
      const requested = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
      if (requested.pathname !== '/callback') {
        // `Connection: close` on every response, including this one, tells
        // the browser not to keep this socket open — otherwise it can
        // outlive `closeServer()` below and hold the event loop.
        res.writeHead(404, { Connection: 'close' }).end()
        return
      }

      // `'finish'` (the callback `res.end` accepts below) fires only once
      // the response has actually flushed, and Node does NOT guarantee it
      // fires at all: if the response socket is already destroyed at the
      // moment `res.end` runs, `'finish'` never comes, so a callback-only
      // close would never run and nothing would ever stop the listener --
      // the timeout that used to bound this is cleared on the very next
      // line in every branch below, so the hang would be unbounded, not
      // just five minutes. `'close'` fires either way: on a clean finish
      // (once the socket subsequently closes, since every response here
      // sends `Connection: close`) or on an aborted one, so it is the
      // belt to the flush callback's braces, not a replacement for it --
      // `'finish'` still closes fastest on the common, healthy path.
      res.on('close', closeOnce)

      const err = requested.searchParams.get('error')
      const gotCode = requested.searchParams.get('code')
      const gotState = requested.searchParams.get('state')

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' })
      if (err || !gotCode) {
        // Passing `closeOnce` as `res.end`'s own flush callback still closes
        // as soon as the response is actually sent on the common, healthy
        // path -- closing any earlier, before that flush, risked truncating
        // the browser's confirmation page, the same class of bug as the
        // keep-alive socket in `closeServer`'s own doc comment, just on the
        // write side instead of the connection side.
        res.end('<h1>Authorization failed</h1><p>Return to the terminal.</p>', closeOnce)
        clearTimeout(timer)
        reject(new Error(`authorization failed: ${err ?? 'no code'}`))
        return
      }
      if (gotState !== state) {
        res.end('<h1>State mismatch</h1><p>Return to the terminal.</p>', closeOnce)
        clearTimeout(timer)
        reject(new Error('state mismatch. The callback did not match the request.'))
        return
      }
      res.end('<h1>deckd is connected</h1><p>You can close this tab.</p>', closeOnce)
      clearTimeout(timer)
      resolve(gotCode)
    })
    server.on('error', (e) => {
      // A bind failure (e.g. `EADDRINUSE`) settles the promise too, and a
      // pending timer would otherwise keep the process alive after it does.
      clearTimeout(timer)
      closeOnce()
      reject(e)
    })
    timer = setTimeout(() => {
      closeOnce()
      reject(new Error('authorization timed out after 5 minutes'))
    }, timeoutMs)
    server.listen(port, '127.0.0.1', () => {
      const actualPort = (server.address() as AddressInfo).port
      opts.onListening?.(actualPort)
      console.log('Opening the browser to authorize Spotify.')
      console.log(`If it does not open, visit:\n${url}`)
      openUrl(url)
    })
  })

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    code_verifier: verifier,
  })
  const tokens = parseTokenResponse(
    await postForm(body, fetchImpl),
    '',
    Math.floor(Date.now() / 1000),
  )
  log.info('spotify authorized')
  return tokens
}
