/**
 * Motion runtime 2–3: a blind executor for MotionIR.
 *
 * The compiler resolved the timeline (absolute `at`, folded `delay`, closed
 * property/easing grammar) and embedded it as `data-motion` on the target. This
 * module only starts those steps through a Web Animations API adapter, keeps the
 * handles for interruption and teardown, and never re-derives motion logic.
 *
 * Phase 3 attaches the trigger: a motion with `when` is armed at mount, its
 * dependency channels (state keys, bridge keys) are subscribed for the island's
 * lifetime, and the timeline runs while the condition holds. The condition itself
 * is a COMPILED predicate (`predicates[id]`) — the runtime never parses an
 * expression, so No-Escape survives the subscription. `strategy: 'skip'`
 * suppresses the start a MOUNT would make, not that arming (see `applyMotion`).
 *
 * Server-safety: `initMotions` does nothing without a DOM and `applyMotion` returns
 * null when the target has no WAAPI; SSR imports this module but never runs it.
 *
 * Evaluating this module also registers its teardown entry with `motion/registry.ts`,
 * which is what lets `Island.ts` cancel an island without importing the engine itself
 * (report R-07b, edge E3a). Nothing else about the executor changes.
 *
 * @module runtime/motion/MotionEngine
 */

import { getBridge } from '../Bridge.js'
import { registerMotionTeardown } from './registry.js'

/** One resolved step of a MotionIR timeline (mirrors). */
export interface MotionStepIR {
  at: number
  duration: number
  property: string
  from: string | null
  to: string
  easing: string
}

/** One trigger of a MotionIR; `deps` are the channels the runtime subscribes. */
export interface MotionTriggerIR {
  when: string | null
  deps: string[]
}

/** The compiler → runtime contract. Pure data. */
export interface MotionIR {
  id: string
  scope: 'island' | 'global'
  target: string
  strategy: 'run' | 'skip'
  triggers: MotionTriggerIR[]
  timeline: MotionStepIR[]
  teardown: { cancel: true }
}

/** The island context a triggered motion registers its state channel in. */
export interface MotionContext {
  __updates?: Record<string, unknown>
  [key: string]: unknown
}

export interface MotionApplyOptions {
  /** Island name/id, for the executor-failure report. */
  islandId?: string
  /**
   * The island context, so a `state.*` dependency can join `ctx.__updates` — the
   * same registry the reactive proxy dispatches into.
   */
  ctx?: MotionContext
  /**
   * Compiled trigger predicates, keyed by motion id (phase 3). The
   * compiler emits `() => (<when with state/bridge refs mapped>)`; a motion whose
   * `when` has no predicate stays pending rather than guessing at runtime.
   */
  predicates?: Record<string, () => unknown>
  /** Bridge resolver override (tests, devtools). Defaults to the runtime registry. */
  bridgeResolve?: (name: string) => any
}

interface MotionRecord {
  id: string
  target: any
  ir: MotionIR
  animations: any[]
  /** Channel unsubscribers owned by this motion (state registry, bridge). */
  unsubscribes: Array<() => void>
}

/** Every bound motion, in start order — teardown walks this list. */
const active: MotionRecord[] = []

/**
 * Targets that already armed their motion markers. The compiled `hydrate()` and the
 * runtime hydration path can both call `initMotions` for one island; this guard
 * keeps the second call from replaying timelines or re-subscribing channels.
 */
const started = new WeakSet<object>()

/**
 * `transform.*` → the CSS transform function WAAPI animates. The compiler keeps the
 * authored path in the IR; the adapter owns the mapping (an executor concern).
 * @private
 */
const TRANSFORM_FUNCTIONS: Record<string, (value: string) => string> = {
  'transform.x': (value) => `translateX(${value})`,
  'transform.y': (value) => `translateY(${value})`,
  'transform.z': (value) => `translateZ(${value})`,
  'transform.scale': (value) => `scale(${value})`,
  'transform.scaleX': (value) => `scaleX(${value})`,
  'transform.scaleY': (value) => `scaleY(${value})`,
  'transform.rotate': (value) => `rotate(${value})`,
  'transform.rotateX': (value) => `rotateX(${value})`,
  'transform.rotateY': (value) => `rotateY(${value})`,
  'transform.rotateZ': (value) => `rotateZ(${value})`,
  'transform.skew': (value) => `skew(${value})`,
  'transform.skewX': (value) => `skewX(${value})`,
  'transform.skewY': (value) => `skewY(${value})`,
}

/** Parse the serialized IR carried by `data-motion`. @private */
function parseIR(input: string | MotionIR): MotionIR | null {
  if (typeof input !== 'string') return input || null
  try {
    const parsed = JSON.parse(input)
    if (Array.isArray(parsed)) return parsed[0] || null
    return parsed
  } catch {
    return null
  }
}

/**
 * Map one IR step to WAAPI keyframes + options (adapter).
 *
 * `at` is an absolute offset from the motion's start, so it becomes the animation's
 * `delay`; a second delay in the runtime would double it. `from: null` becomes a
 * single keyframe — WAAPI fills the missing "from" with the element's current value.
 * Transform steps are additive so two parallel `transform.*` steps compose instead
 * of overwriting one another.
 * @private
 */
function planStep(step: MotionStepIR): { keyframes: any[]; options: any } | null {
  if (!step || typeof step.property !== 'string') return null
  const transform: ((value: string) => string) | undefined = TRANSFORM_FUNCTIONS[step.property]
  const cssProperty = transform !== undefined ? 'transform' : step.property
  const value = (raw: string) => (transform !== undefined ? transform(String(raw)) : String(raw))

  const keyframes = step.from === null || step.from === undefined
    ? [{ [cssProperty]: value(step.to) }]
    : [{ [cssProperty]: value(step.from) }, { [cssProperty]: value(step.to) }]

  const options: Record<string, unknown> = {
    duration: Number(step.duration) || 0,
    delay: Number(step.at) || 0,
    easing: step.easing || 'ease',
    fill: 'both',
  }
  if (transform !== undefined) options.composite = 'add'
  return { keyframes, options }
}

/**
 * Report an adapter failure under its normative code. Motion never aborts the
 * island: the step is dropped and the rest of the timeline continues.
 * @private
 */
function reportFailure(id: string, islandId: string | undefined, error: unknown) {
  const message = `[E_MOTION_EXECUTOR_FAILED] Motion "${id}" failed: ${(error as Error)?.message ?? String(error)}`
  if (typeof console !== 'undefined' && typeof console.error === 'function') {
    console.error(`[Loomor:motion] ${islandId || 'global'}:`, message)
  }
}

/**
 * A dependency channel the runtime cannot reach is a motion that would never fire.
 * The compiler already refused unanalyzable conditions (`E_MOTION_UNANALYZABLE_WHEN`);
 * this is the residual case of a caller compiling a predicate but mounting without
 * the island context. Warn instead of silently arming a dead trigger.
 * @private
 */
function warnUnreachable(id: string, dep: string, islandId: string | undefined) {
  if (typeof console === 'undefined' || typeof console.warn !== 'function') return
  console.warn(
    `[Loomor:motion] ${islandId || 'global'}: motion "${id}" depends on "${dep}", ` +
    'but this mount supplied no channel for it — the trigger will never fire.',
  )
}

/** Start the IR's steps on the record's target. @private */
function startSteps(record: MotionRecord, islandId: string | undefined) {
  for (const step of record.ir.timeline) {
    const plan = planStep(step)
    if (!plan) {
      reportFailure(record.id, islandId, new Error(`invalid step for property "${step?.property}"`))
      continue
    }
    try {
      const animation = record.target.animate(plan.keyframes, plan.options)
      if (animation) record.animations.push(animation)
    } catch (error) {
      reportFailure(record.id, islandId, error)
    }
  }
}

/** Cancel this record's animations and return the element to its base state. @private */
function cancelAnimations(record: MotionRecord) {
  for (const animation of record.animations) {
    try { animation.cancel() } catch { /* already finished/cancelled */ }
  }
  record.animations.length = 0
}

/** Drop the record entirely: animations, subscriptions, and the init marker. @private */
function stopRecord(record: MotionRecord) {
  cancelAnimations(record)
  for (const unsubscribe of record.unsubscribes.splice(0)) {
    try { unsubscribe() } catch { /* best effort */ }
  }
  const index = active.indexOf(record)
  if (index >= 0) active.splice(index, 1)
  started.delete(record.target)
}

/** Cancel running records with this id on one target (interruption). @private */
function cancelOnTarget(target: any, id: string) {
  for (const record of [...active]) {
    if (record.target === target && record.id === id) stopRecord(record)
  }
}

/**
 * Subscribe one IR dependency channel. The spelling is the compiler's: a
 * `state.<path>` key (the registry key is its root — nested writes are announced by reassigning the root) or `bridge:<name>:<key>`.
 *
 * @returns An unsubscriber, or null when no channel exists for the dependency
 */
function subscribeDep(
  dep: string,
  id: string,
  options: MotionApplyOptions,
  onChange: () => void,
): (() => void) | null {
  const text = String(dep)

  if (text.startsWith('state.')) {
    const key = text.slice('state.'.length).split('.')[0]
    const updates = options.ctx?.__updates
    if (!updates || !key) {
      warnUnreachable(id, text, options.islandId)
      return null
    }
    const existing = updates[key]
    if (!Array.isArray(existing)) updates[key] = existing ? [existing] : []
    const channel = updates[key] as Array<() => void>
    channel.push(onChange)
    return () => {
      const index = channel.indexOf(onChange)
      if (index >= 0) channel.splice(index, 1)
    }
  }

  const bridgeDep = /^bridge:([^:]+)(?::(.+))?$/.exec(text)
  if (!bridgeDep) return null
  const name = bridgeDep[1]
  const key = bridgeDep[2]

  let instance: any
  try {
    instance = (options.bridgeResolve || getBridge)(name)
  } catch {
    instance = null
  }
  if (!instance || typeof instance.subscribe !== 'function') {
    warnUnreachable(id, text, options.islandId)
    return null
  }
  const subscriptionId = key
    ? instance.subscribe(key, () => onChange())
    : instance.subscribe(() => onChange())
  return () => {
    try { instance.unsubscribe(subscriptionId) } catch { /* bridge already torn down */ }
  }
}

/**
 * Start one MotionIR on one element.
 *
 * A motion with no `when` starts immediately. A motion with `when` is armed: its
 * channels are subscribed, the compiled predicate decides whether the timeline runs,
 * and a later `false` cancels the running timeline without disarming the trigger
 * (phase 3). `strategy: 'skip'` suppresses only the start a MOUNT would
 * make — a triggered motion is armed exactly like `run` and starts on its next `true`.
 *
 * @param input - The IR object, or its `data-motion` JSON
 * @param target - The element the compiler resolved
 * @param options - Island id, context, compiled predicates
 * @returns A disposer, or null when the motion was (correctly) not started
 */
export function applyMotion(
  input: string | MotionIR,
  target: any,
  options: MotionApplyOptions = {},
): (() => void) | null {
  const ir = parseIR(input)
  if (!ir || !target || !Array.isArray(ir.timeline)) return null

  const id = String(ir.id || 'motion')
  const trigger = Array.isArray(ir.triggers) ? ir.triggers[0] : null
  const when = trigger && typeof trigger.when === 'string' && trigger.when ? trigger.when : null
  const predicate = when ? options.predicates?.[id] : undefined

  // Hydration decision: `skip` suppresses the start a MOUNT would make — not
  // the trigger. A `when` declaration is still armed below, so the condition it names runs
  // the timeline on its next `false` → `true` (03 R23 declares exactly this pair, inside a
  // dropdown whose handler toggles the state); read as “the declaration is inert”, the one
  // strategy the guide names for an entrance animated nothing at all. A `skip` motion with
  // no `when` has nothing left to arm, so it does not start.
  const skipMount = ir.strategy === 'skip'
  if (skipMount && !when) return null

  // A trigger without a compiled predicate has nothing to evaluate it. Starting the
  // timeline would run a condition nobody watches (the src-3 dead-`when` class), so
  // it stays pending for a caller that supplies one.
  if (when && typeof predicate !== 'function') return null

  if (typeof target.animate !== 'function') return null // no WAAPI: progressive enhancement

  // Interruption: a re-apply with the same id cancels the old run and
  // its subscriptions before the new timeline starts, so two versions never race.
  cancelOnTarget(target, id)

  const record: MotionRecord = { id, target, ir, animations: [], unsubscribes: [] }

  if (when) {
    // Only the FIRST sync is the mount's: a channel may hand its handler an argument,
    // so the flag is read from this closure rather than from the callback's parameters.
    let atMount = true
    const sync = () => {
      let wanted = false
      try {
        wanted = !!(predicate as () => unknown)()
      } catch (error) {
        reportFailure(id, options.islandId, error)
        return
      }
      if (wanted) {
        // The mount-time start is the only start `skip` suppresses: the trigger keeps its
        // channels, so the NEXT transition into `true` runs the timeline.
        if (record.animations.length === 0 && !(skipMount && atMount)) startSteps(record, options.islandId)
      } else {
        cancelAnimations(record)
      }
    }
    for (const dep of Array.isArray(trigger?.deps) ? trigger!.deps : []) {
      const unsubscribe = subscribeDep(dep, id, options, sync)
      if (unsubscribe) record.unsubscribes.push(unsubscribe)
    }
    active.push(record)
    sync()
    atMount = false
    return () => stopRecord(record)
  }

  active.push(record)
  startSteps(record, options.islandId)
  return () => stopRecord(record)
}

/**
 * Start every motion marker under `root` (one island). Safe to call twice for the
 * same root: a target arms its motions once, and the disposer stops them and
 * re-arms the target for a later hydration.
 *
 * @param root - The island boundary element
 * @param options - Island id, context and compiled predicates
 * @returns A disposer for the island's teardown
 */
export function initMotions(root: any, options: MotionApplyOptions = {}): () => void {
  const stops: Array<() => void> = []
  const empty = () => {}
  if (!root || typeof root.getAttribute !== 'function') return empty

  const targets: any[] = []
  if (root.getAttribute('data-motion')) targets.push(root)
  if (typeof root.querySelectorAll === 'function') {
    for (const element of root.querySelectorAll('[data-motion]')) {
      if (belongsTo(root, element)) targets.push(element)
    }
  }

  for (const target of targets) {
    if (started.has(target)) continue
    const raw = target.getAttribute('data-motion')
    if (!raw) continue
    let payload: any
    try { payload = JSON.parse(raw) } catch (error) {
      reportFailure('?', options.islandId, error)
      continue
    }
    const irs = Array.isArray(payload) ? payload : [payload]
    for (const ir of irs) {
      const stop = applyMotion(ir, target, options)
      if (stop) stops.push(stop)
    }
    // Marked even when a trigger is false at mount (or the motion is `strategy="skip"`,
    // which arms without starting): the subscription is armed, and a second pass must not
    // subscribe the same channels twice.
    started.add(target)
  }

  return () => {
    for (const stop of stops.splice(0)) {
      try { stop() } catch { /* best effort */ }
    }
  }
}

/**
 * Whether a marker belongs to `root` and not to a DOM-nested island. Nested islands
 * hydrate their own markers; walking up to the boundary keeps one island's teardown
 * from cancelling another's motion.
 * @private
 */
function belongsTo(root: any, element: any): boolean {
  let node = element
  while (node && node !== root) {
    if (node !== element && typeof node.hasAttribute === 'function'
        && node.hasAttribute('data-loomor-island')) return false
    node = node.parentNode
  }
  return true
}

/** Cancel one motion id everywhere, subscriptions included. */
export function cancelMotion(motionId: string): void {
  const id = String(motionId)
  for (const record of [...active]) {
    if (record.id === id) stopRecord(record)
  }
}

/** Cancel every motion under one island boundary (teardown). */
export function cancelMotions(root: any): void {
  if (!root) return
  const targets = new Set<any>()
  if (root.getAttribute && root.getAttribute('data-motion')) targets.add(root)
  if (typeof root.querySelectorAll === 'function') {
    for (const element of root.querySelectorAll('[data-motion]')) targets.add(element)
  }
  for (const record of [...active]) {
    if (targets.has(record.target) || record.target === root) stopRecord(record)
  }
  for (const target of targets) started.delete(target)
}

/** Cancel every motion on the page (tests, hard resets). */
export function cancelAllMotions(): void {
  for (const record of [...active]) stopRecord(record)
}

/** The live motions, for tests/devtools. Never used to make motion decisions. */
export function getActiveMotions(): Array<{ id: string; target: any; animations: number }> {
  return active.map((record) => ({ id: record.id, target: record.target, animations: record.animations.length }))
}

// The teardown edge `Island.ts` reaches through `motion/registry.ts` (report R-07b, E3a):
// registering here, at module evaluation, keeps `cancelIslandMotions` a synchronous call
// for every page that loaded this module — and a proven no-op on a page that did not.
registerMotionTeardown(cancelMotions)
