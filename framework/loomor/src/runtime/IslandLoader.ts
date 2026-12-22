// Island Loader — Lazy Loading & Code Splitting for Loomor
// PMR-compliant: priority queue, IntersectionObserver, retry logic

import {
  registerIsland,
  mountIsland,
  getInstancesByName,
  type IslandConfig,
  type IslandInstance,
} from './Island.js'
import { reportError, wasErrorReported } from './RuntimeAPI.js'
import { isDev } from './errors.js'
import { ensureDevTools } from './devtrack.js'

/**
 * Hydration priority levels — `high|medium|low` ONLY.
 * No word is shared with the preload enum; `immediate` and `idle` are
 * preload triggers, never priorities.
 */
export type HydrationPriority = 'high' | 'medium' | 'low'

export const HydrationPriority = {
  HIGH: 'high',
  MEDIUM: 'medium',
  LOW: 'low',
} as const

const VALID_PRIORITIES: readonly string[] = ['high', 'medium', 'low']
const normalizePriority = (p: unknown): HydrationPriority =>
  (typeof p === 'string' && VALID_PRIORITIES.includes(p) ? p : 'medium') as HydrationPriority

/**
 * Preload trigger strategies.
 */
export type PreloadTriggerValue = 'immediate' | 'visible' | 'interaction' | 'idle' | 'manual'

export const PreloadTrigger = {
  IMMEDIATE: 'immediate',
  VISIBLE: 'visible',
  INTERACTION: 'interaction',
  IDLE: 'idle',
  MANUAL: 'manual',
} as const

/** A dynamic-import thunk: `() => import('…')`. */
export type IslandLoaderFn = () => Promise<unknown>

export interface LoadIslandConfig {
  priority?: HydrationPriority | string
  preload?: PreloadTriggerValue | string
  /** Load timeout in ms. */
  timeout?: number
  /** Retry count on failure. */
  retries?: number
  /** DOM element (for visibility triggers). */
  element?: HTMLElement | null
}

/** One pending hydration task. */
interface LoadTask {
  name: string
  loader?: IslandLoaderFn
  /** What a COMPILED entry does to hydrate one marker (no registry, no mountIsland). */
  activate?: MarkerActivate
  element?: HTMLElement | null
  priority?: string
  /**
   * The marker's own `preload` trigger. Only `interaction` changes what the guard
   * holds: its whole job is the FIRST tap, and a click that arrives while the marker
   * waits for one is the one event that has nowhere else to go.
   */
  preload?: string
  timeout?: number
  retries?: number
  resolve?: (value: unknown) => void
  reject?: (reason: unknown) => void
  /** Set once the task has been executed (or claimed by an early interaction). */
  started?: boolean
  /** Detaches the pre-hydration listeners an early interaction installed. */
  releaseEarly?: () => void
  /**
   * Drops a PARKED `manual` task when its marker leaves the document (F27). The task
   * holds its marker, and a DOM node holds its ancestors and its whole subtree, so a
   * task nobody woke and nobody dropped retained the discarded page.
   */
  releaseParked?: DeferredTriggerHandle
  /** The activation in flight — a second early event awaits it instead of racing it. */
  running?: Promise<void>
}

/**
 * What a compiled entry does to hydrate ONE marker: read props, load bridges, import
 * the island module and adopt the server markup. The scheduler owns WHEN; the entry
 * owns HOW.
 */
export type MarkerActivate = (element: HTMLElement, name: string) => Promise<unknown> | unknown

/**
 * Load an Island module dynamically.
 * @param name - Island name
 * @param loader - Dynamic import function (() => import(...))
 * @param config - priority / preload trigger / timeout / retries / element
 */
export async function loadIsland(
  name: string,
  loader: IslandLoaderFn,
  config: LoadIslandConfig = {},
): Promise<IslandInstance> {
  const {
    priority = 'medium',
    preload = 'immediate',
    timeout = 10000,
    retries = 3,
    element = null,
  } = config

  // Multi-instance (M1): a load for a DIFFERENT element mounts a new
  // instance; only a load for an element that already hosts this island reuses it.
  const instances = getInstancesByName(name)
  const existing = element ? instances.find((i) => i.el === element) : instances[0]
  if (existing) return existing

  // Create a deferred promise
  let resolve!: (value: IslandInstance) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<IslandInstance>((res, rej) => { resolve = res; reject = rej })

  // `LoadTask.resolve` speaks `unknown` because a compiled entry resolves with its
  // own context; this call site promises the instance `mountIsland` returns.
  const task: LoadTask = {
    name, loader, element, timeout, retries, reject,
    resolve: (value) => resolve(value as IslandInstance),
  }

  switch (preload) {
    case 'immediate':
      enqueue(task, priority)
      break
    case 'visible':
      setupVisibleTrigger(task, element)
      break
    case 'interaction':
      setupInteractionTrigger(task, element)
      break
    case 'idle':
      scheduleIdle(task)
      break
    case 'manual':
      // Developer calls hydrateManual() later
      parkManual(name, task)
      break
  }

  return promise
}

/**
 * Hydrate all Islands in the DOM (for initial page load).
 * Reads data-loomor-* attributes for configuration.
 *
 * `preload` alone decides WHEN an island enters the queue — a
 * non-`immediate` marker defers to its own trigger (visible / interaction / idle /
 * manual) instead of hydrating on the spot. `data-loomor-lazy` only says the module
 * itself is code-split; it never changes the trigger. Routing every trigger through
 * the same three helpers `loadIsland` uses keeps the two entry points identical.
 */
export function hydrateAllIslands(): void {
  ensureDevTools()
  if (typeof document === 'undefined') return
  // The budget is a PAGE decision and this is a page pass, so it adopts the manifest the
  // same way `scheduleFromMarkers` does. Without this, a hand-written page (islands
  // registered through `registerIsland`) ran the pump on `DEFAULT_HYDRATION_BUDGET` and
  // reported its overruns against 400 while `dev.hydrationBudget` said 900 — the dev line
  // then named a number the project never chose.
  adoptPageBudget()

  document.querySelectorAll<HTMLElement>('[data-loomor-island]').forEach((el) => {
    const name = el.getAttribute('data-loomor-island')
    if (!name || el.dataset.loomorHydrated === '1') return

    const priority = el.dataset.loomorPriority || 'medium'
    const preload = el.dataset.loomorPreload || 'immediate'
    const task: LoadTask = { name, element: el, priority }

    switch (preload) {
      case 'visible':
        setupVisibleTrigger(task, el)
        break
      case 'interaction':
        setupInteractionTrigger(task, el)
        break
      case 'idle':
        scheduleIdle(task)
        break
      case 'manual':
        parkManual(name, task)
        break
      default:
        enqueue(task, priority)
    }
  })
}

/**
 * Schedule hydration of every marker under `root` — the COMPILED path's scheduler
 * the server writes `data-loomor-priority` / `data-loomor-preload` /
 * `data-loomor-lazy` on the marker, this reads them, and the entry supplies what
 * "hydrate" means for a compiled island (`activate`).
 *
 * `preload` alone decides WHEN a marker enters the queue; `data-loomor-lazy` only
 * says the module is code-split and never changes the trigger. `priority` decides
 * the ORDER (`high` → `medium` → `low`) and the per-frame budget accounting.
 *
 * Returns a promise that resolves when every IMMEDIATE marker of this call has been
 * activated — that is the "page finished hydrating" boundary a soft navigation waits
 * for. Deferred markers (visible / interaction / idle / manual) are not awaited, by
 * definition: waiting for them would make a navigation block on a viewport.
 *
 * An interaction that arrives in a deferred marker's gap is not lost: `submit` and
 * `change` are captured, the marker is activated at once, and the event is
 * re-dispatched onto the hydrated DOM so the island's own listener sees it with the
 * real field values. An `interaction` marker also captures its
 * FIRST tap, because that click is the gesture its `focusin` trigger announced.
 */
export interface ScheduleOptions {
  root?: ParentNode | Document
  /**
   * Runs once per newly scheduled marker, BEFORE its trigger is installed. The
   * manifest-driven entry uses it to attach what must exist for the whole loading gap
   * (the pre-hydration event queue); the compiled entry has no use for it.
   *
   * One scheduler, two entries: the trigger strategy and the budget are the same on
   * both, only the module resolver differs (generated map vs page manifest).
   */
  prepare?: (element: HTMLElement, name: string) => void
}

/**
 * Apply the page's declared hydration budget, once per pass.
 *
 * `dev.hydrationBudget` is a PROJECT decision, so the scan carries it onto the page
 * manifest and this pass adopts it — both entries (`hydrateIslands` and a generated
 * entry) call the same scheduler, so there is one application point, not two. A page
 * that declares nothing keeps `DEFAULT_HYDRATION_BUDGET`, and a nonsensical value is
 * refused by the scan rather than arriving here.
 * @private
 */
function adoptPageBudget(): void {
  const declared = (globalThis as { __LOOMOR_PAGE_MANIFEST__?: { hydrationBudget?: unknown } })
    .__LOOMOR_PAGE_MANIFEST__?.hydrationBudget
  if (typeof declared !== 'number' || !Number.isFinite(declared) || declared < 1) return
  applyBudget(declared)
}

export function scheduleFromMarkers(
  activate: MarkerActivate,
  options: ScheduleOptions = {},
): Promise<void> {
  ensureDevTools()
  if (typeof document === 'undefined') return Promise.resolve()
  adoptPageBudget()
  const root = options.root || document
  const immediate: Promise<unknown>[] = []

  // A pass over the document is a PAGE. Anything the previous page deferred on — an
  // IntersectionObserver on a marker that no longer exists, an idle callback, a
  // pre-hydration submit guard — belongs to that page and is released here; otherwise
  // every soft navigation leaves one observer per un-hydrated marker behind.
  releaseDetachedTriggers(root)

  root.querySelectorAll<HTMLElement>('[data-loomor-island]').forEach((el) => {
    const name = el.getAttribute('data-loomor-island')
    if (!name || el.dataset.loomorHydrated === '1') return

    const priority = el.dataset.loomorPriority || 'medium'
    const preload = el.dataset.loomorPreload || 'immediate'
    const deferred = preload !== 'immediate'

    // Only IMMEDIATE tasks get a promise: a deferred task may never run this page
    // (a `<Show>`-hidden marker never intersects), and an unsettled promise would
    // leak. Nothing awaits the deferred ones by design.
    let resolve: ((value: unknown) => void) | undefined
    let reject: ((reason: unknown) => void) | undefined
    let promise: Promise<unknown> | null = null
    if (!deferred) {
      promise = new Promise<unknown>((res, rej) => { resolve = res; reject = rej })
      immediate.push(promise)
    }

    // Before the trigger, never after: a `prepare` that queues critical events has to
    // own the whole gap between the marker existing and the module finishing its
    // import. A failure here must not stop the marker from hydrating.
    if (options.prepare) {
      try {
        options.prepare(el, name)
      } catch (error: any) {
        reportError({ message: error?.message ?? String(error), islandId: name, phase: 'hydration' })
      }
    }

    const task: LoadTask = { name, element: el, priority, preload, activate, resolve, reject }
    // EVERY marker gets the guard, not only a deferred one: the gap between "scheduled"
    // and "handlers bound" includes the module import, and a submit that lands in it
    // used to reload the page with nothing sent. Tracked like every other deferred
    // trigger, so a guard on a marker the next page dropped does not outlive it.
    task.releaseEarly = trackDeferred(el, installEarlyActivation(el, task)).release

    switch (preload) {
      case 'visible':
        setupVisibleTrigger(task, el)
        break
      case 'interaction':
        setupInteractionTrigger(task, el)
        break
      case 'idle':
        scheduleIdle(task)
        break
      case 'manual':
        parkManual(name, task)
        break
      default:
        enqueue(task, priority)
    }
  })

  return immediate.length > 0
    ? Promise.all(immediate).then(() => undefined)
    : Promise.resolve()
}

/**
 * THE net for the window between "this marker exists" and "its handlers are bound".
 *
 * That window is the whole reason the scheduler owns a capture listener per marker: a
 * submit or a change that lands in it reaches nobody, and a form submit would reload
 * the page with the user's input on the floor. The guard holds the event, activates the
 * marker NOW, and replays it once the activation has SETTLED (handlers bound) — the
 * release used to happen before the module import, so the very gap the guard documented
 * was the one it left open.
 *
 * The replay is the platform's own algorithm, not a synthetic event:
 * `form.requestSubmit(submitter)` fires a real `submit` on the form, so
 *
 *   - a bound handler receives a genuine event (`$event.target` is the form, and
 *     `new FormData($event.target)` holds the typed values) and may `preventDefault()`;
 *   - a form with NO handler — the no-JS POST shape — still SUBMITS, because
 *     nothing cancels the event. `dispatchEvent(new Event('submit'))` looked equivalent
 *     and was measured not to be: it fires listeners but never runs the submission
 *     algorithm, so the native shape was swallowed inside the guard window.
 *
 * A CLICK is held only on an `interaction`-preloaded marker, where the click IS the
 * gesture that was supposed to hydrate it. On touch the order is `focusin` (which
 * starts the import) and then `click` a few milliseconds later, so the only click that
 * ever reaches an un-hydrated interaction marker is the FIRST TAP — measured on a
 * project whose button did nothing on the first tap and worked on the second, with
 * hydration 11.5 s behind. Holding it means the tap is delayed by the import it just
 * caused, instead of being thrown away. It is replayed with `el.click()` (the platform's
 * activation algorithm, so a link navigates and a submit button submits) rather than
 * `dispatchEvent(new MouseEvent('click'))`, which runs listeners and no default action.
 * Every other preload keeps its native click: `visible` and `idle` hydrate without a
 * gesture, and a click there is not the event the scheduler was waiting for.
 *
 * There is no pre-hydration EVENT QUEUE. One existed (`runtime/event-queue.ts`) and its
 * trigger, `data-event`, was written by no emitter — the queue was unreachable on
 * compiler output, and its replay called handlers as `(event, element)` while every
 * generated handler is `(ctx, …)`. The guard is the net; this comment is where that
 * decision lives so nobody re-adds a second mechanism.
 * @private
 */
function installEarlyActivation(element: HTMLElement, task: LoadTask): () => void {
  const types = task.preload === 'interaction'
    ? ['submit', 'change', 'click']
    : ['submit', 'change']
  /** Events held while the marker had no handlers, in arrival order. */
  const held: Array<{ type: string; target: EventTarget | null; submitter: EventTarget | null }> = []
  let released = false

  /** Replay one held event with the platform's own semantics. @private */
  const replay = ({ type, target, submitter }: (typeof held)[number]): void => {
    const node = (target as HTMLElement | null) ?? element
    if (type === 'submit') {
      const form = formOf(node)
      // A real re-submission: the handler runs if one is bound, and the form posts (or
      // validates, or navigates) exactly as the browser would have, if none is.
      if (form && typeof form.requestSubmit === 'function') {
        try {
          form.requestSubmit((submitter as HTMLElement | null) ?? undefined)
          return
        } catch {
          // A button that is not a submit control, or a detached form: fall through.
        }
      }
    }
    if (type === 'click') {
      // The platform's own activation: `el.click()` runs the target's listeners AND its
      // default action (navigate on an `<a>`, submit on a submit button), which is what
      // the tap was going to do. `dispatchEvent(new MouseEvent('click'))` looks
      // equivalent and only runs the listeners — a held tap on a link would do nothing.
      const el = node as HTMLElement & { click?: () => void }
      if (typeof el.click === 'function') {
        el.click()
        return
      }
    }
    node.dispatchEvent(new Event(type, { bubbles: true, cancelable: type === 'submit' || type === 'click' }))
  }

  const flush = (): void => {
    for (const entry of held.splice(0)) replay(entry)
  }

  const cleanup = (): void => {
    if (released) return
    released = true
    for (const type of types) element.removeEventListener(type, onEvent, true)
  }

  const onEvent = (event: Event): void => {
    // The default action is held BECAUSE the handler is not bound yet. `submit` needs
    // cancelling or the document navigates away mid-import; a deferred `change` is
    // harmless to cancel but is replayed just the same.
    event.preventDefault()
    event.stopPropagation()
    held.push({
      type: event.type,
      target: event.target,
      submitter: (event as SubmitEvent).submitter ?? null,
    })
    // The early interaction CLAIMS the task: the pump and any manual trigger must not
    // see it as still waiting while the activation it just caused is running.
    const pending = priorityBuckets.high.indexOf(task) >= 0
      || priorityBuckets.medium.indexOf(task) >= 0
      || priorityBuckets.low.indexOf(task) >= 0
    if (pending) dropTask(task)
    forgetManual(task.name, task)
    // A second event while the first activation runs must not start another one: it
    // waits for the same promise and is replayed after it, in order.
    void executeTask(task).then(flush, flush)
  }

  for (const type of types) element.addEventListener(type, onEvent, true)
  return cleanup
}

/** The form a submit targets: the target itself, or its container (a button). @private */
function formOf(node: HTMLElement | null): HTMLFormElement | null {
  if (!node) return null
  if (String(node.tagName).toUpperCase() === 'FORM') return node as unknown as HTMLFormElement
  const closest = (node as HTMLElement & { closest?: (selector: string) => Element | null }).closest
  return typeof closest === 'function' ? (closest.call(node, 'form') as HTMLFormElement | null) : null
}

/** Remove one queued task from whichever bucket holds it. @private */
function dropTask(task: LoadTask): void {
  for (const bucket of [priorityBuckets.high, priorityBuckets.medium, priorityBuckets.low]) {
    const at = bucket.indexOf(task)
    if (at >= 0) bucket.splice(at, 1)
  }
}

/**
 * Manually hydrate every marker of one island name.
 *
 * The parked tasks are a LIST: two markers of one island (a drawer per row, a card per
 * column) are two deferred tasks, and a name-keyed single slot hydrated only whichever
 * registered last. The manifest entry used to fix this with its own by-name list; with
 * one scheduler there is one list.
 */
export function hydrateManual(name: string): Promise<void> {
  const tasks = manualTasks.get(name)
  if (!tasks || tasks.length === 0) return Promise.resolve()
  manualTasks.delete(name)
  // The queue is no longer the owner: a flushed task must not stay in the deferred
  // registry holding its marker (F27). `stop`, not `release` — the hydration it was
  // parked for is what happens next.
  for (const task of tasks) {
    task.releaseParked?.stop()
    task.releaseParked = undefined
  }
  // Every instance of the name, and the promise waits for all of them: a caller that
  // triggers a drawer and then measures the DOM needs the hydration to be done, not
  // merely started (the manifest entry's `hydrateIsland` used to resolve before).
  return Promise.all(tasks.map((task) => executeTask(task))).then(() => undefined)
}

/** Park one `preload="manual"` task under its name. @private */
function parkManual(name: string, task: LoadTask): void {
  const tasks = manualTasks.get(name)
  if (tasks) tasks.push(task)
  else manualTasks.set(name, [task])
  // F27 (desk report, 40 soft loops `/forms ↔ /forms/f-main/edit`): a parked task that
  // was never woken kept `task.element` — its marker — and holding a node holds its
  // ancestors, so ONE DISCARDED PAGE PER VISIT stayed alive (+40 `<main>`, +2,000 rows,
  // +120,954 nodes, ≈3,024 objects/cycle; with the queue drained by hand: 0/0/0). No
  // teardown door could free it: `destroyIsland` only runs for islands that were
  // instantiated, and a parked marker never is.
  //
  // So the task joins the same registry every other deferred trigger uses: the page
  // boundary (`releaseDetachedTriggers`) already drops whatever marker left the
  // document, and `releaseDetachedTriggers` runs at the start of every scheduling pass
  // AND after every soft swap (`runtime/navigation.ts`). A task with no element holds no
  // DOM and is left parked — that is the imperative `loadIsland(..., { preload: 'manual' })`
  // shape, where "detached" says nothing.
  if (task.element) task.releaseParked = trackDeferred(task.element, () => forgetManual(task.name, task))
}

/** Remove one task (it was claimed or released), keeping its siblings parked. @private */
function forgetManual(name: string, task: LoadTask): void {
  task.releaseParked?.stop()
  task.releaseParked = undefined
  const tasks = manualTasks.get(name)
  if (!tasks) return
  const at = tasks.indexOf(task)
  if (at >= 0) tasks.splice(at, 1)
  if (tasks.length === 0) manualTasks.delete(name)
}

// ──────────────────────────────────────────────
// Internal
// ──────────────────────────────────────────────

const priorityBuckets: Record<HydrationPriority, LoadTask[]> = {
  high: [] as any[],
  medium: [] as any[],
  low: [] as any[],
}

const manualTasks = new Map<string, LoadTask[]>()
let isProcessing = false

/**
 * Hydration budget: how much an island's hydration may cost before the
 * pump yields to the next frame, so a page full of islands damages
 * time-to-interactive less.
 *
 * The UNIT is the island's DOM-node WEIGHT (see `hydrationWeight`), not a raw island
 * count and not a binding count. Binding count is a compile-time template figure that
 * ignores loops (`<For>` binds per ITEM), branches and later-built content, so it
 * diverges from real work; node weight is measured from the marker at hydration time
 * and grows with the data exactly as the work does. Values are a policy knob, not a
 * correctness bound — a bigger page simply takes more frames. An island is NEVER
 * split across a yield: the pump always hydrates at least one island per
 * frame, even if that island alone outweighs the budget.
 */
const DEFAULT_HYDRATION_BUDGET = 400 // DOM nodes hydrated per frame
let perFrameNodeBudget = DEFAULT_HYDRATION_BUDGET

/** Test/instrumentation counters for the scheduling contract. */
const hydrationStats = { frames: 0, hydrated: 0, nodes: 0, overBudget: 0, byPriority: { high: 0, medium: 0, low: 0 } as Record<HydrationPriority, number> }

/** One element over the per-frame budget, reported once. */
type BudgetWarning = { island: string; weight: number; budget: number }
let overBudgetReported = new WeakSet<Element>()

/** Lower/raise the per-frame hydration budget (DOM-node weight per frame). */
export function setHydrationBudget(nodesPerFrame: number): void {
  applyBudget(nodesPerFrame)
}

/**
 * Set the per-frame budget, and keep the dev record honest about WHICH budget it
 * describes.
 *
 * `__LOOMOR_DEV__.hydrationBudget` is a per-pass record — `{ budget, count, islands,
 * worst }` — and `worst` is a comparison, so its rows are only meaningful against ONE
 * budget. The record used to be created once (`||=`) with the budget in force at the
 * first overrun and never touched again, while `adoptPageBudget()` re-reads the page
 * manifest on EVERY pass: in a dev session that moved between pages declaring 900 and
 * 400, the overlay kept reporting the first page's number beside the second page's
 * rows, and nothing said which was which. A budget change now starts a new record, so
 * the number and the rows it describes always belong to the same pass.
 *
 * The record is created on demand by `reportBudgetOverrun`; this only discards one that
 * a superseded budget wrote.
 */
function applyBudget(nodesPerFrame: number): void {
  const next = Math.max(1, Math.floor(nodesPerFrame) || 1)
  if (next === perFrameNodeBudget) return
  perFrameNodeBudget = next
  if (typeof window === 'undefined') return
  const dev = (window as any).__LOOMOR_DEV__
  if (dev?.hydrationBudget) dev.hydrationBudget = { budget: next, count: 0, islands: [], worst: null }
}

/** The scheduling counters — frames (yields), islands hydrated, weight, over-budget islands, per-priority totals. */
export function getHydrationStats() {
  return {
    perFrameBudget: perFrameNodeBudget,
    frames: hydrationStats.frames,
    hydrated: hydrationStats.hydrated,
    nodes: hydrationStats.nodes,
    overBudget: hydrationStats.overBudget,
    byPriority: { ...hydrationStats.byPriority },
  }
}

/**
 * Dev-only budget report: an island heavier than one frame's budget
 * is legal (it is never split), but the author should know the page pays that cost
 * up front. Reported ONCE per marker, recorded in `__LOOMOR_DEV__.hydrationBudget`
 * so a dev overlay can read it, and counted in `getHydrationStats().overBudget`.
 * Production builds warn about nothing.
 */
function reportBudgetOverrun(element: HTMLElement | null | undefined, name: string, weight: number): void {
  if (!isDev() || !element || weight <= perFrameNodeBudget || overBudgetReported.has(element)) return
  overBudgetReported.add(element)

  const warning: BudgetWarning = { island: name, weight, budget: perFrameNodeBudget }
  hydrationStats.overBudget++

  if (typeof window !== 'undefined') {
    const dev = ((window as any).__LOOMOR_DEV__ ||= {})
    const budget = (dev.hydrationBudget ||= { budget: perFrameNodeBudget, count: 0, islands: [], worst: null })
    budget.count++
    budget.islands.push(warning)
    if (!budget.worst || weight > budget.worst.weight) budget.worst = warning
  }

  console.warn(
    `[Loomor] hydration budget: island "${name}" weighs ${weight} DOM nodes, over the ` +
    `${perFrameNodeBudget}-node per-frame budget. It still hydrates in one piece.`,
  )
}

/**
 * The hydration weight of one island marker: itself plus the DOM elements it owns.
 * Elements inside a NESTED island boundary are excluded — those belong to the nested
 * island's own task and are charged when it hydrates.
 */
function hydrationWeight(el?: HTMLElement | null): number {
  if (!el || typeof el.querySelectorAll !== 'function') return 1
  let weight = 1
  for (const node of Array.from<any>(el.querySelectorAll('*'))) {
    let owner: any = node.parentNode
    let nested = false
    while (owner && owner !== el) {
      if (owner.nodeType === 1 && typeof owner.getAttribute === 'function' && owner.getAttribute('data-loomor-island')) { nested = true; break }
      owner = owner.parentNode
    }
    if (!nested) weight++
  }
  return weight
}

/** Drop every queued task and reset the counters (tests only). */
export function resetIslandLoaderForTests(): void {
  priorityBuckets.high.length = 0
  priorityBuckets.medium.length = 0
  priorityBuckets.low.length = 0
  manualTasks.clear()
  isProcessing = false
  pumpScheduled = false
  applyBudget(DEFAULT_HYDRATION_BUDGET)
  hydrationStats.frames = 0
  hydrationStats.hydrated = 0
  hydrationStats.nodes = 0
  hydrationStats.overBudget = 0
  hydrationStats.byPriority = { high: 0, medium: 0, low: 0 }
  overBudgetReported = new WeakSet<Element>()
  for (const entry of [...deferredReleases]) entry.release()
}

let pumpScheduled = false

function enqueue(task: LoadTask, priority: string = 'medium'): void {
  priorityBuckets[normalizePriority(priority)].push(task)
  schedulePump()
}

/**
 * Start the pump on a microtask instead of inline. Every synchronous enqueue in
 * the same tick (the whole `hydrateAllIslands` pass) therefore lands in its bucket
 * BEFORE the first task is dispatched — otherwise the first marker always hydrates
 * first, whatever its priority, and the `high → medium → low` contract is silently
 * violated by whichever marker happened to be first in the document.
 */
function schedulePump(): void {
  if (isProcessing || pumpScheduled) return
  pumpScheduled = true
  queueMicrotask(() => {
    pumpScheduled = false
    if (!isProcessing && hasQueuedTasks()) void processQueue()
  })
}

async function processQueue(): Promise<void> {
  if (isProcessing) return
  isProcessing = true
  let lowPriorityDelayElapsed = false
  let nodesThisFrame = 0

  try {
    while (hasQueuedTasks()) {
      const level = nextPriority()
      if (!level) continue

      // Low: brief delay ('idle' is a preload trigger, never a priority).
      // Re-select after yielding: higher-priority work may have arrived while waiting.
      if (level === 'low' && !lowPriorityDelayElapsed) {
        await delay(100)
        lowPriorityDelayElapsed = true
        nodesThisFrame = 0 // the delay is a frame boundary of its own
        // The window is NOT re-armed when higher-priority work arrived meanwhile. It used
        // to be, and a page whose medium bucket never stayed empty for 100ms — a 50/s
        // tick enqueues one every 20ms — reset the flag on every pass, so a
        // `priority="low"` island waited forever while medium tasks hydrated around it
        // (F11: 25s, `scrollIntoView`, zero mutations). Priority still orders every
        // iteration through `nextPriority()`; the delay is bounded to one window.
        continue
      }

      // Per-frame budget: yield once this frame's WEIGHT is spent. An
      // island is never split across the yield, so the first island of a frame is
      // always hydrated (`nodesThisFrame > 0` guard) however heavy it is. The
      // priority is RE-selected after the yield, so work that arrived meanwhile is
      // never starved by the tasks already in the queue.
      const weight = hydrationWeight(priorityBuckets[level][0]?.element)
      if (nodesThisFrame > 0 && nodesThisFrame + weight > perFrameNodeBudget) {
        nodesThisFrame = 0
        await nextFrame()
        continue
      }

      const task = priorityBuckets[level].shift()
      if (task) {
        reportBudgetOverrun(task.element, task.name, weight)
        await executeTask(task)
        nodesThisFrame += weight
        hydrationStats.nodes += weight
        hydrationStats.hydrated++
        hydrationStats.byPriority[level]++
      }
    }
  } finally {
    isProcessing = false
    // Close the enqueue/idle race: work added as the current pump was finishing
    // must not remain stranded behind an already-true processing flag.
    if (hasQueuedTasks()) schedulePump()
  }
}

/** Resolve on the next frame — rAF when present, a macrotask otherwise. */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    hydrationStats.frames++
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve())
    else setTimeout(resolve, 0)
  })
}

function hasQueuedTasks(): boolean {
  return priorityBuckets.high.length > 0
    || priorityBuckets.medium.length > 0
    || priorityBuckets.low.length > 0
}

function nextPriority(): HydrationPriority | null {
  if (priorityBuckets.high.length > 0) return 'high'
  if (priorityBuckets.medium.length > 0) return 'medium'
  if (priorityBuckets.low.length > 0) return 'low'
  return null
}

async function executeTask(task: LoadTask): Promise<void> {
  // One task, one activation: an early interaction claims the task, and the pump (or
  // a visible trigger) must not activate the same marker a second time. A caller that
  // arrives during an activation gets THAT promise, never a second run — the guard's
  // replay hangs off it, so a submit landing mid-import is replayed after the import.
  if (task.started) return task.running
  task.started = true

  const run = async (): Promise<void> => {
    const { name, loader, element, timeout = 10000, retries = 3 } = task

    try {
      // Compiled path: the entry owns what hydrating a marker means.
      if (task.activate) {
        const instance = await task.activate(element as HTMLElement, name)
        if (task.resolve) task.resolve(instance)
        return
      }

      // If there's a loader, import the module
      if (loader) {
        const module = await loadWithRetry(loader, timeout, retries) as { default?: IslandConfig } | null
        if (module && module.default) {
          registerIsland({ ...module.default, name } as IslandConfig)
        }
      }

      // Mount
      if (element) {
        const instance = mountIsland(name, element)
        if (task.resolve) task.resolve(instance)
      }
    } catch (error: any) {
      // One failure, one line: a computed (or a handler) that already reported itself keeps
      // its own attributed sentence, and the caller still gets the rejection (F36).
      if (reloadOnceForFailedChunk(error)) return
      if (!wasErrorReported(error)) {
        reportError({ message: (error as Error).message, islandId: name, phase: 'hydration' })
      }
      if (task.reject) task.reject(error)
    } finally {
      // Released AFTER the handlers are bound, on both outcomes: a failure has no
      // handler to guard for either, and the guard must not outlive its task.
      task.releaseEarly?.()
    }
  }

  task.running = run()
  return task.running
}

/**
 * A chunk that answers 404 after a deploy leaves the island dead on retries alone: retry
 * loads the same URL. Reload the page once (sessionStorage guards a loop); the next boot
 * asks for the new document's URLs. Returns true when a reload was started.
 */
function reloadOnceForFailedChunk(error: any): boolean {
  const message = String((error && error.message) || error || '')
  if (!/Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Loading chunk|Module load timeout/i.test(message)) return false
  try {
    if (typeof window === 'undefined' || typeof location === 'undefined' || typeof sessionStorage === 'undefined' || typeof location.reload !== 'function') return false
    const key = `loomor:chunk-reload:${location.pathname}`
    if (sessionStorage.getItem(key)) return false
    sessionStorage.setItem(key, '1')
    location.reload()
    return true
  } catch { return false }
}

async function loadWithRetry(loader: IslandLoaderFn, timeout: number, retries: number): Promise<unknown> {
  let lastError: unknown
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      return await Promise.race([
        loader(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Module load timeout')), timeout),
        ),
      ])
    } catch (error: any) {
      lastError = error
      if (attempt < retries - 1) {
        await delay(Math.pow(2, attempt) * 1000)
      }
    }
  }
  throw lastError
}

function setupVisibleTrigger(task: LoadTask, element?: HTMLElement | null): void {
  if (!element || typeof IntersectionObserver === 'undefined') {
    enqueue(task, task.priority || 'medium')
    return
  }

  // `tracked` is assigned right after the observer exists; the callback can only run
  // on a later task, never during construction.
  let tracked: DeferredTriggerHandle | null = null
  const observer = new IntersectionObserver(
    (entries) => {
      if (entries[0]?.isIntersecting) {
        tracked?.release()
        enqueue(task, task.priority || 'medium')
      }
    },
    { threshold: 0.1, rootMargin: '50px' },
  )
  tracked = trackDeferred(element, () => observer.disconnect())
  observer.observe(element)
}

function setupInteractionTrigger(task: LoadTask, element?: HTMLElement | null): void {
  if (!element) { enqueue(task, task.priority || 'medium'); return }

  // The DECLARED priority carries over to the queued task; a marker with no priority
  // stays medium.
  let tracked: DeferredTriggerHandle | null = null
  const load = (): void => {
    tracked?.release()
    enqueue(task, task.priority || 'medium')
  }
  const off = (): void => {
    element.removeEventListener('mouseenter', load)
    element.removeEventListener('focusin', load)
  }
  element.addEventListener('mouseenter', load, { once: true })
  element.addEventListener('focusin', load, { once: true })
  tracked = trackDeferred(element, off)
}

function scheduleIdle(task: LoadTask): void {
  // preload='idle': wait for browser idle, then enqueue at the declared priority
  let tracked: DeferredTriggerHandle | null = null
  // The release must work where `cancelIdleCallback` does not exist (a probe may stub
  // only the request half). A flag the callback itself honours makes the release
  // independent of the API.
  let cancelled = false
  const enqueueIdle = (): void => {
    tracked?.stop()
    if (cancelled) return
    enqueue(task, task.priority || 'medium')
  }
  if (typeof requestIdleCallback !== 'undefined') {
    const handle: any = requestIdleCallback(enqueueIdle, { timeout: 5000 })
    tracked = trackDeferred(task.element, () => {
      cancelled = true
      if (typeof cancelIdleCallback === 'function') cancelIdleCallback(handle as number)
    })
  } else {
    const timer = setTimeout(enqueueIdle, 2000)
    tracked = trackDeferred(task.element, () => {
      cancelled = true
      clearTimeout(timer)
    })
  }
}

/**
 * Deferred triggers of the current page: (marker → how to release it). A soft
 * navigation replaces the document, so a trigger whose marker is gone is dead weight
 * — an observer still watching a detached node, an idle callback for a page nobody
 * sees, a submit guard on a form that no longer exists.
 *
 * The set is per MODULE, not per pass, because the thing being tracked outlives the
 * pass that created it: a visible marker may still be waiting when the next pass runs.
 * @private
 */
const deferredReleases = new Set<{ element: any; release: () => void }>()

interface DeferredTriggerHandle {
  /** Stop tracking WITHOUT running the cleanup (the trigger fired by itself). */
  stop: () => void
  /** Stop tracking AND run the cleanup (page replaced, task claimed). */
  release: () => void
}

/** Track one deferred trigger. @private */
function trackDeferred(element: any, cleanup: () => void): DeferredTriggerHandle {
  const entry: { element: any; release: () => void } = { element, release: () => {} }
  const release = (): void => {
    deferredReleases.delete(entry)
    cleanup()
  }
  entry.release = release
  deferredReleases.add(entry)
  return { stop: () => { deferredReleases.delete(entry) }, release }
}

/** Is `el` still inside `anchor`? `isConnected` when the DOM has it, else the parent walk. @private */
function isAttached(el: any, anchor: any): boolean {
  if (!el || !anchor) return false
  if (typeof el.isConnected === 'boolean') return el.isConnected
  let node = el
  while (node) {
    if (node === anchor) return true
    node = node.parentNode
  }
  return false
}

/**
 * Page boundary: release every deferred trigger whose marker left the document.
 *
 * Called at the start of every scheduling pass (a pass over the document IS a page) and
 * right after a soft swap by `runtime/navigation.ts` — the destination may bring no entry
 * of its own, and then no pass runs at all. A parked `manual` task is in the same set
 * (F27): its marker dying with the page is what releases the task and the page with it.
 * @internal
 */
export function releaseDetachedTriggers(root: ParentNode | Document): void {
  const anchor: any = (root as any) === document ? (document as any).documentElement : root
  for (const entry of [...deferredReleases]) {
    if (isAttached(entry.element, anchor)) continue
    entry.release()
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
