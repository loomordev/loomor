// Effect System for Loomor
// Static dependencies, deterministic scheduling, automatic cleanup
// ⛔ NO runtime dependency inference (compile-time encoded only)

import { LoomorError, MAX_UPDATE_DEPTH, emitDevEvent } from './errors.js'
import { reportError } from './RuntimeAPI.js'

/**
 * ──────────────────────────────────────────────
 * EffectConfig & Effect
 * ──────────────────────────────────────────────
 *
 * Lifecycle hooks: onMount, onUpdate, onDestroy
 * Dependencies: static string paths ONLY (e.g. 'count', 'user.name')
 * ⛔ Function-based dependencies are FORBIDDEN
 */

/** Execution priority enum. */
export type EffectPriority = 'high' | 'medium' | 'low'

/** One `ctx.__updates[key]` entry: a single callback or an array of them. */
export type UpdateCallback = (value?: unknown, oldValue?: unknown) => void
export type UpdateEntry = UpdateCallback | UpdateCallback[]

/** The island context an effect reads and wires itself into. */
export interface EffectContext {
  /** The registry the reactive proxy invokes on mutation (state.ts). */
  __updates?: Record<string, UpdateEntry>
  [key: string]: unknown
}

export interface EffectConfig {
  /** Called after island mount; a returned function becomes the cleanup. */
  onMount?: (ctx: EffectContext) => unknown
  /** Called when a declared dependency changes, with the set of changed keys. */
  onUpdate?: (ctx: EffectContext | null, changes: Set<string>) => void
  /** Called before island destroy. */
  onDestroy?: (ctx: EffectContext | null) => void
  /** Effect body — the fn form (`effects: { name: { deps, onUpdate } }`). */
  fn?: () => void
  /** Static dependency path(s); a function here is rejected at creation. */
  deps?: string | string[] | (() => unknown)
  /** Effect name (for debugging). */
  name?: string
  /** Execution priority (default 'medium'). */
  priority?: EffectPriority
  cleanup?: (() => void) | null
}

// Monotonic Effect-id source. The audit flagged this as "unused", but every Effect reads it
// for `this.id` (just below), so it is live. Module-scoped so ids stay unique process-wide
// for logs and devtools.
let effectIdCounter = 0

/**
 * Creates an Effect with explicit lifecycle hooks.
 * @throws when the config has neither lifecycle hooks nor `fn`, or uses
 *   function-based dependencies (runtime inference is forbidden)
 */
export function createEffect(config: EffectConfig): Effect {
  if (typeof config !== 'object' || config === null) {
    throw new Error('[Loomor] createEffect requires a configuration object')
  }

  const hasLifecycle = config.onMount || config.onUpdate || config.onDestroy
  const hasFn = typeof config.fn === 'function'

  if (!hasLifecycle && !hasFn) {
    throw new Error('[Loomor] createEffect requires onMount/onUpdate/onDestroy or fn')
  }

  // ⛔ Forbid function-based dependencies (runtime inference)
  if (typeof config.deps === 'function') {
    throw new Error(
      '[Loomor] Function-based dependencies are FORBIDDEN. ' +
      'Use static string paths like "count" or ["a", "b"].',
    )
  }

  const effect = new Effect({
    onMount: config.onMount,
    onUpdate: config.onUpdate,
    onDestroy: config.onDestroy,
    fn: config.fn,
    deps: config.deps,
    name: config.name,
    priority: config.priority || 'medium',
    cleanup: config.cleanup,
  })

  scheduler.register(effect)
  return effect
}

class Effect {
  id: number
  name: string
  onMount: ((ctx: EffectContext) => unknown) | null
  onUpdate: ((ctx: EffectContext | null, changes: Set<string>) => void) | null
  onDestroy: ((ctx: EffectContext | null) => void) | null
  fn: (() => void) | null
  priority: EffectPriority
  deps: string[]
  _cleanupFn: (() => void) | null
  _active: boolean
  _mounted: boolean
  _ctx: EffectContext | null
  _unregisterFns: Array<() => void>

  constructor(config: {
    onMount?: (ctx: EffectContext) => unknown
    onUpdate?: (ctx: EffectContext | null, changes: Set<string>) => void
    onDestroy?: (ctx: EffectContext | null) => void
    fn?: () => void
    deps?: string | string[]
    name?: string
    priority?: EffectPriority
    cleanup?: (() => void) | null
  }) {
    this.id = ++effectIdCounter
    this.name = config.name || `effect-${this.id}`
    this.onMount = config.onMount || null
    this.onUpdate = config.onUpdate || null
    this.onDestroy = config.onDestroy || null
    this.fn = config.fn || null
    this.priority = config.priority || 'medium'

    // Dependencies: normalized to array of static strings
    this.deps = config.deps
      ? Array.isArray(config.deps) ? config.deps : [config.deps]
      : []

    this._cleanupFn = config.cleanup || null
    this._active = true
    this._mounted = false
    this._ctx = null
    this._unregisterFns = []
  }

  /**
   * Mount the effect (called after Island mounts).
   * @param ctx - Island context (its state proxy wires ctx.__updates)
   */
  mount(ctx: EffectContext): void {
    if (!this._active || this._mounted) return
    this._ctx = ctx
    this._mounted = true

    if (this.onMount) {
      try {
        const cleanup = this.onMount(ctx)
        if (typeof cleanup === 'function') {
          this._cleanupFn = cleanup as () => void
        }
      } catch (error: any) {
        handleEffectError(this, error, 'onMount')
      }
    }

    // Wire onUpdate into the island's invalidation registry (state proxy calls ctx.__updates[dep] arrays). This is the real binding chain.
    if (this.onUpdate && this.deps.length > 0) {
      const updates = ctx?.__updates
      if (!updates) {
        // Every mount path creates this registry (09 row 87), so a ctx without it is a
        // framework defect or a hand-built ctx — never a normal island. A `console.warn`
        // and a `continue` made that look like a mounted effect whose `onUpdate` simply
        // never ran (how the hydration path's missing registry survived a release), so the
        // failure goes through the platform's one channel and nothing is
        // wired onto a registry that does not exist.
        reportError({
          message: `Effect "${this.name}": island ctx has no __updates registry, so onUpdate can never fire (every mount path builds one).`,
          islandId: typeof (ctx as { id?: unknown })?.id === 'string' ? String((ctx as { id: string }).id) : undefined,
          phase: 'effect',
        })
        return
      }
      for (const dep of this.deps) {
        if (!Array.isArray(updates[dep])) {
          // normalize single-function entries into arrays (state.js supports both)
          const existing = updates[dep]
          updates[dep] = existing ? [existing as UpdateCallback] : []
        }
        const cb: UpdateCallback = () => this._triggerUpdate(new Set([dep]))
        ;(updates[dep] as UpdateCallback[]).push(cb)
        this._unregisterFns.push(() => {
          const arr = updates[dep]
          const i = Array.isArray(arr) ? arr.indexOf(cb) : -1
          if (i >= 0) (arr as UpdateCallback[]).splice(i, 1)
        })
      }
    }
  }

  /**
   * Called when dependencies change.
   * @param changes - Set of changed state keys
   */
  _triggerUpdate(changes: Set<string>): void {
    if (!this._active || !this._mounted || !this.onUpdate) return

    scheduler.schedule(this, () => {
      try {
        this.onUpdate?.(this._ctx, changes)
      } catch (error: any) {
        handleEffectError(this, error, 'onUpdate')
      }
    })
  }

  /**
   * Destroy the effect (called before Island destroy).
   */
  destroy(): void {
    if (!this._active) return
    this._active = false
    this._mounted = false

    for (const fn of this._unregisterFns) { try { fn() } catch { /* best effort */ } }
    this._unregisterFns = []

    if (this.onDestroy) {
      try {
        this.onDestroy(this._ctx)
      } catch (error: any) {
        handleEffectError(this, error, 'onDestroy')
      }
    }

    // Run cleanup
    if (typeof this._cleanupFn === 'function') {
      try { this._cleanupFn() } catch { /* best effort */ }
    }

    this._cleanupFn = null
    this._ctx = null
    scheduler.unregister(this)
  }
}

/**
 * ──────────────────────────────────────────────
 * Effect Scheduler
 * ──────────────────────────────────────────────
 *
 * - Batches multiple triggers into single flush
 * - Deduplicates effects in queue
 * - Priority-based execution (high > medium > low enum)
 * - Loop detection (MAX_UPDATE_DEPTH = 100)
 */

const PRIORITY_ORDER: Record<EffectPriority, number> = { high: 0, medium: 1, low: 2 }

interface ScheduledCall {
  effect: Effect
  fn: () => void
}

class Scheduler {
  _queue: ScheduledCall[]
  _scheduled: boolean
  _updateDepth: number
  _depthResetScheduled: boolean
  _activeEffects: Set<Effect>

  constructor() {
    this._queue = []
    this._scheduled = false
    this._updateDepth = 0
    this._depthResetScheduled = false
    this._activeEffects = new Set<any>()
  }

  /**
   * calls for ONE cascade depth, and a cascade is a TASK: a loop that
   * hops effect → bridge → effect runs in different microtasks. Resetting when a
   * flush happened to end with an empty queue handed every hop a fresh budget, so
   * the guard never tripped (BUG-03). Reset at the end of the current task instead —
   * after every microtask of the cascade has settled.
   */
  private _scheduleDepthReset(): void {
    if (this._depthResetScheduled) return
    this._depthResetScheduled = true
    setTimeout(() => {
      this._depthResetScheduled = false
      this._updateDepth = 0
    }, 0)
  }

  register(effect: Effect): void {
    this._activeEffects.add(effect)
  }

  unregister(effect: Effect): void {
    this._activeEffects.delete(effect)
  }

  schedule(effect: Effect, fn: () => void): void {
    if (!this._activeEffects.has(effect)) return

    // Deduplicate: only one execution per effect per flush cycle
    this._queue.push({ effect, fn })
    if (!this._scheduled) {
      this._scheduled = true
      queueMicrotask(() => {
        try { this.flush() }
        catch (e: any) {
          if (e instanceof LoomorError) {
            // Chain is cut; report with the normative code and keep the page alive.
            console.error(`[Loomor:${e.code}] ${e.message}`)
          } else throw e
        }
      })
    }
  }

  flush(): void {
    this._updateDepth++
    this._scheduleDepthReset()

    // Loop detection (error E_UPDATE_LOOP, chain cut, frame continues)
    if (this._updateDepth > MAX_UPDATE_DEPTH) {
      this._updateDepth = 0
      this._queue = []
      throw new LoomorError('E_UPDATE_LOOP',
        `Effect loop detected: exceeded MAX_UPDATE_DEPTH=${MAX_UPDATE_DEPTH} update depth. ` +
        'Check for effects that trigger themselves or cascading Bridge updates.')
    }

    // Deduplicate: keep last occurrence per effect
    const seen = new Set<number>()
    const deduped: ScheduledCall[] = []
    for (let i = this._queue.length - 1; i >= 0; i--) {
      const item = this._queue[i]
      if (!seen.has(item.effect.id)) {
        seen.add(item.effect.id)
        deduped.unshift(item)
      }
    }

    // Sort by priority
    deduped.sort((a, b) => PRIORITY_ORDER[a.effect.priority] - PRIORITY_ORDER[b.effect.priority])

    this._queue = []
    this._scheduled = false

    // Execute
    for (const { effect, fn } of deduped) {
      if (!effect._active) continue
      try { fn() }
      catch (error: any) {
        handleEffectError(effect, error, 'scheduler')
      }
    }
    // The depth is NOT reset here on purpose: see _scheduleDepthReset above.
  }

  clear(): void {
    this._queue = []
    this._scheduled = false
    this._updateDepth = 0
    this._depthResetScheduled = false
  }
}

const scheduler = new Scheduler()

/**
 * ──────────────────────────────────────────────
 * Effect Error Handling
 * ──────────────────────────────────────────────
 */

function handleEffectError(effect: Effect, error: unknown, phase: string): void {
  const message = (error as Error).message
  console.error(`[Loomor:${phase}] Effect "${effect.name}" failed:`, message)

  // Disable effect to prevent cascading errors
  effect._active = false

  // Propagate to DevTools
  emitDevEvent('loomor:effect-error', { effect: effect.name, phase, error: message })
}

/**
 * Effect-to-state wiring lives in Effect.mount(ctx): onUpdate callbacks are
 * pushed into the island's ctx.__updates[dep] arrays, which the reactive
 * proxy in state.ts invokes on mutation.
 */

/**
 * ──────────────────────────────────────────────
 * Public API
 * ──────────────────────────────────────────────
 */

export { scheduler as EffectScheduler }

/** Flush all pending effects (for testing). */
export function flushEffects(): void {
  scheduler.flush()
}

/** Clear all effects (for testing/dev). */
export function clearEffects(): void {
  scheduler.clear()
}

/** Check if an effect is active. */
export function isEffectActive(effect: Effect): boolean {
  return effect._active
}
