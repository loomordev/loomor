// Server transport for durability:'synced' bridges.
//
// The Bridge queues ONE write per frame carrying { data, timestamp, version }
// and hands it to config.sync.write. This module is the
// ready-made SERVER transport for that contract: reads hydrate a bridge from
// a backend endpoint on creation, writes flush to the endpoint with
// in-flight coalescing — a write that lands while a POST is still pending is
// merged into ONE follow-up request carrying the freshest record.
//
// Failures are write-through failures: they never corrupt local state (the
// frame's local state stays applied). A WRITE failure is reported through the
// platform channel once per outage (phase `bridge`), because a write has no
// fallback — the record the user just made is simply not stored — and a silent
// 404 from a front that never mounted the endpoint is a false "saved". A READ
// failure keeps the dev-only warning: its fallback is the snapshot already in
// state, so it is a rung of the ladder, not a lost write.

import { isDev } from './errors.js'
import { reportError } from './RuntimeAPI.js'

/** The record the Bridge hands to `sync.write` — one per frame. */
export interface BridgeSyncRecord {
  data: Record<string, unknown>
  timestamp: number
  version?: string
}

/** What a stored record looks like on the wire (GET response). */
export interface BridgeStoredResponse extends Record<string, unknown> {
  data?: Record<string, unknown>
  timestamp?: number
  version?: string
}

/** One home's half of a TRANSACTION — an element of the collection request's `writes`. */
export interface BridgeTransactionEntry {
  /** The record's address (the bridge's `persist.namespace`). */
  namespace: string
  /** The whole record, exactly what `sync.write` would have carried alone. */
  data: Record<string, unknown>
  timestamp: number
  version?: string
}

/**
 * What the owner answered for a WHOLE transaction.
 *
 * A refusal here is all-or-nothing — the owner applied none of the records — so it carries
 * `records` (the field on `BridgeWriteOutcome`): the client adopts them and no page keeps
 * half a transaction (`runtime/Bridge.ts :: flushCommitWrites`).
 */
export type BridgeTransactionOutcome = BridgeWriteOutcome

/**
 * The TRANSACTION half of an owner: several homes in ONE request.
 *
 * A multi-home `commit()` is atomic in the local store whatever the owner does; to be
 * atomic ON THE OWNER too it has to be one request, because N requests can each be
 * accepted or refused on their own. This is that request. It is optional on purpose: a
 * hand-written `sync: { read, write }` has no collection route, and the runtime falls
 * back to per-home writes rather than inventing one.
 */
export interface BridgeTransaction {
  /** The collection URL several homes share (`<apiBase>/api/bridges`). */
  readonly endpoint: string
  /** False once the owner answered `404`/`405` for the collection route. */
  supported(): boolean
  write(entries: BridgeTransactionEntry[]): Promise<BridgeTransactionOutcome>
}

export interface ServerSyncOptions {
  /** Base URL, e.g. '/api/bridges'. A relative path stays on this page's origin. */
  endpoint?: string
  /** Bridge namespace, e.g. 'app:cart' (persist.namespace). */
  namespace?: string
  /** Fetch implementation (injectable for tests/probes). */
  fetchFn?: typeof fetch
  /** Extra headers for every request. */
  headers?: Record<string, string>
  /**
   * Credentials mode. Default `'same-origin'` — today's behaviour.
   * A cross-origin backend needs `'include'`, and the backend owns the CORS reply.
   * `'include'` opens the record stream with `withCredentials` too, so a subscription
   * is as authorized as the reads it triggers.
   */
  credentials?: RequestCredentials
  /**
   * The cross-tab channel (injectable for tests/probes). Default: this page's own
   * `BroadcastChannel`, opened lazily. `null` disables tab-to-tab announcements.
   */
  channel?: BridgeSyncChannel | null
  /**
   * The server's record-events stream: a URL, a pre-opened stream, or `false` to
   * opt out. Default `BRIDGE_EVENTS_PATH` — an app served by `loomor dev`/`serve`
   * (or by a backend mounting `loomor/server/bridgeEvents`) has it already.
   *
   * `false` is the lever for a page that must NOT learn about other writers' records
   * through a stream: with no stream there is no announcement, and therefore no record
   * read and no page revalidation on a cached page (report C15 named it as the only
   * switch the framework offered).
   */
  stream?: string | false | BridgeEventStream
  /**
   * How long a burst of announcements is merged into ONE delivery — a page event and one
   * reconcile read for the window, not per announcement (see
   * `ANNOUNCEMENT_COALESCE_MS`). `0` delivers each announcement as it arrives.
   */
  coalesceMs?: number
  /** Opens the stream for a URL (injectable for tests/probes). Default `EventSource`. */
  streamFactory?: (url: string) => BridgeEventStream | null
}

/**
 * The page's own manifest SCRIPT, parsed and memoised per element.
 *
 * The last cache entry keeps the element it came from: a probe (or a test) that puts a
 * different document in place gets that document's answer, not the previous one's.
 * @private
 */
let documentManifest: { script: unknown; manifest: any } | null = null

/**
 * Read `<script type="loomor/manifest">` from the document, the same source the entry
 * module reads. `null` in Node (SSR, the compiler, a probe) and on a page without one.
 * @private
 */
function manifestFromDocument(): any | null {
  const doc = (globalThis as any).document
  if (!doc || typeof doc.querySelector !== 'function') return null
  const script = doc.querySelector('script[type="loomor/manifest"]')
  if (!script) {
    documentManifest = null
    return null
  }
  if (documentManifest && documentManifest.script === script) return documentManifest.manifest
  let manifest: any = null
  try {
    manifest = JSON.parse(script.textContent || '')
  } catch {
    manifest = null // a manifest that is not JSON is the entry's problem to report
  }
  documentManifest = manifest && typeof manifest === 'object' ? { script, manifest } : null
  return documentManifest ? documentManifest.manifest : null
}

/**
 * The backend origin this PAGE declared, if any.
 *
 * Read lazily, not at construction: an island module is evaluated by ESM before the
 * entry's `__LOOMOR_PAGE_MANIFEST__` assignment runs, so a bridge created at module
 * top level would capture `''` and silently stay same-origin forever.
 *
 * Lazy is not enough on its own, because the FIRST thing such a bridge does is a
 * network call of its own — the ladder's boot read (`sync.read()`) and the record
 * stream URL are resolved while the module is still being evaluated, i.e. BEFORE the
 * entry has assigned that global. Resolved against an empty base, they are
 * page-relative: the read posts to the FRONT's own origin and the stream opens there,
 * where nothing answers (a `loomor dev` front even answers with its own store, under
 * the same URL as the owner). So the fallback is the manifest the document already
 * carries: an ESM module evaluates after the document is parsed, so the script tag is
 * there even though the global is not.
 * @private
 */
function apiBaseNow(): string {
  const declared = (globalThis as any).__LOOMOR_PAGE_MANIFEST__?.apiBase
  if (typeof declared === 'string') return declared.replace(/\/$/, '')
  const fromDocument = manifestFromDocument()?.apiBase
  return typeof fromDocument === 'string' ? fromDocument.replace(/\/$/, '') : ''
}

/**
 * A page-relative endpoint resolved against the page's declared API base.
 *
 * This is the ONE place a relative API path becomes absolute: app
 * code keeps writing `'/api/bridges'`, and deployment decides the origin.
 * @private
 */
function resolveEndpoint(endpoint: string): string {
  if (/^https?:\/\//i.test(endpoint)) return endpoint
  const base = apiBaseNow()
  if (!base) return endpoint
  return `${base}${endpoint.startsWith('/') ? '' : '/'}${endpoint}`
}

/**
 * What a change to a stored record looks like when it travels between tabs: identity
 * only, exactly like the page event (the record itself is the server's).
 */
/**
 * What one write-through attempt did with the record.
 *
 * The transport's answer to `write()` — DATA, not an exception: a write is queued and
 * fire-and-forget by default, so a promise that only ever REJECTS on failure would
 * punish a caller that (correctly) ignores the result with an unhandled rejection. A
 * caller that wants to know asks, and the home reads the same answer to build
 * `writeStatus()`.
 */
export interface BridgeWriteOutcome {
  /** True when the owner accepted the record and the server now holds it. */
  ok: boolean
  /** The owner's HTTP status when one answered (400/403/413/415). */
  status?: number
  /**
   * The owner's stable code when its refusal carried one — `E_BRIDGE_WRITE_*` from the
   * framework's write boundary, or whatever an app's own endpoint answers: the half a page
   * branches on, while `message` is the half a visitor reads. Absent when the refusal was
   * prose only (a proxy's 502).
   */
  code?: string
  /** Why it did not land, as the platform channel words it. */
  message?: string
  /**
   * Namespace → the owner's CURRENT record, when the refusal carried it (`null` for a home
   * the owner has no record for — a fact, not a gap).
   *
   * A refusal applied NOTHING, so the owner's answer is the truth the page should hold: a
   * transaction carries one entry per home it refused (all-or-nothing, `BridgeTransaction`),
   * and a single-home write carries that one home's. The runtime adopts it —
   * `runtime/Bridge.ts :: flushCommitWrites` for a commit, `_queueSyncWrite` for the one-home
   * write — and reports the failure either way.
   *
   * Absent means the owner said nothing about the record (an older owner, a proxy's `502`):
   * the local record stays as it is, which is the behaviour every owner had before the
   * rollback existed, rather than an invented blank record.
   */
  records?: Record<string, BridgeStoredResponse | null>
}

export interface BridgeSyncAnnouncement {
  /** Bridge namespace, e.g. 'store:cart' (persist.namespace). */
  namespace: string
  /** When the record changed, as the writer recorded it. */
  timestamp?: number
  /** The writer's schema version, for the same guard `read()` uses. */
  version?: string
  /** The TAB that announced it — a tab never reacts to itself. @private */
  tab?: string
  /**
   * The page's own RESTORE signal, and nothing else sends it: no record moved while the
   * page was away, so every home re-reads its OWN owner instead of adopting a record.
   * See `REVALIDATE_RESTORED`.
   */
  revalidate?: boolean
}

/** The `config.sync` surface a Bridge consumes. */
export interface ServerSync {
  /**
   * The namespace this transport reads and writes — the RECORD's identity. Two fronts may declare the same bridge id under two namespaces, so this is
   * the string that tells their records apart; the serve boundary reads it through
   * `BridgeApi.namespace()` instead of keeping a second copy of the declaration.
   */
  readonly namespace: string
  read(): Promise<BridgeStoredResponse | null>
  /**
   * Queue the record, and answer when THIS record's attempt settles.
   *
   * The promise is what makes a lost write observable to the app: the home records the
   * settled attempt and exposes it through `writeStatus()`/`onWriteStatus()`, because a
   * write is queued and no return value from the bridge's own `set()` can say whether it
   * landed. It RESOLVES with what the owner did — `{ ok: false, status }` when the
   * record did not land — so a caller may ignore the result safely (a write is
   * fire-and-forget by default) and a caller that waits can branch on it.
   */
  write(record: BridgeSyncRecord): Promise<BridgeWriteOutcome>
  /**
   * Be told when ANOTHER tab writes this namespace, so a value that changed elsewhere
   * reaches this page's state without a navigation.
   */
  subscribe?(handler: (announcement: BridgeSyncAnnouncement) => void): () => void
  /**
   * The collection route of the same owner, when it has one: what makes a multi-home
   * `commit()` ONE request instead of N (`Bridge.ts :: flushCommitWrites`). Absent on a
   * transport the app wrote by hand.
   */
  readonly transaction?: BridgeTransaction
}

/** The page event a successful write-through dispatches (see the generated entry). */
export const BRIDGE_SYNCED_EVENT = 'loomor:bridge-synced'

/** The cross-tab channel a write-through announces itself on. */
export const BRIDGE_SYNC_CHANNEL = 'loomor-bridges'

/**
 * The server's stream of record announcements (`cli/bridgeEvents.ts` serves it). A
 * page subscribes when its transport has to learn about writes made by somebody
 * else — another user, a device, a service — which no browser-local channel can
 * deliver.
 */
export const BRIDGE_EVENTS_PATH = '/api/bridge-events'

/**
 * How long announcements are merged before THEY are delivered — the write side's
 * coalescing, on the read side.
 *
 * A write is coalesced by construction (`Bridge._queueSyncWrite` sends one frame per
 * frame, and the transport merges an in-flight burst into one follow-up POST). The
 * ARRIVALS had no such window: every announcement a tab received became a page event
 * AND a full record read, so a service that writes on a tick — a price feed, a job —
 * kept every open tab re-reading the record for as long as it ran. Measured: 9 full
 * GETs of one 60-lot record in 30 seconds across the open tabs (report C12).
 *
 * The window is a VALUE, not a number in a comment: a page that wants immediacy sets
 * `coalesceMs`, and `0` disables the merge entirely (one delivery per announcement, the
 * behaviour before this existed). It is deliberately shorter than the entry's
 * revalidation debounce (400 ms), so a merged delivery still reaches the page as one
 * burst.
 */
export const ANNOUNCEMENT_COALESCE_MS = 250

/** The SSE event name one record announcement arrives under. */
export const BRIDGE_RECORD_EVENT = 'bridge-record'

/**
 * How many consecutive connection failures the pool takes before it STOPS retrying.
 *
 * `EventSource` reconnects by specification, and the pool used to rely on that entirely
 * (it installed no failure handler at all), so a page whose declared backend was
 * unreachable retried forever: measured on a field project's `loomor serve` with its
 * owner stopped, one served page opened **14** `/api/bridge-events` attempts in ~70 s
 * (~2 s each, ~5 s apart, every one `ERR_CONNECTION_REFUSED`), each attempt logged one
 * console error, one of the browser's six connections per origin stayed spent on a stream
 * that could not work — and every retry entered the page's REQUEST COUNT, which is a
 * budget a project measures against.
 *
 * Five attempts is the declared policy: a backend that is restarting is reached again
 * (about 15 s of growing delays), and a backend that is not there stops being asked.
 */
export const STREAM_MAX_ATTEMPTS = 5

/** The first retry delay (ms); every further attempt doubles it. */
export const STREAM_RETRY_BASE_MS = 1000

/** The ceiling of that backoff (ms): a page never waits longer than this between attempts. */
export const STREAM_RETRY_CAP_MS = 30000

/**
 * The `EventSource` surface a transport needs (injectable: Node has no
 * `EventSource`, and a test needs to push a frame without a socket).
 */
export interface BridgeEventStream {
  addEventListener(type: string, listener: (event: any) => void): void
  removeEventListener?(type: string, listener: (event: any) => void): void
  close?(): void
}

/**
 * What an owner's refusal carries in its body, drained and read ONCE.
 *
 * A refusal is the owner's own words — `{ code, error }` from the framework's write
 * boundary, `{ message }` from a service, a plain sentence from a proxy — and it is the
 * only thing that can tell a visitor *why* a save did not land. The CODE is read beside
 * the sentence: a page that must branch on a cause branches on that, never on prose
 * (project 09 F14 — a refusal whose code existed in the body and in no reader's hand).
 * The body must also be drained whether or not it carries text: left unread it holds one
 * of the browser's connections for the life of the page (the same reason the read path
 * drains).
 *
 * Never throws: a body that cannot be read costs the detail, not the write status.
 *
 * @param res - the refused response
 * @returns `{ text, code }` — the owner's sentence and its code, either possibly ''
 * @private
 */
async function refusalDetail(res: Response): Promise<{ text: string, code: string, records?: Record<string, BridgeStoredResponse | null> }> {
  let body = ''
  try {
    body = typeof (res as any).text === 'function' ? await res.text() : ''
  } catch {
    return { text: '', code: '' }
  }
  if (!body) return { text: '', code: '' }
  let text = body
  let code = ''
  let records: Record<string, BridgeStoredResponse | null> | undefined
  try {
    const parsed = JSON.parse(body)
    if (parsed && typeof parsed === 'object') {
      const picked = (parsed as any).error ?? (parsed as any).message ?? (parsed as any).reason
      if (typeof picked === 'string' && picked.trim()) text = picked
      const named = (parsed as any).code
      if (typeof named === 'string' && named.trim()) code = named.trim()
      // A TRANSACTION refusal carries the owner's record for every home it refused
      // (`BridgeTransactionOutcome.records`): the rollback the client applies.
      const current = (parsed as any).records
      if (current && typeof current === 'object' && !Array.isArray(current)) records = current
    }
  } catch {
    // Not JSON (an HTML 404, a proxy's plain text): the body itself is the sentence.
  }
  text = text.trim().replace(/\s+/g, ' ')
  // A whole error PAGE is not a message: keep the first sentence-sized run.
  return { text: text.length > 300 ? `${text.slice(0, 297)}…` : text, code, ...(records ? { records } : {}) }
}

/**
 * This page's identity on the channel. A BroadcastChannel does not deliver to the
 * object that posted, but a second channel object in THIS tab would receive it — two
 * bridges of the same app, or a re-created transport — so a message has to say which
 * page sent it. A tab already applied its own record when it wrote it.
 * @private
 */
const TAB_ID = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`

/** The channel a transport can be given (tests/probes) or the page's own. @private */
export interface BridgeSyncChannel {
  addEventListener(type: string, listener: (event: any) => void): void
  removeEventListener(type: string, listener: (event: any) => void): void
  postMessage(message: unknown): void
  close?(): void
  /** Node's channels are the only ones that can hold the process open. */
  unref?(): void
}

let pageChannel: BridgeSyncChannel | null | undefined
/**
 * True between a `pagehide` and the `pageshow` that follows it.
 *
 * The page is AWAY: its channel is closed and no new one may be opened, because a
 * `BroadcastChannel` open when the browser looks at the page is a page it will not put in
 * its back/forward cache (`performance.getEntriesByType('navigation')[0].notRestoredReasons`
 * names `broadcastchannel`). Cleared on every `pageshow`, restored or not.
 * @private
 */
let pageChannelAway = false
const channelListeners = new Set<(announcement: BridgeSyncAnnouncement) => void>()

/**
 * The signal a RESTORED page sends itself, once, on `pageshow`.
 *
 * A page in the back/forward cache runs no JavaScript: its streams were closed at
 * `pagehide` and, with this fix, its channel too — so it heard no announcement while it was
 * away. It paints the record it left with, and the next frame that could correct it is the
 * next write anywhere, which may never come. This is that correction: no record, no
 * timestamp, no namespace — each home reads its owner through the reconcile it already
 * owns (`Bridge.ts :: reconcileFromServer`), so nothing is synthesized and no consumer has to
 * learn a second delivery shape.
 *
 * It is handed to the page's own listeners and never posted: `receiveForeign` never sees it.
 * @private
 */
const REVALIDATE_RESTORED: BridgeSyncAnnouncement = { namespace: '', revalidate: true }

/**
 * The tab-to-tab channel, opened at most once per page and only when a bridge asks for
 * it. Node has no `document` (SSR, the compiler importing a bridge module to read its
 * declarations): there is no "other tab" and a channel would only keep the process
 * alive, so that case is `null`.
 * @private
 */
function openPageChannel(): BridgeSyncChannel | null {
  if (pageChannel !== undefined) return pageChannel
  // The page is away (`pagehide` ran and `pageshow` has not): nothing on it is listening,
  // and a channel opened now is the state a browser refuses to cache the page for. The
  // listeners stay where they are, and `resumePageChannel` opens the next one for them.
  if (pageChannelAway) return null
  pageChannel = null
  const globals: any = globalThis
  if (typeof globals.document === 'undefined' || typeof globals.BroadcastChannel !== 'function') return pageChannel
  // The page's boundaries belong to the CHANNEL too, not only to a stream: a transport
  // declared `stream: false` (the tab-to-tab half alone) reached this function and never
  // `subscribeBridgeStream`, so it had no `pagehide` at all and its channel stayed open
  // through a navigation. `installPageLifecycle` is once per page however many callers.
  installPageLifecycle()
  try {
    const channel: BridgeSyncChannel = new globals.BroadcastChannel(BRIDGE_SYNC_CHANNEL)
    // A page channel is never a reason for a process to stay alive: in Node it would
    // be one (the compiler imports a bridge module, or a test runs an entry), and in a
    // browser `unref` does not exist. `close()` — on the last unsubscribe — still is.
    channel.unref?.()
    channel.addEventListener('message', (event: any) => {
      const message = receiveForeign(event?.data)
      if (!message) return
      for (const listener of [...channelListeners]) listener(message)
    })
    pageChannel = channel
  } catch {
    pageChannel = null
  }
  return pageChannel
}

/**
 * What every tab does when ANOTHER tab announces a record: this page's HTML was
 * cached before that write and every home that holds the record is now stale, so the
 * receiving page is told exactly what the writer's page was told. A tab's own
 * announcement is dropped — it applied that record when it wrote it.
 * @returns The announcement when it came from another page, else null
 * @private
 */
function receiveForeign(raw: unknown): BridgeSyncAnnouncement | null {
  const message = raw as BridgeSyncAnnouncement | undefined
  if (!message || typeof message.namespace !== 'string') return null
  if (message.tab === TAB_ID) return null
  dispatchSynced(message.namespace, message)
  return message
}

/**
 * Listen for records that changed in ANOTHER tab, on the page's own channel. The
 * channel closes when the last listener leaves, so a page that unmounts every bridge
 * stops listening.
 * @private
 */
function subscribeBridgeSync(handler: (announcement: BridgeSyncAnnouncement) => void): () => void {
  // The listener belongs to the PAGE, not to one channel object: a restored page closes
  // the object it had and opens another, and these handlers are re-attached to it (see
  // `resumePageChannel`). It joins the set even when no channel can be opened (Node, a
  // browser without `BroadcastChannel`), which is what lets a restore revalidate every
  // home that is there to be revalidated.
  channelListeners.add(handler)
  openPageChannel()
  return () => {
    channelListeners.delete(handler)
    if (channelListeners.size > 0) return
    // The LAST listener lets the page's channel go — whichever instance is live NOW: a
    // restored page may have replaced the one this subscription opened, and closing that
    // captured object would leave the new one open with nobody to hear it.
    pageChannel?.close?.()
    pageChannel = undefined
  }
}

/**
 * Let go of the page's channel when the document goes away.
 *
 * Two reasons, and the second is why this matters beyond tidiness:
 *
 * 1. A `BroadcastChannel` outlives the document that opened it. Nothing on the leaving
 *    page will read another tab's announcement again, so the object is a handle with no
 *    reader.
 * 2. A browser will not put a page in its back/forward cache while one is open:
 *    `notRestoredReasons` reports `broadcastchannel`, and Back then re-fetches the page
 *    (measured on a field project: one channel open at `pagehide`, `close()` called zero
 *    times, Back a full load). `pagehide` is the last moment a page can let go — the
 *    eligibility decision follows the event — so a page that declares one `synced` bridge
 *    was structurally ineligible for the cache without ever knowing it.
 *
 * The LISTENERS stay: they belong to the transports, whose subscription is still mounted.
 * Running their releases here would unsubscribe a home the document still holds, and a
 * restored page would come back with nothing listening. The re-open at `pageshow` is what
 * the reset to `undefined` (not `null` — `null` means "this environment has no channel")
 * makes possible.
 * @private
 */
function suspendPageChannel(): void {
  pageChannelAway = true
  const channel = pageChannel
  pageChannel = undefined
  channel?.close?.()
}

/**
 * A RESTORED page re-opens its channel and asks every home to read its owner again.
 *
 * Both halves, in this order. The channel first: a write that lands between a home's read
 * and the re-open is announced to a channel nobody is on, and no later frame corrects it.
 * Then one revalidate signal for every transport on the page — a namespace-only
 * announcement cannot be used for this, because each transport filters on its OWN
 * namespace and the signal belongs to all of them.
 *
 * A page with no listeners opens nothing: a channel is lazy here as everywhere else.
 * @private
 */
function resumePageChannel(): void {
  pageChannelAway = false
  if (channelListeners.size === 0) return
  openPageChannel()
  for (const listener of [...channelListeners]) listener(REVALIDATE_RESTORED)
}

/**
 * The server streams this page is listening to, one connection per URL (or per
 * injected stream) however many bridges ask: a page with 19 synced homes must not
 * open 19 EventSources — a browser allows six connections per origin.
 * @private
 */
interface PageStream {
  source: BridgeEventStream
  listeners: Set<(announcement: BridgeSyncAnnouncement) => void>
  onRecord: (event: any) => void
  /** How to open this stream again after a `pagehide`; absent for an injected stream. */
  open?: () => BridgeEventStream | null
  /** The source is closed and waiting for `pageshow` (back/forward cache). */
  suspended: boolean
  /** Consecutive failed connection attempts since the last frame (or `open`). */
  attempts: number
  /** The pending backoff timer, while the pool is waiting to try again. */
  retry?: ReturnType<typeof setTimeout> | null
  /** True once the pool gave up: re-armed by a frame, `pageshow` or a visible page. */
  stopped?: boolean
  /** The pool's own connection listeners, so a re-opened source is wired the same way. */
  onOpen?: (event: any) => void
  onError?: (event: any) => void
}
const pageStreams = new Map<any, PageStream>()

/**
 * Let go of ONE source's listeners — the pool's, not the caller's.
 *
 * A retry (and a `pagehide`) replaces or closes the source, and the old one must stop
 * talking to this pool: an `error` from a closed source would otherwise schedule a second
 * retry beside the first, and a frame from a source nobody holds would be delivered twice.
 * @private
 */
function detachStreamSource(entry: PageStream): void {
  entry.source.removeEventListener?.(BRIDGE_RECORD_EVENT, entry.onRecord)
  if (entry.onOpen) entry.source.removeEventListener?.('open', entry.onOpen)
  if (entry.onError) entry.source.removeEventListener?.('error', entry.onError)
}

/** Wire one source into the pool: the frame listener plus the connection policy. @private */
function attachStreamSource(entry: PageStream, source: BridgeEventStream): void {
  entry.source = source
  source.addEventListener(BRIDGE_RECORD_EVENT, entry.onRecord)
  if (!entry.open) return // an injected stream carries no policy: the caller opened it
  if (entry.onOpen) source.addEventListener('open', entry.onOpen)
  if (entry.onError) source.addEventListener('error', entry.onError)
}

/**
 * One failed connection attempt: back off, or give up.
 *
 * The pool takes the decision back from the browser. A real `EventSource` retries on its
 * own schedule and forever, so the failing source is CLOSED here (which cancels its
 * internal reconnect) and the next attempt is this pool's, after a doubling delay. When
 * the declared attempt count is reached the pool stops: no further socket, no further
 * console line, and the page's request count stops growing because of a dead backend.
 * A re-armed pool is what a frame, `pageshow` or a visible document asks for.
 *
 * A stream the pool did not open (an injected `stream`) is never reopened — it belongs to
 * the caller — but it still counts towards the give-up, so a broken injection reports once.
 * @private
 */
function retryPageStream(key: any, entry: PageStream): void {
  if (entry.suspended || entry.stopped || entry.retry) return
  entry.attempts += 1
  detachStreamSource(entry)
  entry.source.close?.()
  if (!entry.open || entry.attempts >= STREAM_MAX_ATTEMPTS) {
    entry.stopped = true
    if (entry.open && isDev()) {
      console.warn(
        `[Loomor] the record stream at ${key} failed ${entry.attempts} time(s) — the pool stopped ` +
        'retrying until this page is shown again or a frame arrives. Check the owner with ' +
        '`curl -N -H \'Accept: text/event-stream\' <stream-url>`; a stream the owner answers with ' +
        'anything but `200 text/event-stream` is fatal for EventSource (05 §4).',
      )
    }
    return
  }
  const delay = Math.min(STREAM_RETRY_BASE_MS * 2 ** (entry.attempts - 1), STREAM_RETRY_CAP_MS)
  entry.retry = setTimeout(() => {
    entry.retry = null
    if (entry.suspended || entry.stopped || !entry.open) return
    const source = entry.open()
    // An opener that threw or answered `null` (no `EventSource` in this environment) is
    // the same outage: count it and take the next step of the policy.
    if (!source) { retryPageStream(key, entry); return }
    attachStreamSource(entry, source)
  }, delay)
}

/**
 * Re-arm every stream the pool gave up on.
 *
 * Called when the page is shown again (`pageshow`) or when the document becomes visible:
 * a visitor who came back to a tab whose backend was down gets a fresh attempt window
 * instead of a page that will never hear a record again. Entries the pool did not open,
 * and entries whose policy is still running, are left alone.
 */
export function rearmBridgeStreams(): void {
  for (const [key, entry] of pageStreams) {
    if (!entry.stopped || !entry.open || entry.retry) continue
    entry.stopped = false
    entry.attempts = 0
    const source = entry.open()
    if (!source) { retryPageStream(key, entry); continue }
    attachStreamSource(entry, source)
  }
}

/**
 * Let go of the page's streams when the document goes away.
 *
 * A stream outlives the document that opened it: the response never ends, so the
 * browser cannot reuse that socket, and a page it has navigated away from keeps the
 * connection until the browser decides to collect it. Measured on this repository's
 * reference project: one same-tab navigation per route left ONE extra SSE per route on
 * the server (six after six routes), and with the browser's six connections per origin
 * all held by pages nobody was looking at, the next module and the next bridge read sat
 * queued with no answer for ~18 s — which reads downstream as "the islands never
 * mounted". `pagehide` is the last moment the leaving page can let go; a page the
 * browser restores from its back/forward cache re-opens lazily on `pageshow`.
 * @private
 */
function suspendPageStreams() {
  for (const entry of pageStreams.values()) {
    if (!entry.open || entry.suspended) continue
    // A retry that is waiting belongs to the page that is LEAVING: its timer would only
    // reopen a stream for a document nobody is looking at.
    if (entry.retry) { clearTimeout(entry.retry); entry.retry = null }
    detachStreamSource(entry)
    entry.source.close?.()
    entry.suspended = true
  }
}

/** Re-open the streams a restored page is still subscribed to. @private */
function resumePageStreams() {
  for (const entry of pageStreams.values()) {
    if (!entry.open || !entry.suspended) continue
    const source = entry.open()
    if (!source) continue
    // A restored page starts a fresh attempt window: the outage that gave up may have
    // ended while the document was away, and re-arming here costs one connection.
    entry.attempts = 0
    entry.stopped = false
    entry.suspended = false
    attachStreamSource(entry, source)
  }
}

/**
 * The page becoming VISIBLE is the visitor's own signal that this page matters again.
 * @private
 */
function onVisibilityChange() {
  const doc: any = (globalThis as any).document
  if (doc?.visibilityState === 'visible') rearmBridgeStreams()
}

let pageLifecycleInstalled = false
/** Install the page events once, in a browser (a probe's fake document has none). @private */
function installPageLifecycle() {
  if (pageLifecycleInstalled) return
  const page: any = globalThis
  if (typeof page.addEventListener !== 'function' || typeof page.document === 'undefined') return
  pageLifecycleInstalled = true
  page.addEventListener('pagehide', () => {
    // The two things a page holds that outlive its document: the record streams it opened,
    // and the channel that reaches the app's other tabs. They are released in the same
    // place because they answer the same boundary, and because the channel's half is also
    // an ELIGIBILITY question (`suspendPageChannel`).
    suspendPageChannel()
    suspendPageStreams()
  })
  page.addEventListener('pageshow', (event: any) => {
    if (event?.persisted) {
      // A RESTORED document: re-open the channel before the streams, then let every home
      // read its owner — a page that ran no JavaScript while it was away paints the record
      // it left with, and a stream that re-opens carries no news until somebody writes.
      resumePageChannel()
      resumePageStreams()
    } else {
      // A fresh document (this listener only runs for the module's own page state when a
      // browser shows the SAME one again): nothing is suspended from here on.
      pageChannelAway = false
    }
    // A page the browser restored (or that was merely reloaded) is a fresh chance for a
    // backend that was unreachable: the policy below stops asking, this starts again.
    rearmBridgeStreams()
  })
  const doc: any = page.document
  if (typeof doc?.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', onVisibilityChange)
  }
}

/**
 * Listen to the server's record announcements, sharing one connection per URL.
 * @param key The resolved URL, or the pre-opened stream a caller injected
 * @param open Opens the connection when it is the first listener (not called for an injected stream)
 * @private
 */
function subscribeBridgeStream(
  key: any,
  open: () => BridgeEventStream | null,
  handler: (announcement: BridgeSyncAnnouncement) => void,
): () => void {
  let entry = pageStreams.get(key)
  if (!entry) {
    const source = typeof key === 'string' ? open() : key as BridgeEventStream
    if (!source) return () => {}
    const listeners = new Set<(announcement: BridgeSyncAnnouncement) => void>()
    const created: PageStream = {
      source,
      listeners,
      onRecord: (event: any) => {
        // A frame is proof the connection works: the failure count and any give-up are
        // cleared, so a backend that comes back is heard without a reload.
        created.attempts = 0
        created.stopped = false
        let parsed: unknown
        try {
          parsed = JSON.parse(event?.data)
        } catch {
          return // a frame that is not our JSON is the server's business
        }
        for (const listener of [...listeners]) listener(parsed as BridgeSyncAnnouncement)
      },
      open: typeof key === 'string' ? open : undefined,
      suspended: false,
      attempts: 0,
    }
    if (created.open) {
      // `open` (the connection is up) also re-arms the policy: a browser that connected
      // and then lost the stream has NOT failed to reach the backend.
      created.onOpen = () => { created.attempts = 0; created.stopped = false }
      created.onError = () => retryPageStream(key, created)
    }
    attachStreamSource(created, source)
    entry = created
    pageStreams.set(key, entry)
    if (typeof key === 'string') installPageLifecycle()
  }
  entry.listeners.add(handler)
  return () => {
    const current = pageStreams.get(key)
    if (!current) return
    current.listeners.delete(handler)
    if (current.listeners.size > 0) return
    pageStreams.delete(key)
    if (current.retry) { clearTimeout(current.retry); current.retry = null }
    detachStreamSource(current)
    current.source.close?.()
  }
}

/**
 * Open the page's own stream for a page-level subscriber, with no options: the dev
 * reload client's frames travel on the page's origin, so the `credentials` decision a
 * cross-origin transport makes for itself does not apply.
 * @private
 */
function openPageStream(url: string): BridgeEventStream | null {
  const Ctor: any = (globalThis as any).EventSource
  if (typeof Ctor !== 'function') return null
  try {
    return new Ctor(url)
  } catch {
    return null
  }
}

/**
 * Subscribe to ONE NAMED frame on the page's record stream, riding the connection the
 * bridges already hold — and opening it when this is its first subscriber.
 *
 * The injected dev reload client is the caller, and it cannot import this module: it is
 * served as a plain file, with no import map, before any island module has been
 * fetched. So the runtime publishes this entry point on `globalThis` instead of the
 * client opening a SECOND `EventSource` to the same endpoint, which costs a dev page
 * another of the browser's six connections per origin for as long as the page is open
 * — and the browser's answer to the seventh is to queue it in silence, which is how
 * two open tabs became a debugging session about a hang rather than about a stream.
 *
 * The subscription counts towards the pool's refcount: the connection cannot be closed
 * under it while bridges mount, park and destroy around it.
 *
 * @param url The record stream's URL. A page-relative path is fine: it is resolved to the key
 *   the bridges use, so such a caller joins their connection instead of adding one
 * @param frame The SSE event name (`reload`, `reload-error`)
 * @param handler Called with the parsed payload of each frame
 * @returns A release that removes the listener and gives up its reference
 */
export function subscribeNamedFrame(
  url: string,
  frame: string,
  handler: (payload: any) => void,
): () => void {
  // The KEY is the one the bridges use, not the string this caller typed. A caller that
  // cannot import this module (the dev reload client, served as a plain file with no import
  // map) only has the page-relative path, while a page that declares an API base resolves the
  // record stream to an ABSOLUTE URL — this is the same `resolveEndpoint` the transport makes
  // at its own subscribe. Keyed by the raw path, such a caller got a pool entry of its OWN: a
  // SECOND connection to the endpoint this whole subscription exists to share, which no test
  // that leaves `apiBase` empty can see. Resolving here is the one place a module-less caller
  // can be handed the page's own key.
  const key = resolveEndpoint(url)
  // The no-op record listener is this subscription's reference: without it the pool
  // would close the source the moment the last bridge let go.
  const release = subscribeBridgeStream(key, () => openPageStream(key), () => {})
  const entry = pageStreams.get(key)
  if (!entry) return release
  const listener = (event: any) => {
    let payload: any = event?.data
    try {
      payload = JSON.parse(event?.data)
    } catch {
      // A frame that is not JSON is passed through as the raw text: the caller decides.
    }
    handler(payload)
  }
  entry.source.addEventListener(frame, listener)
  return () => {
    entry.source.removeEventListener?.(frame, listener)
    release()
  }
}

// The handshake, one line: a module served as a plain file (dev's reload client) can
// only reach the pool through a global. Nothing else reads it.
;(globalThis as any).__LOOMOR_BRIDGE_STREAM_SUBSCRIBE__ = subscribeNamedFrame

/**
 * Tell THIS page that a record changed, wherever the news came from. A DOM event, not
 * a callback: the transport is created at module scope (often before the manifest
 * exists), while the listener that acts on it belongs to the page entry. No document
 * (SSR, a probe in Node) means nobody to tell.
 * @private
 */
function dispatchSynced(namespace: string, announcement: Pick<BridgeSyncAnnouncement, 'timestamp' | 'version'>): void {
  const target: any = (globalThis as any).document
  if (!target || typeof target.dispatchEvent !== 'function') return
  const detail = { namespace, timestamp: announcement.timestamp, version: announcement.version }
  try {
    const event = typeof (globalThis as any).CustomEvent === 'function'
      ? new (globalThis as any).CustomEvent(BRIDGE_SYNCED_EVENT, { detail })
      : Object.assign(new EventShim(BRIDGE_SYNCED_EVENT), { detail })
    target.dispatchEvent(event)
  } catch {
    // A page that cannot dispatch (a minimal DOM double) loses the revalidation
    // hint only — the write already landed and local state is applied.
  }
}

/**
 * A landed write: this page is told, and every other open tab of this app is too.
 * @private
 */
function announceSynced(namespace: string, record: Pick<BridgeSyncRecord, 'timestamp' | 'version'>, channel: BridgeSyncChannel | null): void {
  dispatchSynced(namespace, record)
  if (!channel) return
  try {
    channel.postMessage({ namespace, timestamp: record.timestamp, version: record.version, tab: TAB_ID })
  } catch {
    // A channel that cannot post costs the other tabs' freshness only; the write
    // landed and this page was already told.
  }
}

/** The tiny event the fallback path (no `CustomEvent`) needs. @private */
class EventShim {
  type: string
  detail: unknown = null
  constructor(type: string) { this.type = type }
}

/**
 * Create a server-sync transport for a bridge (config.sync contract).
 * @throws {Error} when `endpoint` or `namespace` is missing
 */
export function createServerSync({
  endpoint,
  namespace,
  fetchFn = fetch,
  headers = {},
  credentials = 'same-origin',
  channel,
  stream = BRIDGE_EVENTS_PATH,
  streamFactory,
  coalesceMs = ANNOUNCEMENT_COALESCE_MS,
}: ServerSyncOptions = {}): ServerSync {
  if (!endpoint || !namespace) {
    throw new Error('[Loomor] createServerSync requires { endpoint, namespace }')
  }
  const syncNamespace: string = namespace
  /** The timestamp of this tab's most recent accepted write — its own echo, dropped. */
  let lastWrittenAt: number | undefined
  /**
   * The ONE default way to open a stream: the browser's EventSource, if any.
   *
   * A CROSS-ORIGIN stream needs its own flag: `credentials: 'include'`
   * is what the fetches ask for, and `EventSource` spells the same request
   * `withCredentials` — without it the connection carries no cookie, so a backend
   * that filters or owns records per principal sees an anonymous subscriber. A
   * same-origin stream is opened without options, exactly as before.
   */
  const openStream = (url: string): BridgeEventStream | null => {
    if (streamFactory) return streamFactory(url)
    const Ctor: any = (globalThis as any).EventSource
    if (typeof Ctor !== 'function') return null // Node (SSR, the compiler, a probe)
    try {
      return credentials === 'include' ? new Ctor(url, { withCredentials: true }) : new Ctor(url)
    } catch {
      return null
    }
  }
  // An injected channel is the test's business; the page's own one is opened lazily,
  // because a bridge module also evaluates in Node (the compiler reads declarations).
  const syncChannel = (): BridgeSyncChannel | null => (channel === undefined ? openPageChannel() : channel)
  /** Resolved per request: the page manifest is what carries `apiBase`. */
  const url = () => `${resolveEndpoint(endpoint)}/${encodeURIComponent(namespace)}`
  /**
   * A READ sends no header of its own — and that is a request-count decision, not tidiness.
   *
   * `Content-Type: application/json` on a GET describes a body a GET does not have, and a
   * cross-origin `apiBase` pays for it: the value is not CORS-safelisted, so the browser
   * answers every read with an `OPTIONS` first. A field project measured it — a page with
   * seven bridges sent seven extra round trips on load, and on `loomor serve` they were
   * half of a board page's requests (2026-11-14). A WRITE still carries it, because a POST
   * with a JSON body must say so. The caller's own `headers` ride both ways: an owner that
   * needs one (a tenant id, a token) asks for it and accepts the preflight it costs.
   * @private
   */
  const readHeaders: Record<string, string> = { ...headers }
  const jsonHeaders: Record<string, string> = { 'Content-Type': 'application/json', ...headers }

  let pending: BridgeSyncRecord | null = null
  let inFlight = false
  /**
   * The callers waiting on the pending slot, popped by the attempt that STARTS.
   *
   * A record written while a POST is in flight is coalesced: it is carried by the
   * follow-up attempt, so settling it with the in-flight one would report a record that
   * attempt never held.
   * @private
   */
  let waiters: Array<(outcome: BridgeWriteOutcome) => void> = []
  /**
   * One report per outage, not one per keystroke.
   *
   * A bridge writes on every change, so a missing endpoint would otherwise turn a
   * console into a waterfall within a second — which is how the real message gets
   * lost. The flag re-arms on the first ACCEPTED write: a failure after a success is
   * news again (the endpoint went away), a second failure in the same outage is not.
   * @private
   */
  let writeFailureReported = false

  async function flush(): Promise<void> {
    if (inFlight || !pending) return
    inFlight = true
    const record = pending
    pending = null
    const answered = waiters
    waiters = []
    let outcome: BridgeWriteOutcome = { ok: false, message: 'the write was not attempted' }
    try {
      const res = await fetchFn(url(), {
        method: 'POST',
        headers: jsonHeaders,
        credentials,
        body: JSON.stringify(record),
      })
      // The status travels on the error: it is the boundary's answer, and the one fact
      // an app can branch on (400 an undeclared key, 403 a foreign origin, 415 a content type, 413 oversize) rather than a bare "it failed".
      //
      // The REFUSAL TEXT travels with it. A boundary that refuses says why in its body
      // (`{ error }` from `ctx.readWrite`, an app's own sentence for a 409), and that
      // sentence used to be dropped on the floor: `writeStatus().error.message` read
      // `HTTP 409` and no UI could tell the visitor what happened (report C9).
      if (!res.ok) {
        const { text: refusal, code, records } = await refusalDetail(res)
        // The code leads the sentence when the owner named one: `HTTP 400 —
        // E_BRIDGE_WRITE_SCHEMA — <reason>`. A reader sees the status and the reason; a
        // page reads `writeStatus().error.code` — the message is what flows into `show`.
        const said = [refusal, code].filter(Boolean)
        throw Object.assign(
          new Error(said.length ? `HTTP ${res.status} — ${code ? `${code} — ` : ''}${refusal}` : `HTTP ${res.status}`),
          // The refusal's own ROLLBACK rides the error to the outcome below: a write whose
          // plans touch one home never becomes a transaction, so this is the only path by
          // which the owner's record reaches that home (`BridgeWriteOutcome.records`).
          { status: res.status, refusal, code: code || undefined, ...(records ? { records } : {}) },
        )
      }
      // The server now holds this record. Announce it on the page: a cached page (ISR)
      // has to be revalidated or the next request serves HTML the backend no longer
      // agrees with, and the entry is the only layer that knows the page's mode.
      // Other TABS of this app are told the same way — they rendered a record this
      // write just replaced. Identity only, either way: the record itself is the
      // server's business.
      lastWrittenAt = record.timestamp
      writeFailureReported = false
      announceSynced(syncNamespace, record, syncChannel())
      outcome = { ok: true }
    } catch (e: any) {
      // Write-through failure: local state stays applied; never throw into the frame.
      // The report names the ONE fact a page cannot show itself — the record did not
      // land, and where it was sent — because the cause is almost always ownership:
      // a `synced` bridge posting to a front with no `/api/bridges` and no declared
      // `backend.origin`.
      if (!writeFailureReported) {
        writeFailureReported = true
        reportError({
          message: `bridge '${syncNamespace}' did not persist: POST ${url()} failed (${(e as Error).message}). `
            + 'Local state is applied and nothing is stored. A synced bridge needs an OWNER — a backend '
            + '(`backend.origin`, published as `apiBase`) or a process that mounts `/api/bridges`; '
            + '`loomor serve` mounts the snapshot read, not the write. Declare the origin, or make the '
            + 'bridge `ephemeral`/`snapshot` if it has no owner.',
          phase: 'bridge',
          // The HOME this failure is about, so the dev panel can retire the line when the
          // same namespace later writes successfully — that success is the only "resolved"
          // signal a bridge failure can have (report F16). `loomor:bridge-synced` carries
          // the same string to the page.
          home: syncNamespace,
        })
      }
      // Only the facts that exist are on the answer: a status-less failure (the request
      // never left) and a code-less one (a proxy answered in prose) must not carry
      // `undefined` keys — a caller comparing the outcome to a literal is comparing a
      // contract, not a shape that varies by branch.
      outcome = {
        ok: false,
        ...(typeof e?.status === 'number' ? { status: e.status } : {}),
        ...(typeof e?.code === 'string' ? { code: e.code } : {}),
        // The owner's current record, when the refusal carried one — the half the home
        // adopts instead of keeping the value it already applied (F34).
        ...(e?.records && typeof e.records === 'object' && !Array.isArray(e.records) ? { records: e.records } : {}),
        message: e instanceof Error ? e.message : String(e),
      }
    } finally {
      inFlight = false
      if (pending) flush() // coalesced follow-up with the freshest record
    }
    // The callers that were waiting when this attempt STARTED. A record that arrived
    // while it was in flight is carried by the follow-up above and settled by that one —
    // answering it here would report an attempt that never held its record.
    for (const settle of answered) settle(outcome)
  }

  // The COLLECTION route several homes can be written to in ONE request. Capability is
  // DISCOVERED, not declared: an owner that answers `404`/`405` here has no transaction
  // route — a POST to a route that does not exist applies nothing — and every home keeps
  // its own write, the documented boundary. The verdict is remembered for the page, so a
  // project without the route pays one refused request, not one per commit.
  const transactionEndpoint = resolveEndpoint(endpoint)
  let transactionSupported = true

  return {
    namespace: syncNamespace,
    /**
     * The transaction half of the same owner (see `ServerSync.transaction`): one POST
     * carrying every home's record, answered all-or-nothing, with the owner's records on
     * a refusal so the page can roll back onto them.
     */
    transaction: {
      endpoint: transactionEndpoint,
      supported: () => transactionSupported,
      async write(entries: BridgeTransactionEntry[]): Promise<BridgeTransactionOutcome> {
        let res: Response
        try {
          res = await fetchFn(transactionEndpoint, {
            method: 'POST',
            headers: { ...readHeaders, 'content-type': 'application/json' },
            credentials,
            body: JSON.stringify({ writes: entries }),
          })
        } catch (e: any) {
          return { ok: false, message: e instanceof Error ? e.message : String(e) }
        }
        if (res.ok) {
          try { await res.arrayBuffer() } catch { /* a 200 with no body is still a 200 */ }
          // ONE transaction is news for every home it wrote, not only this transport's:
          // the page event revalidates a cached page, the channel tells the other tabs.
          for (const entry of entries) {
            if (entry.namespace === syncNamespace) lastWrittenAt = entry.timestamp
            announceSynced(entry.namespace, { timestamp: entry.timestamp, version: entry.version }, syncChannel())
          }
          return { ok: true }
        }
        const detail = await refusalDetail(res)
        if (res.status === 404 || res.status === 405) {
          transactionSupported = false
          if (isDev()) {
            console.warn(
              `[Loomor] ${transactionEndpoint} has no transaction route: a multi-home commit ` +
              'is written per home and is atomic in the local store only. Mount one ' +
              '(loomor/server/bridgeBatch) to make commit() all-or-nothing.',
            )
          }
        }
        return {
          ok: false,
          status: res.status,
          ...(detail.code ? { code: detail.code } : {}),
          message: detail.text || `HTTP ${res.status}`,
          ...(detail.records ? { records: detail.records } : {}),
        }
      },
    },
    async read() {
      try {
        const res = await fetchFn(url(), { headers: readHeaders, credentials })
        if (!res.ok) {
          // AN ERROR BODY IS STILL A BODY. Left unread it keeps its connection — one of
          // the browser's six per origin — allocated for as long as the page lives, and a
          // page with five bridges then spends its whole budget on 404s: the next page's
          // document queues in silence, with no failed request to point at. Measured on
          // `loomor serve`, where each read was answered with a 171 KB HTML 404. The
          // status is the answer, so the body is drained and dropped.
          try { await res.arrayBuffer() } catch { /* a stub without a body still answers by status */ }
        }
        if (res.status === 404) return null // fresh start — nothing stored yet
        if (!res.ok) throw new Error(`sync read failed: HTTP ${res.status}`)
        const stored: unknown = await res.json()
        return stored && typeof stored === 'object' ? stored as BridgeStoredResponse : null
      } catch (e: any) {
        if (isDev()) console.warn(`[Loomor] Bridge sync (GET ${url()}) failed:`, (e as Error).message)
        return null
      }
    },
    write(record: BridgeSyncRecord) {
      pending = record // last-wins: the freshest record wins while a POST is in flight
      const settled = new Promise<BridgeWriteOutcome>((settle) => { waiters.push(settle) })
      flush()
      return settled
    },
    /**
     * Be told when ANOTHER tab wrote this namespace (see `ServerSync.subscribe`).
     * Nothing is delivered for this tab's own writes — a tab applied its own record
     * when it wrote it, and re-reading it would be a request per keystroke.
     */
    subscribe(handler: (announcement: BridgeSyncAnnouncement) => void): () => void {
      const releases: Array<() => void> = []

      /**
       * The announcements waiting out the coalescing window, and the timer that ends it.
       *
       * Last-wins inside the window: the deliveries carry identity only, so the freshest
       * one is the whole of the news — nothing is lost by dropping the earlier ones.
       * @private
       */
      let coalesced: BridgeSyncAnnouncement | null = null
      let coalesceTimer: ReturnType<typeof setTimeout> | null = null

      /** The ONE page event and the ONE read a window is worth, whatever arrived in it. @private */
      const flushDelivery = (): void => {
        coalesceTimer = null
        const message = coalesced
        coalesced = null
        if (!message) return
        if (!receiveForeign(message)) return // our own tab on the channel
        handler(message)
      }

      /**
       * One announcement, from either wire. Both carry identity only and both end
       * in the same page event, so the entry revalidates once however the news
       * arrived; the home's own reconcile coalesces the read that follows.
       *
       * And the announcements THEMSELVES are merged over a short window: a record that
       * moves continuously (a price tick, a job stream) is one delivery per window, not
       * one record read per announcement (report C12 — the read side had no window while
       * the write side had two).
       */
      const deliver = (raw: unknown): void => {
        const message = raw as BridgeSyncAnnouncement | undefined
        if (!message) return
        // The page's own restore signal: no record moved and no namespace is named, so the
        // filter below cannot judge it — this home reads its owner, which is the only way a
        // page that was away learns what changed. Compared by IDENTITY, not by the flag: a
        // message off a wire is never this object, so a tab cannot ask this page to re-read
        // by posting one (`revalidate` is on the public announcement shape for readers of it).
        if (message === REVALIDATE_RESTORED) { handler(message); return }
        if (typeof message.namespace !== 'string') return
        if (message.namespace !== syncNamespace) return // another home's record
        // This tab's own write, echoed back by the server: it was applied when it
        // landed, and a page never re-reads what it just wrote.
        if (message.timestamp !== undefined && message.timestamp === lastWrittenAt) return
        if (coalesceMs > 0) {
          coalesced = message
          if (coalesceTimer === null) coalesceTimer = setTimeout(flushDelivery, coalesceMs)
          return
        }
        if (!receiveForeign(message)) return // our own tab on the channel
        handler(message)
      }

      if (channel !== null) {
        // An injected channel is this transport's private link: it belongs to whoever
        // passed it, so its messages reach this transport's handler and nobody else's.
        if (channel) {
          const listener = (event: any) => deliver(event?.data)
          channel.addEventListener('message', listener)
          releases.push(() => channel.removeEventListener('message', listener))
        } else {
          releases.push(subscribeBridgeSync(deliver))
        }
      }

      if (stream !== false) {
        const url = typeof stream === 'string' ? resolveEndpoint(stream) : null
        releases.push(subscribeBridgeStream(url ?? stream, () => openStream(url as string), deliver))
      }

      return () => {
        // A window that is still open belongs to this subscription: its timer is dropped
        // with it, so a destroyed home cannot be told about a record it no longer holds.
        if (coalesceTimer !== null) { clearTimeout(coalesceTimer); coalesceTimer = null }
        coalesced = null
        for (const release of releases) release()
      }
    },
  }
}
