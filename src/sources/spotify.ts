import { EventEmitter } from 'node:events'
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { loadImage, type Image } from '@napi-rs/canvas'
import { dominantColor } from '../render/canvas.js'
import { contrastAccent, sampleCover } from './spotify-palette.js'
import type { Rgb } from '../render/specs.js'
import { paths } from '../paths.js'
import { log } from '../log.js'
import { withTimeout } from '../net.js'
import { TokenStore, refreshTokens, type Tokens } from './spotify-auth.js'

const API = 'https://api.spotify.com/v1'
const POLL_PLAYING_MS = 3000
const POLL_IDLE_MS = 30000
const ART_MIN_WIDTH = 96
const ART_CACHE_MAX = 200
/** How long a failed (or URL-less) art attempt is left alone before a retry.
 * Without this, a render loop that asks for art once a second would start a
 * brand-new load every tick for a track whose art never resolves. */
const ART_RETRY_COOLDOWN_SECONDS = 60
/** The API needs a moment to settle after a command, so poll again shortly. */
const SETTLE_MS = 300
/**
 * M7: `interpolate` advances the progress bar from `polledAt`, which only
 * moves forward on a SUCCESSFUL poll. During a network outage `polledAt`
 * stops advancing while wall-clock `now` keeps going, so the bar walked all
 * the way to the end of the track and parked there — clamped to
 * `durationMs`, so it never overran, but it kept presenting "playing,
 * nearly done" when the truth was "no word from Spotify in ten minutes".
 * Beyond this many seconds since the last successful poll, the position
 * freezes at its last known value instead of continuing to creep, however
 * old the poll gets. Set well above the idle poll interval
 * (`POLL_IDLE_MS`) so a normal poll cadence never triggers it.
 */
const INTERPOLATE_MAX_POLL_AGE_SECONDS = 5 * 60

export type RepeatMode = 'off' | 'context' | 'track'
export type SpotifyStatus = 'ok' | 'unauthorized' | 'offline' | 'no-device'

export interface PlayerState {
  isPlaying: boolean
  title: string
  artist: string
  album: string
  positionMs: number
  durationMs: number
  trackId: string
  artUrl: string | null
  shuffle: boolean
  repeat: RepeatMode
  volumePercent: number | null
  hasDevice: boolean
}

interface ImageLike {
  url?: unknown
  width?: unknown
}

/**
 * Picks the smallest image at or above `minWidth`, or the largest one
 * available when none reach it. Returns null for an empty list.
 */
export function pickArtUrl(images: ImageLike[], minWidth: number): string | null {
  const sized = images
    .filter((i): i is { url: string; width: number } =>
      typeof i.url === 'string' && typeof i.width === 'number')
    .sort((a, b) => a.width - b.width)
  if (sized.length === 0) return null
  return (sized.find((i) => i.width >= minWidth) ?? sized[sized.length - 1]!).url
}

/**
 * M3: `trackId` is used to build a filename (`loadArt`'s `${trackId}.img`).
 * `item.id` comes straight from a network response with no shape guarantee,
 * so a value containing `/` or `..` could place that write outside
 * `artDir`. Only `api.spotify.com` over TLS supplies it today, so this is
 * not reachable in practice — but validating at THIS parse boundary makes
 * it unreachable by construction rather than by trust in the caller.
 * Spotify's real track ids are base62, well under this bound.
 */
const SAFE_TRACK_ID = /^[A-Za-z0-9]{1,64}$/

/** Parses the `/me/player` body. Returns null for an empty body or no track. */
export function parsePlayer(body: unknown): PlayerState | null {
  if (!body || typeof body !== 'object') return null
  const b = body as Record<string, any>
  const item = b.item
  if (!item || typeof item !== 'object') return null

  const artists = Array.isArray(item.artists) ? item.artists : []
  const images = Array.isArray(item.album?.images) ? item.album.images : []
  const repeat: RepeatMode =
    b.repeat_state === 'context' || b.repeat_state === 'track' ? b.repeat_state : 'off'

  return {
    isPlaying: b.is_playing === true,
    title: typeof item.name === 'string' ? item.name : '',
    artist: artists.map((a: any) => a?.name).filter(Boolean).join(', '),
    album: typeof item.album?.name === 'string' ? item.album.name : '',
    positionMs: typeof b.progress_ms === 'number' ? b.progress_ms : 0,
    durationMs: typeof item.duration_ms === 'number' ? item.duration_ms : 0,
    trackId: typeof item.id === 'string' && SAFE_TRACK_ID.test(item.id) ? item.id : '',
    artUrl: pickArtUrl(images, ART_MIN_WIDTH),
    shuffle: b.shuffle_state === true,
    repeat,
    volumePercent:
      typeof b.device?.volume_percent === 'number' ? b.device.volume_percent : null,
    hasDevice: Boolean(b.device),
  }
}

type FetchLike = (url: string, init?: Record<string, unknown>) => Promise<{
  ok: boolean
  status: number
  headers: { get(name: string): string | null }
  json(): Promise<unknown>
  arrayBuffer(): Promise<ArrayBuffer>
}>

interface Store {
  load(): Tokens | null
  save(t: Tokens): void
  clear(): void
}

/**
 * Reads and controls Spotify playback. It polls only while the page is
 * visible, and it advances the playback position locally between polls, so a
 * smooth progress bar costs no extra requests.
 */
export class SpotifySource extends EventEmitter {
  private state: PlayerState | null = null
  private status: SpotifyStatus = 'unauthorized'
  private polledAt = 0
  private retryAfter = 0
  private timer: NodeJS.Timeout | null = null
  private settleTimer: NodeJS.Timeout | null = null
  /** Set while a token refresh is in flight, so a second caller that also
   * needs a refresh awaits THIS one instead of starting its own. Without
   * this, two callers that each decide in the same tick that the token needs
   * refreshing — for example the poll and a control command fired right
   * after it — would each read the same about-to-expire token and each call
   * `refreshTokens` independently. Spotify rotates the refresh token on use,
   * so the loser's copy is already stale by the time its own request lands:
   * it fails, and its failure handler sets `status` to `'unauthorized'`,
   * overwriting whatever the winner (or the poll itself) had just found —
   * even though nothing is actually wrong with the user's authorization.
   * This exact race, between the poll and a one-time saved-library load that
   * has since been removed, used to produce the "won't load until I flip
   * pages and back" bug a user reported from real hardware. */
  private refreshPromise: Promise<string | null> | null = null
  private visible = false
  /** Set by `stop()`, so a poll continuation that was already in flight
   * cannot arm a new timer after shutdown. Distinct from `visible`, which is
   * the page-visibility signal, not a shutdown signal. */
  private stopped = false
  /** Decoded images, keyed by track id. */
  private artCache = new Map<string, Image>()
  /** One accent colour per cached cover, evicted with `artCache`. A `null` VALUE
   * means the cover genuinely has no usable accent; an absent key means the art
   * has not been decoded yet. */
  private artColors = new Map<string, Rgb | null>()
  /** The cover's second, contrasting colour, for the right round button.
   * Same null-versus-absent rule as `artColors`, and evicted with it. */
  private artAccents = new Map<string, Rgb | null>()
  /** Track ids with a load in flight, so one miss starts one load. */
  private pending = new Set<string>()
  /** Track ids whose last attempt failed (or had no URL), mapped to the
   * earliest time (in `now()` seconds) a retry is allowed. */
  private artRetryAt = new Map<string, number>()

  /** Always the deadline-wrapped fetch (`src/net.ts`). No call site can reach
   * the network without it, because the unwrapped function is never kept. */
  private fetchFn: FetchLike

  constructor(
    private readonly clientId: string,
    private readonly store: Store = new TokenStore(),
    fetchFn: FetchLike = fetch as unknown as FetchLike,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
    /** Injected so a test can decode without a real image. */
    private readonly loadImageFn: (b: Buffer) => Promise<Image> = loadImage,
    /** Where decoded art bytes are cached on disk. A test injects a temp dir,
     * so the suite never writes under the real state directory. */
    private readonly artDir: string = paths.artDir,
  ) {
    super()
    this.fetchFn = withTimeout(fetchFn)
  }

  /** Test helper. Swaps the fetch implementation mid-test. */
  setFetchForTest(f: FetchLike): void {
    this.fetchFn = withTimeout(f)
  }

  static nextRepeat(mode: RepeatMode): RepeatMode {
    return mode === 'off' ? 'context' : mode === 'context' ? 'track' : 'off'
  }

  /** I2: `PlayerState` is flat, so a shallow copy is deep enough — this used
   * to return the live object itself. Verified: mutating a field on the
   * returned state (for example `title`) corrupted the source's own cached
   * player state for every subsequent caller. */
  getState(): PlayerState | null {
    return this.state ? { ...this.state } : null
  }

  getStatus(): SpotifyStatus {
    return this.status
  }

  retryAfterSeconds(): number {
    return this.retryAfter
  }

  /** Called when the Spotify page becomes visible. It starts the poll loop.
   * I5: a source that has already been `stop()`ped stays stopped — this
   * never clears `stopped`, so a stray `setVisible(true)` after shutdown
   * cannot restart polling. Matches `CodexSource`, the one sibling that
   * already made `stopped` a one-way latch. */
  setVisible(visible: boolean): void {
    this.visible = visible
    if (this.stopped) return
    if (visible) {
      void this.pollAndSchedule()
    } else if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private schedule(): void {
    // A poll started before `stop()` can still be in flight when it
    // resolves. Its `.then(() => this.schedule())` continuation must not
    // arm a new timer after shutdown, so this check runs before anything
    // else, ahead of even the `visible` check below.
    if (this.stopped) return
    if (this.timer) clearTimeout(this.timer)
    if (!this.visible) return
    const base = this.state?.isPlaying ? POLL_PLAYING_MS : POLL_IDLE_MS
    const delay = Math.max(base, this.retryAfter * 1000)
    this.timer = setTimeout(() => {
      void this.pollAndSchedule()
    }, delay)
  }

  /** Keeps the visibility poll loop alive even after an unexpected failure. */
  private async pollAndSchedule(): Promise<void> {
    try {
      await this.poll()
      log.clearOnce('spotify-poll-unexpected')
    } catch (e) {
      log.once('spotify-poll-unexpected', `spotify poll failed unexpectedly: ${String(e)}`)
      this.status = 'offline'
    } finally {
      this.schedule()
    }
  }

  private async accessToken(): Promise<string | null> {
    const t = this.store.load()
    if (!t) {
      this.status = 'unauthorized'
      return null
    }
    if (t.expiresAt > this.now() + 30) return t.accessToken
    return this.doRefresh(t)
  }

  /** Refreshes the access token, sharing ONE in-flight attempt across every
   * concurrent caller. The poll and the once-only saved-library load can
   * both decide they need a refresh in the same tick — see `refreshPromise`
   * — and issuing two real requests risks the second one failing against an
   * already-rotated refresh token and wrongly marking the source
   * unauthorized. */
  private async doRefresh(t: Tokens): Promise<string | null> {
    if (this.refreshPromise) return this.refreshPromise
    const attempt = this.performRefresh(t)
    this.refreshPromise = attempt
    try {
      return await attempt
    } finally {
      this.refreshPromise = null
    }
  }

  private async performRefresh(t: Tokens): Promise<string | null> {
    try {
      const fresh = await refreshTokens(this.clientId, t.refreshToken, this.now)
      this.store.save(fresh)
      log.clearOnce('spotify-refresh-failed')
      return fresh.accessToken
    } catch (e) {
      // This runs from the poll loop, so a persistent auth problem must not
      // spam the log every 3 to 30 seconds.
      log.once('spotify-refresh-failed', `spotify token refresh failed: ${String(e)}`)
      this.status = 'unauthorized'
      return null
    }
  }

  /** Polls the player. It refreshes the token once on a 401 and retries. */
  async poll(): Promise<void> {
    const before = JSON.stringify(this.state) + this.status
    await this.pollInner()
    if (JSON.stringify(this.state) + this.status !== before) this.emit('change')
  }

  private async pollInner(retried = false): Promise<void> {
    const token = await this.accessToken()
    if (!token) return

    let res
    try {
      res = await this.fetchFn(`${API}/me/player`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    } catch (e) {
      // Keep the last known state. A dropped network is not a data change,
      // and this path runs on every poll while the network stays down, so it
      // must not spam the log.
      log.once('spotify-offline', `spotify player poll failed: ${String(e)}`)
      this.status = 'offline'
      return
    }
    log.clearOnce('spotify-offline')

    if (res.status === 401) {
      if (retried) {
        this.status = 'unauthorized'
        return
      }
      const t = this.store.load()
      if (!t) {
        this.status = 'unauthorized'
        return
      }
      const fresh = await this.doRefresh(t)
      if (!fresh) return
      return this.pollInner(true)
    }

    if (res.status === 429) {
      this.retryAfter = Number.parseInt(res.headers.get('retry-after') ?? '5', 10) || 5
      // A rate limit persists across polls until the wait elapses, so this
      // must log once rather than on every poll.
      log.once('spotify-rate-limited', `spotify rate limited. Waiting ${this.retryAfter} seconds.`)
      return
    }
    log.clearOnce('spotify-rate-limited')
    this.retryAfter = 0

    if (res.status === 204) {
      this.state = null
      this.status = 'no-device'
      return
    }

    if (!res.ok) {
      this.status = 'offline'
      return
    }

    let body: unknown
    try {
      body = await res.json()
      log.clearOnce('spotify-player-json')
    } catch (e) {
      // Same class as I6: a `SyntaxError` from `res.json()` can embed a
      // fragment of the body it failed on. This body is player state, not a
      // token, but the invariant is file-wide — no error built in this file
      // may embed any part of a response body.
      const detail = e instanceof SyntaxError ? 'malformed JSON' : 'response body could not be read'
      log.once('spotify-player-json', `spotify player response is not valid JSON: ${detail}`)
      this.status = 'offline'
      return
    }
    const parsed = parsePlayer(body)
    this.state = parsed
    this.status = parsed ? 'ok' : 'no-device'
    this.polledAt = this.now()
  }

  /**
   * Returns the state with the position advanced to `now`. The progress bar
   * moves once per second without a request. It never advances past the
   * track duration, and it does not advance at all while paused.
   */
  interpolate(now: number): PlayerState | null {
    if (!this.state) return null
    // I2: a shallow copy — `PlayerState` is flat — so a paused state handed
    // back here cannot be mutated into the source's own cached state, the
    // same property the playing branch below already had via its `{
    // ...this.state, positionMs }` spread.
    if (!this.state.isPlaying) return { ...this.state }
    const pollAgeSeconds = Math.max(0, now - this.polledAt)
    if (pollAgeSeconds > INTERPOLATE_MAX_POLL_AGE_SECONDS) {
      // M7: the last successful poll is too old to trust for interpolation.
      // Freeze at the last known position rather than keep advancing toward
      // "nearly done" on a track we have not actually heard about in a while.
      return { ...this.state }
    }
    const elapsedMs = pollAgeSeconds * 1000
    const positionMs = Math.min(this.state.durationMs, this.state.positionMs + elapsedMs)
    return { ...this.state, positionMs }
  }

  private async command(
    path: string,
    method: 'PUT' | 'POST',
    query: Record<string, string> = {},
    retried = false,
  ): Promise<boolean> {
    const token = await this.accessToken()
    if (!token) return false
    const url = new URL(`${API}${path}`)
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
    try {
      const res = await this.fetchFn(url.toString(), {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Length': '0' },
      })
      if (res.status === 401) {
        // Consistent with `pollInner`: refresh once and retry, rather than
        // reporting the control as failed while a fresh token would have
        // succeeded. Never more than once — `retried` guards that — and a
        // 403 is a separate branch below that this never reaches, so it
        // still never retries.
        if (retried) {
          this.status = 'unauthorized'
          return false
        }
        const t = this.store.load()
        if (!t) {
          this.status = 'unauthorized'
          return false
        }
        const fresh = await this.doRefresh(t)
        if (!fresh) return false
        return this.command(path, method, query, true)
      }
      if (res.status === 403 || res.status === 404) {
        // Spotify returns these when no device is active. The failure must
        // be visible, so the page can dim the transport keys.
        this.status = 'no-device'
        this.emit('change')
        return false
      }
      if (!res.ok) return false
      log.clearOnce('spotify-control-offline')
      // The API needs a moment to settle, so poll again shortly. Only while
      // the page is visible, and only after clearing any prior one, so this
      // never grows into more than one outstanding timer.
      if (this.settleTimer) clearTimeout(this.settleTimer)
      if (this.visible) {
        this.settleTimer = setTimeout(() => {
          void this.poll().catch((e) => {
            log.once('spotify-poll-unexpected', `spotify poll failed unexpectedly: ${String(e)}`)
          })
        }, SETTLE_MS)
      }
      return true
    } catch (e) {
      log.once('spotify-control-offline', `spotify control call failed: ${String(e)}`)
      this.status = 'offline'
      return false
    }
  }

  play(): Promise<boolean> {
    return this.command('/me/player/play', 'PUT')
  }
  pause(): Promise<boolean> {
    return this.command('/me/player/pause', 'PUT')
  }
  next(): Promise<boolean> {
    return this.command('/me/player/next', 'POST')
  }
  previous(): Promise<boolean> {
    return this.command('/me/player/previous', 'POST')
  }
  setVolume(percent: number): Promise<boolean> {
    const clamped = Math.min(100, Math.max(0, Math.round(percent)))
    return this.command('/me/player/volume', 'PUT', { volume_percent: String(clamped) })
  }
  toggleShuffle(): Promise<boolean> {
    const next = !(this.state?.shuffle ?? false)
    return this.command('/me/player/shuffle', 'PUT', { state: String(next) })
  }
  cycleRepeat(): Promise<boolean> {
    const next = SpotifySource.nextRepeat(this.state?.repeat ?? 'off')
    return this.command('/me/player/repeat', 'PUT', { state: next })
  }

  /**
   * Returns the cached, decoded album art for a track, or null. The renderer
   * cannot decode, because `@napi-rs/canvas` has no synchronous decode:
   * assigning bytes to `Image.src` sets width and height but leaves pixels
   * unavailable, so `drawImage` paints transparent black. Only `await
   * loadImage(bytes)` works, and the render loop cannot await. So this source
   * decodes in the background and caches the decoded `Image`.
   *
   * A miss returns null and starts the load exactly once per track, guarded
   * by `pending`. The page draws its fallback, and `change` fires when the
   * image is ready, so the next render picks it up. The render loop never
   * waits on the network or on a decode.
   */
  getArt(trackId: string, url: string | null = null): Image | null {
    if (!trackId) return null
    const cached = this.artCache.get(trackId)
    if (cached) return cached
    if (this.pending.has(trackId)) return null
    // A render happens once a second. Without this cooldown, a track whose
    // art fails (or has no URL at all) would start a brand-new load on every
    // tick for as long as it stays on screen — a request storm against a
    // rate-limited API, using the user's credential.
    const retryAt = this.artRetryAt.get(trackId)
    if (retryAt !== undefined && this.now() < retryAt) return null
    this.pending.add(trackId)
    void this.loadArt(trackId, url)
    return null
  }

  /** Reads the disk cache, or downloads. Then decodes and caches the image. */
  private async loadArt(trackId: string, url: string | null): Promise<void> {
    let ok = false
    try {
      const onDisk = join(this.artDir, `${trackId}.img`)
      let bytes: Buffer | null = null

      if (existsSync(onDisk)) {
        try {
          bytes = readFileSync(onDisk)
        } catch {
          bytes = null
        }
      }

      if (!bytes) {
        if (!url) return
        const res = await this.fetchFn(url, {})
        if (!res.ok) return
        bytes = Buffer.from(await res.arrayBuffer())
        // Spotify serves album art as JPEG. This cache stores whatever bytes
        // the server sent, decoded later by `loadImageFn`, which handles JPEG.
        mkdirSync(this.artDir, { recursive: true, mode: 0o700 })
        chmodSync(this.artDir, 0o700)
        writeFileSync(onDisk, bytes)
      }

      const img = await this.loadImageFn(bytes)
      this.remember(trackId, img)
      this.emit('change')
      ok = true
    } catch (e) {
      // No art this time. The page shows the fallback. A miss can recur on
      // every render that asks for this track, so this must not spam the log.
      log.once('spotify-art-failed', `spotify album art failed: ${String(e)}`)
    } finally {
      this.pending.delete(trackId)
      if (ok) {
        this.artRetryAt.delete(trackId)
      } else {
        // Covers both a genuine failure and the "no URL yet" case (the early
        // `return` above), so a URL that becomes available moments later
        // still waits out the cooldown rather than firing immediately.
        this.rememberRetry(trackId, this.now() + ART_RETRY_COOLDOWN_SECONDS)
      }
    }
  }

  private remember(trackId: string, img: Image): void {
    this.artCache.set(trackId, img)
    // The cover's accent colour, extracted ONCE here — off the render path, in
    // the same place the decode already happens. It allocates a small canvas and
    // reads pixels, which the render loop must never do (docs/PROJECT-STATE.md's
    // first hard invariant).
    //
    // `null` is a real answer: a greyscale or almost-black sleeve has no accent,
    // and the page falls back to its own theme rather than inventing a hue. It is
    // stored as `null` rather than left absent, so a later `getArtColor` can tell
    // "no colour" apart from "not computed yet" without recomputing.
    try {
      const dominant = dominantColor(img)
      this.artColors.set(trackId, dominant)
      // The second colour reads the same downscaled view of the cover, once,
      // here. A failure here falls into the same catch: both colours go null and
      // the page shows its theme, never half a palette.
      const pixels = dominant ? sampleCover(img) : null
      this.artAccents.set(trackId, dominant && pixels ? contrastAccent(pixels, dominant) : null)
    } catch (e) {
      // Colour extraction must never cost the page its artwork. `log.once`, not
      // `log.warn`: this runs once per track, but a systematically failing
      // decoder would otherwise fill the log (lesson 5).
      this.artColors.set(trackId, null)
      this.artAccents.set(trackId, null)
      log.once(`art-color-${trackId}`, `album colour extraction failed: ${String(e)}`)
    }
    // A Map keeps insertion order, so the first key is the oldest.
    while (this.artCache.size > ART_CACHE_MAX) {
      const oldest = this.artCache.keys().next().value
      if (oldest === undefined) break
      this.artCache.delete(oldest)
      // Evicted together, so the two maps cannot drift apart in size or content.
      this.artColors.delete(oldest)
      this.artAccents.delete(oldest)
    }
  }

  /**
   * The current cover's accent colour, or null when it has none or the art has
   * not loaded yet. Never triggers work — the colour is computed once, when the
   * image is decoded.
   */
  getArtColor(trackId: string): Rgb | null {
    if (!trackId) return null
    return this.artColors.get(trackId) ?? null
  }

  /**
   * The cover's contrasting second colour, or null when it has none or the art
   * has not loaded yet. Computed once per track at decode time, like
   * `getArtColor`.
   */
  getArtAccent(trackId: string): Rgb | null {
    if (!trackId) return null
    return this.artAccents.get(trackId) ?? null
  }

  /** Bounded the same way as `artCache`: unlike a decoded image, a cooldown
   * entry is small, but a track id that never resolves (or a listening
   * session that cycles through many tracks) would otherwise grow this map
   * forever, one entry per distinct track id, for the life of the process. */
  private rememberRetry(trackId: string, at: number): void {
    this.artRetryAt.set(trackId, at)
    while (this.artRetryAt.size > ART_CACHE_MAX) {
      const oldest = this.artRetryAt.keys().next().value
      if (oldest === undefined) break
      this.artRetryAt.delete(oldest)
    }
  }

  async start(): Promise<void> {
    // Nothing to do until the page becomes visible.
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    if (this.settleTimer) clearTimeout(this.settleTimer)
    this.timer = null
    this.settleTimer = null
  }
}
