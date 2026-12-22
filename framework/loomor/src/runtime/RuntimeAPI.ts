// RuntimeAPI — Core API Surface for Loomor
// Normative contract: docs/contracts/loomor.d.ts (mode comes from the page manifest)

import { createEffect as createEffectCore } from './Effect.js'
import {
  createBridge as coreCreateBridge,
  attachBridge as coreAttachBridge,
  detachBridge as coreDetachBridge,
  reapplyBridgeSnapshot,
  listBridges,
  setIslandBridgeMap as coreSetIslandBridgeMap,
  setDerivedBridgeIds as coreSetDerivedBridgeIds,
  syncPageBridgeScope as coreSyncPageBridgeScope,
  type BridgeApi,
  type BridgeConfig,
  type BridgeState,
} from './Bridge.js'
import { LoomorError, emitDevEvent, isDev } from './errors.js'
import { registerBinding, type Binding } from './bindings.js'
import { mountIsland, registerIsland, destroyIsland, getInstancesByName } from './Island.js'
import { hydrateExistingIsland } from './hydration.js'
import { readIslandProps } from './propsTransport.js'
import { safeURL, safeStyle } from '../utils/urlGuard.js'

export { createEffectCore as createEffect }

/**
 * Publish the island → bridges map an entry already computed, so `scope: 'page'`
 * can be enforced on soft navigation. One declaration, two consumers.
 *
 * @param map - island name → the bridge ids that island's source declares
 */
export const setIslandBridgeMap = coreSetIslandBridgeMap

/**
 * Publish which bridge ids are read-only projections (`createDerivedBridge`), so a
 * page boundary can classify a `scope: 'page'` id as a home (a record to settle) or a
 * projection (no record of its own).
 *
 * @param ids - Bridge ids created by `createDerivedBridge`
 */
export const setDerivedBridgeIds = coreSetDerivedBridgeIds

/**
 * Re-base every `page`-scoped home onto the live page. An entry calls
 * it once at boot — that call ADOPTS the page, so the first soft swap is a boundary
 * and not a second boot; `navigation.ts` calls it again on every swap.
 */
export const syncPageBridgeScope = coreSyncPageBridgeScope

/** Error phases — the ONLY four values platform-wide. */
export const ERROR_PHASES: readonly string[] = ['render', 'effect', 'bridge', 'hydration']

/** How a page is rendered — decided by the page manifest. */
export type PageMode = 'ssr' | 'ssg' | 'isr' | 'csr'

/**
 * Page render mode — from the page manifest ONLY; default 'ssr'.
 * The manifest global is emitted by island-scanner from <script type="loomor/manifest">.
 */
function pageMode(): PageMode {
  return (globalThis.__LOOMOR_PAGE_MANIFEST__?.mode as PageMode | undefined) || 'ssr'
}

/** The non-DOM node `createNode` returns while a page is server-rendered. */
export interface VirtualNode {
  tag: string
  attrs: Record<string, unknown>
  children: unknown[]
  __static?: true
  __virtual?: true
}

/**
 * Apply the page manifest's SSR bridge snapshots.
 *
 * A generated entry imports bridge modules STATICALLY, so `createBridge` runs
 * before the entry reads `<script type="loomor/manifest">` — the one place a
 * snapshot is applied at creation. Without this second pass a snapshot-only
 * bridge (`durability: 'snapshot'`, no `sync.read`) would render the server's
 * values and then blank them the moment it hydrates. Entries call this right
 * after parsing the manifest.
 *
 * @returns The bridge ids that existed and were updated
 */
export function applyPageBridgeSnapshots(): string[] {
  const snapshots = globalThis.__LOOMOR_PAGE_MANIFEST__?.bridgeSnapshots
  if (!snapshots) return []
  const applied: string[] = []
  for (const [id, snapshot] of Object.entries(snapshots)) {
    if (reapplyBridgeSnapshot(id, snapshot as BridgeState)) applied.push(id)
  }
  return applied
}

/**
 * ───── 1. Core DOM (1 function) ─────
 */
export function createNode(tag: string, attrs: Record<string, unknown> = {}): HTMLElement | VirtualNode {
  const mode = pageMode()
  if (mode === 'ssg') return { tag, attrs, children: [] as any[], __static: true }
  if (mode === 'ssr' || mode === 'isr') return { tag, attrs, children: [] as any[], __virtual: true }
  const el = document.createElement(tag)
  for (const [key, value] of Object.entries<any>(attrs)) {
    if (key === 'class') el.className = String(value)
    else if (key === 'style' && typeof value === 'object' && value !== null) Object.assign(el.style, value)
    else el.setAttribute(key, String(value))
  }
  return el
}

/**
 * ───── 2-6. Bindings ─────
 * bindText(el, fn, deps) / bindAttr(el, name, fn, deps) — the
 * two-operand forms (no deps) are REMOVED and MUST error. deps are registered
 * in the fine-grained binding registry so state mutations
 * dispatch DOM updates — bindings before effects.
 */

/** The static dependency list a binding is registered under. */
export type BindingDeps = string | readonly string[]

function requireDeps(fnName: string, deps: unknown): readonly string[] {
  if (deps === undefined || deps === null) {
    throw new LoomorError('E_RUNTIME_REMOVED_API',
      `API form '${fnName}(el, fn)' is removed. Bindings are always three-operand/four-operand with static deps.`,
      { form: `${fnName}(el, fn)` })
  }
  return Array.isArray(deps) ? deps as string[] : [deps as string]
}

/** Register a binding under every prefix of each dep — hierarchical match. */
function registerDepBinding(deps: readonly string[], binding: Binding): () => void {
  const unregisters: Array<() => void> = []
  for (const dep of deps) {
    const parts = String(dep).split('.')
    for (let i = 1; i <= parts.length; i++) {
      unregisters.push(registerBinding(parts.slice(0, i).join('.'), binding))
    }
  }
  return () => unregisters.forEach((u) => u())
}

/**
 * A binding getter/lookup threw. These update functions used to end in a bare
 * catch with a "boundary" comment: the update silently stopped and the DOM kept
 * the previous value with no trace anywhere (BUG-27). Report on the
 * channel; the frame continues, since one broken binding must not cancel every
 * other island's notification round.
 */
function bindingFailure(what: string, el: Element, e: unknown): void {
  const err = e as Error
  reportError({
    message: `${what} on <${el.tagName?.toLowerCase?.() ?? 'node'}> failed: ${err?.message ?? String(e)}`,
    phase: 'effect',
    stack: err?.stack,
  })
}

/**
 * `safeURL` and `safeStyle` are the runtime half of `utils/urlGuard.ts`: the compiler
 * emits the same functions into SSR code, so server and client drop the same values.
 */
export { safeURL, safeStyle }

export function bindAttr(el: Element, attr: string, getter: () => unknown, deps?: BindingDeps): () => void {
  const depList = requireDeps('bindAttr', deps)
  const binding: Binding = {
    deps: depList,
    update: () => {
      try {
        const next = safeURL(attr, getter())
        if (next === null || next === undefined) el.removeAttribute(attr)
        else el.setAttribute(attr, String(next))
      } catch (e: unknown) { bindingFailure('bindAttr', el, e) }
    },
  }
  binding.update(Object.create(null), undefined, undefined)
  return registerDepBinding(depList, binding) // disposer (bindings return () => void)
}

export function bindText(el: Element, getter: () => unknown, deps?: BindingDeps): () => void {
  const depList = requireDeps('bindText', deps)
  const binding: Binding = {
    deps: depList,
    update: () => { try { writeBoundText(el, getter()) } catch (e: unknown) { bindingFailure('bindText', el, e) } },
  }
  binding.update(Object.create(null), undefined, undefined)
  return registerDepBinding(depList, binding) // disposer (bindings return () => void)
}

/**
 * Write one text binding's value, holding it back while the person is TYPING in it.
 *
 * A `{{ }}` patch is a plain `textContent` write, and inside a `contenteditable` that is
 * a data-loss bug: the browser owns the text while the caret is in the element, so any
 * patch that arrived meanwhile — the owner's announcement of ANOTHER tab's write, another
 * client, an ISR revalidation, or the announcement of this tab's own earlier commit, which
 * carries only a new `revision`/`updatedAt` and therefore re-renders the record's text —
 * replaced what had been typed and not yet committed, with the caret still inside.
 * Measured on a field project's editor: an insert into `contenteditable` was clobbered by a
 * re-read of the SAME record (the probe's own log is the reproduction).
 *
 * The framework already protects the other two shapes: a `:value` write on a control that
 * has a caret keeps the caret, and focus across a re-render is the app's business. This is
 * the third — the write must wait for `blur`, after which the record's text is what the DOM
 * should show again. A patch that arrives while nothing is focused (hydration, a soft
 * navigation, a reload, a commit that blurred first) writes straight through, so the
 * normal path is unchanged. The deferred value is kept per TARGET (last value wins for that
 * target), so a burst of patches costs one write per target while two bindings inside the
 * SAME editable each keep their own — one host slot would lose one of them — and the blur
 * listener is armed once per host.
 *
 * @param target - The text node (or element) the binding owns — the compiled emitter's ref
 * @param value - The value the template computed
 */
export function writeBoundText(target: Text | Element, value: unknown): void {
  const text = value == null ? '' : String(value)
  // The target is the node the binding OWNS: a text node (the compiled emitter's ref for a `{{ }}`
  // run) or an element (a loop row's text binding, `bindText`'s own argument). The element the
  // editing session belongs to is found from WHICHEVER it is — a text node's `parentElement` is the
  // element the binding owns, while an element target IS that element.
  const host: any = (target as any)?.nodeType === 1 ? target : (target as any)?.parentElement
  const editing: any = editingHostOf((globalThis as any).document?.activeElement)
  if (editing && host && editing.contains?.(host)) {
    deferBoundText(editing, target, text)
    return
  }
  // A write that lands NOW supersedes whatever this same target was waiting with: the
  // newest value wins whether it arrived during the edit or after the blur, so a flush can
  // never overwrite a fresher patch with the value it replaced.
  const waiting = deferredHost.get(target)
  if (waiting) {
    deferredText.get(waiting)?.delete(target)
    deferredHost.delete(target)
  }
  ;(target as any).textContent = text
}

/**
 * The `contenteditable` HOST the given element is inside, or null when nothing is being
 * edited: the platform answers this as `isContentEditable`, which is true on the host AND
 * inherited by its descendants — so the walk climbs to the element that owns the editing
 * session, and the write is judged against it rather than against whatever node holds focus.
 * @private
 */
function editingHostOf(node: any): any {
  let current = node
  while (current && current.nodeType === 1) {
    if (current.isContentEditable) return current
    current = current.parentElement
  }
  return null
}

/**
 * The writes one editing host is holding: TARGET → the value waiting for it.
 *
 * Per target, not one slot for the host: a `contenteditable` routinely holds more than one
 * text binding (a list, a toolbar count, two paragraphs of one draft), and a single slot
 * meant the second binding's patch REPLACED the first's, so one of the two writes never
 * reached the DOM at all. Last value wins PER TARGET, which is the coalescing that matters;
 * the blur handler writes every target still waiting on the host.
 * @private
 */
const deferredText = new WeakMap<any, Map<Text | Element, string>>()

/** Where each waiting target is held, so a newer write can cancel it. @private */
const deferredHost = new WeakMap<any, any>()

/**
 * Hold one write until the editing host blurs.
 *
 * `blur` (not `focusout`) is installed on the HOST itself: it is the element that has the
 * editing session, and the event reaches it without bubbling. `{ once: true }` plus the
 * armed flag means a host that is patched a hundred times while being edited still carries
 * exactly one listener, and a host that is destroyed with writes pending loses them with
 * the element — the record they came from is still the truth on the next render.
 * @private
 */
function deferBoundText(host: Element, target: Text | Element, text: string): void {
  let pending = deferredText.get(host)
  if (!pending) {
    pending = new Map()
    deferredText.set(host, pending)
  }
  pending.set(target, text)
  deferredHost.set(target, host)
  const armed = host as any
  if (armed.__loomorTextBlur) return
  armed.__loomorTextBlur = true
  host.addEventListener('blur', () => {
    armed.__loomorTextBlur = false
    const writes = deferredText.get(host)
    if (!writes) return
    deferredText.delete(host)
    // EVERY target the host is still holding — two bindings in one editable are two
    // writes. A patch that landed meanwhile (the island's own `@blur` committing the typed
    // text, which the host's handlers run before this flush) already cancelled its target's
    // entry, so a flush never overwrites a value that is newer than the one it holds.
    for (const [waiting, value] of writes) {
      deferredHost.delete(waiting)
      ;(waiting as any).textContent = value
    }
  }, { once: true })
}

/**
 * Read one value out of an item through a dotted path. The contract's key is
 * authored with its `each` variable in front (`{ key: 'row.id' }`),
 * so the first segment names the item, not a field on it.
 */
function readKeyPath(item: unknown, path: string): unknown {
  const segments = String(path).split('.').filter(Boolean)
  const fields = segments.length > 1 ? segments.slice(1) : segments
  let value: any = item
  for (const field of fields) {
    if (value === null || value === undefined) return undefined
    value = value[field]
  }
  return value
}

/**
 * bindList — keyed list binding (#16).
 *
 * CONTRACT form (frozen): `bindList(el, fn, deps, { key })` reconciles the children
 * already rendered into `el` (the SSR markup) against `fn()`: matched by key, reordered
 * to item order, detached when their item is gone. It has no renderer by design — the
 * compiler owns the per-item markup — so it never invents a node.
 *
 * RENDERER form (internal helper, used by runtime islands): `bindList(el, fn, renderFn,
 * keyFn, deps)` creates the nodes itself. Kept because `render`-based islands call it
 * directly; it takes the same deps and registers in the fine-grained registry.
 */
export function bindList<T>(
  container: Element,
  getter: () => readonly T[],
  depsOrRender: readonly string[] | ((item: T, index: number) => HTMLElement),
  optsOrKeyFn?: { key: string } | ((item: T) => unknown),
  maybeDeps?: BindingDeps,
): () => void {
  const contractForm = typeof depsOrRender !== 'function'
  const depList = requireDeps('bindList', contractForm
    ? (depsOrRender as readonly string[])
    : maybeDeps)
  const keyOf: (item: T) => unknown = contractForm
    ? (item) => readKeyPath(item, (optsOrKeyFn as { key: string } | undefined)?.key ?? 'key')
    : (optsOrKeyFn as ((item: T) => unknown) | undefined)
      ?? ((item) => (item as { id?: unknown })?.id ?? item)

  const keyed = new Map<unknown, HTMLElement>()
  for (const child of Array.from(container.children)) {
    const marked = (child as HTMLElement).dataset?.bindKey
    if (marked !== undefined) keyed.set(marked, child as HTMLElement)
  }
  const update = (): void => {
    const value = getter()
    // A getter that returns a non-array used to reach `.forEach` and die with a
    // TypeError inside the binding (BUG-15). Report it on the channel instead.
    if (!Array.isArray(value)) {
      bindingFailure('bindList (getter did not return an array)', container, new TypeError(`got ${typeof value}`))
      return
    }
    const items = value as readonly T[]
    const owned = new Set<HTMLElement>()
    items.forEach((item, index) => {
      const key = keyOf(item)
      let el = keyed.get(key) ?? keyed.get(String(key))
      if (!el && !contractForm) {
        el = (depsOrRender as (item: T, index: number) => HTMLElement)(item, index)
        el.dataset.bindKey = String(key)
        keyed.set(key, el)
      }
      if (!el) return // contract form never invents markup the compiler did not render
      owned.add(el)
      // Append in item order: this both inserts new rows and REORDERS existing ones.
      container.appendChild(el)
    })
    for (const [key, el] of keyed) {
      if (owned.has(el)) continue
      el.remove()
      keyed.delete(key)
    }
  }

  const binding: Binding = { deps: depList, update: () => { try { update() } catch (e: unknown) { bindingFailure('bindList', container, e) } } }
  binding.update(Object.create(null), undefined, undefined)
  const dispose = registerDepBinding(depList, binding)
  return () => { dispose(); keyed.clear() }
}

export function bindIf(el: Element, condition: () => boolean, renderFn: () => Node | null): { update: () => void } {
  let mounted = false, child: Node | null = null
  const update = (): void => {
    if (condition() && !mounted) { child = renderFn(); if (child) el.appendChild(child); mounted = true }
    else if (!condition() && mounted) { if (child?.parentNode) child.parentNode.removeChild(child); child = null; mounted = false }
  }
  update(); return { update }
}

/**
 * Attach a DOM listener the ISLAND owns, and remember it on its element.
 *
 * Every listener the compiler emits (a static ref, a branch/region builder, a loop
 * row, a hydration ref) used to be a bare `el.addEventListener(...)`, and no teardown
 * ever took it back off: `destroyIsland` clears the marker's `innerHTML`, which drops
 * the nodes but not their listeners. A detached tree is normally collectable, so the
 * cost stayed invisible — until a page counted listeners. Measured on the reference
 * store, `/products` <-> `/cart` left `+13.5` listeners per soft navigation for 20
 * cycles (1 -> 271, no plateau), and the desk project's own harness saw `+55` per
 * cycle on its form builder (F25). The count is not cosmetic: the listener closure
 * holds `ctx` and the island's `refs`, so anything that keeps one detached node alive
 * keeps the whole island with it.
 *
 * The record lives on the ELEMENT (`__loomorListeners`), not in a per-instance array:
 * a `<For>` row attaches its listeners when the row is BUILT, and an unkeyed list
 * rebuilds rows on writes — an instance-level array would grow with every rebuild,
 * while a per-element one dies with the row it belongs to.
 *
 * Called only by generated code (`compiler/codegen-*`); authored code uses
 * `bindEvent`/`ctx.onUnmount`, which already pair their own disposer.
 *
 * @param target - The element the listener is attached to
 * @param type - The DOM event name (`click`, `input`, ...)
 * @param listener - The emitted handler
 * @param options - The `addEventListener` options, when the caller used any
 */
export function bindIslandEvent(
  target: EventTarget | null | undefined,
  type: string,
  listener: EventListenerOrEventListenerObject | null | undefined,
  options?: boolean | AddEventListenerOptions,
): void {
  const node = target as (EventTarget & { __loomorListeners?: unknown[] }) | null | undefined
  if (!node || typeof node.addEventListener !== 'function' || typeof listener !== 'function') return
  node.addEventListener(type, listener, options)
  const record = node.__loomorListeners || (node.__loomorListeners = [])
  record.push(type, listener, options)
}

/**
 * Remove every listener `bindIslandEvent` attached inside `root` (the root included).
 *
 * Run by `destroyIsland` before the marker's markup is cleared — the one teardown door
 * every path funnels through (a mount, a soft navigation, an ISR patch, a host
 * boundary). Nodes a reconciler already replaced are NOT in the tree and are not
 * walked: their listeners are unreachable with the node that carried them, and the
 * record left on that node is garbage, not a leak.
 *
 * Best-effort per listener and per node: a stub DOM without `querySelectorAll` (the
 * dead-page detector, a probe) releases the root's own listeners and stops there
 * instead of failing a teardown over a measurement.
 *
 * @param root - The island boundary element being destroyed
 * @returns How many listeners were removed (for tests and DevTools)
 */
export function releaseIslandListeners(root: Element | null | undefined): number {
  let released = 0
  const release = (node: any): void => {
    const record = node?.__loomorListeners
    if (!Array.isArray(record) || record.length === 0) return
    for (let i = 0; i + 1 < record.length; i += 3) {
      try { node.removeEventListener(record[i], record[i + 1], record[i + 2]) } catch { /* best effort */ }
      released++
    }
    try { delete node.__loomorListeners } catch { node.__loomorListeners = null }
  }
  if (!root) return released
  release(root)
  const query = (root as any).querySelectorAll
  if (typeof query === 'function') {
    try {
      const all = query.call(root, '*')
      for (let i = 0; i < (all?.length ?? 0); i++) release(all[i])
    } catch { /* stub DOM: the root's own record is all it can answer for */ }
  }
  return released
}

export function bindEvent(el: EventTarget, event: string, handler: EventListenerOrEventListenerObject): () => void {
  el.addEventListener(event, handler)
  return () => el.removeEventListener(event, handler)
}

/**
 * ───── 7-11. State, Effects, Islands (via delegation) ─────
 */

export { reactive } from './state.js'
export { registerIsland, mountIsland, destroyIsland, getInstancesByName, getHostOf, registerActiveInstance, isInstanceActive, nextInstanceId } from './Island.js'
/**
 * The DevTools adoption report, for the island modules the compiler
 * emits: every one of them already imports THIS module, so the report costs no graph
 * edge and — through `devtrack.ts` — no bytes on a page `loomor dev` did not serve.
 */
export { reportAdoption } from './devtrack.js'

// ───── The remaining NORMATIVE PMR methods (the frozen 16) ─────
// The contract names four methods the module tree only had under other shapes;
// these thin delegations close that drift so all 16 are real on the public
// entry (audit 10-review-chat-final-02 CRITICAL-1), while the utilities tier
// (loaders, ISR, DevTools, …) stays out of the frozen list.
export { registerIsland as createIsland }

/** Contract `mount(host, def, props)`: mount a definition object onto a host. */
export function mount(host: Element, def: { name: string }, props: Record<string, unknown> = {}) {
  return mountIsland(def.name, host, props)
}

/** Contract `unmount(instance)`: tear a mounted island instance down. */
export function unmount(instance: Parameters<typeof destroyIsland>[0]): void {
  destroyIsland(instance)
}

/** Contract `effect(fn, deps, opts)`: fn-form effect returning its disposer. */
export function effect(fn: () => void, deps: readonly string[], opts?: { islandId?: string }): () => void {
  const e = createEffectCore({ fn, deps: [...deps], name: opts?.islandId })
  return () => e.destroy()
}

/**
 * ───── 12-14. Bridges (3 functions) ─────
 */
export function createBridge<S extends BridgeState = BridgeState>(id: string, config?: BridgeConfig<S>): BridgeApi<S> {
  return coreCreateBridge(id, config)
}
// The wrapper used to DROP its arguments, so the registry pair was a no-op even
// after the core learned to register/remove (BUG-23).
export function attachBridge(bridge?: { name?: string }): void { coreAttachBridge(bridge) }
export function detachBridge(name?: string): void { coreDetachBridge(name) }

/**
 * ───── 15. Error (1 function) ─────
 */

/** The machine-readable error record the platform channel carries. */
export interface ErrorInfo {
  message: string
  stack?: string
  islandId?: string
  phase: string
  timestamp: number
  /**
   * The durable thing this failure is ABOUT, when the report knows one (a bridge
   * namespace, today). A success for the same home retires the panel's line for it, which
   * is the only "resolved" signal a recovered failure can have (report F16).
   */
  home?: string
}

export interface ReportErrorInput {
  message?: string
  stack?: string
  islandId?: string
  phase?: string
  /** See `ErrorInfo.home`: the home a failure about a durable record belongs to. */
  home?: string
  /**
   * The failure this record SPEAKS FOR, when the caller wrapped a sentence around a
   * caught error instead of passing it positionally.
   *
   * `reportError` remembers what it has spoken for by IDENTITY, and a record is a new
   * object on every call — so a caller that reports a caught failure and then RETHROWS it
   * (`readComputed`, the emitted computed getter) has to name that failure here, or the
   * remembered identity is the throwaway record's. The generated entry asks
   * `wasErrorReported(e)` about the error it caught; a `false` answer made it restate the
   * computed's own report as a nameless `mount "X" failed` AND absorb it, so the page
   * still ended with no error at all (project F36, second half).
   */
  error?: unknown
}

/**
 * Failures this page's channel has already spoken for, by identity.
 *
 * Two routes can see the SAME failure: a handler that rejects after it returned is
 * reported by the listener the compiler wrapped around it, and then —
 * because nothing handled the promise we rethrew from — the browser announces the same
 * reason again on `unhandledrejection`. Remembering the object is what lets the
 * page-level route stay silent about a failure that has its own island and boundary
 * written all over it, while still catching the one nobody claimed.
 *
 * A `WeakSet`, so a remembered failure never keeps an author object alive.
 */
const reportedErrors = new WeakSet<object>()

/** Record that `reportError` has spoken for this value (objects only — a string has no identity). @private */
function rememberReported(error: unknown): void {
  if (error && (typeof error === 'object' || typeof error === 'function')) reportedErrors.add(error as object)
}

/** Whether this exact failure already went through the channel. */
export function wasErrorReported(error: unknown): boolean {
  return !!error && typeof error === 'object' && reportedErrors.has(error as object)
}

/** Installed once per page — the route is a page-level fact, not a per-island one. @private */
let asyncRouteInstalled = false

/**
 * Which island created a promise, by identity.
 *
 * A rejection carries nothing but the promise and the reason, so naming the island that
 * STARTED a dropped promise is only possible if the promise itself remembers its owner.
 * A `WeakMap` keeps that without holding an author object alive after it settles.
 *
 * @private
 */
const promiseOwners = new WeakMap<object, string>()

/** The island whose authored code is running right now — a synchronous turn only. @private */
let currentTurn: string | undefined

/**
 * Run authored work as one island's turn.
 *
 * Ownership has to be captured while the code that starts the work is still on the stack,
 * so the framework opens a turn around every entry point into author code and restores the
 * previous turn afterwards (turns nest: a handler that calls a method stays one island).
 *
 * @param islandId - the island the work belongs to (its NAME, the id reports use)
 * @param work - the authored call to run
 * @returns whatever `work` returned, untouched
 */
export function islandTurn<T>(islandId: string, work: () => T): T {
  const previous = currentTurn
  currentTurn = islandId
  try { return work() } finally { currentTurn = previous }
}

/**
 * Bind one authored handler so every call is that island's turn.
 *
 * The wrapper is built ONCE per binding and adds no allocation per call, which is why the
 * generated hydrate path emits this instead of an inline `try`/`finally` around its call.
 *
 * @param islandId - the island that owns the handler
 * @param fn - the handler, already bound to its `ctx`
 * @returns a function with the same behaviour, running inside the island's turn
 */
export function bindIslandHandler<T extends (...args: any[]) => unknown>(islandId: string, fn: T): T {
  return function (this: unknown, ...args: unknown[]) {
    return islandTurn(islandId, () => fn.apply(this, args))
  } as unknown as T
}

/**
 * Bind one authored function (a method or a handler) with its `ctx` injected first.
 *
 * Every authored callable receives `ctx` first, so a call site that passes it AGAIN
 * (`methods.load(c)` in a `<Script>`, or `@click="handlers.move(c, id)"`) hands the
 * function `(ctx, ctx, id)`: the author's first argument is read as `ctx` and their
 * second as the first — arguments shift by one and the call silently does nothing.
 * Measured in a real project: a kanban `moveNext(c, from, card)` compiled, ran, and
 * advanced nothing, with no error and no warning; the guide's 03 R10 was the only
 * defence. Four call sites bind these functions (the generated hydrate path, the two
 * runtime mounts and their handler tables), so the rule lives here once.
 *
 * The duplicate is DROPPED and the call runs as the author meant it, with a dev warning
 * naming the function: a silently wrong argument list is worse than a wrong one, and the
 * only way `args[0] === ctx` happens is a re-passed context.
 *
 * @param islandId - the island that owns the function (its NAME)
 * @param islandCtx - the context the function is bound to
 * @param label - `methods.name`/`handlers.name`, for the warning
 * @param fn - the authored function
 * @returns a function with the same behaviour, running inside the island's turn
 */
export function bindIslandCall<T extends (...args: any[]) => unknown>(
  islandId: string,
  islandCtx: unknown,
  label: string,
  fn: T,
): T {
  const warned = { done: false }
  return bindIslandHandler(islandId, function (this: unknown, ...args: unknown[]) {
    if (args.length > 0 && args[0] === islandCtx) {
      if (isDev() && !warned.done) {
        warned.done = true
        console.warn(
          `[Loomor] ${islandId}.${label}() was called with \`ctx\` as its first argument. ` +
          'An authored method or handler already receives `ctx` first, so the extra ' +
          'argument shifted every parameter by one — the call ran as if it had not been passed. ' +
          'Drop `c` from the call site (03 R10).',
        )
      }
      args = args.slice(1)
    }
    return fn.apply(this, (args as unknown[]).length === 0 ? [islandCtx] : [islandCtx, ...args])
  }) as unknown as T
}

/**
 * Remember which island a promise belongs to, when this turn has one.
 *
 * Called on the value a wrapped platform primitive returns (`fetch`), so a promise the
 * handler STARTS and drops still carries the island that started it. A value that is not
 * an object has no identity and nothing to remember.
 *
 * @private
 */
function stampAsyncOwner<T>(value: T): T {
  if (currentTurn && value && (typeof value === 'object' || typeof value === 'function')) {
    promiseOwners.set(value as object, currentTurn)
  }
  return value
}

/** The island this promise was created by, if the runtime saw it being created. @private */
function ownerOfAsync(value: unknown): string | undefined {
  return value && (typeof value === 'object' || typeof value === 'function')
    ? promiseOwners.get(value as object)
    : undefined
}

/**
 * Make `fetch` stamp the promise it returns with the current island.
 *
 * This is the runtime's ONLY wrapper around a platform global, and it is deliberately
 * transparent: same arguments, same `this`, same returned promise, same rejection — it
 * only records who asked. Without it a dropped `fetch(...)` is a promise no owner can be
 * derived for, because nothing but the promise itself survives into the rejection.
 *
 * Self-healing and idempotent: it reports `true` when the CURRENT `fetch` is already the
 * wrapper, and wraps a `fetch` that replaced it (a page stubbing the network, a test).
 *
 * @returns whether a stamping wrapper is in place. `false` means there is no `fetch` here.
 */
export function installAsyncOwnerStamp(): boolean {
  const target = globalThis as any
  if (typeof target.fetch !== 'function') return false
  if (target.fetch.__loomorOwnerStamp) return true
  const captured = target.fetch
  const wrapper = function (this: unknown, ...args: unknown[]) {
    // Call the implementation CAPTURED here, never `target.fetch` again. A page that
    // instruments the network (Sentry, OpenTelemetry, MSW, a network stub) saves the
    // function it finds — THIS one — and installs its own above it, so re-reading
    // `target.fetch` hands the call back to the page wrapper, which calls us again: the
    // two layers recurse until the stack ends, and the first request of every island on
    // the page throws `RangeError: Maximum call stack size exceeded`. A fetch swapped in
    // later is picked up by the next install (every island mount runs this), which wraps
    // the page's function ABOVE this one — the chain stays a line, not a cycle.
    return stampAsyncOwner(captured.apply(this, args))
  }
  ;(wrapper as any).__loomorOwnerStamp = true
  target.fetch = wrapper
  return true
}

/**
 * Report one `unhandledrejection` through the channel.
 *
 * The promise carries its owner when the runtime saw it being created (`fetch` inside an
 * island turn); otherwise the failure stays honestly `global`, because a dropped promise
 * the runtime never saw has no island to name. A failure the channel already spoke for
 * (the returned-promise path, after it rethrew) is skipped by identity, so one failure is
 * still one line.
 *
 * Never calls `preventDefault`: the browser's own reporting and DevTools must still show it.
 *
 * @param event - the rejection event (only `promise` and `reason` are read)
 */
export function reportUnhandledRejection(event: { promise?: unknown; reason?: unknown }): void {
  const reason = event?.reason
  if (wasErrorReported(reason)) return
  // The promise is the only evidence: its stamp names the island that started it, and
  // `undefined` makes the report say `global` rather than guess.
  // `effect` because this is authored code running after mount (§1.3).
  reportError(reason, ownerOfAsync(event?.promise), 'effect')
}

/**
 * Route a promise rejection nothing handled through the channel.
 *
 * A handler's async work is the last authored failure with no owner: `@click="save"`
 * with `async save()` returns a promise, and the listener's `try/catch` sees only the
 * synchronous half. The listener the compiler emits now attaches to that promise; this
 * route is for the other half of the same problem — a promise the handler STARTED and
 * dropped (`fetch('/api')` with no `await`, no `return`), which no wrapper can reach.
 *
 * It hangs off `unhandledrejection`, the one signal that says nothing else claimed the
 * failure, and it deliberately does NOT call `preventDefault`: the browser's own
 * reporting and DevTools must still show it. A rejection the channel already reported
 * (the returned-promise path, after it rethrew) is skipped by identity, so one failure
 * is still one line.
 *
 * Attribution comes from the promise itself: a promise created inside an island's turn
 * through a surface the runtime stamps (`fetch`) names its island; one the runtime never
 * saw stays honestly `global`, and returning the promise from the handler is what makes it
 * attributable in every case.
 *
 * @returns Whether a route is installed on this page. `false` means there is no
 *   `addEventListener` here (SSR, or a test environment without a DOM) — not an error.
 */
export function installAsyncErrorRoute(): boolean {
  const target = globalThis as any
  // No DOM, no route — and no reason to touch `fetch` on the server: the whole
  // attribution path is a browser fact.
  if (typeof target.addEventListener !== 'function') return false
  // Stamping is useful even when the route already exists: a page that replaced `fetch`
  // after the first mount still gets its promises named.
  installAsyncOwnerStamp()
  if (asyncRouteInstalled) return true
  asyncRouteInstalled = true
  target.addEventListener('unhandledrejection', reportUnhandledRejection)
  return true
}

/**
 * Report through the one platform channel.
 *
 * Two shapes reach it, and both must. The CONTRACT — docs/contracts/loomor.d.ts and
 * promises `reportError(err, islandId?, phase?)`, while the runtime's own
 * call sites (and therefore the code the compiler emits) pass one record. The
 * positional form used to be declared and then IGNORED by the body: `error.phase` read
 * `undefined` on an `Error`, so `reportError(error, 'cart', 'bridge')` dropped both the
 * island and the phase and filed a bridge failure as `render` — the exact confusion the
 * four-value enum exists to prevent.
 */
export function reportError(error: ReportErrorInput): ErrorInfo
export function reportError(error: unknown, islandId?: string, phase?: string): ErrorInfo
export function reportError(error: unknown, islandId?: string, phase?: string): ErrorInfo {
  // Which shape this call is comes from its ARGUMENTS, not from the value: an object
  // passed positionally is still positional, and a record is still a record.
  const positional = islandId !== undefined || phase !== undefined
    || error instanceof Error || typeof error === 'string'

  let message: string
  let stack: string | undefined
  let islandIdOf = islandId
  let reportedPhase: string = phase || 'render'
  let homeOf: string | undefined

  if (positional) {
    if (error instanceof Error) {
      message = error.message
      stack = error.stack
    } else if (typeof error === 'string') {
      message = error
    } else if (error && typeof error === 'object' && 'message' in error) {
      const thrown = error as ReportErrorInput
      message = String(thrown.message)
      stack = thrown.stack
    } else {
      message = String(error)
    }
  } else {
    const input = (error ?? {}) as ReportErrorInput
    message = input.message || String(error)
    stack = input.stack
    islandIdOf = input.islandId
    reportedPhase = input.phase || 'render'
    homeOf = input.home
  }

  if (!ERROR_PHASES.includes(reportedPhase)) {
    console.warn(`[Loomor] reportError: non-normative phase '${reportedPhase}' — expected render|effect|bridge|hydration; reported as 'render'`)
    reportedPhase = 'render'
  }
  const info: ErrorInfo = {
    message,
    stack,
    islandId: islandIdOf,
    phase: reportedPhase,
    timestamp: Date.now(),
    // Only when there is one: a reader comparing the record to a shape must not meet
    // `home: undefined` on a failure that is not about a record.
    ...(homeOf ? { home: homeOf } : {}),
  }
  // Remember the failure itself, so the page-level rejection route can tell a failure
  // that already has an island from one nothing claimed. A record is a
  // NEW object on every call, so what it speaks for travels in `error`: remembering the
  // wrapper left `wasErrorReported(theCaughtError)` false for the error the caller
  // rethrew, and the generated entry restated the failure and swallowed it (F36).
  rememberReported(positional ? error : (error as ReportErrorInput)?.error ?? error)
  console.error(`[Loomor:${info.phase}] ${info.islandId || 'global'}:`, info.message)
  emitDevEvent('loomor:error', info)
  return info
}

/**
 * ───── 16. Hydration (delegated to hydration.js) ─────
 */

export { hydrateIsland, hydrateExistingIsland } from './hydration.js'
export { readPagePropsMap, resetPagePropsCache } from './propsTransport.js'
export { readIslandProps }
// Soft navigation mounts a destination page's island through the page's own entry,
// which may not have declared that island's bridges statically: the entry asks this
// for the live ids and fetches only the missing module.
export { listBridges }

/**
 * ───── 17-18. ISR & SSG ─────
 */

/** One island the revalidation decided to patch. */
export interface IslandPatch {
  id: string
  oldEl: Element
  newHTML: string
}

/** Keep the page's id→props map in step with an ISR response. @private */
function syncPageProps(newHTML: string): void {
  if (typeof DOMParser === 'undefined' || typeof document === 'undefined') return
  const nextDoc = new DOMParser().parseFromString(newHTML, 'text/html')
  const next = nextDoc.querySelector('script[data-loomor-props]')
  const current = document.querySelector('script[data-loomor-props]')
  if (next && current) {
    if (current.textContent !== next.textContent) current.textContent = next.textContent || ''
    return
  }
  if (next && !current) {
    const node = typeof document.importNode === 'function' ? document.importNode(next, true) : next
    ;(document.body || document.documentElement).appendChild(node)
    return
  }
  if (!next && current && typeof current.remove === 'function') current.remove()
}

export async function revalidatePage(ttl?: number): Promise<void> {
  if (typeof document === 'undefined') return
  if (pageMode() !== 'isr') return
  // A page that says it does not want this: `<body data-loomor-revalidate="off">`. The
  // switch exists because "an ISR page carrying a LIVE record" is a real pairing — a lot
  // page on a cached route whose prices a service writes on a tick — and it was not
  // expressible: every announcement re-fetched the document forever (report C15 measured
  // 35 self-fetches in 21 s). `off` is the page's own declaration, read here rather than in
  // the entry, so an island calling `revalidatePage()` directly is bound by it too.
  if (document.body?.dataset?.loomorRevalidate === 'off') return
  const effectiveTtl = ttl || parseInt(document.body?.dataset?.loomorTtl || '0', 10)
  if (effectiveTtl <= 0) return
  try {
    const res = await fetch(window.location.href, { headers: { 'X-Loomor-Revalidate': 'true' } })
    if (!res.ok) { console.warn('[Loomor ISR] Revalidation failed:', res.status); return }
    const newHTML = await res.text()
    const apply = (): void => {
      syncPageProps(newHTML)
      const changed = diffPageIslands(newHTML)
      if (changed.length > 0) patchIslands(changed)
    }
    if (typeof requestIdleCallback !== 'undefined') requestIdleCallback(apply, { timeout: 3000 })
    else apply()
  } catch (error: any) {
    reportError({ message: (error as Error).message, phase: 'hydration' })
  }
}

export function isStaticPage(): boolean {
  return typeof document !== 'undefined' && pageMode() === 'ssg'
}

export function getPageMode(): PageMode {
  return pageMode()
}

function diffPageIslands(newHTML: string): IslandPatch[] {
  const newDoc = new DOMParser().parseFromString(newHTML, 'text/html')
  const changed: IslandPatch[] = []
  document.querySelectorAll('[data-loomor-island]').forEach((el) => {
    const name = el.getAttribute('data-loomor-island')
    // Match by deterministic instance id first (multi-instance), then by name
    const instanceId = el.getAttribute('data-loomor-id')
    const newEl = (instanceId && newDoc.querySelector(`[data-loomor-id="${instanceId}"]`))
      || newDoc.querySelector(`[data-loomor-island="${name}"]`)
    if (newEl && el.innerHTML !== newEl.innerHTML) changed.push({ id: name ?? '', oldEl: el, newHTML: newEl.innerHTML })
  })
  return changed
}

/** Re-attach interactivity to one boundary and its nested markers (document order). */
function rehydrateBoundary(name: string, el: Element): void {
  const host = el as HTMLElement
  const props: Record<string, unknown> = readIslandProps(host)
  if (host.dataset?.loomorSsr === 'true') hydrateExistingIsland(name, el, props)
  else mountIsland(name, el, props)
  // Nested island markers inside the fresh output re-hydrate independently
  if (typeof el.querySelectorAll === 'function') {
    el.querySelectorAll<HTMLElement>('[data-loomor-island]').forEach((nested) => {
      const nestedName = nested.getAttribute('data-loomor-island')
      if (nestedName && nested.dataset?.loomorHydrated !== '1') rehydrateBoundary(nestedName, nested)
    })
  }
}

/**
 * Patch ISR-updated islands THROUGH the runtime: teardown of the old
 * instance (with host invalidation), swap in the fresh SSR
 * output, then re-hydrate the boundary and its nested markers — so listeners
 * and nested islands survive revalidation. Raw innerHTML replacement
 * silently dropped every listener (audit finding).
 * Exported for probes/tests.
 */
export function patchIslands(islands: readonly IslandPatch[]): void {
  islands.forEach(({ id, oldEl, newHTML }) => {
    try {
      const name = oldEl.getAttribute('data-loomor-island') || id
      // 1) Teardown through the runtime — effects, listeners, nested islands.
      //
      // EVERY instance bound to this boundary, not the first match: a patch that left a
      // survivor beside the fresh instance gave the page TWO live instances on one element,
      // and `destroyIsland`'s nested scan then read the pair as mutually nested (see
      // `Island.ts`). One element, one instance is what a patched boundary means.
      for (const inst of getInstancesByName(name)) {
        if ((inst as { el?: Element }).el === oldEl) destroyIsland(inst as never)
      }
      // 2) Swap in the fresh SSR output. Every marker INSIDE it is un-hydrated by
      // construction — the server writes no `data-loomor-hydrated` — while the boundary
      // element itself survives the swap, so its flag is cleared here, and only here.
      oldEl.innerHTML = newHTML
      delete (oldEl as HTMLElement).dataset.loomorHydrated
      // 3) Re-hydrate THIS boundary and the markers inside it — through the PAGE's own door
      // when it published one.
      //
      // A generated entry publishes `window.__LOOMOR_REHYDRATE__` (hydration by name), and
      // that path does the two things the runtime's bare call cannot: it ENSURES the
      // bridges the fresh markup declares — a compiled island resolves `getBridge(id)` at
      // hydrate time, so an ISR payload that names a bridge this document has not created
      // (a revalidation that changed which island is on the page, or one whose scope was
      // re-based) registers an island whose module immediately throws: a shell that looks
      // right and answers nothing, which is the field report behind this branch — and it
      // loads the island's module from the feature that owns it. A hand-written entry that
      // publishes no hook keeps the runtime path below, unchanged.
      //
      // The BOUNDARY is handed over as the hook's scope (second argument): a hook that
      // hydrates the whole document re-hydrated every marker on the page, and a page whose
      // markers had lost their `data-loomor-hydrated` flag — the boundary's own siblings
      // among them, after a revalidation that swapped more than one island — grew a live
      // instance per patch (report C16: three patches, three instances per island).
      const pageHydrate = (globalThis as { __LOOMOR_REHYDRATE__?: (pathname?: string, root?: Element) => Promise<void> }).__LOOMOR_REHYDRATE__
      if (typeof pageHydrate === 'function') {
        void Promise.resolve()
          .then(() => pageHydrate(undefined, oldEl))
          .catch((error: any) => {
            console.error(`[Loomor ISR] Re-hydration of "${id}" failed:`, error)
            reportError({ message: (error as Error)?.message ?? String(error), phase: 'hydration' })
          })
      } else {
        rehydrateBoundary(name, oldEl)
      }
      document.dispatchEvent(new CustomEvent('loomor:island-revalidated', { detail: { islandId: id, element: oldEl } }))
    } catch (error: any) {
      console.error(`[Loomor ISR] Failed to patch "${id}":`, error)
      reportError({ message: (error as Error).message, phase: 'hydration' })
    }
  })
}
