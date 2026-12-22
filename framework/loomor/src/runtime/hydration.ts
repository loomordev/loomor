// Hydration System for Loomor
// PMR-compliant: priority queue, mode-aware hydration, SSR/ISR/SSG symmetry
// Two modes: hydrateExistingIsland (SSR — attach to existing DOM)
//            mountIsland (CSR — build DOM + attach events)
//
// Relationship to island-scanner.ts (audit: "two parallel hydration systems"): the split is
// deliberate. island-scanner.ts is the manifest-driven ENTRY point — it finds markers and
// kicks off hydration; this module owns ADOPTION of an existing island (SSR) and MOUNTING a
// fresh one (CSR), plus the event queue. Two phases of one flow, not two competing
// implementations; docs/internals/runtime-hydration-core.md documents the boundary.

import { mountIsland, getIsland, nextInstanceId, registerActiveInstance, isInstanceActive, destroyIsland, getHostOf, effectDepsOf, warnEffectWithoutDeps, readComputed } from './Island.js'
// The capsule handle comes from the registry, not from `Sandbox.js`: a page that declares no
// `<Sandbox>` never loads the module (report R-07b, edge E3b). The call stays synchronous.
import { sandboxFromHosts } from './sandboxRegistry.js'
import { getBridge } from './Bridge.js'
import { reportError, wasErrorReported, bindIslandCall, islandTurn } from './RuntimeAPI.js'
import { MAX_UPDATE_DEPTH, emitDevEvent } from './errors.js'
import { resolveProps } from '../utils/props.js'
import { reactive } from './state.js'
import { setIslandManifest } from './island-scanner.js'
import { readIslandProps } from './propsTransport.js'
import { devTrackIsland } from './devtrack.js'

/**
 * ──────────────────────────────────────────────
 * Event Interception for Event Queue
 * ──────────────────────────────────────────────
 */

/**
 * ──────────────────────────────────────────────
 * Hydration Manager
 * ──────────────────────────────────────────────
 */

class HydrationManager {
  _hydrated: any

  _loadedModules: any
  _loadingPromises: any
  _priorityQueue: any
  _manualIslands: any
  _allIslands: any
  _processing: any

  constructor() {
    this._loadedModules = new Map<any, any>()
    this._loadingPromises = new Map<any, any>()
    this._priorityQueue = []
    this._hydrated = new Set<any>()
    this._manualIslands = new Map<any, any>()
    this._allIslands = new Map<any, any>()
    this._processing = false
  }

  register(island: any) {
    this._pruneDetached()
    this._allIslands.set(island.id, island)
    const { preload, priority } = island
    switch (preload || 'immediate') {
      case 'immediate':
        this._scheduleHydration(island, priority || 'medium')
        break
      case 'visible':
        this._setupIntersectionObserver(island)
        break
      case 'interaction':
        this._setupInteractionListener(island)
        break
      case 'idle':
        this._scheduleIdle(island)
        break
      case 'manual':
        this._manualIslands.set(island.id, island)
        break
    }
  }

  async hydrate(islandId: any) {
    if (this._hydrated.has(islandId)) return
    if (this._loadingPromises.has(islandId)) return this._loadingPromises.get(islandId)

    const island = this._findIsland(islandId)
    if (!island) return

    const promise = this._hydrateInternal(island)
    this._loadingPromises.set(islandId, promise)

    try { await promise; this._hydrated.add(islandId) }
    finally { this._loadingPromises.delete(islandId) }
  }

  /**
   * Hydrate immediately (triggered by event queue)
   */
  async hydrateImmediate(islandId: any) {
    // Find island
    const island = this._findIsland(islandId)
    if (!island) {
      console.warn(`[HydrationManager] Island "${islandId}" not found for immediate hydration`)
      return
    }
    
    // Bypass the queue — triggered by a queued user event, hydrate now
    await this.hydrate(island.id)
  }

  async _hydrateInternal(island: any) {
    // `id` keys the manager (one entry per MARKER); `name` is the island's
    // registry name, which is what getIsland()/mountIsland() resolve. Conflating
    // them was why a second marker of the same island could never hydrate.
    const islandName = island.name || island.id
    if (island.lazy && island.loader) {
      const module = await this._loadWithRetry(island.loader, island.timeout || 10000, island.retries || 3)
      island.module = module
    }

    const el = island.element
    const isSSR = el.dataset?.loomorSsr === 'true' // data-loomor-ssr
    const props = readIslandProps(el)

    try {
      if (isSSR) {
        hydrateExistingIsland(islandName, el, props)
      } else {
        mountIsland(islandName, el, props)
      }
    } catch (error: any) {
      // One failure, one line: a computed reports itself with its island and its own name
      // before it propagates (F36); this catch still degrades gracefully.
      if (!wasErrorReported(error)) {
        reportError({ message: error.message, islandId: islandName, phase: 'hydration' })
      }
      // Graceful degradation: show fallback on failed hydration
      if (el && el.dataset.loomorFallback !== 'false') {
        const fallback = document.createElement('div')
        fallback.style.cssText = 'padding: 8px 16px; background: #fff3cd; border: 1px solid #ffc107; border-radius: 4px; color: #856404; font-size: 13px;'
        fallback.textContent = `[Loomor] Island "${islandName}" failed to hydrate. Check console for details.`
        el.appendChild(fallback)
      }
    }
  }

  async _loadWithRetry(loader: any, timeout: any, retries: any) {
    let lastError
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        return await Promise.race([
          loader(),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Module load timeout')), timeout))
        ])
      } catch (error: any) {
        lastError = error
        if (attempt < retries - 1) await new Promise(r => setTimeout(r, Math.pow(2, attempt) * 1000))
      }
    }
    throw lastError
  }

  _scheduleHydration(island: any, priority: any) {
    this._priorityQueue.push({ island, priority })
    this._priorityQueue.sort((a: any, b: any) => {
      // priority enum: high|medium|low ONLY — no words shared
      // with preload (immediate/idle belong to preload, not priority)
      const p: Record<string, number> = { high: 0, medium: 1, low: 2 }
      return ((p[a.priority] !== undefined ? p[a.priority] : 1) - (p[b.priority] !== undefined ? p[b.priority] : 1))
    })
    if (!this._processing) this._processQueue()
  }

  async _processQueue() {
    this._processing = true
    try {
      while (this._priorityQueue.length > 0) {
        const { island, priority } = this._priorityQueue.shift()
        if (priority === 'low') {
          // Each low-priority island yields on its OWN timer. Awaiting a single
          // 100ms sleep per island made the whole queue sequential, so one slow
          // (or hung) island held back every island queued behind it (BUG-09).
          setTimeout(() => { void this.hydrate(island.id) }, 100) // 'idle' is a preload trigger, never a priority
          continue
        }
        await this.hydrate(island.id)
      }
    } finally {
      this._processing = false
    }
  }

  /**
   * Drop bookkeeping for islands whose boundary left the document. Island.destroy()
   * lives in Island.ts, which this module imports (so it cannot call back here
   * without a cycle); pruning on the next registration keeps `_allIslands` from
   * accumulating every island an SPA ever mounted (BUG-13).
   */
  _pruneDetached() {
    for (const [id, island] of Array.from<any>(this._allIslands.entries())) {
      const el = island?.element
      // Only entries this manager already hydrated: an island being assembled may
      // legitimately not be connected yet.
      if (!this._hydrated.has(id)) continue
      if (el && typeof el.isConnected === 'boolean' && !el.isConnected) {
        this._allIslands.delete(id)
        this._hydrated.delete(id)
        this._manualIslands.delete(id)
        this._loadingPromises.delete(id)
      }
    }
  }

  _setupIntersectionObserver(island: any) {
    if (typeof IntersectionObserver === 'undefined') {
      this._scheduleHydration(island, island.priority || 'medium')
      return
    }
    const observer = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          this._scheduleHydration(island, island.priority || 'medium')
          observer.disconnect()
        }
      })
    }, { threshold: 0.1, rootMargin: '50px' })
    if (island.element) observer.observe(island.element)
  }

  _setupInteractionListener(island: any) {
    if (!island.element) return
    const load = () => {
      this._scheduleHydration(island, island.priority || 'low')
      island.element.removeEventListener('mouseenter', load)
      island.element.removeEventListener('focusin', load)
    }
    island.element.addEventListener('mouseenter', load, { once: true })
    island.element.addEventListener('focusin', load, { once: true })
  }

  _scheduleIdle(island: any) {
    if (typeof requestIdleCallback !== 'undefined') {
      requestIdleCallback(() => this.hydrate(island.id), { timeout: 5000 })
    } else {
      setTimeout(() => this.hydrate(island.id), 2000)
    }
  }

  _waitForIdle() {
    return new Promise(resolve => {
      if (typeof requestIdleCallback !== 'undefined') {
        requestIdleCallback(resolve, { timeout: 3000 })
      } else {
        setTimeout(resolve, 1500)
      }
    })
  }

  _findIsland(id: any) {
    if (this._allIslands.has(id)) return this._allIslands.get(id)
    if (this._manualIslands.has(id)) return this._manualIslands.get(id)
    return null
  }

  /**
   * Every registration an identifier names — its per-marker key, or its island
   * name (multi-instance: two markers of one island are two entries).
   */
  _findIslands(id: any) {
    const found: any[] = []
    for (const [key, island] of this._allIslands) if (key === id || island.name === id) found.push(island)
    for (const [key, island] of this._manualIslands) if (key === id || island.name === id) found.push(island)
    return found
  }

  clear() {
    this._priorityQueue = []
    this._hydrated.clear()
    this._manualIslands.clear()
    this._allIslands.clear()
    this._loadingPromises.clear()
    this._processing = false
  }
}

const manager = new HydrationManager()

// Expose to window for event queue access
if (typeof window !== 'undefined') {
  window.__LOOMOR_HYDRATION_MANAGER__ = manager
}

/**
 * ──────────────────────────────────────────────
 * Hydrate an SSR-rendered Island (SSR mode)
 * DOM already exists with full content — just attach events
 * ──────────────────────────────────────────────
 */

/**
 * Hydrate an SSR-rendered Island.
 * The DOM element already has full HTML content from the server.
 * This function ONLY attaches event listeners, creates state, and runs init.
 * @param {string} name - Island name
 * @param {Element} el - DOM element (already has SSR content)
 * @param {object} [props] - Props object
 */
export function hydrateExistingIsland(name: any, el: any, props: any = {}) {
  const def = getIsland(name)
  if (!def) {
    console.warn(`[Loomor] Island "${name}" not registered for hydration`)
    return
  }

  // Check if element is empty (client-side rendering needed)
  // Check actual content, not just childNodes (whitespace/comments count as children)
  const hasRealContent = el.querySelector('*') !== null || (el.textContent && el.textContent.trim().length > 0)
  const needsRender = !hasRealContent && typeof def.render === 'function'

  // Multi-instance: deterministic `{name}-{page}-{ordinal}` id and
  // registration in the shared active set, so destroyIsland targets THIS
  // instance only (audit finding M1).
  //
  // The SSR pass already stamped `data-loomor-id`; claiming it is what keeps server
  // and client agreeing on the id. Minting a fresh one here made every hydrated
  // island disagree with its own markup (the SSR page name comes from the manifest,
  // the client fallback from location — BUG-21).
  const claimedId = typeof el?.getAttribute === 'function' ? el.getAttribute('data-loomor-id') : null
  const instanceId = claimedId && !isInstanceActive(claimedId) ? claimedId : nextInstanceId(name)

  // Props resolve through the SAME rule set as mount (utils/props.ts): schema
  // defaults are part of what the island renders with, so hydration used to render
  // with holes the SSR pass had filled (BUG-17).
  const resolvedProps = resolveProps(def.propsSchema, props, name)
  if (resolvedProps.errors.length > 0) {
    reportError({ message: resolvedProps.errors.join('; '), islandId: instanceId, phase: 'hydration' })
  }

  // EffectScheduler: batch and prioritize effect execution
  const _effectQueue = new Map<any, any>()
  let _schedulerRunning = false
  let _updateDepth = 0
  // ONE global constant. A local `100` here meant the guard the docs
  // and every other path share could drift independently (BUG-04).
  
  function scheduleEffect(effectName: any, fn: any) {
    _effectQueue.set(effectName, fn)
    if (!_schedulerRunning) {
      _schedulerRunning = true
      queueMicrotask(() => {
        const queue = new Map(_effectQueue)
        _effectQueue.clear()
        _schedulerRunning = false
        for (const [name, exec] of queue) {
          try { exec() } catch (e: any) { console.error(`[Loomor] Effect "${name}" failed:`, e) }
        }
      })
    }
  }

  // Build context with Proxy-based bridge access.
  // Supports both patterns used by islands:
  //   ctx.bridge.attach(bridge)         — register a bridge (no-op, already registered by createBridge)
  //   ctx.bridge.cart.get('items')      — property access returns bridge API by name
  //   ctx.bridge.cart.set({ ... })      — property access returns bridge API by name
  const bridgeProxy = new Proxy({}, {
    get(_, prop) {
      if (prop === 'attach' || prop === 'detach') return () => {}
      if (prop === Symbol.toPrimitive || typeof prop === 'symbol') return undefined
      const local = getBridge(prop)
      const global_ = typeof window !== 'undefined' && window.__LOOMOR_BRIDGES__?.[prop]
      return local || global_ || undefined
    }
  })

  // Create context: ctx carries the instance id and host element
  const ctx: any = {
    id: instanceId,
    props: { ...resolvedProps.props },
    state: null,  // Will be set below
    bridge: bridgeProxy,
    handlers: {},
    // The invalidation registry this path used to lack: `reactive()` dispatches
    // `__updates[key]` on every write and `Effect.mount(ctx)` appends its subscriptions
    // there. Without it, `createEffect({deps, onUpdate}).mount(ctx)` on a HYDRATED island
    // only warned and never fired, while the same call worked on the CSR path. The
    // previous per-path wiring here (`def.effects[*].onUpdate` inside the write trap) is
    // unchanged and does not go through this object.
    __updates: {},
    el, // element reference for fine-grained bindings
    host: el //
  }
  
  // Create reactive state with fine-grained reactivity
  // IMPORTANT: Pass ctx for fine-grained DOM updates
  const initialState = { ...(def.state || {}) }
  const baseState = reactive(initialState, ctx)
  
  // an `onUpdate` without deps is wired by NOTHING (`createEffect` skips it,
  // `mountIsland` warns and subscribes to zero keys). This path used to be the exception:
  // its write trap only skipped keys that were declared, so a deps-less effect fired on
  // EVERY write — one config, two meanings — while the mount path told the author it would
  // never fire. The warning is emitted once per effect below, at hydration time, by the
  // same function `mountIsland` calls, so the two paths answer that config identically.
  if (def.effects) {
    for (const [effName, ec] of Object.entries<any>(def.effects)) {
      if (typeof ec?.onUpdate === 'function' && effectDepsOf(ec).length === 0) {
        warnEffectWithoutDeps(name, effName)
      }
    }
  }

  // Wrap with Proxy to add onUpdate effects support
  const state: any = new Proxy(baseState as any, {
    get(target, key) {
      return target[key]
    },
    set(target, key, value) {
      if (_updateDepth >= MAX_UPDATE_DEPTH) {
        // Normative code + the shared error channel, not a console line
        // nobody can branch on.
        reportError({
          message: `${name}: update loop detected (depth=${_updateDepth} ≥ MAX_UPDATE_DEPTH=${MAX_UPDATE_DEPTH}); write rejected`,
          islandId: name,
          phase: 'effect',
        })
        return false
      }
      _updateDepth++
      
      const oldValue = target[key]
      
      // Set the value (reactive proxy will handle fine-grained updates)
      target[key] = value
      
      const changed = oldValue !== value
      
      // Fire onUpdate effects when state changes (with dependency filtering)
      if (changed && def.effects) {
        for (const [effName, ec] of Object.entries<any>(def.effects)) {
          const onUpdate = ec.onUpdate
          if (onUpdate) {
            // Only a DECLARED key runs it. `deps` is the field; `dependencies`
            // is the legacy hand-written alias `IslandEffectConfig` still documents, and
            // `effectDepsOf` is the one reader of both (the mount path's rule). An effect
            // with no deps is skipped here, not fired on every write — see the note above.
            const deps = effectDepsOf(ec)
            if (deps.length === 0) continue
            if (!deps.includes(key as string)) continue
            const changes = new Map([[key, { from: oldValue, to: value }]])
            scheduleEffect(effName, () => onUpdate(ctx, changes as any))
          }
        }
      }
      _updateDepth--
      
      return true
    }
  })
  
  // Set state on context
  ctx.state = state
  
  // no re-render over server markup. When the host already carries
  // real content (SSR), the island KEEPS it and def.render only builds fresh markup
  // for an EMPTY host (pure CSR). Runtime-path text bindings are set up by render, so
  // an SSR-hydrated runtime island stays static until re-rendered by its own
  // navigation/patch flow — the compiled path owns full adopt-and-update.
  //
  // This path binds NO events: it used to walk `[data-event]`/`[data-handler]`, and no
  // emitter has ever written those attributes (the compiled module binds its own), so
  // that pass was an empty loop promising a mechanism that did not exist. The two
  // readers and their pre-hydration queue are gone; `IslandLoader`'s marker guard is
  // the one net between "marker exists" and "handlers bound" (see its comment).
  if (needsRender) {
    try {
      const rendered = typeof def.render === 'function' ? def.render(ctx, {}) : null
      if (rendered && typeof rendered === 'object' && (rendered as any).nodeType) {
        el.innerHTML = ''
        el.appendChild(rendered)
      }
    } catch (error: any) {
      console.error(`[Loomor] Island "${name}" render failed:`, error)
      reportError({ message: error.message, islandId: name, phase: 'render' })
    }
  }

  // Bind handlers (after ctx & state are ready)
  const boundHandlers: Record<string, any> = {}
  if (def.handlers) {
    for (const [handlerName, handlerFn] of Object.entries<any>(def.handlers)) {
      if (typeof handlerFn === 'function') {
        // A handler call is the island's turn: async work it starts and drops
        // is named in the report instead of arriving as an unowned `global` failure.
        boundHandlers[handlerName] = bindIslandCall(name, ctx, `handlers.${handlerName}`, handlerFn)
      }
    }
  }
  ctx.handlers = boundHandlers

  // Methods — bound with ctx injected as the first argument, the
  // same wrapper the mount and compiled paths use.
  const boundMethods: Record<string, any> = {}
  if (def.methods) {
    for (const [methodName, methodFn] of Object.entries<any>(def.methods)) {
      if (typeof methodFn === 'function') {
        boundMethods[methodName] = bindIslandCall(name, ctx, `methods.${methodName}`, methodFn)
      }
    }
  }
  ctx.methods = boundMethods

  // Computed values with lazy evaluation
  const computedValues: Record<string, any> = {}
  if (def.computed) {
    for (const [compName, compFn] of Object.entries<any>(def.computed)) {
      Object.defineProperty(computedValues, compName, {
        // Same door as `mountIsland` (F36): one rule for a throwing computed, on both
        // runtime paths and in the generated module.
        get: () => readComputed(name, compName, compFn, ctx),
        enumerable: true
      })
    }
  }
  ctx.computed = computedValues

  // Cleanup registry for onDestroy and custom cleanups. It exists BEFORE init:
  // init may register teardown and may reach a capsule.
  const cleanups: any[] = []
  const registerCleanup = (fn: any) => { if (typeof fn === 'function') cleanups.push(fn) }
  // The authored surface is `ctx.onUnmount` ONLY. `registerCleanup` is the
  // instance-level name for the same registry; exposing it on ctx here made the hydration
  // path the only one that had it (`island-ctx-surface.test.js` pins all three).
  ctx.onUnmount = registerCleanup

  // the capsule a `<Sandbox name>` tag declared in this island's
  // markup; one host maps to one capsule, and the capsule dies with the island.
  const sandboxes: Record<string, any> = {}
  ctx.sandbox = sandboxFromHosts(el, sandboxes, registerCleanup)

  // Init (bridge.attach)
  if (def.init) {
    try { islandTurn(name, () => def.init!(ctx)) } catch (error: any) {
      reportError({ message: error.message, islandId: name, phase: 'effect' }) // init = authored lifecycle code → 'effect'
    }
  }

  // Effects.onMount (subscribe to bridges, fetch data)
  if (def.effects) {
    for (const [, ec] of Object.entries<any>(def.effects)) {
      if (ec.onMount) {
        try {
          const c = islandTurn(name, () => ec.onMount(ctx))
          if (typeof c === 'function') registerCleanup(c)
        } catch (error: any) {
          reportError({ message: error.message, islandId: name, phase: 'effect' })
        }
      }
    }
  }

  // Register onDestroy effects as cleanups
  if (def.effects) {
    registerCleanup(() => {
      for (const [, ec] of Object.entries<any>(def.effects)) {
        if (ec.onDestroy) {
          try { ec.onDestroy(ctx) }
          catch (e: any) { /* best effort */ }
        }
      }
    })
  }

  // There is NO hydration-mismatch check on this path, and that is deliberate (guide row 102). It used to snapshot `el.innerHTML` and compare it with the same
  // island 100 ms later, reporting a `>20%` byte-length difference as "Hydration mismatch
  // … SSR: n bytes, CSR: m bytes". Both halves of that sentence were false: the snapshot
  // is taken AFTER `init` and `onMount`, so the baseline is this path's own DOM and not
  // the server's, and `render` is never called over real content, so there is no "CSR"
  // render to compare with. Measured with the hydration-drift-check probe
  // on the shapes the guide recommends: it fired on 3 of 4 legitimate post-mount writes
  // (a skeleton filled by `onMount`, a live badge, the CSR skeleton→data path) and
  // reported 0 of 3 documents that actually disagree with the island (a tamper in
  // transit, a same-length swap, an island whose `render` would differ) — a write inside
  // `init` was invisible because it lands in the baseline. The ref-level report that CAN
  // see a divergence is the compiled path's `verifyAdoption`, where the
  // server stamps the handles to compare against.

  el.dataset.loomorHydrated = '1'

  emitDevEvent('loomor:island-hydrated', { name, id: def.id })

  // Store instance with cleanups for later destroy — registered in the shared
  // active set so destroyIsland targets THIS instance only (M1).
  const instance: any = {
    id: instanceId,
    name,
    el,
    hostOf: getHostOf(el), // declared DOM-nesting — same as the mountIsland path
    ctx,
    state,
    props: ctx.props,
    cleanups,
    registerCleanup,
    // Navigation hooks: the ONLY optional surface soft navigation
    // calls. Both are owned by this instance and touch only its own state.
    getState: () => ({ ...ctx.state }),
    restoreState: (snapshot: any) => {
      if (snapshot && typeof snapshot === 'object') Object.assign(ctx.state, snapshot)
    },
    isMounted: () => isInstanceActive(instanceId),
    unmount: () => destroyIsland(instance)
  }
  registerActiveInstance(instance)
  // The element is the only durable handle across a soft navigation: it is what
  // survives the DOM move. `navigation.js` reads it by identity.
  ;(el as any).__loomorInstance = instance
  // DevTools: the SSR hydration path builds its own instance, so it registers it
  // here as well — otherwise every server-rendered island is invisible to
  // `__LOOMOR_DEV__.tools.islands` (only CSR mounts would show up).
  devTrackIsland(instance)
  return instance
}

/**
 * ──────────────────────────────────────────────
 * Destroy a hydrated Island instance
 * ──────────────────────────────────────────────
 */

/**
 * Destroy a hydrated SSR Island, running cleanup and clearing DOM.
 * @param {object} instance - Island instance from hydrateExistingIsland
 */
export function destroyHydratedIsland(instance: any) {
  if (!instance) return

  // Registered instances go through the shared path: targeted teardown with
  // host invalidation and single-instance removal (M1)
  if (destroyIsland(instance)) return

  // Legacy fallback for instances created before registration
  // Run all cleanups (onDestroy effects + custom cleanups)
  for (const cleanup of (instance.cleanups || [])) {
    try { cleanup() } catch (e: any) { /* best effort */ }
  }

  // Clear element
  if (instance.el) {
    instance.el.innerHTML = ''
    delete instance.el.dataset.loomorHydrated
  }

  // DevTools
  emitDevEvent('loomor:island-destroyed', { name: instance.name })
}

/**
 * ──────────────────────────────────────────────
 * Hydrate a CSR Island (CSR mode)
 * DOM is empty — mountIsland will build it
 * ──────────────────────────────────────────────
 */

/**
 * Hydrate a single Island.
 * Detects SSR vs CSR based on data-loomor-ssr attribute.
 * @param {string} id - Island ID (from data-loomor-island attribute)
 */
export function hydrateIsland(id: any) {
  if (typeof document === 'undefined') return

  // EVERY marker, not the first one (multi-instance). `querySelector`
  // returned one element and the manager keyed it by NAME, so the second marker
  // of the same island was never registered — and even a second hydrate() call
  // for the same name was dropped by `_hydrated.has(name)`.
  const elements = Array.from(document.querySelectorAll(`[data-loomor-island="${id}"]`)) as HTMLElement[]
  if (elements.length === 0) {
    console.warn(`[Loomor] Island "${id}" not found in DOM`)
    return
  }

  elements.forEach((el, ordinal) => {
    if (el.dataset?.loomorHydrated === '1') return

    // SSR stamps a deterministic id on the marker; otherwise name#ordinal keeps
    // the two entries distinct without inventing a name the registry lacks.
    const markerId = el.getAttribute('data-loomor-id') || `${id}#${ordinal}`

    // For lazy islands, loading is the island loader's job; the module URL was
    // resolved at compile time.
    manager.register({
      id: markerId,
      name: id,
      element: el,
      priority: el.dataset.loomorPriority || 'medium',
      preload: el.dataset.loomorPreload || 'immediate',
      lazy: el.dataset.loomorLazy === 'true',
    })
  })
}

// NEW: Export from island-scanner for backward compatibility
export { hydrateIslands, setIslandManifest, hydrateIsland as hydrateIslandByName } from './island-scanner.js'

/**
 * ──────────────────────────────────────────────
 * SSR Streaming Hydration
 * Hydrates islands in layers as SSR content streams in
 * ──────────────────────────────────────────────
 */

/**
 * Set up streaming hydration using MutationObserver.
 * As new island elements are added to the DOM (via streaming SSR),
 * they are automatically hydrated.
 */
export function setupStreamingHydration() {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const rawNode of mutation.addedNodes) {
        const node = rawNode as HTMLElement
        if (node.nodeType !== 1) continue // Only element nodes

        // Check if the added node is an island
        if (node.dataset?.loomorIsland) {
          const name = node.getAttribute('data-loomor-island')
          if (name && !node.dataset.loomorHydrated) {
            const props = readIslandProps(node)
            hydrateExistingIsland(name, node, props)
          }
        }

        // Check children for islands
        if (node.querySelectorAll) {
          node.querySelectorAll('[data-loomor-island]:not([data-loomor-hydrated])').forEach((el: any) => {
            const name = el.getAttribute('data-loomor-island')
            if (name) {
              const props = readIslandProps(el)
              hydrateExistingIsland(name, el, props)
            }
          })
        }
      }
    }
  })

  observer.observe(document.body, {
    childList: true,
    subtree: true
  })

  return () => observer.disconnect()
}

/**
 * Hydrate islands in priority order (streaming layers).
 * Islands with higher priority hydrate first.
 * @param {string[]} [order] - Explicit hydration order (island names)
 */
export function hydrateInLayers(order: any) {
  if (typeof document === 'undefined') return

  const islands = document.querySelectorAll('[data-loomor-island]:not([data-loomor-hydrated])')
  const islandList = Array.from<any>(islands) as HTMLElement[]

  if (order) {
    // Sort by explicit order
    islandList.sort((a, b) => {
      const aName = a.getAttribute('data-loomor-island')
      const bName = b.getAttribute('data-loomor-island')
      const aIdx = order.indexOf(aName)
      const bIdx = order.indexOf(bName)
      return (aIdx === -1 ? 999 : aIdx) - (bIdx === -1 ? 999 : bIdx)
    })
  } else {
    // Sort by priority attribute (high|medium|low only)
    const priorityMap: Record<string, number> = { high: 0, medium: 1, low: 2 }
    islandList.sort((a, b) => {
      const aP = priorityMap[a.dataset.loomorPriority || 'medium'] ?? 1
      const bP = priorityMap[b.dataset.loomorPriority || 'medium'] ?? 1
      return aP - bP
    })
  }

  // Hydrate in batches using requestIdleCallback
  let index = 0
  function hydrateNext() {
    if (index >= islandList.length) return
    const el = islandList[index]
    const name = el.getAttribute('data-loomor-island')
    if (name && !el.dataset.loomorHydrated) {
      const props = readIslandProps(el)
      hydrateExistingIsland(name, el, props)
    }
    index++
    if (index < islandList.length) {
      if (typeof requestIdleCallback !== 'undefined') {
        requestIdleCallback(hydrateNext, { timeout: 1000 })
      } else {
        setTimeout(hydrateNext, 0)
      }
    }
  }

  hydrateNext()
}

/**
 * Programmatically hydrate a manually-triggered Island.
 * @param {string} id - Island ID
 */
export function hydrateManual(id: any) {
  // Manual preload is per-island by name; every marker registered under that
  // name hydrates, so a manual island with two instances does not lose one.
  for (const island of manager._findIslands(id)) void manager.hydrate(island.id)
}

/**
 * Backward-compatible alias of `setIslandManifest`. The scanner's
 * `setIslandManifest` is the ONE manifest path — this second store, the
 * `getManifest`/`scanIslands`/`scheduler`/`hydrator` helpers that read it, and the
 * deprecated `hydratePage()` fallback were all unreachable dead code and are gone.
 */
export function setManifest(manifest: any) {
  setIslandManifest(manifest)
}

export { manager as HydrationManager }
