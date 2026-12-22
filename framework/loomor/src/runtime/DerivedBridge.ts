// Derived Bridge — read-only state composition for Loomor
//
// Canonical config shape:
//   createDerivedBridge(id, {
//     sources: [bridgeApi, ...],              // REQUIRED: non-empty source array
//     select: (...sourceStates) => object,    // REQUIRED: pure projection
// scope: 'session' | 'page' | 'ephemeral' // optional
//   })
// Deprecated forms ({ from, derive } and { sourceBridges }) are rejected with
// E_BRIDGE_SUGAR_UNDECLARED — every form MUST have exactly one declared
// expansion.
//
// Invalidation model — hybrid push/pull:
//   - PUSH: a source change only marks the derived dirty: O(1), no recompute.
//     One microtask flush per frame coalesces any amount of source churn into
//     a single recompute + a single notification round (optimal batching).
//   - PULL: get() on a dirty derived recomputes synchronously first, so a
//     read right after a source set never returns a stale value (probe G3).
//   - Per-key reference-equality diff: unchanged keys do not notify, so
//     cascades through derived chains stop as soon as values stabilize.
//
// Error contract:
//   - set()/commit() on a derived → E_BRIDGE_DERIVED_SET.
//   - select() failure → E_BRIDGE_DERIVED_SELECT: synchronous reads propagate
//     it to the caller (island error boundary); the async flush reports it
//     through the platform error channel. In both cases the derived keeps its
//     last-good state and the next source invalidation retries.
//   - Re-entrant recompute (derived cycle) → E_UPDATE_LOOP; chain is cut.

import { LoomorError, MAX_UPDATE_DEPTH, isDev, isDevBrowser } from './errors.js'
import { reportError } from './RuntimeAPI.js'
import { registerBridgeLookup, registerScopeCleanup, type BridgeScope, type BridgeState, type SubscriptionId } from './Bridge.js'

/** The read surface a derived source must expose (a plain or derived bridge). */
export interface BridgeSource {
  readonly name: string
  get(key?: string): unknown
  /** Contract surface (loomor.d.ts): an ID, removed by unsubscribe(id). */
  subscribe(fn: (updates?: unknown) => void): SubscriptionId
  unsubscribe(id: SubscriptionId): void
  /** Monotonic change counter — the pull-staleness truth. */
  version?(): number
  /** True when the source is itself a derived bridge. */
  derived?: boolean
  /** TRANSITIVE staleness of a derived source. */
  _stale?(): boolean
}

/** What `createDerivedBridge` accepts. */
export interface DerivedBridgeConfig {
  /** REQUIRED — non-empty; instance references, never string lookups. */
  sources: readonly BridgeSource[]
  /** REQUIRED — pure projection over the source states. */
  select: (...sourceStates: BridgeState[]) => BridgeState
  /** Reachability. Default 'session'. */
  scope?: BridgeScope
  /** Deprecated spellings, rejected by name. */
  from?: unknown
  derive?: unknown
  sourceBridges?: unknown
}

/** A read-only composed bridge — the read surface, no writes. */
export interface DerivedBridgeApi {
  readonly name: string
  readonly derived: true
  readonly scope: BridgeScope
  get(): BridgeState
  get(key: string): unknown
  version(): number
  isDirty(): boolean
  _stale(): boolean
  subscribe(fn: (updates: BridgeState) => void): SubscriptionId
  subscribe(key: string, fn: (value: unknown) => void): SubscriptionId
  unsubscribe(id: SubscriptionId): void
  set(): never
  commit(): never
  destroy(): void
}

/** One registered derived bridge. */
interface DerivedEntry {
  api: DerivedBridgeApi
  instance: DerivedBridgeInstance
}

const derivedBridges = new Map<string, DerivedEntry>()

// The derived registry is also reachable through getBridge(id), so consumers use
// ONE lookup for every bridge kind (sugar derived bridges).
registerBridgeLookup((id) => getDerivedBridge(id))

// Derived bridges are bridge-like instances in a registry of their own; without
// this hook the page-scope cleanup destroyed homes only and every derived projection
// (with its source subscriptions) survived navigation (BUG-07).
registerScopeCleanup((scope) => {
  for (const [, entry] of derivedBridges) {
    if (!scope || entry.instance._scope === scope) entry.instance.destroy()
  }
})

/**
 * Creates a read-only Derived Bridge.
 * @param id - Derived Bridge ID (stable, unique)
 * @param config - sources + pure select + optional scope
 * @returns Read-only derived Bridge API
 */
export function createDerivedBridge(
  id: string,
  config: Partial<DerivedBridgeConfig> = {},
): DerivedBridgeApi {
  if (!id) throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED', 'createDerivedBridge requires an id')
  if (config.from !== undefined || config.derive !== undefined) {
    throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED',
      `createDerivedBridge('${id}'): the { from, derive } form has no declared expansion. Use { sources: [...], select: (...states) => ... }.`)
  }
  if (config.sourceBridges !== undefined) {
    throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED',
      `createDerivedBridge('${id}'): 'sourceBridges' is deprecated and has no declared expansion. Pass the array as 'sources'.`)
  }
  const sources = config.sources
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED', `DerivedBridge '${id}' requires a non-empty 'sources' array`)
  }
  const select = config.select
  if (typeof select !== 'function') {
    throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED', `DerivedBridge '${id}' requires a 'select' function`)
  }

  const previous = derivedBridges.get(id)
  if (previous) {
    // Re-declaring an id replaces what that id MEANS: the old instance is destroyed
    // with its subscribers. That used to be silent, so an island that had already
    // subscribed kept a projection that would never notify again (BUG-02). One
    // declaration per id is the rule — dev says when it is broken.
    // The warning is about the LOSS, not the second declaration. A module reached through
    // two import specifiers is evaluated twice, and the second instance replaces a fresh
    // one that nobody has subscribed to yet — harmless, and 0-subscriber noise on every
    // build is how a real warning stops being read (report C10). A previous instance with
    // subscribers is the case BUG-02 recorded: they keep a projection that never notifies.
    const lostSubscribers = previous.instance._subscribers.size
    if (isDev() && lostSubscribers > 0) {
      console.warn(`[Loomor] Derived bridge '${id}' re-declared: the previous instance and its ${lostSubscribers} subscriber key(s) are replaced. Declare one projection per id.`)
    }
    previous.instance.destroy()
  }

  const instance = new DerivedBridgeInstance(id, config.scope || 'session', sources, select)
  derivedBridges.set(id, { api: instance.api, instance })
  return instance.api
}

/** Get a Derived Bridge by ID. */
export function getDerivedBridge(id: string): DerivedBridgeApi | undefined {
  return derivedBridges.get(id)?.api
}

class DerivedBridgeInstance {
  readonly id: string
  _scope: BridgeScope
  _sources: readonly BridgeSource[]
  _select: (...sourceStates: BridgeState[]) => BridgeState
  _subscribers: Map<string, Set<(value?: unknown) => void>>
  _subscriptions: Map<SubscriptionId, { key: string; callback?: (value?: unknown) => void }>
  _subSeq: number
  _version: number
  _destroyed: boolean
  _sourceCleanups: Array<() => void>
  _dirty: boolean
  _computing: boolean
  _flushScheduled: boolean
  _sourceVersions: Map<BridgeSource, number>
  _state: BridgeState
  api: DerivedBridgeApi

  constructor(
    id: string,
    scope: BridgeScope,
    sources: readonly BridgeSource[],
    select: (...sourceStates: BridgeState[]) => BridgeState,
  ) {
    this.id = id
    this._scope = scope
    this._sources = sources
    this._select = select
    this._subscribers = new Map<any, any>() // key → Set<callback>
    this._subscriptions = new Map<SubscriptionId, { key: string; callback?: (value?: unknown) => void }>()
    this._subSeq = 0
    this._version = 0
    this._destroyed = false
    this._sourceCleanups = []
    this._dirty = false        // pending invalidation, not yet recomputed
    this._computing = false    // re-entrancy guard (update loop)
    this._flushScheduled = false
    this._sourceVersions = new Map<any, any>() // source api → version at last compute (pull staleness)
    this._state = {}

    for (const source of sources) {
      if (!source || typeof source.subscribe !== 'function') {
        throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED', `DerivedBridge '${id}': invalid source (no subscribe)`)
      }
    }

    // Initial computation is synchronous: a broken select() fails fast at wiring time.
    this._state = this._compute()
    this._recordSourceVersions()

    // Subscribe to every source bridge (wildcard) — invalidation is lazy
    for (const source of sources) {
      // subscribe() hands back an ID (contract), so the cleanup must unsubscribe it.
      const subscriptionId = source.subscribe(() => this._markDirty())
      this._sourceCleanups.push(() => source.unsubscribe(subscriptionId))
    }

    this.api = {
      name: id,
      derived: true,
      scope: this._scope,
      get: (key?: string) => this._get(key),
      version: () => this._version, // internal: monotonic change counter for pull staleness
      isDirty: () => this._dirty,  // internal: pending invalidation flag
      _stale: () => this._stale(), // internal: TRANSITIVE staleness through derived sources
      subscribe: (keyOrCallback: string | ((updates: BridgeState) => void), maybeCallback?: (value: unknown) => void): SubscriptionId =>
        typeof keyOrCallback === 'function'
          ? this._subscribe('*', keyOrCallback as (value?: unknown) => void)
          : this._subscribe(keyOrCallback, maybeCallback),
      unsubscribe: (subscriptionId: SubscriptionId) => this.unsubscribe(subscriptionId),
      set: () => { throw new LoomorError('E_BRIDGE_DERIVED_SET', `Derived bridge '${id}' has no set(); writes are forbidden`) },
      commit: () => { throw new LoomorError('E_BRIDGE_DERIVED_SET', `Derived bridge '${id}' has no commit(); writes are forbidden`) },
      destroy: () => this.destroy(),
    } as DerivedBridgeApi

    // Register on the dev global (dev ONLY, stripped in production builds)
    if (isDevBrowser()) {
      if (!window.__LOOMOR_BRIDGES__) window.__LOOMOR_BRIDGES__ = {}
      window.__LOOMOR_BRIDGES__[id] = this.api
    }
  }

  /** PUSH half: O(1) invalidation + one coalesced flush per frame (microtask). */
  _markDirty(): void {
    if (this._destroyed) return
    this._dirty = true
    if (!this._flushScheduled) {
      this._flushScheduled = true
      queueMicrotask(() => {
        this._flushScheduled = false
        this._flush()
      })
    }
  }

  /** Batched flush — a frame's worth of source churn = ONE recompute + notify. */
  _flush(): void {
    if (this._destroyed || !this._dirty) return
    try {
      this._recompute()
    } catch (e: any) {
      // The async path has no caller to propagate to: report through the
      // platform error channel. State keeps the last-good value; the next
      // source invalidation retries.
      const err = e as Error
      reportError({ message: err.message, phase: 'bridge', islandId: this.id, stack: err.stack })
    }
  }

  /**
   * TRANSITIVE pull staleness: this derived is stale when its
   * own invalidation is pending, OR a source's state version moved since the
   * last compute, OR (through a derived source) that source is itself stale —
   * frame-batched propagation lags state application, so versions — not flags —
   * are the truth. Version-based checks also let a FAILED recompute consume
   * the invalidation once: the next read returns the last-good value and only
   * the NEXT source change retries.
   */
  _stale(): boolean {
    if (this._dirty) return true
    for (const s of this._sources) {
      if (typeof s.version !== 'function') continue
      if (s.version() !== (this._sourceVersions.get(s) ?? -1)) return true
      if (s.derived && typeof s._stale === 'function' && s._stale()) return true
    }
    return false
  }

  /** Record the consumed source versions (also on failure — see _stale). */
  _recordSourceVersions(): void {
    for (const s of this._sources) {
      if (typeof s.version === 'function') this._sourceVersions.set(s, s.version())
    }
  }

  /** PULL half: recompute synchronously before reading when stale. */
  _ensureFresh(): void {
    // A read from inside our own notification (compiled bindings re-read the
    // bridge) is NOT a re-entrant recompute: state is already fully applied.
    // The E_UPDATE_LOOP guard is reserved for real A→B→A select() chains.
    if (this._computing) return
    if (this._stale()) this._recompute()
  }

  /**
   * Synchronous recompute with per-key reference-equality diff.
   * Unchanged keys do not notify — derived chains settle as soon as values
   * stabilize (the natural cycle terminator).
   */
  _recompute(): void {
    if (this._computing) {
      throw new LoomorError('E_UPDATE_LOOP',
        `Update loop in derived bridge '${this.id}': select() re-entered its own recompute chain (MAX_UPDATE_DEPTH=${MAX_UPDATE_DEPTH}). The offending chain is cut; the frame continues.`,
        { bridge: this.id })
    }
    this._computing = true
    this._dirty = false
    try {
      const newState = this._compute()
      const projected = new Set(Object.keys(newState))
      const previousKeys = Object.keys(this._state)
      const changedKeys: string[] = []
      // Phase 1 — apply the whole projection BEFORE notifying: a subscriber that
      // re-reads the bridge (the compiled update functions do) must see a fully
      // settled state, never a half-applied one.
      for (const key of projected) {
        if (this._state[key] !== newState[key]) changedKeys.push(key)
        this._state[key] = newState[key]
      }
      // A key select() no longer returns has to LEAVE the projection: assigning
      // `undefined` over it kept the ghost key in get() and in every wildcard
      // notification for the life of the instance (BUG-01).
      for (const key of previousKeys) {
        if (projected.has(key)) continue
        delete this._state[key]
        changedKeys.push(key)
      }
      if (changedKeys.length > 0) this._version++
      // Phase 2 — notify, now that reads are consistent.
      for (const key of changedKeys) {
        const subs = this._subscribers.get(key)
        if (subs) for (const cb of subs) { try { cb(this._state[key]) } catch { /* subscriber handles */ } }
      }
      if (changedKeys.length > 0) {
        const wildcards = this._subscribers.get('*')
        if (wildcards) for (const cb of wildcards) { try { cb({ ...this._state }) } catch { /* subscriber handles */ } }
      }
    } finally {
      this._computing = false
      // Consume this invalidation even on failure: a surfaced select() error must
      // not re-throw on every subsequent read — last-good state + retry on the
      // NEXT source change.
      this._recordSourceVersions()
    }
  }

  /** Runs select() over the current source states. Throws E_BRIDGE_DERIVED_SELECT on failure. */
  _compute(): BridgeState {
    try {
      const states = this._sources.map((s) => (typeof s.get === 'function' ? s.get() : undefined)) as BridgeState[]
      const result: unknown = this._select(...states)
      if (result === null || typeof result !== 'object' || Array.isArray(result)) {
        throw new LoomorError('E_BRIDGE_DERIVED_SELECT',
          `Derived bridge '${this.id}': select() must return a plain object, got ${Array.isArray(result) ? 'array' : typeof result}`,
          { bridge: this.id })
      }
      return result as BridgeState
    } catch (e: any) {
      if (e instanceof LoomorError) throw e
      const err = e as Error
      throw new LoomorError('E_BRIDGE_DERIVED_SELECT',
        `Derived bridge '${this.id}': select() failed: ${err.message}`,
        { bridge: this.id, reason: err.message })
    }
  }

  _get(key?: string): unknown {
    this._ensureFresh()
    if (key === undefined) return { ...this._state }
    return this._state[key]
  }

  _subscribe(key: string, callback?: (value?: unknown) => void): SubscriptionId {
    let set = this._subscribers.get(key)
    if (!set) { set = new Set<any>(); this._subscribers.set(key, set) }
    if (callback) set.add(callback)
    const subscriptionId = `${this.id}:${key}:${this._subSeq++}`
    this._subscriptions.set(subscriptionId, { key, callback })
    return subscriptionId
  }

  /** Remove ONE subscription by id (loomor.d.ts:128). */
  unsubscribe(subscriptionId: SubscriptionId): void {
    const record = this._subscriptions.get(subscriptionId)
    if (!record) return
    this._subscriptions.delete(subscriptionId)
    if (record.callback) this._subscribers.get(record.key)?.delete(record.callback)
  }

  destroy(): void {
    if (this._destroyed) return
    this._destroyed = true
    for (const cleanup of this._sourceCleanups) { try { cleanup() } catch { /* best effort */ } }
    this._sourceCleanups = []
    this._subscribers.clear()
    this._subscriptions.clear()
    derivedBridges.delete(this.id)
    if (isDevBrowser() && window.__LOOMOR_BRIDGES__) {
      delete window.__LOOMOR_BRIDGES__[this.id]
    }
  }
}

/**
 * Create a simple derived value from a single Bridge key.
 * Sugar for the common case: one source, one key, pure projection.
 */
export function deriveSimple(
  sourceBridge: BridgeSource,
  sourceKey: string,
  transform: (value: unknown) => unknown = (v) => v,
): DerivedBridgeApi {
  const sourceName = sourceBridge?.name || 'bridge'
  return createDerivedBridge(`derived-${sourceName}-${sourceKey}`, {
    sources: [sourceBridge],
    select: (sourceState) => ({ value: transform(sourceState?.[sourceKey]) }),
  })
}
