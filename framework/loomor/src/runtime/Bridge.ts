// Bridge System for Loomor
// Normative contract: docs/contracts/loomor.d.ts
// Core semantics: get / set(updates) / commit / subscribe
// Sugar surface: set(key,value), commit(updates), commit({SET,GET}),
//   multi-bridge commit({bridgeName: updates}), batch(fn), select(key)
// Rules: no business logic; atomic transactions; no partial apply on error.

import { reactive } from './state.js'
import { reportError } from './RuntimeAPI.js'
import { LoomorError, MAX_UPDATE_DEPTH, isDev, isDevBrowser } from './errors.js'
import { devTrackBridge } from './devtrack.js'
// The "what does this projection READ" question, asked by the write path below AND by the
// serve boundary (cli/projectModel.ts). One implementation, because the frame's keep-rule and
// the boundary's refuse-rule are the same rule from two ends (`E_BRIDGE_WRITE_READ_KEY`).
import { projectionReadsKey } from './projectionKeys.js'
// TYPE-ONLY on purpose: the module itself is 10.1 KiB gzip and a page whose homes are
// all `snapshot`/`ephemeral` must not download a record transport (report R-07b). It is
// reached through `lazyServerSync` below, so the import is erased and the edge becomes
// a runtime decision (`import('./bridgeTransport.js')` on first use).
import type { ServerSync, BridgeSyncAnnouncement } from './bridgeTransport.js'

// What a cross-tab announcement carries: identity, never the record.
// The transport defines it (`ServerSync.subscribe`) — one shape, one home.
export type { BridgeSyncAnnouncement }

export { LoomorError, MAX_UPDATE_DEPTH }

/** Where a bridge is reachable. */
export type BridgeScope = 'page' | 'session' | 'ephemeral'
/** Persistence class. */
export type BridgeDurability = 'ephemeral' | 'synced' | 'snapshot'
/**
 * Whether a shared FILE may stand in for this home's record.
 *
 * `file` is the default: `loomor snapshot` writes `__data/<id>.json` and every reader
 * (dev, serve, build) boots from it. `none` says the record is the CALLER's — a
 * visitor's identity is the case that matters — so no file is read, written or baked
 * into a page, and a stray file is a `doctor` problem rather than a silently shipped
 * first paint. A development mock still supplies one: a fixture is explicit and
 * dev-only, while a data file is what a build publishes.
 */
export type BridgeRecord = 'file' | 'none'
/** A bridge record: the declared keys and their values. */
export type BridgeState = Record<string, unknown>

/** How this home's raw record becomes its state. Pure + idempotent. */
export type BridgeProjection = (record: BridgeState) => Partial<BridgeState> | void

/**
 * Persist schema — `ttl` is in SECONDS.
 *
 * Contract vs implementation is different ON PURPOSE (audit C-TY-2/C-TY-3):
 * `docs/contracts/loomor.d.ts` states the author-facing shape (fields required, `storage`
 * a closed enum), while this runtime type keeps every field optional and `storage` a free
 * string. That is not drift to "fix": `createBridge(id)` with no config is a supported
 * call (sugar and the conformance suite rely on it), an omitted field must fall back to its
 * default, and a custom storage-adapter name is legal. The real guarantee is enforced at
 * construction (see createBridge below), which rejects invalid values with a
 * machine-readable E_BRIDGE_INVALID_CONFIG rather than via the type surface.
 */
export interface BridgePersist {
  storage?: string
  namespace?: string
  version?: string
  ttl?: number
}

/** What a storage read may return: the wrapped record, or a bare state object. */
export interface BridgeStoredRecord extends BridgeState {
  data?: BridgeState
  timestamp?: number
  version?: string
}

/** The write-through payload — ONE per frame per synced bridge. */
export interface BridgeSyncRecord {
  data: BridgeState
  timestamp: number
  version?: string
}

/**
 * Why a write-through did not land.
 *
 * `status` is the owner's HTTP status when one answered — `400` an undeclared key, a
 * wrong top-level type or a derived key, `403` a foreign origin, `415` a content type,
 * `413` oversize (the boundary's table) — and absent when the request never
 * reached an owner (offline, a refused connection, a record that would not serialise).
 *
 * `code` is the owner's STABLE half when it named one (`E_BRIDGE_WRITE_SCHEMA`,
 * `E_BRIDGE_WRITE_READ_ONLY`, or an app's own): the field a page branches on, while
 * `message` is the sentence a visitor reads. It is read from the same answer that carries
 * the sentence — the transport already answers with both, and this record used to keep
 * only the sentence, so the documented `writeStatus().error.code` reader read `undefined`
 * (report F14's second half, row 166).
 */
export interface BridgeWriteFailure {
  message: string
  status?: number
  code?: string
  at: number
}

/**
 * What the owner did with this home's writes — the ONE fact `set()` cannot return.
 *
 * A write is QUEUED and answered later, so no return value from `set()`
 * can carry its outcome; the page applied the value locally and nothing else knows. This
 * is that outcome, as state: `attempts === 0` means nothing has settled yet — or the
 * transport reports nothing (`BridgeSync.write` returns no promise) — so the home says
 * "unknown" and never "stored".
 */
export interface BridgeWriteStatus {
  /** Write-throughs whose outcome is known this session. */
  attempts: number
  /** How many of those did not land. */
  failures: number
  /** The most recent failure; `null` once a later write landed. */
  error: BridgeWriteFailure | null
}

export interface BridgeSync {
  /**
   * The namespace this home's record lives under. `createServerSync`
   * always carries it; a hand-written transport may omit it, and then the home declares
   * its record identity through `persist.namespace` alone.
   */
  namespace?: string
  read?: () => Promise<BridgeStoredRecord | null | undefined>
  /**
   * Write this frame's record through to the owner.
   *
   * The home QUEUES the call (one per frame), so a synchronous return
   * cannot carry the outcome. Return a promise when the transport can answer: the home
   * then records the settled attempt — a rejection is a write that did not land — and
   * exposes it to the island through `writeStatus()` / `onWriteStatus()`. That is the
   * only path by which a page can tell "saved" from "dropped". A transport that returns
   * nothing stays valid (fire-and-forget) and leaves the status UNREPORTED: unknown, not
   * "stored". Keep reporting the reason yourself — the platform channel is still where a
   * developer reads it, and the status is where the APP acts on it.
   */
  write?: (record: BridgeSyncRecord) => void | Promise<unknown>
  /**
   * Be told that ANOTHER tab wrote this home's record. The transport
   * owns the channel; the bridge owns what to do with the news (re-read and adopt).
   * @returns Detach the subscription
   */
  subscribe?: (handler: (announcement: BridgeSyncAnnouncement) => void) => () => void
}

export interface BridgeConfig<S extends BridgeState = BridgeState> {
  scope?: BridgeScope
  durability?: BridgeDurability
  record?: BridgeRecord
  state?: S
  projection?: BridgeProjection
  persist?: BridgePersist
  sync?: BridgeSync
  /**
   * Who may READ this record (F39). `same-origin` (the default) is today's bytes: a
   * browser on another origin gets no `Access-Control-Allow-Origin`, so it cannot read
   * the answer. `public` sends `*`. `owner` answers `401` without the project's bearer
   * token (`bridges.ownerToken` in `loomor.config.*`).
   *
   * It is a BROWSER boundary, not confidentiality: a `curl`, a script or a server-side
   * fetch reads a `same-origin` record just the same. The only way to keep a record out
   * of a reader's hands is to not ship it — put the credential in the app's backend.
   */
  read?: BridgeRead
  /**
   * Static-analysis knobs. `allowPublic` names record keys `doctor` must not report as
   * credential-shaped — a documented, per-key answer to a false positive (F39).
   */
  doctor?: { allowPublic?: string[] }
  /** Forbidden — present only so the rejection can name the keys. */
  methods?: Record<string, unknown>
}

/**
 * A record's declared read contract (F39).
 *
 * `same-origin` is the default and the observable behaviour of every tree that declares
 * nothing: no `Access-Control-Allow-Origin`, so a cross-origin browser cannot read the
 * answer. `public` is what a multi-front project needs (and today writes by wildcarding
 * its own backend). `owner` is the framework's own gate: a bearer token from the
 * project's config, never the session cookie — a bridge write is anonymous by design.
 */
export type BridgeRead = 'same-origin' | 'public' | 'owner'

const BRIDGE_READS: readonly BridgeRead[] = ['same-origin', 'public', 'owner']

/** When a subscriber runs: bindings first, effects after. */
export type SubscriberPhase = 'binding' | 'effect'

export interface SubscribeOptions {
  phase?: SubscriberPhase
  /** Document order stand-in; the compiler assigns the real DOM order. */
  order?: number
}

/**
 * The frozen contract's subscription handle (loomor.d.ts: `SubscriptionId`):
 * subscribe() RETURNS AN ID and `unsubscribe(id)` removes it. The implementation
 * used to return a disposer function and have no `unsubscribe` at all (BUG-11),
 * so contract-conforming callers leaked every subscription.
 */
export type SubscriptionId = string
export type Unsubscribe = () => void
export type KeySubscriber = (value: unknown, phase: string) => void
export type UpdatesSubscriber = (updates: BridgeState) => void

/**
 * One `commit()` GET payload. Reads run AFTER the SET block applies, so a
 * transaction can write across homes and read the settled values back in one call:
 *
 *   'items'                                  this home's key
 *   ['items', 'total']                       this home's keys, in order
 *   true                                     this home's whole record
 *   { bridge: 'cart', key: 'items' }         another home's key
 *   { bridge: 'cart', keys: ['items'] }      another home's keys, in order
 *   { bridge: 'cart' }                       another home's whole record
 */
export type CommitGetPayload =
  | string
  | readonly string[]
  | true
  | { bridge: string; key?: string; keys?: readonly string[] }

/** `commit()` argument forms: alias, single-bridge DSL, multi-bridge. */
export type CommitBlocks<S extends BridgeState = BridgeState> =
  | Partial<S>
  | { SET?: Partial<S>; GET?: Record<string, CommitGetPayload> }
  /**
   * Keyed multi-bridge transaction: one entry per home, applied atomically, with the
   * optional `GET` block read back AFTER every home settled.
   *
   * `SET`/`GET` are reserved here: a top-level key that is neither a registered
   * bridge nor one of those two is the MIXED form, which the runtime refuses — it
   * used to fall through to the alias and be dropped in silence.
   */
  | { GET?: Record<string, CommitGetPayload>; [bridge: string]: Partial<BridgeState> | Record<string, CommitGetPayload> | undefined }

/**
 * The object `createBridge` returns: the CORE surface plus the
 * SUGAR expansions. Reads are typed against the declared state keys.
 */
export interface BridgeApi<S extends BridgeState = BridgeState> {
  readonly name: string
  /** The DECLARED state — the schema, never the live values. */
  defaults(): S
  get(): BridgeState
  get<K extends keyof S & string>(key: K): S[K]
  get<K extends keyof S & string>(keys: readonly K[]): S[K][]
  set(updates: Partial<S>): void
  set<K extends keyof S & string>(key: K, value: S[K]): void
  subscribe(fn: UpdatesSubscriber, opts?: SubscribeOptions): SubscriptionId
  subscribe<K extends keyof S & string>(key: K, fn: KeySubscriber, opts?: SubscribeOptions): SubscriptionId
  unsubscribe(id: SubscriptionId): void
  /**
   * The outcome of this home's last settled write-throughs.
   *
   * The island-side answer to "did my write land?": `set()` returns void because the
   * write is queued, so this is what an app renders a failure bar from. Reads a COPY —
   * a reader cannot edit the home's own record of it.
   */
  writeStatus(): BridgeWriteStatus
  /**
   * Be told on every SETTLED write-through — landed or not.
   *
   * Not a state subscription and not a record key: the status is not part of the record,
   * so it cannot collide with one, it is never persisted, and it is delivered whether or
   * not the record changed (a page showing "saving..." has to be told the write landed,
   * or the bar never clears). Register it in `init` and release it in `ctx.onUnmount`.
   * @returns Detach the subscription
   */
  onWriteStatus(fn: (status: BridgeWriteStatus) => void): Unsubscribe
  /** internal: pending (un-flushed) changes — chained-derived pull freshness. */
  isDirty(): boolean
  /** internal: the home's own declared projection. */
  projection(): BridgeProjection | null
  /**
   * internal: the home's own declared transport (`config.sync`).
   *
   * The declaration lives in the config, so this is how a SERVER-side reader reaches
   * it without importing the module a second time: `loomor snapshot` runs `read()` of
   * every home that declares one, against `backend.origin`, and writes the records as
   * the project's snapshots. No bridge may be called this way by app code — the
   * ladder runs it, not a template.
   */
  transport(): BridgeSync | undefined
  /**
   * internal: the home's declared durability.
   *
   * `snapshot` means the record is SERVER-owned content (read-only), so a
   * project that ships it must have the file; `synced` means the record is the client's
   * session, whose absence of a data file is normal. `loomor snapshot --check` is the
   * reader: it must not fail a project for not seeding a session record.
   */
  durability(): BridgeDurability | undefined
  /**
   * internal: can a shared file stand in for this home's record (`config.record`)?
   *
   * A reader asks this before it treats `__data/<id>.json` as a first paint: `snapshot`
   * skips writing it, the project model skips reading it, and `doctor` reports the file
   * as misplaced. Absent means `file` — the behaviour every project had before the
   * declaration existed.
   */
  record(): BridgeRecord | undefined
  /**
   * internal: the namespace this home's RECORD lives under, or null when it declares none.
   *
   * Two fronts on one backend may serve the same bridge id under two namespaces, so the
   * serve boundary has to know which record a session write is — otherwise a write to
   * `admin:catalog` paints the store's own page (cli/projectModel.ts :: paintsRequest).
   * The transport keeps its namespace in a closure, so the declaration is read where the
   * home keeps it: `sync.namespace` when the app passed a transport, else the
   * `persist.namespace` the framework derives one from.
   */
  namespace(): string | null
  /** internal: monotonic state-change counter — the pull-staleness truth for derived sources. */
  version(): number
  commit(blocks: CommitBlocks<S>): void | Record<string, unknown>
  batch(fn: () => void): void
  select<K extends keyof S & string>(key: K): S[K]
  destroy(): void
}

/** One registered subscriber entry. */
interface SubscriberEntry {
  fn: (value?: unknown, phase?: string) => void
  phase: SubscriberPhase | '*'
  order: number
}

/** Extra registry resolvers (derived bridges register here — no import cycle). */
type BridgeLookup = (id: string) => object | undefined

/** A dirty key: `[bridgeId, key]` in first-touch order. */
type DirtyKey = [string, string]

const bridges = new Map<string, BridgeInstance>()
/** Homes removed by detachBridge(), kept alive until attachBridge() or destroy. */
const parkedBridges = new Map<string, BridgeInstance>()
const scopes: Record<BridgeScope, Map<string, BridgeInstance>> = {
  page: new Map<any, any>(),
  session: new Map<any, any>(),
  ephemeral: new Map<any, any>(),
}

// Normative enums — validated at creation; legacy values rejected.
const BRIDGE_SCOPES: readonly BridgeScope[] = ['session', 'page', 'ephemeral']
const BRIDGE_DURABILITY: readonly BridgeDurability[] = ['ephemeral', 'synced', 'snapshot']
const BRIDGE_RECORDS: readonly BridgeRecord[] = ['file', 'none']

// Bridge state notifications flow through subscribers, never ctx.__updates or
// the binding registry; a neutral context opts reactive() out of both
// (island-only rules — bare keys could collide across bridges and islands).
const BRIDGE_STATE_CTX = Object.freeze({ __updates: Object.create(null), __noBindings: true })

// ──────────────────────────────────────────────
// Frame-coalesced propagation
// ──────────────────────────────────────────────
// State application is SYNCHRONOUS; propagation is frame-batched: dirty keys
// accumulate and ONE flush per microtask delivers notifications — per-key
// bindings first (document order), then internal propagation (wildcards),
// then effects. Cascades run as additional rounds inside the same flush,
// guarded by ONE global depth counter.

const dirtyKeys: DirtyKey[] = []      // [bridgeId, key] in first-touch order
// O(1) membership for the queue above: `Array.some` made every set() O(n) in the
// number of dirty keys already queued this frame (PERF-01). Queue order stays in
// the array; this Set only answers "already queued?".
const dirtyKeyIndex = new Set<string>()
const dirtyKeyId = (id: string, key: string): string => `${id}\u0000${key}`
let flushScheduled = false
// The round counter lives INSIDE `flushBridgeFrame`: it counts the
// rounds of one flush, which is the only scope where exceeding MAX_UPDATE_DEPTH
// means a loop. A module-level counter would keep growing across unrelated flushes
// and could never distinguish one runaway chain from a page's normal traffic.
let updateChain: string[] = []        // recent `id:key` entries for the E_UPDATE_LOOP chain
let orderSeq = 0                      // document-order stand-in

function markBridgeDirty(id: string, key: string): void {
  const slot = dirtyKeyId(id, key)
  if (!dirtyKeyIndex.has(slot)) {
    dirtyKeyIndex.add(slot)
    dirtyKeys.push([id, key])
  }
  scheduleBridgeFlush()
}

/** Drop a delivered dirty key from BOTH the ordered queue and the membership index. */
function clearDirtyKeys(): void {
  dirtyKeys.length = 0
  dirtyKeyIndex.clear()
}

function scheduleBridgeFlush(): void {
  if (flushScheduled) return
  flushScheduled = true
  queueMicrotask(() => {
    flushScheduled = false
    try { flushBridgeFrame() }
    catch (e: any) {
      if (e instanceof LoomorError && e.code === 'E_UPDATE_LOOP') {
        // The offending chain was cut inside flushBridgeFrame; report with the
        // normative code and keep the page alive.
        reportError({ message: `[Loomor:E_UPDATE_LOOP] ${e.message}`, phase: 'bridge', islandId: e.meta.chain?.[0] })
      } else {
        const err = e as Error
        reportError({ message: err.message, phase: 'bridge', stack: err.stack })
      }
    }
  })
}

function subscriberError(inst: BridgeInstance, e: unknown): void {
  if (e instanceof LoomorError) throw e // normative errors abort the frame and surface
  const err = e as Error
  reportError({ message: err.message, phase: 'bridge', islandId: inst.id, stack: err.stack })
}

/**
 * One notify round per TICK, not per frame: `scheduleBridgeFlush` queues this on a
 * microtask, so every write inside one task is ONE round (and one DOM flush) while
 * writes 200 tasks apart are 200 rounds. A producer that delivers a burst must
 * coalesce IT (03 R44) — the write path merges only what happens inside one tick.
 * Cascades run as additional rounds, guarded by the ONE global depth counter
 *. Deterministic for tests.
 */
export function flushBridgeFrame(): void {
  let rounds = 0
  while (dirtyKeys.length > 0) {
    rounds++
    if (rounds > MAX_UPDATE_DEPTH) {
      const chain = updateChain.map((k) => `bridge:${k}`)
      clearDirtyKeys()
      updateChain = []
      throw new LoomorError('E_UPDATE_LOOP',
        `Update depth exceeded MAX_UPDATE_DEPTH=${MAX_UPDATE_DEPTH}. Chain: ${chain.join(' -> ')}`,
        { chain })
    }
    const batch = dirtyKeys.splice(0)
    for (const [id, key] of batch) dirtyKeyIndex.delete(dirtyKeyId(id, key))
    const effectsToRun: { inst: BridgeInstance; key: string; s: SubscriberEntry }[] = []
    const wildcardsToRun = new Map<BridgeInstance, BridgeState>() // coalesced updates of this round
    // 4a: per-key bindings run synchronously, in document order
    for (const [id, key] of batch) {
      updateChain.push(`${id}:${key}`)
      if (updateChain.length > 32) updateChain.shift() // bounded chain tail
      const inst = bridges.get(id)
      if (!inst || inst._destroyed) continue
      const subs = Array.from<any>(inst._subscribers.get(key) ?? []).sort((a, b) => a.order - b.order)
      for (const s of subs) {
        if (s.phase === 'binding') {
          try { s.fn(inst._state[key], 'binding') } catch (e: any) { subscriberError(inst, e) }
        } else {
          effectsToRun.push({ inst, key, s })
        }
      }
      const wilds = inst._subscribers.get('*')
      if (wilds && wilds.size > 0) {
        let u = wildcardsToRun.get(inst)
        if (!u) { u = {}; wildcardsToRun.set(inst, u) }
        u[key] = inst._state[key]
      }
    }
    // internal propagation (wildcards, e.g. derived invalidate) — after bindings, before effects
    for (const [inst, u] of wildcardsToRun) {
      // A wildcard subscriber (the derived invalidate hook is one) used to swallow
      // whatever it threw: a broken projection disappeared with no trace and the
      // island kept a stale value. Same channel as per-key subscribers.
      for (const s of inst._subscribers.get('*') ?? []) {
        try { s.fn(u) } catch (e: unknown) { subscriberError(inst, e) }
      }
    }
    // 4b/5: effects after ALL bindings of this round
    for (const { inst, key, s } of effectsToRun) {
      try { s.fn(inst._state[key], 'effect') } catch (e: any) { subscriberError(inst, e) }
    }
  }
  updateChain = []
}

/**
 * The DEFAULT transport of a `synced` home, resolved on first use (report R-07b).
 *
 * `bridgeTransport.ts` is 10.1 KiB gzip, and this module used to import it at the top:
 * every page that touched a bridge downloaded a record transport, whether or not one of
 * its homes declared `durability: 'synced'` — the majority of a content page's fixed
 * graph after the DevTools edge came out. The default sync now arrives when a synced
 * home first reads, writes or subscribes, which is a `synced` home's first breath, so
 * the page that NEEDS it is unchanged and the page that does not never pays.
 *
 * Ordering is preserved the way the DevTools channel preserves it: calls made before
 * the module lands are queued in call order. `namespace` is answered immediately — it
 * is the declaration, not the wire, and the serve boundary reads it during SSR.
 *
 * @param options - The endpoint convention and the home's persistence namespace
 * @returns A `ServerSync` that behaves as the real one does, once it exists
 * @private
 */
function lazyServerSync(options: { endpoint: string; namespace: string }): ServerSync {
  let real: ServerSync | null = null
  let loading: Promise<ServerSync | null> | null = null
  /** One queue per call site, drained in call order when the module arrives. @private */
  const queue: Array<(sync: ServerSync) => void> = []
  const load = (): Promise<ServerSync | null> => {
    loading ||= import('./bridgeTransport.js').then((module: any) => {
      real = module.createServerSync(options) as ServerSync
      for (const call of queue.splice(0)) call(real)
      return real
    }).catch(() => null)
    return loading
  }
  const whenReady = (): Promise<ServerSync | null> => {
    const inFlight = load()
    return real ? Promise.resolve(real) : inFlight
  }
  return {
    namespace: options.namespace,
    /**
     * The collection route of the SAME owner, offered before the module lands.
     *
     * A multi-home `commit()` asks this synchronously, so it has to exist now: without
     * it the DEFAULT synced home — the one that never names a `sync:` — would be the
     * only kind that cannot transact, which is exactly backwards (it is the common
     * case). The answer is optimistic (`true`) until the real transport is here and
     * says otherwise; a `404` later flips it, and the commit falls back to per-home
     * writes (`flushCommitWrites`).
     */
    transaction: {
      endpoint: options.endpoint,
      supported: () => (!real ? true : real.transaction ? real.transaction.supported() : false),
      write: (entries) => whenReady().then((sync) => {
        const transaction = sync?.transaction
        if (transaction) return transaction.write(entries)
        return {
          ok: false,
          status: 0,
          code: 'E_BRIDGE_TRANSACTION_UNAVAILABLE',
          message: 'the record transport did not load, so the transaction could not be sent',
        } as Awaited<ReturnType<NonNullable<ServerSync['transaction']>['write']>>
      }),
    },
    read: () => whenReady().then((sync) => (sync ? sync.read() : null)),
    write: (record) => whenReady().then((sync) => {
      if (sync) return sync.write(record)
      // The module could not be fetched: the write cannot land, and saying so is the
      // contract — `writeStatus()` records a settled attempt.
      return { ok: false, status: 0 } as Awaited<ReturnType<ServerSync['write']>>
    }),
    subscribe: (handler) => {
      let release: (() => void) | null = null
      let cancelled = false
      void whenReady().then((sync) => {
        if (cancelled || !sync?.subscribe) return
        release = sync.subscribe(handler)
      })
      return () => {
        cancelled = true
        if (release) release()
      }
    },
  }
}

/**
 * Creates a Bridge instance.
 * @param id - Bridge ID (unique)
 * @param config - declared state, scope, durability, projection, storage
 */
export function createBridge<S extends BridgeState = BridgeState>(
  id: string,
  config: BridgeConfig<S> = {},
): BridgeApi<S> {
  if (!id) throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED', 'createBridge requires an id')
  if (bridges.has(id)) {
    // Re-declaration refreshes the DECLARED DEFAULTS, not the values: the id is a
    // singleton by name (recorded design choice), but "back to the declared default"
    // (`reapplyBridgeSnapshot`) has to mean the declaration that is loaded NOW — a
    // dev reload that edits `state` would otherwise reset to the previous edit's
    // keys. Live values are untouched; applying a snapshot is an explicit act.
    const existing = bridges.get(id) as BridgeInstance
    if (config.state && typeof config.state === 'object') existing._defaults = { ...config.state }
    // The declared projection refreshes with it: a reload that edits `projection`
    // must take effect without a restart, exactly like an edited `state`.
    existing._projection = typeof config.projection === 'function' ? config.projection : null
    return existing.api as unknown as BridgeApi<S>
  }

  // Config validation (machine-readable E_BRIDGE_INVALID_CONFIG)
  if (config.scope !== undefined && !BRIDGE_SCOPES.includes(config.scope)) {
    throw new LoomorError('E_BRIDGE_INVALID_CONFIG',
      `Bridge '${id}': scope '${config.scope}' is invalid. Valid scope: ${BRIDGE_SCOPES.join(' | ')}. Legacy value 'global' is deprecated.`,
      { bridge: id, field: 'scope', value: config.scope })
  }
  if (config.record !== undefined && !BRIDGE_RECORDS.includes(config.record)) {
    throw new LoomorError('E_BRIDGE_INVALID_CONFIG',
      `Bridge '${id}': record '${config.record}' is invalid. Valid record: ${BRIDGE_RECORDS.join(' | ')}.`,
      { bridge: id, field: 'record', value: config.record })
  }
  if (config.durability !== undefined && !BRIDGE_DURABILITY.includes(config.durability)) {
    throw new LoomorError('E_BRIDGE_INVALID_CONFIG',
      `Bridge '${id}': durability '${config.durability}' is invalid. Valid durability: ${BRIDGE_DURABILITY.join(' | ')}. Legacy values 'persistent'/'durable' are deprecated.`,
      { bridge: id, field: 'durability', value: config.durability })
  }
  if ((config.read as unknown) !== undefined && !BRIDGE_READS.includes(config.read as BridgeRead)) {
    throw new LoomorError('E_BRIDGE_INVALID_CONFIG',
      `Bridge '${id}': read '${config.read}' is invalid. Valid read: ${BRIDGE_READS.join(' | ')} (F39).` +
      ` Omitted means 'same-origin' — today's behaviour, so a tree that declares nothing keeps its bytes.`,
      { bridge: id, field: 'read', value: config.read })
  }
  if (config.persist !== undefined) {
    if (typeof config.persist !== 'object' || config.persist === null || Array.isArray(config.persist)) {
      throw new LoomorError('E_BRIDGE_INVALID_CONFIG',
        `Bridge '${id}': persist must be an object { storage, namespace, version, ttl }`,
        { bridge: id, field: 'persist' })
    }
    const ttl = config.persist.ttl
    if (ttl !== undefined && (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl < 0)) {
      throw new LoomorError('E_BRIDGE_INVALID_CONFIG',
        `Bridge '${id}': persist.ttl must be a non-negative number of SECONDS (got ${JSON.stringify(ttl)}) — Legacy millisecond-timer semantics are deprecated.`,
        { bridge: id, field: 'persist.ttl', value: ttl })
    }
  }

  // A synced bridge with no transport can never reach the server: every write stays
  // local and the record the backend owns never changes. The default is
  // the framework's endpoint convention, keyed by the bridge's own persistence
  // namespace; an app with a different backend passes `sync` explicitly and wins.
  if (config.durability === 'synced' && !config.sync && config.persist?.namespace) {
    config = { ...config, sync: lazyServerSync({ endpoint: '/api/bridges', namespace: config.persist.namespace }) }
  }

  const instance = new BridgeInstance(id, config)
  bridges.set(id, instance)
  scopes[config.scope || 'session'].set(id, instance)

  // Initial-state ladder for synced/snapshot bridges:
  //   1) config.state defaults (already in this._state)
  //   2) SSR bridgeSnapshots from the page manifest (server-authoritative first paint)
  //   3) sync.read() reconciles asynchronously (version/ttl guards below)
  const pageManifest = globalThis.__LOOMOR_PAGE_MANIFEST__
  const ssrSnapshot = pageManifest?.bridgeSnapshots?.[id]
  const adoptedSnapshot = (config.durability === 'synced' || config.durability === 'snapshot') &&
    !!ssrSnapshot && typeof ssrSnapshot === 'object'
  if (adoptedSnapshot) instance._applyRemote(ssrSnapshot as BridgeState)

  // Ladder step 3 is SKIPPED when rung 2 came from THIS render of THIS page. An
  // `ssr` document was produced by the server for these very bytes, so its snapshot
  // is this request's answer, not a cache: reading it again in the same tick is one
  // request per synced bridge per page load for a value the HTML already carries
  // (measured on the reference store: 6 on `/products/p1`, all of them already in the
  // manifest). Blazor's `PersistentComponentState` exists for the same reason — a
  // prerendered page hands its state to hydration instead of making hydration ask
  // again. An `isr`/`ssg` document can be minutes old, so there the read still runs:
  // the snapshot is a cached answer and the server is the authority. Later reads are
  // unaffected either way: a write in another tab still reconciles through
  // `scheduleReconcile` below.
  //
  // `bridgeSnapshotsCached` is the renderer saying the same thing ABOUT ITSELF, in the
  // negative: `loomor serve` renders per request but read the data ONCE at boot and
  // never watches it, so its snapshots are a cache the server is not honouring as
  // truth. The mode cannot tell the two apart — both are `ssr` documents — and a served
  // page that keeps its boot copy is exactly the case a second browser notices.
  const snapshotsAreABootCopy = pageManifest?.bridgeSnapshotsCached === true
  const snapshotIsThisRequestsAnswer = adoptedSnapshot && pageManifest?.mode === 'ssr' && !snapshotsAreABootCopy

  // Ladder step 3 is a CLIENT duty. `sync.read()` reconciles the page with the
  // app's server, over an endpoint relative to that page ('/api/catalog') — so on
  // the server there is no page, no origin and nothing to reconcile with: the
  // snapshot above IS the server truth. The framework imports bridge modules in
  // Node to read their OWN declarations; without this line that
  // import would fire one doomed request per bridge. `globalThis.__LOOMOR_SERVER__`
  // is how the server says "this is not a page".
  const clientReconciliation = !globalThis.__LOOMOR_SERVER__
  const reconciles = config.durability === 'synced' || config.durability === 'snapshot'

  /**
   * Read the backend's record and adopt it, under the same guards a page load uses:
   * a record written by a schema the app no longer speaks is ignored rather than
   * migrated, and an expired one is not worth the paint. Runs when the
   * bridge is created, again whenever another TAB writes this namespace (or any tab, on
   * the server's stream), and once more on a page the browser RESTORED from its
   * back/forward cache — that page ran no JavaScript while it was away, so whatever it
   * paints was the record it left with (`bridgeTransport.ts :: resumePageChannel`).
   */
  const reconcileFromServer = (): Promise<void> => {
    if (!config.sync?.read) return Promise.resolve()
    // How many times the PAGE ITSELF had written this home when the read LEFT — author
    // writes only, never `_version`. An answer that arrives after the page wrote the record
    // is NOT news: the request was sent before that write, and the owner has since
    // acknowledged it, so its payload is a record this page has already moved past.
    // Applying it anyway is project F8 — a late answer to an older read put the UI one
    // revision behind the owner (rev 17 written, 16 painted) and no later frame corrected
    // it, because nothing compared the two.
    //
    // `_version` is the WRONG watermark, and 1.129 first shipped it: `_applyRemote` bumps it
    // for every adopted payload, and a generated entry imports its bridge modules STATICALLY
    // — so a home's boot read left at 0, the entry then applied the page's snapshot, and every
    // answer was dropped on every page that declares a `synced` bridge. That answer is the
    // one the ladder exists for: `serve` sets `bridgeSnapshotsCached` so the read corrects
    // the boot COPY, and instead the page kept the copy it was rendered with. A snapshot
    // application is the first PAINT, not a write, which is what `_writeSeq` counts.
    //
    // The answer is DROPPED, not re-read: this page's record is at least as new as the
    // owner's for this home (its own write is ordered after the read's snapshot), and a
    // record another tab writes announces itself on the channel/stream, which schedules
    // the next reconcile. Re-reading here would either re-fetch the stale record while
    // this page's own POST is still in flight, or spin one request per answer on a page
    // that writes continuously.
    const epochAtRead: number = instance._writeSeq
    return config.sync.read().then((stored) => {
      if (!stored) return
      if (instance._destroyed) return // a parked/destroyed home adopts nothing
      if (instance._writeSeq !== epochAtRead) {
        if (isDev()) {
          console.warn(
            `[Loomor] Bridge "${id}": a sync read was answered after this page wrote the ` +
            'record — the older answer was dropped (a frame is applied only when it is newer; F8)',
          )
        }
        return
      }
      const expectedVersion = config.persist?.version
      if (expectedVersion !== undefined && stored.version !== undefined && stored.version !== expectedVersion) return // schema changed — stored value ignored, no auto-migration
      const ttlSeconds = config.persist?.ttl
      if (ttlSeconds && stored.timestamp && Date.now() - stored.timestamp > ttlSeconds * 1000) return // expired — ttl is SECONDS
      const state = stored.data ?? stored
      // Restored values MUST be observable: apply through the
      // dirty/notification pipeline so mounted views reconcile — plain
      // Object.assign bypasses subscribers and leaves the UI stale. No echo
      // write: re-flushing a record we just read would rewrite storage for no
      // semantic change.
      if (state && typeof state === 'object') instance._applyRemote(state)
    }).catch((e: unknown) => {
      if (isDev()) console.warn(`[Loomor] Bridge "${id}" sync read failed:`, (e as Error).message)
    })
  }

  // A burst in the other tab is ONE reconciliation here, not one per write: while a
  // read is in flight the news is remembered and read once more at the end, which
  // carries the freshest record the same way the write side coalesces a burst.
  let reconciling = false
  let reconcileQueued = false
  const scheduleReconcile = (): void => {
    if (reconciling) { reconcileQueued = true; return }
    reconciling = true
    void reconcileFromServer().finally(() => {
      reconciling = false
      if (reconcileQueued) { reconcileQueued = false; scheduleReconcile() }
    })
  }

  if (clientReconciliation && reconciles && config.sync?.read && !snapshotIsThisRequestsAnswer) {
    void reconcileFromServer()
  }

  // A record written in ANOTHER tab is news this page does not have: the same
  // reconcile that runs at page load runs here, so a second tab's server-side write
  // reaches this page's state without a navigation and without a poll. The channel
  // is the transport's business (it owns the wire); the adoption rules are this
  // bridge's (`reconcileFromServer`). Releases in `destroy()`, when the home goes.
  if (clientReconciliation && reconciles && typeof config.sync?.subscribe === 'function') {
    instance._releaseSync = config.sync.subscribe(scheduleReconcile)
  }

  return instance.api as unknown as BridgeApi<S>
}

// Extra registries resolve IDs that are not plain bridges (e.g. Derived Bridges). Registered by their own module — avoids an import cycle
// (DerivedBridge.ts → Bridge.ts, never the other way round).
const bridgeLookups: BridgeLookup[] = []

/** Register an extra ID resolver for `getBridge`. */
export function registerBridgeLookup(lookup: BridgeLookup): void {
  if (typeof lookup === 'function' && !bridgeLookups.includes(lookup)) bridgeLookups.push(lookup)
}

/**
 * Re-apply a server snapshot to an ALREADY-CREATED bridge (ladder step 2, at live time).
 *
 * `createBridge` applies the manifest snapshot once, at construction. A dev server
 * that re-reads the project's data (`cli/dev-server.ts`, watch mode) needs the
 * second application: the registry is a singleton per id (`createBridge` returns
 * the existing instance), so re-running the module cannot move an island's values
 * — the instance that islands hold must learn the new truth instead.
 *
 * Deliberately NOT `_applyRemote` alone: that merges the snapshot OVER the existing
 * state, which is right for the creation-time ladder (a partial record must not
 * erase the declared keys a page binds) but wrong here. A reload is "this is the
 * new record" — a key the data file no longer carries must go back to its DECLARED
 * default, or an edit that removes data would leave the removed value on screen.
 * Keys outside the snapshot are therefore reset to the bridge's own declared
 * defaults, which is also the protection against the trap this pair exists to
 * avoid: the boot snapshot currently applied REPLACES the declared `state` (a data
 * file of `{ gateways: [...] }` hides every other declared key), so "reset to the
 * declared default" must come from the module source and not from the live state.
 *
 * @param id - Bridge id
 * @param snapshot - The new server truth; omit to reset to defaults
 * @returns True when a bridge of that id exists and was updated
 */
export function reapplyBridgeSnapshot(id: string, snapshot?: BridgeState): boolean {
  const found = bridges.get(id)
  if (!found) return false
  const next: BridgeState = { ...(found._defaults || {}) }
  if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) Object.assign(next, snapshot)
  // A key the declaration GAINED cannot arrive through `_applyRemote`, which ignores
  // keys the live state does not have (the leniency that keeps a partial snapshot
  // from blanking a page). A re-declaration is not a partial snapshot — it is the new
  // declaration — so the key is added here; without this, editing a bridge's `state`
  // during a dev reload would need a restart to be believed.
  for (const key of Object.keys(next)) {
    if (key in found._state) continue
    found._state[key] = next[key]
    markBridgeDirty(id, key)
  }
  found._applyRemote(next)
  return true
}

/**
 * Snapshot the page-scoped homes whose record the CLIENT owns — what a page's own
 * state means when the visitor comes back to it.
 *
 * The axis is durability, not scope alone. A `snapshot` home's truth is the server:
 * coming back to the page already re-applies the destination's manifest snapshot, and
 * replaying an older in-memory copy on top of it would overwrite fresher data with
 * whatever the client happened to hold. `synced` is the same story through the
 * transport. Only an `ephemeral` page home is client state with no other owner — a
 * cursor, a tab, a filter the island keeps while the page is on screen — so it is the
 * only kind page memory carries across a leave-and-return.
 *
 * Projections are never captured: a derived bridge owns no record, and its state is a
 * function of sources this pass already handles.
 */
export function capturePageScopeState(): Record<string, BridgeState> {
  const captured: Record<string, BridgeState> = {}
  for (const [id, instance] of scopes.page) {
    if (instance._config?.durability !== 'ephemeral') continue
    captured[id] = { ...instance._state }
  }
  return captured
}

/**
 * Replay what `capturePageScopeState()` took, for the homes that still exist.
 *
 * `reapplyBridgeSnapshot` is the same path a page boundary uses: the record is applied
 * over the home's declared defaults, so a key the record predates keeps its default
 * instead of vanishing, and an id the destination does not have is skipped rather than
 * created. Returns the ids that were written.
 */
export function restorePageScopeState(captured: Record<string, BridgeState>): string[] {
  if (!captured || typeof captured !== 'object') return []
  const restored: string[] = []
  for (const [id, record] of Object.entries(captured)) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue
    if (reapplyBridgeSnapshot(id, record)) restored.push(id)
  }
  return restored
}

/** Get a Bridge by ID (plain bridges, then registered lookups such as derived bridges). */
export function getBridge(id: string): BridgeApi {
  const found = bridges.get(id)
  if (found) {
    devTrackBridge(id, found.api)
    return found.api
  }
  for (const lookup of bridgeLookups) {
    const api = lookup(id)
    if (api) {
      devTrackBridge(id, api)
      return api as BridgeApi
    }
  }
  // A lookup miss is not an undeclared sugar form; it needs its own code so a
  // caller can tell "typo in the name" from "the sugar spelling is gone" (BUG-24).
  throw new LoomorError('E_BRIDGE_NOT_FOUND', `Unknown bridge '${id}'`, { bridge: id })
}

/** Delete a Bridge. */
export function deleteBridge(id: string): void {
  const instance = bridges.get(id)
  if (instance) {
    scopes[instance._config?.scope || 'session']?.delete(id)
    instance.destroy()
    bridges.delete(id)
  }
}

/** List all Bridge IDs. */
export function listBridges(): string[] { return Array.from<any>(bridges.keys()) }

// Extra registries (derived bridges live in their own module and cannot be
// imported here without a cycle) join destruction/scope clearing through this
// hook. Without it, `destroyAllBridges()`/`clearScope()` left every derived bridge
// — and its source subscriptions — alive: a per-navigation leak in the SPA (BUG-07).
const scopeCleanups: Array<(scope?: string) => void> = []

/** Register a registry that owns bridge-like instances and must be cleared with them. */
export function registerScopeCleanup(cleanup: (scope?: string) => void): void {
  if (typeof cleanup === 'function' && !scopeCleanups.includes(cleanup)) scopeCleanups.push(cleanup)
}

/** Destroy all Bridges (cleanup). */
export function destroyAllBridges(): void {
  for (const [id] of bridges) deleteBridge(id)
  for (const [, inst] of parkedBridges) inst.destroy()
  parkedBridges.clear()
  for (const s of Object.values<any>(scopes)) s.clear()
  for (const cleanup of scopeCleanups) { try { cleanup() } catch (e: unknown) { reportError({ message: `bridge cleanup failed: ${(e as Error).message}`, phase: 'bridge' }) } }
}

/**
 * attachBridge/detachBridge — the registry pair freezes (`(bridge) => void`
 * and `(name) => void`). They used to be silent no-ops, so calling them looked like
 * it worked while registry membership was untouched (BUG-23).
 *
 * `createBridge()` registers its home itself (membership is declarative),
 * so attach of a live home is an idempotent success and detach is a real removal.
 * Anything the frame flush could never notify — a foreign object that is not this
 * runtime's instance — is REFUSED, never silently accepted.
 */
export function attachBridge(bridge?: { name?: string }): void {
  const name = bridge?.name
  if (!name) {
    throw new LoomorError('E_BRIDGE_INVALID_CONFIG', 'attachBridge requires a Bridge created by createBridge()')
  }
  const live = bridges.get(name)
  if (live) {
    if ((live.api as unknown) === bridge) return // already a member (idempotent)
    throw new LoomorError('E_BRIDGE_INVALID_CONFIG',
      `attachBridge('${name}'): a DIFFERENT bridge instance already owns that name`)
  }
  const parked = parkedBridges.get(name)
  if (parked && (parked.api as unknown) === bridge) {
    // detachBridge() parked the home; attach restores reachability to the SAME
    // instance, so no subscription or state is lost by the round trip.
    parkedBridges.delete(name)
    bridges.set(name, parked)
    scopes[parked._config?.scope || 'session']?.set(name, parked)
    return
  }
  throw new LoomorError('E_BRIDGE_NOT_FOUND',
    `attachBridge('${name}'): no such bridge. createBridge() registers its home; a foreign object cannot join the frame flush.`)
}

/**
 * Remove a bridge from the registry WITHOUT destroying it: state and
 * subscriptions survive, so re-attach restores the same home. `destroy()` — via
 * deleteBridge() — is the explicit teardown, and a detach that quietly dropped
 * every subscriber would make the frozen attach/detach pair unsafe.
 */
export function detachBridge(name?: string): void {
  if (typeof name !== 'string' || !name) return
  const inst = bridges.get(name)
  if (!inst) return
  bridges.delete(name)
  scopes[inst._config?.scope || 'session']?.delete(name)
  parkedBridges.set(name, inst)
}

/**
 * Clear a scope (e.g., on page navigation).
 *
 * An unknown scope is a caller bug, never a no-op: a typo silently cleared
 * nothing and left every bridge of the intended scope alive, so the failure
 * surfaced later as stale state. It throws the same machine-readable code the
 * creation-time validator uses.
 */
export function clearScope(scope: string): void {
  if (!BRIDGE_SCOPES.includes(scope as BridgeScope)) {
    throw new LoomorError('E_BRIDGE_INVALID_CONFIG',
      `clearScope('${scope}'): invalid scope. Valid scope: ${BRIDGE_SCOPES.join(' | ')}.`,
      { field: 'scope', value: scope })
  }
  const target = scope as BridgeScope
  for (const [id] of scopes[target]) deleteBridge(id)
  scopes[target].clear()
  for (const cleanup of scopeCleanups) { try { cleanup(target) } catch (e: unknown) { reportError({ message: `bridge scope cleanup failed: ${(e as Error).message}`, phase: 'bridge' }) } }
}

// ──────────────────────────────────────────────
// `scope: 'page'` — the page a bridge is allowed to outlive
// ──────────────────────────────────────────────

/**
 * island name → the bridges its source declares, published by the page's entry.
 *
 * The runtime cannot derive it: `bridges: ['cart']` lives in the island's own file,
 * and re-reading island sources in the browser is not an option. A generated entry
 * already computes the map (it must, to import the right modules), so it hands the
 * same answer over — one declaration, two consumers.
 */
let islandBridgeIds: Record<string, readonly string[]> = {}

/**
 * Publish the island → bridges map for `scope: 'page'` re-basing.
 *
 * Called once by an entry, before its first render pass. A project that never
 * declares an island bridge map (a hand-written entry) keeps the old behaviour:
 * page scope is a declaration plus an explicit `clearScope`, and the runtime says so
 * in development instead of guessing which home a marker owns.
 *
 * @param map - island name → bridge ids it declares
 */
export function setIslandBridgeMap(map: Record<string, readonly string[]>): void {
  if (!map || typeof map !== 'object') return
  islandBridgeIds = { ...map }
}

/**
 * The ids the project registered with `createDerivedBridge` — read-only projections
 * of other homes, published by the entry from the manifest's registry.
 *
 * A projection cannot be recognised from the island → bridges map: that map only says
 * an island DECLARES the id, which is true of a projection an island binds and of the
 * home it projects. The kind decides what a page boundary may do with it, so it is
 * published separately. The set is identity, not basket: it is project-wide, and does
 * not shrink when this entry imports fewer modules.
 */
let derivedBridgeIds: ReadonlySet<string> = new Set()

/**
 * Publish which bridge ids are read-only projections (see `derivedBridgeIds`).
 *
 * A hand-written entry that never calls this keeps the pre-existing behaviour: page
 * scope re-bases plain homes, and no id is classified as a projection — which is safe,
 * because a projection is never reset at a boundary either way (see
 * `classifyPageBridgeScope`).
 *
 * @param ids - Bridge ids created by `createDerivedBridge`
 */
export function setDerivedBridgeIds(ids: readonly string[]): void {
  if (!Array.isArray(ids)) return
  derivedBridgeIds = new Set(ids.filter((id) => typeof id === 'string'))
}

/** The page identity the last pass settled on (`page\u0000path`), or undefined before it. */
let pageScopeKey: string | undefined
/** Whether the live document's page has been recorded at all (boot, or a first `navigate()`). */
let pageScopeAdopted = false

/**
 * Re-base every `scope: 'page'` home onto the page that is now live.
 *
 * `scope: 'page'` said "this record lives as long as this page", and nothing made
 * that true across a soft navigation: the registry and the module graph both survive
 * the swap, `createBridge` never runs again, and the snapshot ladder's first two
 * rungs (declared defaults, manifest snapshot) were only ever climbed at creation.
 * A `page`-scoped `snapshot` bridge therefore became a cache that never revalidated,
 * and a `page`-scoped UI record came back with the PREVIOUS visit's value.
 *
 * Called by the runtime after a swap (and once at boot to adopt the first page).
 * Homes are RE-BASED, never destroyed: their modules are already evaluated, so
 * `createBridge` would not run again and a destroyed home could never be revived —
 * `ctx.bridge()` would throw `E_BRIDGE_NOT_FOUND` on the next visit.
 *
 *  - declared by a marker of the new page → the new page's snapshot (or its declared
 *    defaults, when the page carries none)
 *  - not declared by it → declared defaults (the record does not survive its page)
 *
 * A preserved island is no exception: `preserve` keeps a DOM subtree and its
 * instance, not the page's record.
 *
 * @param pathname - The path being navigated TO. A soft swap runs before `pushState`,
 *   so `location.pathname` still names the page being left; the caller's destination
 *   is the only honest input.
 * @param manifest - The destination page's manifest, when the caller already parsed it
 *   (a soft swap has it in hand; a boot-time call does not).
 * @returns The bridge ids re-based in this pass
 */
export function syncPageBridgeScope(
  pathname?: string,
  manifest?: { page?: string; bridgeSnapshots?: Record<string, BridgeState> },
): string[] {
  // A document that cannot be queried is not a page (a stub DOM, a probe): the pass
  // has nothing to compare against and must not claim a page boundary it never saw.
  if (typeof document === 'undefined' || typeof (document as any).querySelectorAll !== 'function') return []
  const next = manifest ?? livePageManifest()
  const page = next?.page
  if (!page) return [] // no page identity → nothing to change (and nothing to claim)
  const path = typeof pathname === 'string'
    ? pathname
    : typeof location === 'undefined' ? '' : String(location.pathname || '')
  const key = `${page}\u0000${path}`
  // Boot adopts. `pageScopeKey` is still undefined when `adoptPageBridgeScope()` recorded
  // the page by name alone (its path was not knowable), so that settle IS the boundary.
  if (!pageScopeAdopted) { pageScopeAdopted = true; pageScopeKey = key; return [] }
  if (pageScopeKey === key) return []
  pageScopeKey = key

  const report = classifyPageBridgeScope()
  const rebased: string[] = []
  if (report === null) {
    // Without the island → bridges map the runtime cannot tell "this page declares
    // it" from "it is left over". Silently resetting either way would be a guess,
    // so the homes are left alone and the gap is named (dev only).
    if (isDev()) {
      console.warn(
        '[Loomor Bridge] scope: \'page\' could not be enforced for this navigation: no island → ' +
        'bridge map was published. A generated entry publishes it; a hand-written entry can ' +
        'call setIslandBridgeMap({ IslandName: [\'bridgeId\'] }).',
      )
    }
    return rebased
  }
  const snapshots = next?.bridgeSnapshots
  // HOMES are re-based by this pass; PROJECTIONS are classified and left alone (see
  // `classifyPageBridgeScope`). A declaration that names a projection therefore ends
  // with its page only through the sources it projects: declare those `scope: 'page'`.
  const declared = new Set(report.declaredHomes)
  for (const id of [...report.declaredHomes, ...report.leftoverHomes]) {
    const snapshot = declared.has(id) ? snapshots?.[id] : undefined
    if (reapplyBridgeSnapshot(id, snapshot as BridgeState | undefined)) rebased.push(id)
  }
  return rebased
}

/**
 * Who a page-scoped id belongs to at the live page boundary.
 *
 * Two kinds of id can be declared `scope: 'page'`, and the same declaration means two
 * different things:
 *
 *  - a HOME (`createBridge`) owns a record. The boundary settles it — the destination's
 *    snapshot when the live page declares it, its declared defaults when it does not.
 *  - a PROJECTION (`createDerivedBridge`) owns no record: it is a pure function of its
 *    sources. The boundary reaches it the way it reaches everything else, through those
 *    sources (a re-based source bumps its version, the projection is transitively stale,
 *    its next read recomputes). "Declared" has nothing to settle, and
 *    "leftover" cannot be destroyed: an island may still hold the api it was given, and
 *    destroying a projection with a live holder is the failure BUG-02 recorded (it never
 *    notifies again). Nor is there a record to leak — one instance per id, however many
 *    navigations.
 *
 * So the classification is stated, not acted on. It exists because the two kinds are
 * indistinguishable from the island → bridges map alone (an island declares the id
 * either way), and because a project needs to be able to tell whether a page-scoped id
 * it just watched survive a navigation was a home it should have declared elsewhere or
 * a projection over sources that never moved.
 *
 * A projection is listed only once its module has loaded (the runtime learns its scope
 * from the instance, never by re-parsing the file): an id that is not instantiated has
 * no record to classify, and guessing `page` for it would invent a boundary it never had.
 *
 * @returns The classification, or `null` when no island → bridges map was published and
 *   "declared" is therefore unknowable
 */
export function classifyPageBridgeScope(): PageScopeClassification | null {
  if (typeof document === 'undefined' || typeof (document as any).querySelectorAll !== 'function') return null
  const declared = declaredBridgesOfLivePage()
  if (declared === null) return null

  const report: PageScopeClassification = { declaredHomes: [], leftoverHomes: [], declaredProjections: [], leftoverProjections: [] }
  for (const [id, inst] of bridges) {
    if ((inst._config?.scope || 'session') !== 'page') continue
    ;(declared.has(id) ? report.declaredHomes : report.leftoverHomes).push(id)
  }
  for (const id of derivedBridgeIds) {
    // `getBridge` THROWS for an id nothing registered (E_BRIDGE_NOT_FOUND) — and a
    // projection whose entry never imported its module is exactly that. Here that is
    // not a failure: it is an instance that does not exist yet, so it has nothing to
    // classify. The next boundary (after the module loads) sees it.
    let api: any
    try { api = getBridge(id) } catch { continue }
    if (!api || !api.derived || api.scope !== 'page') continue
    ;(declared.has(id) ? report.declaredProjections : report.leftoverProjections).push(id)
  }
  return report
}

/** What `classifyPageBridgeScope()` answers about the live page. */
export interface PageScopeClassification {
  /** Page-scoped homes a marker of the live page declares: re-based onto its snapshot. */
  declaredHomes: string[]
  /** Page-scoped homes it does not declare: back to their declared defaults. */
  leftoverHomes: string[]
  /** Page-scoped projections it declares: read-only, nothing to re-seed. */
  declaredProjections: string[]
  /** Page-scoped projections it does not declare: also nothing — no record of their own. */
  leftoverProjections: string[]
}

/** `<script type="loomor/manifest">` if the live document carries one, else the global. */
function livePageManifest(): { page?: string; bridgeSnapshots?: Record<string, BridgeState> } | undefined {
  const script = typeof document !== 'undefined' && typeof (document as any).querySelector === 'function'
    ? document.querySelector('script[type="loomor/manifest"]')
    : null
  if (script) {
    try {
      const parsed = JSON.parse(script.textContent || '')
      if (parsed && typeof parsed === 'object') return parsed
    } catch { /* fall through to the published manifest */ }
  }
  return globalThis.__LOOMOR_PAGE_MANIFEST__ as any
}

/**
 * The bridges the live page's markers declare, or `null` when that is unknowable.
 *
 * Markers, not a route table: the DOM is the one answer a soft swap has already
 * updated, and a marker for a deferred island exists before its module loads.
 */
function declaredBridgesOfLivePage(): Set<string> | null {
  if (Object.keys(islandBridgeIds).length === 0) return null
  const declared = new Set<string>()
  const markers = document.querySelectorAll('[data-loomor-island]')
  for (const marker of Array.from(markers)) {
    const name = marker.getAttribute('data-loomor-island')
    if (!name) continue
    for (const id of islandBridgeIds[name] || []) declared.add(id)
  }
  return declared
}

/**
 * Record the page of the CURRENT document as the one being left, when nothing has yet.
 *
 * `setupNavigation()` and a generated entry adopt at boot, but navigation does not need
 * either: `navigate()` is exported, and a hand-written boot may call it directly. Then
 * the first swap used to look like boot — every `scope: 'page'` record survived the
 * move it exists to not survive. This closes that without depending on how the document
 * was booted.
 *
 * The path of the page being left is NOT recorded: a `popstate` has already moved
 * `location`, and the boundary must settle in either case. So the page is adopted
 * WITHOUT a key (`pageScopeKey` stays undefined), which makes the destination's settle
 * a boundary; later settles compare real keys as usual.
 */
export function adoptPageBridgeScope(): void {
  if (pageScopeAdopted) return
  if (!livePageManifest()?.page) return
  pageScopeAdopted = true
}

/** Reset the page-scope tracker (tests and a full document swap). @private */
export function resetPageBridgeScopeForTests(): void {
  pageScopeKey = undefined
  pageScopeAdopted = false
  islandBridgeIds = {}
  derivedBridgeIds = new Set()
}

/** Merge strategies for conflict resolution (kept for API compatibility). */
export const MergeStrategy = { LAST_WRITE_WINS: 'lww', SIMPLE: 'simple' } as const

// ──────────────────────────────────────────────
// Implementation
// ──────────────────────────────────────────────

class BridgeInstance {
  readonly id: string
  _config: BridgeConfig
  _state: BridgeState
  _defaults: BridgeState
  _projection: BridgeProjection | null
  /**
   * The keys this home's own `projection` DERIVES — the keys its answer ADDED to, or
   * CHANGED in, the record it was handed *without reading what the writer put there*;
   * recorded every time the projection runs, and accumulated across runs. A derived key
   * is the projection's, never the writer's, so a write-through must not carry one
   * the boundary re-derives it on every read, and an owner that refuses a
   * derived key (the rule 01 §6 states) would otherwise refuse EVERY real write of a
   * projected home.
   *
   * NOT the answer's key list: the documented idiom returns the whole record
   * (`({ ...record, count })`), and reading its keys as the derived set emptied every
   * frame (see `_rememberProjectionKeys`, report C5).
   *
   * NOT the keys whose value it CHANGED either, when the key's own value is an INPUT to
   * that change: a projection that stamps a line's `key` on the lines it was handed
   * read them, so the frame must carry them. `_projectionReadsKey` is the
   * test; the two cases are 'computed from the rest of the record' (`count` over `items`)
   * and 'derived from this very key' (each line's identity).
   *
   * `null` means "the projection has not answered yet" — the frame then runs it once
   * over the current state to learn the names, rather than shipping them by default.
   * @private
   */
  _projectionKeys: Set<string> | null
  /**
   * Keys PROVEN to be the writer's: the projection handed them a value it passed through
   * untouched, or derived a new value FROM them. Recorded so the proof is paid for once
   * per key, not on every write (`_rememberProjectionKeys`). @private
   */
  _projectionPassed: Set<string>
  _subscribers: Map<string, Set<SubscriberEntry>>
  /** id → the key and entry it removes — the contract's `unsubscribe(id)` index. */
  _subscriptions: Map<SubscriptionId, { key: string; entry: SubscriberEntry }>
  _subSeq: number
  _version: number
  /**
   * How many times THE PAGE ITSELF wrote this home — `set`, the writes a `commit`/`batch`
   * applies, and a refused write's rollback that settles one. NOT every state change:
   * `_applyRemote` adopts the page's SSR snapshot or another tab's frame and moves `_version`
   * without the author having written anything, and the read guard below must not read that
   * as a write. A generated entry applies the page snapshot AFTER its bridge modules were
   * imported (and their reads left), so the boot snapshot ALWAYS looked like a write — the
   * answer that exists to correct it was dropped on every page that declares a `synced`
   * bridge (F8, measured in `dev` and `serve`).
   * @private
   */
  _writeSeq: number
  _destroyed: boolean
  _syncWriteScheduled: boolean
  _readonly: boolean
  /** Detaches the cross-tab subscription, when the transport offers one. @private */
  _releaseSync: (() => void) | null
  /** Settled write-throughs this session — `attempts` of `writeStatus()`. @private */
  _writeAttempts: number
  /** How many of those did not land — `failures` of `writeStatus()`. @private */
  _writeFailures: number
  /** The most recent failure, cleared by a later landed write. @private */
  _writeError: BridgeWriteFailure | null
  /**
   * Observers of the write status. NOT the record's `_subscribers`: the status is not a
   * key, so it is told to them on every settled attempt regardless of the record.
   * @private
   */
  _writeStatusSubscribers: Set<(status: BridgeWriteStatus) => void>
  api: BridgeApi

  constructor(id: string, config: BridgeConfig) {
    this.id = id
    this._config = config
    this._state = reactive(config.state || {}, BRIDGE_STATE_CTX)
    // A SEPARATE copy of the declared state. The first snapshot application
    // OVERWRITES `config.state` in `this._state` (a data file of
    // `{ gateways: [...] }` hides every other declared key), so "back to the
    // declared default" can never read the live state — `reapplyBridgeSnapshot`
    // resets keys the new record dropped, and it must reset them to THIS.
    this._defaults = { ...(config.state || {}) }
    // How THIS home turns its raw record into its state — a PURE
    // declaration the framework runs at boot, at the serve boundary AND here in
    // the live runtime, after every write and every remote adoption. One
    // declaration, both environments: an island cannot author a key that is the
    // MEANING of the rest of the record.
    this._projection = typeof config.projection === 'function' ? config.projection : null
    this._projectionKeys = null
    this._projectionPassed = new Set()
    this._subscribers = new Map<any, any>() // key → Set<callback>
    this._subscriptions = new Map<SubscriptionId, { key: string; entry: SubscriberEntry }>()
    this._subSeq = 0
    this._version = 0
    this._writeSeq = 0
    this._destroyed = false
    this._syncWriteScheduled = false
    this._readonly = config.durability === 'snapshot'
    this._releaseSync = null
    this._writeAttempts = 0
    this._writeFailures = 0
    this._writeError = null
    this._writeStatusSubscribers = new Set()

    this.api = {
      name: id,
      /**
       * The DECLARED state — the schema, not the values. An arrow so
       * it binds to the INSTANCE: it is what "this home's record" is validated
       * against on the server (the write boundary), so it must never
       * be the live state, which the adopted snapshot has already overwritten.
       */
      defaults: () => this._defaults,
      get: (...keys: unknown[]) =>
        this._get(keys.length === 0 ? undefined : keys.length === 1 ? keys[0] as string : keys as string[]),
      set: (updatesOrKey: string | BridgeState, maybeValue?: unknown) => this._set(updatesOrKey, maybeValue),
      subscribe: (keyOrCallback: string | UpdatesSubscriber, maybeCallback?: KeySubscriber, opts?: SubscribeOptions): SubscriptionId =>
        typeof keyOrCallback === 'function'
          ? this._subscribe('*', keyOrCallback, opts)
          : this._subscribe(keyOrCallback, maybeCallback as KeySubscriber, opts),
      unsubscribe: (subscriptionId: SubscriptionId) => this.unsubscribe(subscriptionId),
      // internal: pending (un-flushed) changes — chained-derived pull freshness
      isDirty: () => dirtyKeys.some(([n]) => n === this.id),
      // internal: the home's own declared projection — the model reads it from here
      // instead of importing the module twice (the declaration lives in the config)
      projection: () => this._projection,
      // internal: the same argument, for the transport. `loomor snapshot` is its one
      // reader: the command runs the record's own read instead of a second HTTP
      // convention living in the CLI.
      transport: () => this._config.sync,
      // internal: the same declaration read, for the serve boundary's request snapshot
      // (`sync.namespace` first — that is the URL a write arrives on — then the
      // `persist.namespace` a default transport was derived from).
      namespace: () => this._config.sync?.namespace ?? this._config.persist?.namespace ?? null,
      // internal: the same declaration read, for the one distinction a snapshot gate
      // needs — a `snapshot` record is content that must ship, `synced` is a session.
      durability: () => this._config.durability,
      // internal: whether a shared file may stand in for this record.
      record: () => this._config.record,
      // internal: monotonic state-change counter — the pull-staleness truth for derived sources
      version: () => this._version,
      commit: (blocks: CommitBlocks) => this._commit(blocks),
      batch: (fn: () => void) => this._batch(fn),
      select: (key: string, predicate?: unknown) => this._select(key, predicate),
      // The observable half of a `synced` bridge: what the OWNER did with the writes
      // this page made. `_settleWrite` is the only writer, and it is fed by whatever the
      // transport returns from `write()` — never by an assumption here.
      writeStatus: () => this._writeStatusSnapshot(),
      onWriteStatus: (fn: (status: BridgeWriteStatus) => void) => this._onWriteStatus(fn),
      destroy: () => this.destroy(), // symmetric with DerivedBridge api — teardown incl. the dev global
    } as BridgeApi

    // Golden rule: a Bridge MUST NOT contain business logic
    if (config.methods) {
      throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED',
        `Bridge "${id}" must not have methods. Move business logic to an island/logic module. (keys: ${Object.keys(config.methods).join(', ')})`)
    }

    // Register on the dev global (dev ONLY, stripped in production builds)
    if (isDevBrowser()) {
      if (!window.__LOOMOR_BRIDGES__) window.__LOOMOR_BRIDGES__ = {}
      window.__LOOMOR_BRIDGES__[id] = this.api
    }
  }

  _get(key?: string | string[]): unknown {
    if (key === undefined) return { ...this._state }
    if (Array.isArray(key)) return key.map((k) => this._state[k])
    if (isDev() && !(key in this._state)) {
      throw new LoomorError('E_BRIDGE_UNKNOWN_KEY', `get('${key}') is not declared in the initial state of bridge '${this.id}'`, { bridge: this.id, key })
    }
    return this._state[key]
  }

  /** Validates an updates object against the declared state; returns normalized updates. */
  _validate(updates: BridgeState): BridgeState {
    const keys = Object.keys(updates)
    const unknown = keys.filter((k) => !(k in this._state))
    if (isDev() && unknown.length > 0) {
      throw new LoomorError('E_BRIDGE_UNKNOWN_KEY',
        `set() key '${unknown[0]}' is not declared in the initial state of bridge '${this.id}'`,
        { bridge: this.id, key: unknown[0], unknown })
    }
    const out: BridgeState = {}
    for (const k of keys) if (k in this._state) out[k] = updates[k]
    return out
  }

  _set(updatesOrKey: string | BridgeState, maybeValue?: unknown): void {
    let updates: BridgeState
    if (typeof updatesOrKey === 'string') updates = { [updatesOrKey]: maybeValue } // sugar: set(key, value)
    else updates = updatesOrKey
    if (typeof updates !== 'object' || updates === null || Array.isArray(updates)) {
      throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED', `set() expects a plain object of updates on bridge '${this.id}'`)
    }
    if (this._readonly) {
      throw new LoomorError('E_BRIDGE_SNAPSHOT_SET', `Bridge '${this.id}' has durability='snapshot' and is read-only`)
    }
    updates = this._validate(updates)
    if (batchBuffers) { // inside batch(fn): buffer, apply once at the end
      let buf = batchBuffers.get(this)
      if (!buf) { buf = new Map<any, any>(); batchBuffers.set(this, buf) }
      for (const k of Object.keys(updates)) buf.set(k, updates[k])
      return
    }
    // The record is the page's own from here on: the read guard compares THIS, never the
    // state-change counter, which an adopted snapshot also moves (F8).
    this._writeSeq++
    // 1) state applies synchronously; 2) propagation is frame-batched
    for (const [key, value] of Object.entries<any>(updates)) {
      const changed = this._state[key] !== value
      this._state[key] = value
      if (changed) { this._version++; markBridgeDirty(this.id, key) }
    }
    // 3) the home's own projection re-derives its MEANING keys — the
    // live twin of the serve boundary, so a derived key can never be authored by
    // the writer, and the queued write below carries the re-derived record.
    this._projectState()
    this._queueSyncWrite() // queued write-through — ONE storage write per frame
  }

  /**
   * Queued write-through for durability='synced' (write is queued):
   * multiple set()/commit()/batch() in one frame produce ONE storage write carrying
   * { data, timestamp, version } so the SECONDS-based ttl freshness check on read
   * and the version-mismatch rule are well-defined.
   */
  _queueSyncWrite(): void {
    if (this._config.durability !== 'synced' || typeof this._config.sync?.write !== 'function') return
    if (this._syncWriteScheduled) return
    this._syncWriteScheduled = true
    queueMicrotask(() => {
      this._syncWriteScheduled = false
      if (this._destroyed) return
      let outcome: unknown
      try {
        outcome = this._config.sync?.write?.({ data: this._authoredRecord(), timestamp: Date.now(), version: this._config.persist?.version })
      } catch (e: any) {
        // A failed write-through is NOT a dev warning: in production the island
        // believed the write landed while storage holds the previous frame. Report
        // it on the channel (dev transports it, prod apps can listen).
        const err = e as Error
        reportError({
          message: `Bridge "${this.id}" sync.write failed: ${err.message}`,
          phase: 'bridge',
          islandId: this.id,
          stack: err.stack,
        })
        // And record it where the APP can see it: a transport that refuses in the
        // frame's own turn used to leave the page with a console line and no way to
        // react (see `writeStatus`).
        this._adoptRefusedRecord(e)
        this._settleWrite(this._failureOf(e))
        return
      }
      // A transport that ANSWERS when it is done is what makes the outcome observable.
      // The frame cannot wait for a POST, so "the record did not land" has no other
      // place to be said than a status an island reads. A transport that returns
      // nothing leaves the status UNREPORTED on purpose — the home says "unknown",
      // never "stored" — and the rejection handler is attached here, so a lost write
      // cannot surface as an unhandled rejection either.
      if (outcome && typeof (outcome as any).then === 'function') {
        Promise.resolve(outcome as Promise<unknown>).then(
          (answer: unknown) => { this._adoptRefusedRecord(answer); this._settleWrite(this._answeredFailure(answer)) },
          (e: unknown) => { this._adoptRefusedRecord(e); this._settleWrite(this._failureOf(e)) },
        )
      }
    })
  }

  /**
   * The failure a transport's ANSWER describes — `null` when the write landed.
   *
   * An answer is the success signal: a transport that says anything at all says it when
   * the record is through. `{ ok: false, status, message }` is the shape the bundled
   * transport returns (and the shape `sync.write` documents); everything else is a
   * transport that answers with its own value, which the home reads the same way:
   * no `ok: false` means the record landed.
   * @private
   */
  _answeredFailure(answer: unknown): BridgeWriteFailure | null {
    const result = answer as any
    if (!result || typeof result !== 'object' || result.ok !== false) return null
    return {
      message: typeof result.message === 'string' && result.message ? result.message : 'the write did not land',
      status: typeof result.status === 'number' ? result.status : undefined,
      // The refusal's STABLE half: a page branches on THIS while a reader sees the
      // sentence, and the answer already carries it (`BridgeWriteOutcome.code`).
      ...(typeof result.code === 'string' && result.code ? { code: result.code } : {}),
      at: Date.now(),
    }
  }

  /**
   * Adopt the record a REFUSAL carried, when the owner sent one.
   *
   * A refused write applied NOTHING, so the owner's answer is the truth this home should
   * hold. The TRANSACTION path does this in `flushCommitWrites`; a commit whose plans touch
   * ONE home never becomes a transaction (it "buys nothing and costs a round trip"), so its
   * refusal arrives here — and used to be kept as a STATUS only: the page stayed on the
   * optimistic value it had already applied, and the NEXT commit wrote it, so two writers
   * could settle on a state the owner never accepted while every answer on the wire was a
   * refusal (report F34).
   *
   * The owner's answer already carries the record (`records` is the documented rollback
   * shape — `bridgeTransport.ts :: BridgeWriteOutcome.records`), so this reads the one entry
   * that belongs to this home. The two absences keep the pre-rollback behaviour, and they
   * are the same two rules the transaction path reads: an address the map does not name (an
   * older owner, a proxy's `502`) leaves the local record exactly as it is, and `null` — a
   * home the owner has no record for — resets it to the declared defaults instead of an
   * invented blank record.
   *
   * Called BEFORE `_settleWrite`: a status observer that reads (or retries from) the home
   * already sees the owner's truth, never the value the owner refused.
   * @private
   */
  _adoptRefusedRecord(answer: unknown): void {
    const records = (answer as any)?.records
    if (!records || typeof records !== 'object' || Array.isArray(records)) return
    const address = this._config.sync?.namespace ?? this._config.persist?.namespace ?? undefined
    if (!address) return
    const record = (records as Record<string, BridgeState | null | undefined>)[address]
    if (record === undefined) return
    // The refusal settles a write THIS page made, so a read that left before it is still not
    // news (the record it carries is the one adopted here).
    this._writeSeq++
    reapplyBridgeSnapshot(this.id, record ?? {})
  }

  /** One failure record, from whatever a transport threw or rejected with. @private */
  _failureOf(e: unknown): BridgeWriteFailure {
    const thrown = e as any
    const message = (e instanceof Error ? e.message : String(e ?? '')) || 'the write did not land'
    return {
      message,
      // The boundary's answer when one was given: an app can tell a refused record
      // (400/403/413/415) from an owner that never answered.
      status: typeof thrown?.status === 'number' ? thrown.status : undefined,
      ...(typeof thrown?.code === 'string' && thrown.code ? { code: thrown.code } : {}),
      at: Date.now(),
    }
  }

  /**
   * Record ONE settled write-through — the only writer of the status.
   *
   * Observers are told on SUCCESS as well: a page showing "saving..." or a failure bar
   * has to hear that the write landed, or the bar never clears. A subscriber that throws
   * is reported, never propagated — it cannot be allowed to break the queue of a write
   * that was already applied.
   *
   * This does NOT report on the platform channel: the transport owns that (it is the
   * layer that knows the URL and the cause) and dedupes it once per outage. The home's
   * job is the fact, not the log.
   * @private
   */
  _settleWrite(failure: BridgeWriteFailure | null): void {
    if (this._destroyed) return
    this._writeAttempts += 1
    if (failure) {
      this._writeFailures += 1
      this._writeError = failure
    } else {
      this._writeError = null
    }
    if (this._writeStatusSubscribers.size === 0) return
    const status = this._writeStatusSnapshot()
    for (const fn of Array.from(this._writeStatusSubscribers)) {
      try {
        fn(status)
      } catch (e: unknown) {
        reportError({
          message: `onWriteStatus subscriber threw (bridge "${this.id}"): ${(e as Error)?.message}`,
          phase: 'bridge',
          islandId: this.id,
        })
      }
    }
  }

  /** A copy — a reader must not be able to edit the home's own record of it. @private */
  _writeStatusSnapshot(): BridgeWriteStatus {
    return {
      attempts: this._writeAttempts,
      failures: this._writeFailures,
      error: this._writeError ? { ...this._writeError } : null,
    }
  }

  /** Register a status observer; the returned function removes it. @private */
  _onWriteStatus(fn: (status: BridgeWriteStatus) => void): Unsubscribe {
    if (typeof fn !== 'function') {
      throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED',
        `onWriteStatus() on bridge '${this.id}' requires a function`)
    }
    this._writeStatusSubscribers.add(fn)
    return () => { this._writeStatusSubscribers.delete(fn) }
  }

  _subscribe(key: string, callback: KeySubscriber | UpdatesSubscriber, opts: SubscribeOptions = {}): SubscriptionId {
    if (typeof callback !== 'function') {
      throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED', `subscribe('${key}') on bridge '${this.id}' requires a function`)
    }
    let set = this._subscribers.get(key)
    if (!set) { set = new Set<any>(); this._subscribers.set(key, set) }
    const entry: SubscriberEntry = { fn: callback as (value?: unknown, phase?: string) => void, phase: opts.phase || 'effect', order: opts.order ?? orderSeq++ }
    set.add(entry)
    const subscriptionId = `${this.id}:${key}:${this._subSeq++}`
    this._subscriptions.set(subscriptionId, { key, entry })
    return subscriptionId
  }

  /** Remove ONE subscription by the id subscribe() returned (loomor.d.ts:58). */
  unsubscribe(subscriptionId: SubscriptionId): void {
    const record = this._subscriptions.get(subscriptionId)
    if (!record) return // already gone (destroy/double unsubscribe) — no error
    this._subscriptions.delete(subscriptionId)
    this._subscribers.get(record.key)?.delete(record.entry)
  }

  /**
   * Re-derive this home's declared projection over its current state and apply the
   * keys it changed — the live twin of the serve boundary. A failure
   * warns in dev and keeps the raw state: a projection bug must not crash the
   * island that wrote an honest record.
   */
  _projectState(): void {
    if (typeof this._projection !== 'function') return
    const record = { ...this._state }
    let projected: Partial<BridgeState> | void
    try {
      projected = this._projection(record)
    } catch (error: any) {
      if (isDev()) console.warn(`[Loomor] Bridge "${this.id}" projection failed after a local write:`, (error as Error).message)
      return
    }
    if (!projected || typeof projected !== 'object' || Array.isArray(projected)) return
    // What the projection OWNS, from its own answer: the keys the write-through below
    // must not carry back to the owner.
    this._rememberProjectionKeys(projected, record)
    for (const [key, value] of Object.entries<any>(projected)) {
      if (!(key in this._state)) continue // unknown keys ignored (mirrors _applyRemote)
      const changed = this._state[key] !== value
      if (!changed) continue
      this._state[key] = value
      this._version++
      markBridgeDirty(this.id, key)
    }
  }

  /**
   * The keys a projection's answer OWNS — the ones it COMPUTED, as opposed to the ones it
   * was handed a value for.
   *
   * Not "every key of the answer": the documented idiom RETURNS THE WHOLE RECORD
   * (`({ ...record, count })`), so reading the answer's key list as the derived set stripped
   * every key of every projected home: the frame went out EMPTY and the owner stored an
   * empty record while the page reported "saved" (measured on three real pages, report C5).
   *
   * And not "every key whose value changed" either: the frame the reference project's cart
   * sent was `{ count, total }` with its lines missing, so the cart's own backend refused
   * every write (`400`, naming the absent `items`) — and a record that had landed would have
   * re-derived to an empty basket. A projection that TRANSFORMS the value it was handed —
   * the per-line `key` the cart stamps on its lines, the viewing trail's dedup —
   * READ that key, and the owner can only re-derive the same answer from a record that still
   * carries it.
   *
   * So ONE question decides every key, whether the answer changed it, left it equal or
   * invented it: **does the projection's answer for this key move when this key's own value
   * moves?** (`_projectionReadsKey`). A `count` computed from `items` answers the same either
   * way and is the projection's — including on the FIRST write, where its computed value
   * still equals the declared default and looks like a passthrough by value (report C20).
   * A key whose answer follows its own input is the writer's and travels.
   *
   * Both sets are REMEMBERED across runs (`_projectionPassed` for the writer's keys) and the
   * question is asked again on every run: one pure call per key per write is cheap beside the
   * frame's own serialization, and a verdict computed from a payload that lacked the key has to
   * be able to change (`invented` below).
   *
   * @param projected - The projection's answer
   * @param record - The record it was handed (the comparison's other half)
   * @private
   */
  _rememberProjectionKeys(projected: unknown, record: BridgeState = this._state): void {
    if (!projected || typeof projected !== 'object' || Array.isArray(projected)) return
    const owned = this._projectionKeys || new Set<string>()
    for (const [key, value] of Object.entries<any>(projected)) {
      // A key the record did not carry at all: the projection INVENTED it for this payload
      // (a partial incoming record), so there is no writer's value in the record to read.
      // The home's own state is the honest stand-in — it holds the declared default, and a
      // projection that derives from THAT is still one that read the key.
      const invented = !(key in record)
      const basis = invented ? { ...record, [key]: this._state[key] } : record
      const verdict = this._projectionReadsKey(key, basis, value)
      if (verdict === true) {
        owned.delete(key)
        this._projectionPassed.add(key)
        continue
      }
      if (verdict === false) {
        owned.add(key)
        this._projectionPassed.delete(key)
        continue
      }
      // Could not tell (the projection threw on the probe): a key it invented for a payload
      // that lacked it is the projection's, and a key already classified keeps that answer —
      // nothing is decided on a guess either way.
      if (invented && !this._projectionPassed.has(key)) owned.add(key)
    }
    this._projectionKeys = owned
  }

  /**
   * Did the projection's answer for `key` come from the value the WRITER put there?
   *
   * A changed — or an unchanged — value alone cannot answer that, so the question is asked
   * behaviourally: the projection is handed the same record with THIS one key's value
   * replaced by a same-kind stand-in (`probeValue`), and its answer for that key is compared
   * with the answer the real record got. An answer that moves means the key's own value is an
   * INPUT to the projection — the owner re-runs this same projection over the record it
   * stored, so a frame without it re-derives to something else (the cart's lines came back as
   * no lines at all that way). An answer that stays the same means the projection computed
   * the key from the REST of the record — `cost` from `methods`, `count` from `items` — which
   * is not the writer's to send (an owner applying 01 §6 refuses it, report C20's first
   * write). This one question covers the key the answer changed, the key it left equal, and
   * the key it invented for a payload that lacked it.
   *
   * `null` means the projection could not answer (it threw on the probe): the key keeps the
   * answer it had, and nothing new is decided on a guess.
   * @private
   */
  _projectionReadsKey(key: string, record: BridgeState, answer: unknown): boolean | null {
    if (typeof this._projection !== 'function') return null
    return projectionReadsKey(this._projection, key, record as Record<string, any>, answer)
  }

  /**
   * The keys this home's projection derives, learned now if it has not answered
   * yet.
   *
   * The lazy half exists because a bridge's FIRST write can happen before any local
   * write or remote adoption ran the projection (`_projectState`/`_applyRemote` are
   * its two runners): shipping the derived keys in that one frame is exactly the bug
   * this guards. The run is the same pure call both of those make, and its answer is
   * MEMORISED by `_projectState` on the very next write.
   * @private
   */
  _derivedKeys(): Set<string> {
    if (this._projectionKeys) return this._projectionKeys
    if (typeof this._projection !== 'function') return (this._projectionKeys = new Set())
    try {
      const record = { ...this._state }
      this._rememberProjectionKeys(this._projection(record), record)
    } catch (error: any) {
      // A projection that throws has no owned keys to strip: the frame stays whole and
      // the failure is the projection's own report (see `_projectState`).
      if (isDev()) console.warn(`[Loomor] Bridge "${this.id}" projection failed while building a write frame:`, (error as Error).message)
      return (this._projectionKeys = new Set())
    }
    return this._projectionKeys || (this._projectionKeys = new Set())
  }

  /**
   * The record a write-through carries: the home's state WITHOUT the keys its own
   * projection derives.
   *
   * A derived key is the MEANING of the rest of the record, so it is not the writer's
   * to send — the owner re-derives it from the record it stored (the serve boundary's
   * `projectWritten`, and the home's own `_applyRemote` on the way back). Sending it
   * anyway is what made a projected home unusable against an owner that applies the
   * rule 01 §6 states (refuse a derived key with `400`): every real write was refused,
   * while the page had already applied the record locally and said "saved".
   *
   * What the frame KEEPS is the other half of the same reading: every key the projection
   * READ travels, because the owner's re-derivation is that same projection over this
   * record (`_projectionReadsKey`).
   * @private
   */
  _authoredRecord(): BridgeState {
    const raw = this._getRawState()
    const derived = this._derivedKeys()
    if (derived.size === 0) return raw
    let stripped = 0
    for (const key of derived) if (key in raw) { delete raw[key]; stripped += 1 }
    // A frame with NO keys is not a record — it is a detection that went wrong, and it
    // stores nothing: the owner keeps the previous record and the page said "saved"
    // (report C5, measured). So the guard is the last word: when the derived set covers the
    // whole record the frame stays WHOLE (an owner that refuses a derived key reports it,
    // which is visible, where an empty record is silent) and dev is told why.
    if (stripped > 0 && Object.keys(raw).length === 0) {
      if (isDev()) {
        console.warn(`[Loomor] Bridge "${this.id}": the projection's owned keys cover the WHOLE record, so this write `
          + `carries all of it. Give the projection a passthrough form (\`({ ...record, count })\`) so the writer's own keys `
          + `can be told apart from the derived ones.`)
      }
      return this._getRawState()
    }
    return raw
  }

  /**
   * Apply a remotely-sourced state payload (SSR snapshot / sync.read restore) —
   * bypasses _set guards (snapshot read-only, batch buffering) and the echo
   * write, but still bumps the version and marks changed keys dirty so the
   * frame flush notifies subscribers (restore is observable).
   */
  _applyRemote(incoming: BridgeState): void {
    let state = incoming
    // The incoming payload is the home's RAW record: its own projection runs before
    // the merge, so an adopted snapshot/restore can never
    // re-introduce a derived key the record's own inputs contradict.
    if (typeof this._projection === 'function' && state && typeof state === 'object' && !Array.isArray(state)) {
      try {
        const projected = this._projection(state)
        // MERGED over the incoming record, never substituted for it: the declared
        // return type is `Partial<BridgeState>`, so a projection that answers only
        // its derived keys must not blank the fields it did not mention (the record
        // used to vanish and the page painted empty). Returning `{ ...record, cost }`
        // — what every home in this tree does — behaves exactly as before.
        if (projected && typeof projected === 'object' && !Array.isArray(projected)) {
          // The incoming payload IS the authored record (that is what the owner stores), so
          // anything the projection ADDS to it is derived — the cleanest reading of the rule
          // there is, and the one this home keeps for its own frames.
          this._rememberProjectionKeys(projected, state)
          state = { ...state, ...projected }
        }
      } catch (error: any) {
        if (isDev()) console.warn(`[Loomor] Bridge "${this.id}" projection failed for an incoming record:`, (error as Error).message)
      }
    }
    for (const [key, value] of Object.entries<any>(state)) {
      if (!(key in this._state)) continue // unknown keys ignored (mirrors _validate leniency)
      const changed = this._state[key] !== value
      this._state[key] = value
      if (changed) { this._version++; markBridgeDirty(this.id, key) }
    }
  }

  _select(key: string, predicate?: unknown): unknown {
    if (typeof predicate === 'function') {
      throw new LoomorError('E_BRIDGE_SELECT_PREDICATE',
        `select() with a predicate is forbidden on bridge '${this.id}'. Use a Derived Bridge instead.`)
    }
    return this._get(key)
  }

  /**
   * Resolve ONE `commit({ GET })` alias.
   *
   * Reads run AFTER the SET block applies, so a transaction observes its own
   * writes. `{ bridge, … }` reaches another home through the same registry
   * `ctx.bridge()` uses — an unknown id is E_BRIDGE_NOT_FOUND, a payload the
   * grammar does not declare is E_BRIDGE_SUGAR_UNDECLARED (one form, one expansion).
   */
  _assertCommitPayload(alias: string, payload: CommitGetPayload, self: BridgeInstance | null): void {
    const refuse = (why: string): never => {
      throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED',
        `commit() GET '${alias}' on bridge '${this.id}': ${why}`, { bridge: this.id, alias })
    }
    // A keyed transaction has no "this home": a bare payload names nothing, and
    // guessing (the callee, the first key, the alias) is how two spellings of one
    // read start disagreeing. Every read in the keyed form names its home.
    if (self === null && (payload === true || typeof payload === 'string' || Array.isArray(payload))) {
      return refuse("a keyed transaction has no 'this home' — name it: { bridge: 'cart', key: 'items' }")
    }
    if (payload === true || typeof payload === 'string') return
    if (Array.isArray(payload)) {
      for (const key of payload) if (typeof key !== 'string') refuse('expected an array of string keys')
      return
    }
    if (!payload || typeof payload !== 'object') {
      return refuse('expected a key, an array of keys, true, or { bridge, key | keys }')
    }
    const spec = payload as { bridge?: unknown; key?: unknown; keys?: unknown }
    const extra = Object.keys(spec).filter((k) => k !== 'bridge' && k !== 'key' && k !== 'keys')
    if (extra.length > 0) return refuse(`unexpected field '${extra[0]}'`)
    if (typeof spec.bridge !== 'string' || !spec.bridge) return refuse("expected a 'bridge' id")
    if (spec.key !== undefined && spec.keys !== undefined) return refuse("use 'key' or 'keys', not both")
    if (spec.key !== undefined && typeof spec.key !== 'string') return refuse("'key' must be a string")
    if (spec.keys !== undefined && !Array.isArray(spec.keys)) return refuse("'keys' must be an array")
    // Resolve now: an unknown home is a transaction that cannot run, and it must be
    // refused BEFORE the SET block lands (no partial apply).
    if (self === null || spec.bridge !== this.id) getBridge(spec.bridge as string)
  }

  _readCommitPayload(_alias: string, payload: CommitGetPayload, self: BridgeInstance | null = this): unknown {
    if (payload === true) return (self ?? this)._get()
    if (typeof payload === 'string') return (self ?? this)._get(payload)
    if (Array.isArray(payload)) return (payload as readonly string[]).map((k) => (self ?? this)._get(k))
    const spec = payload as { bridge: string; key?: string; keys?: readonly string[] }
    const home = (self !== null && spec.bridge === this.id
      ? this.api
      : getBridge(spec.bridge)) as unknown as { get(k?: string | readonly string[]): unknown }
    if (spec.key !== undefined) return home.get(spec.key)
    if (spec.keys !== undefined) return (spec.keys as readonly string[]).map((k) => home.get(k))
    return home.get()
  }

  /**
   * commit — three normative forms:
   *   commit(updates)             → alias of set(updates)
   *   commit({ SET, GET })        → single-bridge DSL; returns the GET bindings
   *   commit({ b1: u1, b2: u2 })  → multi-bridge atomic transaction (§3.3)
   */
  _commit(blocks: CommitBlocks): void | Record<string, unknown> {
    if (!blocks || typeof blocks !== 'object' || Array.isArray(blocks)) {
      throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED', `commit() expects an object on bridge '${this.id}'`)
    }
    if (batchBuffers) {
      throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED', `commit() inside batch() is forbidden — transaction nesting depth is 1`)
    }
    const dsl = blocks as { SET?: BridgeState; GET?: Record<string, CommitGetPayload> }
    const names = Object.keys(blocks)
    /** Every GET payload is checked BEFORE a byte is written: no partial apply. */
    const checkGet = (self: BridgeInstance | null): void => {
      for (const [alias, payload] of Object.entries(dsl.GET as Record<string, CommitGetPayload>)) {
        this._assertCommitPayload(alias, payload, self)
      }
    }
    const readGet = (self: BridgeInstance | null): Record<string, unknown> => {
      const out: Record<string, unknown> = {}
      for (const [alias, payload] of Object.entries(dsl.GET as Record<string, CommitGetPayload>)) {
        out[alias] = this._readCommitPayload(alias, payload, self)
      }
      return out
    }
    if (dsl.SET !== undefined) {
      // `SET` is the single-bridge form and nothing else: any other top-level key
      // (a bridge id included) used to fall through to the alias form, where the
      // unknown keys were DROPPED in production — a write that silently wrote nothing.
      refuseMixedForm(names.filter((name) => name !== 'SET' && name !== 'GET'), 'SET')
      if (dsl.GET) checkGet(this)
      this._set(dsl.SET)
      return dsl.GET ? readGet(this) : undefined
    }
    if (dsl.GET !== undefined) {
      const others = names.filter((name) => name !== 'GET')
      // `GET` alone has no homes to write: the single-bridge reading, `this` home.
      if (others.length === 0) { checkGet(this); return readGet(this) }
      // `GET` beside bridge ids is the keyed transaction, and it may read back what
      // it just wrote. A stranger among the ids is a typo, never a payload key.
      refuseMixedForm(others.filter((name) => !bridges.has(name)), 'GET')
      checkGet(null)
      commitAcrossBridges(pickHomes(blocks as Record<string, BridgeState>, others))
      return readGet(null)
    }
    const entries = Object.entries<any>(blocks)
    const homes = entries.filter(([name]) => bridges.has(name)).map(([name]) => name)
    // Every top-level key is a home: the keyed transaction.
    if (entries.length > 0 && homes.length === entries.length) {
      commitAcrossBridges(blocks as Record<string, BridgeState>)
      return
    }
    // A typo among the ids is refused rather than half-parsed as alias keys.
    refuseMixedForm(names.filter((name) => !bridges.has(name)), null, homes.length > 0)
    // Alias form: plain updates on THIS home.
    this._set(blocks as BridgeState)
  }

  /** batch(fn) — every set() inside fn is applied once, with a single notify round. */
  _batch(fn: () => void): void {
    if (batchBuffers) throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED', 'nested batch() is forbidden')
    if (typeof fn !== 'function') throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED', 'batch(fn) requires a function')
    batchBuffers = new Map<any, any>()
    let buffers: Map<BridgeInstance, Map<string, unknown>>
    try { fn() } catch (e: any) { batchBuffers = null; throw e } // error ⇒ NO partial apply
    buffers = batchBuffers
    batchBuffers = null
    // Validate everything first (readonly + unknown keys) — no partial apply
    for (const [inst] of buffers) {
      if (inst._readonly) {
        throw new LoomorError('E_BRIDGE_SNAPSHOT_SET', `Bridge '${inst.id}' is read-only; batch aborted with no partial apply`)
      }
    }
    for (const [inst, buf] of buffers) {
      const updates = Object.fromEntries(buf)
      if (isDev()) {
        const unknown = Object.keys(updates).filter((k) => !(k in inst._state))
        if (unknown.length > 0) {
          throw new LoomorError('E_BRIDGE_UNKNOWN_KEY', `batch() key '${unknown[0]}' is not declared in bridge '${inst.id}'`, { bridge: inst.id, key: unknown[0] })
        }
      }
    }
    for (const [inst, buf] of buffers) {
      inst._writeSeq++ // a batched write is this page's write, applied now
      for (const [k, v] of buf) {
        const changed = inst._state[k] !== v
        inst._state[k] = v
        if (changed) { inst._version++; markBridgeDirty(inst.id, k) }
      }
      inst._projectState() // batched writes re-derive too
      inst._queueSyncWrite()
    }
  }

  _getRawState(): BridgeState {
    const raw: BridgeState = {}
    for (const key of Object.keys(this._state)) raw[key] = this._state[key]
    return raw
  }

  destroy(): void {
    this._destroyed = true
    this._releaseSync?.()
    this._releaseSync = null
    this._subscribers.clear()
    this._subscriptions.clear()
    this._writeStatusSubscribers.clear()
    if (isDevBrowser() && window.__LOOMOR_BRIDGES__) delete window.__LOOMOR_BRIDGES__[this.id]
  }
}

// ──────────────────────────────────────────────
// Multi-bridge atomic transaction
// ──────────────────────────────────────────────

let batchBuffers: Map<BridgeInstance, Map<string, unknown>> | null = null

/**
 * The mixed `commit()` form — a transaction and a spelling of one, in one object.
 *
 * There is no reading of it that is not a guess: the keyed transaction would ignore
 * the aliases, the single-bridge form would ignore the homes, and the alias form
 * would DROP every key the caller's bridge does not declare. In development that was
 * an `E_BRIDGE_UNKNOWN_KEY`; in production it was silence, so a write that looked
 * right stored nothing (one form, one expansion).
 *
 * @param strangers - top-level keys that are neither a home nor the reserved block
 * @param reserved - the reserved block the object also carries, when it has one
 * @param whenAnyHome - only refuse if the object already names a home (alias keys are
 *   otherwise legitimate: `commit({ count: 0 })` is a plain update)
 */
function refuseMixedForm(strangers: string[], reserved: 'SET' | 'GET' | null, whenAnyHome = true): void {
  if (!whenAnyHome || strangers.length === 0) return
  const offender = strangers[0]
  const because = reserved
    ? `\`${reserved}\` cannot share the object with \`${offender}\`, which is not a registered bridge`
    : `\`${offender}\` is not a registered bridge, and the object's other keys are — a typo in one id would have silently written nothing`
  throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED',
    `commit() form is mixed: ${because}. Write one form: alias updates, \`{ SET, GET }\` on this home, or ` +
    `\`{ home: updates, …, GET }\` across homes.`, { key: offender })
}

/** The homes a keyed `commit()` writes — the named ones only, never `GET`. */
function pickHomes(map: Record<string, any>, names: string[]): Record<string, BridgeState> {
  const picked: Record<string, BridgeState> = {}
  for (const name of names) picked[name] = map[name]
  return picked
}

function commitAcrossBridges(map: Record<string, BridgeState>): void {
  const entries = Object.entries<any>(map)
  // 1) Collect + validate every update (durability, unknown keys) — no partial apply
  const plans = entries.map(([name, updates]) => {
    const inst = bridges.get(name)
    if (!inst) throw new LoomorError('E_BRIDGE_NOT_FOUND', `Unknown bridge '${name}' in commit`, { bridge: name })
    if (inst._readonly) throw new LoomorError('E_BRIDGE_SNAPSHOT_SET', `Bridge '${name}' is read-only; commit aborted with no partial apply`)
    if (typeof updates !== 'object' || updates === null) {
      throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED', `commit() updates for '${name}' must be a plain object`)
    }
    return { inst, updates: inst._validate(updates) }
  })
  // 2) Apply everything in one step; 3) ONE frame-batched notify round for all
  // subscribers — document order + bindings-before-effects
  for (const { inst, updates } of plans) {
    inst._writeSeq++ // a commit is this page's write, applied now
    for (const [k, v] of Object.entries<any>(updates)) {
      const changed = inst._state[k] !== v
      inst._state[k] = v
      if (changed) { inst._version++; markBridgeDirty(inst.id, k) }
    }
    inst._projectState() // every write path re-derives
  }
  // 4) Queued write-through — ONE flush per frame per bridge, or ONE request for the whole
  //    commit when the owner answers a collection route (flushCommitWrites)
  flushCommitWrites(plans)
}

/**
 * The write-through half of a commit: ONE request when the homes share a transaction
 * endpoint, per-home writes when they do not.
 *
 * A multi-home `commit()` is atomic in THIS store whatever happens next (every update is
 * validated before any is applied). Atomicity ON THE OWNER is a different fact: N
 * requests can each be accepted or refused on their own — measured on a field project, a
 * three-home commit answered `200`/`400`/`200` and left two homes changed — so the homes
 * of one commit are handed to the owner's COLLECTION route as ONE request when their
 * transports have one (`bridgeTransport.ts :: createServerSync`'s `transaction`).
 *
 * Two answers keep that honest:
 *   - a REFUSAL applied nothing, so the page adopts the owner's records (the same
 *     `reapplyBridgeSnapshot` path a `409` recovery uses) and reports ONE failure per
 *     home: there is no half a transaction to keep. The ADOPTION happens first, so a
 *     status observer already reads the truth the refusal left behind — the order the
 *     one-home path keeps too (`_queueSyncWrite` :: `_adoptRefusedRecord`);
 *   - `404`/`405` means the owner has no collection route. A POST to a route that does
 *     not exist writes nothing, so the per-home writes are the honest fallback (the
 *     transport warns once, in dev, and stops offering to transact).
 * @private
 */
function flushCommitWrites(plans: Array<{ inst: any, updates: BridgeState }>): void {
  // A record's ADDRESS is `sync.namespace` when its transport names one, else the
  // `persist.namespace` a default transport was derived from (the same rule
  // `namespace()` states at line ~1310). No address, no transaction: an entry without
  // one would be a write to nowhere.
  const addressOf = (plan: any): string | undefined =>
    plan.inst._config.sync?.namespace ?? plan.inst._config.persist?.namespace ?? undefined
  const groups = new Map<string, Array<{ inst: any, updates: BridgeState }>>()
  for (const plan of plans) {
    const sync = plan.inst._config?.sync
    const transaction = sync?.transaction
    if (plan.inst._config?.durability !== 'synced') continue
    if (!transaction || transaction.supported() === false || typeof sync?.write !== 'function' || !addressOf(plan)) {
      plan.inst._queueSyncWrite()
      continue
    }
    const list = groups.get(transaction.endpoint) || []
    list.push(plan)
    groups.set(transaction.endpoint, list)
  }
  for (const list of groups.values()) {
    // One home is its own write: a transaction buys nothing and costs a round trip.
    if (list.length < 2) {
      for (const plan of list) plan.inst._queueSyncWrite()
      continue
    }
    const transaction = list[0].inst._config.sync.transaction
    const entries = list.map((plan) => ({
      namespace: addressOf(plan),
      data: plan.inst._authoredRecord(),
      timestamp: Date.now(),
      version: plan.inst._config.persist?.version,
    }))
    const settleAll = (outcome: any): void => {
      const refused = outcome && outcome.ok === false
      const failure = refused
        ? {
          message: typeof outcome.message === 'string' && outcome.message ? outcome.message : 'the transaction did not land',
          status: typeof outcome.status === 'number' ? outcome.status : undefined,
          at: Date.now(),
        }
        : null
      // The owner's records FIRST (a refusal applied nothing, so they are already the
      // truth), then ONE report per home: the order `_adoptRefusedRecord` keeps on the
      // single-home path, so a status observer never sees a refusal and the value it
      // refused at the same moment.
      if (refused) {
        const records = outcome.records || {}
        for (const plan of list) {
          const address = addressOf(plan)
          if (!address) continue
          const record = records[address]
          // `undefined` is "the owner said nothing about this home" (an older owner, a
          // proxy's 502) — the local record stays as it is, which is the pre-transaction
          // behaviour rather than an invented blank record.
          if (record !== undefined) {
            plan.inst._writeSeq++ // a refusal settles this page's write (see _adoptRefusedRecord)
            reapplyBridgeSnapshot(plan.inst.id, record ?? {})
          }
        }
      }
      for (const plan of list) plan.inst._settleWrite(failure)
    }
    // A transport that THROWS in the frame's turn settles every home instead of
    // escaping: write-through failure is the home's status, never the caller's throw
    // (the rule `_queueSyncWrite` keeps for `sync.write`).
    let pending: Promise<any>
    try {
      pending = Promise.resolve(transaction.write(entries))
    } catch (error: any) {
      settleAll({ ok: false, message: error instanceof Error ? error.message : String(error) })
      continue
    }
    pending.then(
      (outcome: any) => {
        if (outcome && outcome.ok === false && (outcome.status === 404 || outcome.status === 405)) {
          for (const plan of list) plan.inst._queueSyncWrite()
          return
        }
        settleAll(outcome)
      },
      (error: any) => settleAll({ ok: false, message: error instanceof Error ? error.message : String(error) }),
    )
  }
}
