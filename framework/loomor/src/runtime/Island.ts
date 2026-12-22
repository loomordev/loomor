// Island System for Loomor
// PMR-compliant: registerIsland, mountIsland, destroyIsland, IslandContext
// Lifecycle hooks inside effects (NOT at top level)

import { reactive } from './state.js'
import { createEffect, type EffectPriority, type UpdateEntry } from './Effect.js'
import { getBridge, type BridgeApi } from './Bridge.js'
import { LoomorError, isDev, emitDevEvent } from './errors.js'
import { devTrackIsland, devUntrackIsland } from './devtrack.js'
import { reportError, installAsyncErrorRoute, bindIslandCall, islandTurn, releaseIslandListeners } from './RuntimeAPI.js'
import { normalizePropSchema, resolveProps, validatePropsAgainst, type PropsSchema } from '../utils/props.js'
// Motion and sandbox reach this module through REGISTERED PROVIDERS, not static imports
// (report R-07b, edges E3a/E3b): the engine registers its canceller on evaluation and
// Sandbox.ts registers its resolver, so a page whose islands declare neither pays neither
// module. Both calls below stay synchronous, which is the whole constraint — teardown runs
// in the same turn as the DOM clear, and `ctx.sandbox(name)` answers inside the mount.
import { cancelIslandMotions } from './motion/registry.js'
import { sandboxFromHosts } from './sandboxRegistry.js'
import type { Sandbox } from './Sandbox.js'

/** An island's declared state shape. */
export type IslandState = Record<string, unknown>

/** An authored handler/method: the island ctx is always the first argument. */
export type IslandHandler = (ctx: IslandContext, ...args: unknown[]) => unknown
export type IslandMethod = (ctx: IslandContext, ...args: unknown[]) => unknown
export type IslandComputed = (ctx: IslandContext) => unknown

/** One named effect in an island's `effects` block. */
export interface IslandEffectConfig {
  /** Static dependency paths only — a function here is rejected. */
  deps?: string | string[]
  /** Legacy hand-written alias for `deps`; the runtime honours it when present. */
  dependencies?: string[]
  onMount?: (ctx: IslandContext) => unknown
  onUpdate?: (ctx: IslandContext | null, changes: Set<string>) => void
  onDestroy?: (ctx: IslandContext | null) => void
  priority?: EffectPriority
}

/**
 * The dual bridge access surface: call form and property form.
 *
 * Registration is NOT part of it. A bridge registers when its module is imported
 * (`createBridge` keeps the home) and `attachBridge`/`detachBridge` are the frozen
 * registry pair — so the `ctx.bridge.attach()`/`detach()` sugar had
 * nothing left to do, and a no-op that looks like an API is worse than a missing one:
 * it taught an author to write a line that never ran.
 */
export interface BridgeAccessor {
  (name: string): BridgeApi
  [name: string]: unknown
}

/**
 * The island context every authored function receives.
 *
 * Declared as a type alias (not an interface) so it keeps an implicit index
 * signature and stays assignable to the runtime's reactive/effect contexts.
 */
export type IslandContext = {
  /** Instance id `{name}-{page}-{ordinal}`. */
  id: string
  props: Record<string, unknown>
  state: IslandState
  /** key → single fn or array of fns (compiler bindings + effect subscriptions). */
  __updates: Record<string, UpdateEntry>
  /** The island boundary element (read-only). */
  el: Element
  host: Element
  /** The only declarative teardown path. */
  onUnmount(fn: () => void): void
  /**
   * The capsule a `<Sandbox name>` tag declared in this island;
   * `undefined` when the markup carries no such capsule.
   */
  sandbox(name: string): Sandbox | undefined
  bridge: BridgeAccessor
  handlers?: Record<string, (...args: unknown[]) => unknown>
  computed?: Record<string, unknown>
  methods?: Record<string, (...args: unknown[]) => unknown>
}

/** A registered island definition. */
export type IslandDefinition = {
  id: string
  name: string
  props: string[]
  /** Normalized schema (empty for the legacy array declaration). */
  propsSchema: PropsSchema
  render: ((ctx: IslandContext, extra?: Record<string, unknown>) => unknown) | null
  init: ((ctx: IslandContext) => void) | null
  state: IslandState
  effects: Record<string, IslandEffectConfig>
  handlers: Record<string, IslandHandler>
  computed: Record<string, IslandComputed>
  methods: Record<string, IslandMethod>
  cabinRegistry: Record<string, unknown>
  validateProps(props: Record<string, unknown>): string[]
}

/** A live island instance. */
export type IslandInstance = {
  id: string
  name: string
  el: Element
  /** Declared DOM-nesting `Host:slot`, or null. */
  hostOf: string | null
  ctx: IslandContext
  state: IslandState
  props: Record<string, unknown>
  handlers: Record<string, (...args: unknown[]) => unknown>
  methods: Record<string, (...args: unknown[]) => unknown>
  computed: Record<string, unknown>
  cleanups: Array<() => void>
  registerCleanup(fn: () => void): void
  /** Soft-navigation snapshot hook — optional by contract. */
  getState?(): unknown
  /** Soft-navigation restore hook — receives only what `getState` returned. */
  restoreState?(snapshot: unknown): void
  isMounted(): boolean
  unmount(): void
}

/** What `registerIsland` accepts. */
export interface IslandConfig {
  name: string
  props?: string[] | Record<string, unknown>
  render?: ((ctx: IslandContext, extra?: Record<string, unknown>) => unknown) | null
  init?: ((ctx: IslandContext) => void) | null
  state?: IslandState
  effects?: Record<string, IslandEffectConfig>
  handlers?: Record<string, IslandHandler>
  computed?: Record<string, IslandComputed>
  methods?: Record<string, IslandMethod>
  cabinRegistry?: Record<string, unknown>
}

/**
 * ──────────────────────────────────────────────
 * Registry
 * ──────────────────────────────────────────────
 */

const islandRegistry = new Map<string, IslandDefinition>()
const activeInstances = new Map<string, IslandInstance>() // instanceId → instance (multi-instance per island name)
const instanceOrdinals = new Map<string, number>() // `${page}/${name}` → last ordinal
let ordinalPage = ''

/** Current page name — from the page manifest; location as transition fallback. */
function currentPageName(): string {
  const manifest = globalThis.__LOOMOR_PAGE_MANIFEST__
  if (manifest?.page) return String(manifest.page)
  if (typeof location !== 'undefined' && location?.pathname) return location.pathname
  return 'page'
}

/**
 * Deterministic instance id `{name}-{page}-{ordinal}`.
 * The ordinal counts mounts of this island name on this page, so ids stay
 * stable across identical passes and unique across coexisting instances
 * (multi-instance).
 */
export function nextInstanceId(name: string): string {
  const page = currentPageName()
  const key = `${page}/${name}`
  // A new page starts a new ordinal space: keeping every page's counter forever
  // grew the map without bound across SPA navigation (BUG-20).
  if (ordinalPage !== page) { instanceOrdinals.clear(); ordinalPage = page }
  let ordinal = (instanceOrdinals.get(key) || 0) + 1
  // Reuse freed ordinals instead of climbing forever, and never hand out an id
  // that is still mounted.
  while (activeInstances.has(`${name}-${page}-${ordinal}`)) ordinal++
  instanceOrdinals.set(key, ordinal)
  return `${name}-${page}-${ordinal}`
}

/** Whether an instance id is currently mounted. */
export function isInstanceActive(instanceId: string): boolean {
  return activeInstances.has(instanceId)
}

/** Register an externally created instance (hydration path) in the active set. */
export function registerActiveInstance(instance: IslandInstance): void {
  if (instance?.id) activeInstances.set(instance.id, instance)
  // The DevTools registry is fed HERE, for every path that registers an instance —
  // the compiled island module, the hydration boot and the hand-written mount alike.
  // It is the reason a compiled island needs no dev-only import of its own: that
  // static edge put `devtools` (6 KB gzip) in every built page's graph, where `IS_DEV`
  // is true and nothing pruned it (report R-07). `devtrack` defers the module to a page
  // `loomor dev` actually served.
  devTrackIsland(instance)
}

/**
 * Declared DOM-nesting relationship: reads
 * `data-loomor-host-of="Host:slot"`. Informational only — the host gains no
 * lifecycle authority over the nested island.
 */
export function getHostOf(el: Element | null | undefined): string | null {
  if (!el) return null
  if (typeof el.getAttribute === 'function') {
    const declared = el.getAttribute('data-loomor-host-of')
    if (declared) return declared
  }
  return (el as HTMLElement).dataset?.loomorHostOf || null
}

/** Document-order comparison between two instances; 0 when unknown. */
function documentOrder(a: IslandInstance, b: IslandInstance): number {
  if (a.el === b.el) return 0
  if (typeof a.el?.compareDocumentPosition === 'function') {
    const rel = a.el.compareDocumentPosition(b.el)
    if (rel & 2) return -1 // Node.DOCUMENT_POSITION_FOLLOWING — a precedes b
    if (rel & 4) return 1  // Node.DOCUMENT_POSITION_PRECEDING — b precedes a
  }
  return 0 // DOM order unavailable — keep registration order
}

/**
 * Register an Island definition.
 * @param config Island config
 * @returns the registered definition (with its prop validator attached)
 */
export function registerIsland(config: IslandConfig): IslandDefinition {
  if (!config || !config.name) {
    throw new Error('[Loomor] registerIsland requires a config with a name')
  }

  const propsDecl = config.props || []
  const propsSchema = normalizePropSchema(propsDecl as any)

  const def = {
    id: config.name,
    name: config.name,
    props: Array.isArray(propsDecl) ? propsDecl : Object.keys(propsDecl),
    propsSchema,
    render: config.render || null,
    init: config.init || null,
    state: config.state || {},
    effects: config.effects || {},
    handlers: config.handlers || {},
    computed: config.computed || {},
    methods: config.methods || {},
    cabinRegistry: config.cabinRegistry || {},
  } as IslandDefinition

  // Validate props passed to mount against the SAME rules the compiler emits
  // (utils/props.ts) — one declaration, one verdict.
  def.validateProps = (props: Record<string, unknown>): string[] =>
    validatePropsAgainst(propsSchema, props, def.name)

  islandRegistry.set(def.id, def)
  return def
}

/** Get a registered Island definition. */
export function getIsland(name: string): IslandDefinition | undefined {
  return islandRegistry.get(name)
}

/** Get the island registry map (for hydration.ts access). */
export function getIslandRegistry(): Map<string, IslandDefinition> {
  return islandRegistry
}

/**
 * ──────────────────────────────────────────────
 * Mount / Destroy
 * ──────────────────────────────────────────────
 */

/**
 * Mount an Island to a DOM element.
 * @throws {LoomorError} when the island name is not registered
 */
/**
 * The static dependency list of one `effects` entry: `deps` is
 * normative, `dependencies` is the legacy alias. Normalized once so mount and
 * hydration cannot disagree about what a config declared.
 */
export function effectDepsOf(config: IslandEffectConfig | undefined): string[] {
  const declared = config?.deps ?? config?.dependencies
  if (typeof declared === 'string') return [declared]
  if (Array.isArray(declared)) return declared.filter((dep) => typeof dep === 'string')
  return []
}

/**
 * The author-facing line for an effect that declares `onUpdate` without `deps`
 * (an `onUpdate` is only meaningful with deps).
 *
 * ONE function, called by BOTH mount paths: the claim in the message is a fact about the
 * framework, so it must be produced by the same rule everywhere. `mountIsland` warned
 * and wired nothing, while `hydrateExistingIsland` kept a trap that fired a deps-less
 * `onUpdate` on EVERY write — the same config had two meanings, and the warning was true
 * on one path and false on the other.
 */
export function warnEffectWithoutDeps(islandName: string, effectName: string): void {
  if (!isDev()) return
  console.warn(`[Loomor] Effect "${effectName}" on island "${islandName}" declares no deps; its onUpdate never fires.`)
}

/**
 * Read one computed value, reporting the failure with the island that owns it.
 *
 * A computed is AUTHORED code, and its throw used to leave the mount with NOTHING on the
 * page channel: the marker never got `data-loomor-hydrated`, no console line, no error —
 * the island simply died, and the only reader that could tell was a parity gate noticing an
 * unhydrated marker (project F36: a `c.bridge('canvasGraph')` read inside a computed on an
 * island that declares no bridges). `ctx.sandbox(<a name the island never declared>)` was
 * already "loud in dev"; a computed failure was not loud anywhere.
 *
 * Reported AND rethrown — the handler rule (`codegen-mount.ts`): `reportError` puts the
 * failure on the page channel with its island, its phase and the computed's own name (and
 * the bridge guard's sentence names the home the island does not declare), while the throw
 * keeps it an ordinary failure for the caller that read the value. A catch that only logged
 * would swallow it, which is exactly the shape this closes.
 *
 * @param islandName - The island that declares the computed
 * @param computedName - The computed's own name
 * @param fn - The authored getter
 * @param ctx - The island context the getter reads
 * @returns Whatever the authored getter returned
 * @throws The authored failure, after it has been reported once
 */
export function readComputed(
  islandName: string,
  computedName: string,
  fn: IslandComputed,
  ctx: IslandContext,
): unknown {
  try {
    return fn(ctx)
  } catch (error: any) {
    reportError({
      message: `computed "${computedName}" on island "${islandName}" failed: ${String(error?.message ?? error)}`,
      islandId: islandName,
      phase: 'render',
      // The failure this sentence is about: `reportError` remembers by identity, and the
      // entry that catches this rethrow asks about THIS error (F36).
      error,
    })
    throw error
  }
}

export function mountIsland(name: string, el: Element, props: Record<string, unknown> = {}): IslandInstance {
  const def = islandRegistry.get(name)
  if (!def) { throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED', `Island "${name}" is not registered`) }

  // Mounting is the first moment a listener can exist, so it is the right moment for the
  // page-level rejection route. Idempotent: the guard is a boolean.
  installAsyncErrorRoute()

  const host = el as HTMLElement

  // Defaults are part of the props the island renders with; a schema violation is
  // an authoring error. SSR refuses the page (compile-time-rendered contract), while
  // the client reports it in dev and keeps the island alive.
  const resolved = resolveProps(def.propsSchema, props, name)
  if (resolved.errors.length > 0 && isDev()) {
    reportError({ message: resolved.errors.join('; '), islandId: name, phase: 'render' })
  }

  // Claim the SSR-issued deterministic id when present and free;
  // otherwise allocate `{name}-{page}-{ordinal}` so multiple
  // instances of the same island can coexist (audit finding M1).
  const claimedId = typeof el?.getAttribute === 'function' ? el.getAttribute('data-loomor-id') : null
  const instanceId = (claimedId && !activeInstances.has(claimedId)) ? claimedId : nextInstanceId(name)
  const hostOf = getHostOf(el) // declared DOM-nesting — informational, no authority
  const cleanups: Array<() => void> = []
  const registerCleanup = (fn: () => void): void => { if (typeof fn === 'function') cleanups.push(fn) }
  /** Capsules this island resolved, by the name their tag declared. */
  const sandboxes: Record<string, unknown> = {}

  // Context first, then reactive state wired to it (state proxy calls ctx.__updates)
  const ctx: IslandContext = {
    id: instanceId,
    props: { ...resolved.props },
    state: null as unknown as IslandState,
    __updates: {}, // key → single fn or array of fns (compiler bindings + effect subscriptions)
    el, // the island boundary element (read-only)
    host: el, //
    onUnmount: registerCleanup, // the only declarative teardown path
    // the capsule a <Sandbox name> tag declared, resolved from the
    // markup this island owns; a name the markup never carried is `undefined`.
    sandbox: sandboxFromHosts(el, sandboxes, registerCleanup),
    bridge: null as unknown as BridgeAccessor,
  }
  ctx.state = reactive({ ...def.state }, ctx)

  // Dual bridge access (decision 2026-10-12):
  //   ctx.bridge('cart')      — function form (FIN core)
  //   ctx.bridge.cart.get()   — property form (old canonical for island code)
  // Registration is not here: a bridge registers on import, and the registry pair is
  // `attachBridge`/`detachBridge`. The former no-op `attach`/`detach`
  // properties are gone — `ctx.bridge.attach` now reads like any other unknown name.
  const bridgeFn = (bridgeName: string): BridgeApi => getBridge(bridgeName)
  ctx.bridge = new Proxy(bridgeFn, {
    get(_, prop) {
      return getBridge(String(prop))
    },
  }) as BridgeAccessor

  // Bind methods to ctx
  const boundHandlers: Record<string, (...args: unknown[]) => unknown> = {}
  if (def.handlers) {
    for (const [handlerName, handlerFn] of Object.entries<any>(def.handlers)) {
      if (typeof handlerFn === 'function') {
        // Every handler call is the island's turn, so async work it STARTS and drops can be
        // named in the report — one wrapper per binding, nothing per call.
        boundHandlers[handlerName] = bindIslandCall(name, ctx, `handlers.${handlerName}`, handlerFn)
      }
    }
  }

  const boundMethods: Record<string, (...args: unknown[]) => unknown> = {}
  if (def.methods) {
    for (const [methodName, methodFn] of Object.entries<any>(def.methods)) {
      if (typeof methodFn === 'function') {
        boundMethods[methodName] = bindIslandCall(name, ctx, `methods.${methodName}`, methodFn)
      }
    }
  }

  // Computed values
  const computedValues: Record<string, unknown> = {}
  if (def.computed) {
    for (const [compName, compFn] of Object.entries<any>(def.computed)) {
      Object.defineProperty(computedValues, compName, {
        // A throwing computed is reported with this island before it propagates (F36):
        // without the report the mount died with no line anywhere.
        get: () => readComputed(name, compName, compFn, ctx),
        enumerable: true,
      })
    }
  }

  // Expose the bound API on ctx — same surface as the hydration
  // path: handlers/computed/methods must be reachable from ctx BEFORE init.
  ctx.handlers = boundHandlers
  ctx.computed = computedValues
  ctx.methods = boundMethods

  // Init (bridge.attach) — run BEFORE render for data availability
  if (def.init) {
    try { islandTurn(name, () => def.init!(ctx)) }
    catch (error: any) {
      reportError({ message: (error as Error).message, islandId: name, phase: 'effect' }) // init = authored lifecycle code → 'effect'
    }
  }

  // Mount effects — run BEFORE render for data
  if (def.effects) {
    for (const [effectName, ec] of Object.entries<any>(def.effects)) {
      if (ec.onMount) {
        try {
          const c = islandTurn(name, () => ec.onMount!(ctx))
          if (typeof c === 'function') registerCleanup(c as () => void)
        } catch (error: any) {
          reportError({ message: (error as Error).message, islandId: name, phase: 'effect' })
        }
      }

      // onUpdate is a real subscription, not documentation: it joins the SAME
      // `ctx.__updates[dep]` channel the compiled path and Effect.mount() use
      // Before this, a `def.effects.onUpdate` was wired only by the
      // hydration proxy — dead in CSR, over-firing in hydration for the same
      // config. Subscription happens AFTER onMount so its writes do not count as
      // changes the effect must react to.
      if (typeof ec.onUpdate === 'function') {
        const deps = effectDepsOf(ec)
        if (deps.length === 0) warnEffectWithoutDeps(name, effectName)
        for (const dep of deps) {
          const fire = (): void => {
            try { islandTurn(name, () => ec.onUpdate!(ctx, new Set([dep]))) }
            catch (error: any) {
              reportError({ message: (error as Error).message, islandId: name, phase: 'effect' })
            }
          }
          const entry = ctx.__updates[dep]
          if (Array.isArray(entry)) entry.push(fire)
          else if (typeof entry === 'function') ctx.__updates[dep] = [entry, fire]
          else ctx.__updates[dep] = [fire]
          registerCleanup(() => {
            const current = ctx.__updates[dep]
            const index = Array.isArray(current) ? current.indexOf(fire) : -1
            if (index >= 0) (current as unknown[]).splice(index, 1)
          })
        }
      }
    }
  }

  // Execute render to build DOM (CSR mode)
  if (typeof def.render === 'function') {
    try {
      const rendered = def.render(ctx, {}) as { nodeType?: number } | null
      if (rendered && typeof rendered === 'object' && rendered.nodeType) {
        host.innerHTML = ''
        host.appendChild(rendered as Node)
      }
    } catch (error: any) {
      reportError({ message: (error as Error).message, islandId: name, phase: 'render' })
    }
  }

  // Register cleanup for onDestroy effects
  if (def.effects) {
    registerCleanup(() => {
      for (const [, effectConfig] of Object.entries<any>(def.effects)) {
        if (effectConfig.onDestroy) {
          try { islandTurn(name, () => effectConfig.onDestroy(ctx)) }
          catch { /* best effort */ }
        }
      }
    })
  }

  const instance: IslandInstance = {
    id: instanceId,
    name: def.name,
    el,
    hostOf,
    ctx,
    state: ctx.state,
    props: ctx.props,
    handlers: boundHandlers,
    methods: boundMethods,
    computed: computedValues,
    cleanups,
    registerCleanup,
    // Navigation hooks — optional, instance-owned, DOM-independent state.
    getState: () => ({ ...ctx.state }),
    restoreState: (snapshot: any) => {
      if (snapshot && typeof snapshot === 'object') Object.assign(ctx.state, snapshot)
    },
    isMounted: () => activeInstances.has(instanceId),
    unmount: () => { destroyIsland(instance) },
  }

  activeInstances.set(instanceId, instance)
  ;(host as any).__loomorInstance = instance
  if (host.dataset) {
    host.dataset.loomorHydrated = '1'
    host.dataset.loomorId = instanceId // mirror the runtime id onto the DOM
  }

  // DevTools
  emitDevEvent('loomor:island-mounted', { name, id: instanceId })
  devTrackIsland(instance)

  return instance
}

/**
 * The instances a destroy pass has entered but not finished — one pass, one guard.
 *
 * Teardown recurses (a host boundary destroys the DOM-nested islands first), so a graph
 * that names the same instance twice — or two instances bound to ONE element — used to
 * re-enter `destroyIsland` until the stack ran out (`RangeError`), which is a broken ISR
 * patch rather than a broken page. @private
 */
const destroyPass = new Set<string>()

/**
 * Destroy an Island instance, running cleanup and detaching bridges.
 * Only the targeted instance is removed; coexisting instances of the same
 * island survive (audit finding M1).
 * Host Invalidation: DOM-nested islands unmount BEFORE the host
 * clears its output, in reverse document order — a hosting
 * side effect, not parent lifecycle authority.
 * @returns true when a mounted instance was destroyed
 */
export function destroyIsland(instance: IslandInstance): boolean {
  if (!instance || !activeInstances.has(instance.id)) return false
  if (destroyPass.has(instance.id)) return false // already being torn down in this pass
  destroyPass.add(instance.id)
  try {
    return destroyIslandPass(instance)
  } finally {
    destroyPass.delete(instance.id)
  }
}

/** The body of one teardown, with the pass guard already claimed (see `destroyIsland`). @private */
function destroyIslandPass(instance: IslandInstance): boolean {
  // Tear down islands whose host DOM lives inside this instance first
  const nested: IslandInstance[] = []
  for (const inst of activeInstances.values()) {
    if (inst === instance || !instance.el || !inst.el) continue
    // TWO INSTANCES CAN SIT ON ONE ELEMENT: an ISR patch that could not name the
    // instance it re-hydrated left a second one beside it. `a.el.contains(b.el)` is true
    // in BOTH directions for such a pair, so reading it as "nested" made the two destroy
    // each other forever. A SHARED element is not a nested host.
    if (inst.el === instance.el) continue
    if (typeof instance.el.contains === 'function' && instance.el.contains(inst.el)) {
      nested.push(inst)
    }
  }
  nested.sort(documentOrder).reverse().forEach((inst) => destroyIsland(inst))

  // Motion teardown: every running timeline owned by this island is
  // cancelled BEFORE the DOM is cleared, so a WAAPI animation never outlives its
  // element (the src-3 leak class). Compiled islands also push this into their own
  // `ctx.__cleanups`; cancelling twice is harmless. The registry answers only when the
  // engine is loaded — a page with no motion anywhere started nothing to cancel.
  cancelIslandMotions(instance.el)

  // DOM listeners (F25): every listener the compiler emitted was attached to a node
  // inside this boundary, and no teardown took it back off — `innerHTML = ''` below
  // drops the NODES, not their listeners. A detached tree is normally collectable, so
  // the cost was invisible until a page counted listeners: measured on the reference
  // store, `/products` <-> `/cart` climbed `+13.5` per soft navigation over 20 cycles
  // (1 -> 271, no plateau; the desk project measured `+55` on its form builder).
  // Released BEFORE the cleanups run: a cleanup may move or remove nodes (a `<Portal>`
  // takes its nodes back out of its target), and what has left the tree can no longer
  // be reached by the walk.
  releaseIslandListeners(instance.el)

  // Run onDestroy effects (from cleanup registry). The array is EMPTIED as it runs: every
  // teardown path funnels here — `navigation.ts` → `instance.unmount()`, `patchIslands`, a
  // host boundary, and the compiled module's own handle, which is a straight delegate to
  // this function since 2026-11-12 (one door, not two). The splice is the belt-and-braces
  // half: a caller that still holds the list cannot run a disposer a second time.
  for (const cleanup of instance.cleanups.splice(0)) {
    try { cleanup() } catch { /* best effort */ }
  }

  // Clear element
  if (instance.el) {
    const host = instance.el as HTMLElement
    host.innerHTML = ''
    if (host.dataset) delete host.dataset.loomorHydrated
    // Drop the navigation handle only when it still points at THIS instance; a
    // replacement mount may already own the element.
    if ((host as any).__loomorInstance === instance) delete (host as any).__loomorInstance
  }

  activeInstances.delete(instance.id)

  // DevTools
  emitDevEvent('loomor:island-destroyed', { name: instance.name, id: instance.id })
  devUntrackIsland(instance)
  return true
}

/**
 * ──────────────────────────────────────────────
 * Bridge Integration (Island ↔ Bridge)
 * ──────────────────────────────────────────────
 * The registry pair lives in Bridge.ts (`attachBridge(bridge)`,
 * `detachBridge(name)`). Island.ts used to export a second pair with the same
 * names and a `(instance, bridge)` signature that forwarded NO arguments — so
 * calling it threw `E_BRIDGE_INVALID_CONFIG` while its detach did nothing. Two
 * names for one operation is the bug; the frozen pair is the one in Bridge.ts.
 */

/**
 * ──────────────────────────────────────────────
 * Island-Level Reactivity
 * ──────────────────────────────────────────────
 */

/**
 * Create an effect scoped to an Island.
 * @returns dispose function
 */
export function createIslandEffect(
  instance: IslandInstance,
  deps: string | string[],
  fn: (ctx: IslandContext | null, changes: Set<string>) => void,
): () => void {
  const effect = createEffect({
    deps: Array.isArray(deps) ? deps : [deps],
    onUpdate: (ctx, changes) => fn(ctx as IslandContext | null, changes),
  })
  instance.registerCleanup(() => effect.destroy())
  return () => effect.destroy()
}

/**
 * ──────────────────────────────────────────────
 * SSR & Hydration Script Access
 * ──────────────────────────────────────────────
 */

/** Get a mounted Island instance. */
export function getMountedIsland(name: string): IslandInstance | undefined {
  for (const inst of activeInstances.values()) if (inst.name === name) return inst
  return undefined
}

/** Get ALL mounted instances of an Island name (multi-instance). */
export function getInstancesByName(name: string): IslandInstance[] {
  const out: IslandInstance[] = []
  for (const inst of activeInstances.values()) if (inst.name === name) out.push(inst)
  return out
}

/** Get all mounted Island instances. */
export function getAllMountedIslands(): Map<string, IslandInstance> {
  return new Map(activeInstances)
}

// Alias for compatibility
export const defineIsland = registerIsland
