/**
 * Loomor — Machine-Readable Contracts (Layer 2)
 * Normative companion to docs/internal (FIN suite). On conflict, this file wins over prose.
 *
 * PART 1: Bridge core + sugar expansions
 * PART 2: Derived Bridge
 * PART 3: Island authoring contracts
 * PART 4: Runtime API signatures
 * PART 5: Hydration manifest types
 */

// ============================================================
// PART 1: Bridge core + sugar expansions
// ============================================================

/** Bridge scope — where the bridge is reachable */
export type BridgeScope = 'session' | 'page' | 'ephemeral';

/** Bridge durability — persistence class */
export type BridgeDurability = 'ephemeral' | 'synced' | 'snapshot';

/** Persist schema — single normative schema. ttl is in SECONDS.
 * Storage payload shape: { data, timestamp, version }; writes coalesce to ONE per frame per bridge. */
export interface BridgePersist {
  storage: 'local' | 'session' | 'indexeddb';
  namespace: string;
  version: string;
  ttl: number;
}
/** scope / durability / persist.ttl are validated at creation —
 * legacy values ('global' scope, 'persistent' durability, millisecond-ttl timers)
 * throw E_BRIDGE_INVALID_CONFIG. */
export interface BridgeConfig<S extends object = Record<string, unknown>> {
  scope: BridgeScope;
  durability: BridgeDurability;
  persist?: BridgePersist;          // required when durability === 'synced'
  state: S;                         // declared initial state; every set() key MUST exist here
  /** How THIS home's raw record becomes its state — MUST be pure and idempotent.
   *  Runs at boot, at the serve boundary (every write is re-projected before it is
   *  served) and in the live runtime after every write and adoption, so a key that
   *  is the MEANING of the rest of the record is always the home's answer, never
   *  a writer's. */
  projection?: (record: S) => S;
}

/**
 * CORE semantic layer — the only real behaviors.
 * Every sugar form below MUST expand to exactly one of these.
 */
export interface BridgeCore<S extends object = Record<string, unknown>> {
  readonly name: string;
  get(): S;                                             // CORE: the whole record, copied
  get<K extends keyof S & string>(keys: readonly K[]): S[K][]; // several keys, in order
  get<K extends keyof S & string>(key: K): S[K];
  set(updates: Partial<S>): void;                        // CORE: atomic apply + one notify round
  /** SUGAR (row 2) — expansion: set({ [key]: value }) */
  set<K extends keyof S & string>(key: K, value: S[K]): void;
  /** DSL form RETURNS its GET reads by alias (row 4); the alias form returns void. */
  commit(transaction: BridgeTransaction<S>): void | Record<string, unknown>;
  subscribe<K extends keyof S & string>(key: K, fn: KeySubscriber): SubscriptionId;
  unsubscribe(id: SubscriptionId): void;
  /** The outcome of this home's last SETTLED write-throughs. A bridge
   *  applies its state synchronously and the owner answers later, so this is the one
   *  place a page can learn whether its write landed. `attempts === 0` means nothing has
   *  settled yet — or the transport reports nothing. */
  writeStatus(): BridgeWriteStatus;
  /** Be told on every settled write-through, landed or not (a failure bar has to clear).
   *  Returns a DISPOSER function, unlike `subscribe`, whose handle is a SubscriptionId. */
  onWriteStatus(fn: (status: BridgeWriteStatus) => void): () => void;
}

/**
 * One `commit({ GET })` alias (row 4). Reads run AFTER the SET block
 * applies, so a transaction observes its own writes; `{ bridge }` reaches another
 * home through the same registry `ctx.bridge()` uses.
 *
 * The three bare forms name "this home", so they exist only in the single-bridge
 * form. A KEYED transaction has no "this home": there every read is `{ bridge }`
 * and a bare payload is E_BRIDGE_SUGAR_UNDECLARED.
 */
export type BridgeGetRead =
  | string                                   // this home's key
  | readonly string[]                        // this home's keys, in order
  | true                                     // this home's whole record
  | { bridge: string; key?: string; keys?: readonly string[] }; // a home's key(s)/record

/** The one safe read form: usable in either commit form */
export type BridgeHomeRead = { bridge: string; key?: string; keys?: readonly string[] };

/**
 * `commit()` argument — ONE form per call. A mixed object (a home id
 * beside alias keys, `SET` beside a home id, `GET` beside alias keys, or one typo'd
 * id) is E_BRIDGE_SUGAR_UNDECLARED in every environment: no reading of it is not a
 * guess.
 */
export type BridgeTransaction<S extends object> =
  | Partial<S>                                                  // alias form: commit(updates) -> set(updates)
  | { SET?: Partial<S>; GET?: Record<string, BridgeGetRead> }   // DSL form: commit({ SET: {...}, GET: {...} })
  | { GET?: Record<string, BridgeHomeRead>; [bridge: string]: Partial<Record<string, unknown>> | Record<string, BridgeHomeRead> | undefined }; // keyed: commit({ cart: {...}, GET: {...} })

export type KeySubscriber = (newValue: unknown, phase: 'binding' | 'effect') => void;
export type SubscriptionId = string;

/** Why a write-through did not land. `status` is the owner's HTTP answer when one
 *  answered (400 an undeclared key, 403 a foreign origin, 413 oversize, 415 a content
 *  type) and is absent when the request reached no owner at all. */
export interface BridgeWriteFailure { message: string; status?: number; at: number }

/** What the owner did with this home's writes — the record `writeStatus()` reads. */
export interface BridgeWriteStatus {
  attempts: number;
  failures: number;
  error: BridgeWriteFailure | null;
}

/**
 * SUGAR surface layer — each row has exactly ONE expansion.
 * Implementations MUST expose these and MUST make them observably equivalent
 * to their expansion (locked by harness/conformance/bridge-sugar.test.js).
 */
export interface BridgeSugar<S extends object = Record<string, unknown>> {
  /** expansion: transaction — every set() inside fn coalesced into ONE atomic commit + single notify */
  batch(fn: () => void): void;
  /** expansion: get(key) — read sugar; predicate/filter form is FORBIDDEN (E_BRIDGE_SELECT_PREDICATE) */
  select<K extends keyof S & string>(key: K): S[K];
}

/** Multi-bridge transactional commit: `commit({ cart: {...}, badge: {...} })`.
 * Returns the GET bindings when the map carries a `GET` block, else void. */
export function commit(map: Record<string, unknown>): void | Record<string, unknown>;

/** Publish island → bridges so `scope: 'page'` can be settled at a page boundary
 * Generated entries emit `setIslandBridgeMap(ISLAND_BRIDGE_IDS)`. */
export function setIslandBridgeMap(map: Record<string, readonly string[]>): void;

/** Publish which bridge ids are read-only projections (`createDerivedBridge`), so a page
 *  boundary can classify a `scope: 'page'` id as a home (a record to settle) or a projection
 *  (no record of its own). Generated entries emit `setDerivedBridgeIds(DERIVED_BRIDGE_IDS)`
 *  from the scan's `derived: true` records. */
export function setDerivedBridgeIds(ids: readonly string[]): void;

/** Re-base every `page`-scoped home onto the live page. Called by the
 *  soft-navigation helper after a swap and before the destination's markers mount;
 *  the instance survives, the record does not. Returns the ids it re-based. */
export function syncPageBridgeScope(
  pathname?: string,
  manifest?: { page?: string; bridgeSnapshots?: Record<string, object> },
): string[];

export function createBridge<S extends object>(name: string, config: BridgeConfig<S>): BridgeCore<S> & BridgeSugar<S>;

// ============================================================
// PART 2: Derived Bridge
// ============================================================

/** A source handle: the API returned by createBridge (or another derived bridge). */
export type BridgeSource = {
  readonly name: string;
  get(key?: string): unknown;
  subscribe(keyOrFn: string | (() => void), fn?: KeySubscriber): unknown;
};

export interface DerivedBridgeConfig {
  /** REQUIRED — non-empty array of source bridge APIs.
   * Instance references, never string lookups. Forms { from } / { sourceBridges }
   * are deprecated and MUST be rejected with E_BRIDGE_SUGAR_UNDECLARED. */
  sources: readonly BridgeSource[];
  /** REQUIRED — pure projection: (...sourceStates) => plain object.
   * The ONLY sanctioned exception to the "no decisions" rule. */
  select: (...sourceStates: unknown[]) => Record<string, unknown>;
  /** Optional reachability. Default 'session'. */
  scope?: BridgeScope;
}

/**
 * A derived bridge exposes the read surface of BridgeCore but has NO set/commit:
 * writing throws E_BRIDGE_DERIVED_SET (errors.json).
 *
 * Invalidation is HYBRID: a source change only marks the derived
 * dirty (O(1)); one microtask flush per frame coalesces any amount of source
 * churn into a single recompute + notify round; get() on a dirty derived
 * recomputes synchronously first, so sync reads are NEVER stale (probe G3).
 * select() failure throws E_BRIDGE_DERIVED_SELECT; the derived keeps its
 * last-good state and the next source invalidation retries.
 */
export interface DerivedBridgeInstance {
  readonly name: string;
  readonly derived: true;
  readonly scope: BridgeScope;
  get(): Record<string, unknown>;
  get(key: string): unknown;
  subscribe(key: string, fn: KeySubscriber): SubscriptionId;
  subscribe(fn: (snapshot: Record<string, unknown>) => void): SubscriptionId;
  unsubscribe(id: SubscriptionId): void;
  /** NOT implemented — calling MUST throw E_BRIDGE_DERIVED_SET */
  set(updates: object): never;
  /** NOT implemented — calling MUST throw E_BRIDGE_DERIVED_SET */
  commit(tx: unknown): never;
  destroy(): void;
}

export function createDerivedBridge(name: string, config: DerivedBridgeConfig): DerivedBridgeInstance;

// ============================================================
// PART 3: Island authoring contracts
// ============================================================

export interface PropDef {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'any';
  default?: unknown;
  required?: boolean;
  values?: readonly unknown[];
}

/** Declarative effect record — the single authoring model */
export interface EffectRecord {
  deps: readonly string[];   // keys WITHOUT `state.` prefix; bridge keys never appear here
  onUpdate?(ctx: IslandContext): void;
  onMount?(ctx: IslandContext): void;
  onDestroy?(ctx: IslandContext): void;
}

export interface IslandConfig<S extends object = Record<string, unknown>> {
  props?: Record<string, PropDef> | readonly string[];   // array = names only (no defaults/validation)
  state?: S;                                  // sugar — compiler rewrites into init
  init?(ctx: IslandContext): void;
  computed?: Record<string, (ctx: IslandContext) => unknown>;
  methods?: Record<string, (ctx: IslandContext, ...args: unknown[]) => unknown>;
  effects?: Record<string, EffectRecord>;
  bridges?: readonly string[];                // declared bridge consumption
  config?: { priority?: 'high' | 'medium' | 'low' };
}

export function defineIsland<S extends object>(config: IslandConfig<S>): IslandDefinition<S>;
export type IslandDefinition<S extends object = Record<string, unknown>> = {
  readonly name: string;
  readonly config: IslandConfig<S>;
};

export interface IslandContext<S extends object = Record<string, unknown>> {
  readonly id: string;                 // deterministic: {name}-{page}-{ordinal}
  readonly host: HostElement;
  readonly props: Record<string, unknown>;   // page props map entry for this id
  readonly state: S;
  readonly computed: Record<string, unknown>;
  bridge(name: string): BridgeCore & BridgeSugar;   // function form only
  sandbox(name: string): SandboxHandle | undefined; // the capsule a <Sandbox> tag declared
  onUnmount(fn: () => void): void;
}

/** The data-only channel of a capsule — no value, node or callback crosses it. */
export interface SandboxIO {
  input(name: string, value: unknown): void;
  getInput(name: string): unknown;
  output(name: string, value: unknown): void;
  onOutput(name: string, callback: (value: unknown) => void): () => void;
}

/**
 * A sandbox capsule. `mount(factory)` is the author's call: the factory
 * receives the isolated root — with the tag's own DOM already inside it — and MUST
 * return a `{ dispose }` handle. Both forms exist: `mount(factory)` for the capsule a
 * `<Sandbox>` tag declared, `mount(container, factory)` for a hand-written host.
 */
export interface SandboxHandle {
  readonly id: string;
  readonly io: SandboxIO;
  mount(factory: (root: unknown, io: SandboxIO) => { dispose?: () => void }): void;
  attach(host: HostElement): SandboxHandle;
  dispose(): void;
  getRoot(): unknown;
  onCleanup(fn: () => void): void;
}

// ============================================================
// PART 4: Runtime API signatures (frozen, 16 functions)
// ============================================================

export type HostElement = unknown;   // platform DOM element
export type IslandInstance = {
  readonly id: string;
  readonly name: string;
  unmount(): void;
};

export interface LoomorRuntime {
  createNode(tag: string, attrs: Record<string, unknown>, children: unknown[]): HostElement;
  mount(host: HostElement, def: IslandDefinition, props?: Record<string, unknown>): IslandInstance;
  unmount(instance: IslandInstance): void;
  createIsland(config: IslandConfig): IslandDefinition;
  defineIsland(config: IslandConfig): IslandDefinition;
  registerIsland(def: IslandDefinition): void;
  mountIsland(name: string, host: HostElement, props?: Record<string, unknown>): IslandInstance;
  attachBridge(bridge: BridgeCore & BridgeSugar): void;
  detachBridge(name: string): void;
  getBridge(name: string): BridgeCore & BridgeSugar;
  effect(fn: (ctx?: IslandContext) => void, deps: readonly string[], opts?: { islandId?: string }): () => void;
  reportError(err: unknown, islandId?: string, phase?: ErrorPhase): void;
  hydrateIsland(el: HostElement, entry: ManifestEntry): IslandInstance;
  bindText(el: HostElement, fn: () => string, deps: readonly string[]): () => void;      // 3-arg REQUIRED
  bindAttr(el: HostElement, name: string, fn: () => string, deps: readonly string[]): () => void;
  bindList(el: HostElement, fn: () => unknown[], deps: readonly string[], opts: { key: string }): () => void;
}

export type ErrorPhase = 'render' | 'effect' | 'bridge' | 'hydration';

// ============================================================
// PART 5: Hydration manifest types
// ============================================================

export type RenderMode = 'ssr' | 'csr' | 'hybrid';
export type Priority = 'high' | 'medium' | 'low';
export type Preload = 'immediate' | 'visible' | 'interaction' | 'idle' | 'manual';
export type StreamMode = 'none' | 'immediate' | 'defer' | 'lazy';

export interface ManifestEntry {
  name: string;
  id: string;                      // {name}-{page}-{ordinal}, stable per SSR pass
  priority: Priority;              // default 'medium'
  preload: Preload;               // default 'visible' when lazy, else 'immediate'
  lazy: boolean;                  // default false
  ssr: boolean;                    // default true
  stream?: StreamMode;             // default 'none'
  preserve?: boolean;              // default false
  hostOf?: string;                 // 'Island:slot' when DOM-nested (depth 1 max)
  entry: string;                   // module URL of the island bundle
  props?: Record<string, unknown>;  // JSON only
  budget?: number;                 // static hydration cost estimate (compiler, reserved); NOT the runtime per-frame unit, which is DOM-node weight
}

export interface PageManifest {
  page: string;
  mode: RenderMode;
  islands: ManifestEntry[];
  bridgeSnapshots?: Record<string, object>;  // bridges consumed on this page
}
