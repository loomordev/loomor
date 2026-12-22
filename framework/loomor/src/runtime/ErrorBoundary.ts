// Error Boundaries for Loomor
// PMR-compliant: Island = natural error boundary, static scope, atomic fallback
// Error phases: render|effect|bridge|hydration — the ONLY four values

import { LoomorError } from './errors.js'
import { reportError } from './RuntimeAPI.js'

/** Max AUTOMATIC retries per boundary; beyond this only manual retry. */
const MAX_AUTO_RETRIES = 3

/**
 * How many failures ONE boundary handles between resets.
 *
 * Separate from the retry budget above, and not a second spelling of it: a retry is a
 * recovery ATTEMPT, a failure is the fact being counted. Without this cap a boundary
 * whose region fails on every update rebuilt its arm and reported again for ever — the
 * loop the retry guard was meant to stop, reached through a path it does not watch.
 */
const MAX_ERROR_COUNT = 100

/** The only four phase values platform-wide. */
export type ErrorPhase = 'render' | 'effect' | 'bridge' | 'hydration'

/**
 * ──────────────────────────────────────────────
 * Error Data Structure
 * ──────────────────────────────────────────────
 */

/** Extra facts a boundary records next to the failure. */
export interface ErrorContext {
  props?: Record<string, unknown>
  state?: Record<string, unknown>
  action?: string
  [key: string]: unknown
}

/** The standardized report every boundary and the platform channel speak. */
export interface ErrorReport {
  island: string
  phase: ErrorPhase
  error: Error
  timestamp: number
  context: ErrorContext
}

/** What `reportToBoundary` accepts — a full report or a runtime error info object. */
export interface ErrorReportInput {
  island?: string
  islandId?: string
  phase?: ErrorPhase
  error?: Error | string
  message?: string
  timestamp?: number
  context?: ErrorContext
  [key: string]: unknown
}

/**
 * Creates a standardized error report.
 * @param island - Island name
 * @param phase - Error phase
 * @param error - Error object or message
 * @param context - Optional context
 */
export function createErrorReport(
  island: string,
  phase: ErrorPhase,
  error: unknown,
  context: ErrorContext = {},
): ErrorReport {
  return {
    island,
    phase,
    error: error instanceof Error ? error : new Error(String(error)),
    timestamp: Date.now(),
    context: {
      props: context.props || {},
      state: context.state || {},
      action: context.action || '',
      ...context,
    },
  }
}

/**
 * ──────────────────────────────────────────────
 * ErrorBoundary
 * ──────────────────────────────────────────────
 */

const boundaryRegistry = new Map<string, ErrorBoundary>()

export interface ErrorBoundaryConfig {
  /** Unique scope ID. */
  scopeId?: string
  /** The authored `<ErrorBoundary name>` — what a report names. */
  name?: string
  /** The island that owns the boundary, so a report lands on its channel. */
  islandId?: string
  /** Fallback render function (or a fixed string). */
  fallback?: ((report: ErrorReport | null) => string) | string
  /** Custom error handler. */
  onError?: ((report: ErrorReport, boundary: ErrorBoundary) => void) | null
  /** DOM element to wrap immediately. */
  element?: Element
  /**
   * How many failures this boundary handles before it becomes terminal (`reset()`
   * starts a fresh budget). Default `MAX_ERROR_COUNT` (100).
   */
  maximumErrorCount?: number
}

/**
 * What a boundary OWNS when the compiler builds one `<ErrorBoundary>` group:
 * the nodes it mounted, and the builder for its `#fallback` arm.
 *
 * The element API above (`wrap()` + `innerHTML`) predates the compiler group and
 * cannot serve it: a group emits no element of its own, so there is no `innerHTML`
 * to replace, and the fallback arm is generated DOM (with bindings), not a string.
 * Both surfaces live in THIS file so a failure has exactly one meaning platform-wide
 * build the report, name the boundary, then put the fallback where the
 * failed subtree was.
 */
export interface ErrorBoundaryGroupConfig extends ErrorBoundaryConfig {
  /**
   * Builds the `#fallback` arm's nodes (called again for a later failure).
   *
   * The failure's `Error` is the argument: the arm is generated code whose only way
   * to tell the visitor anything about the failure is the value the boundary caught
   * Null when the arm is built before a failure, or after a recovery.
   */
  buildFallback?: ((error?: Error | null) => Node | null) | null
  /** The region's anchor pair, when the server wrote one (an SSR page). */
  region?: { start: Node, end: Node } | null
}

export class ErrorBoundary {
  scopeId: string
  name: string
  islandId: string | undefined
  fallback: ((report: ErrorReport | null) => string) | string
  onError: ((report: ErrorReport, boundary: ErrorBoundary) => void) | null
  state: 'active' | 'errored' | 'recovering'
  _error: ErrorReport | null
  _element: Element | null
  _originalContent: string | null
  _autoRetries: number
  /** Failures handled since the last recovery or `reset()` — the budget, not a log. */
  _failureCount: number
  maximumErrorCount: number
  /** True once `E_BOUNDARY_FAILURE_LIMIT` was reported: the claim is made once. */
  _limitReported: boolean
  /** The nodes this boundary mounted (empty until the group adopts them). */
  _nodes: Node[]
  /** The generated `#fallback` builder, registered before the group is built. */
  _buildFallback: ((error?: Error | null) => Node | null) | null
  /** The `<!--loomor:boundary:…-->` pair, when the region came from server markup. */
  _region: { start: Node, end: Node } | null

  constructor(config: ErrorBoundaryGroupConfig = {}) {
    this.scopeId = config.scopeId || `boundary-${Date.now()}`
    this.name = config.name || this.scopeId
    this.islandId = config.islandId
    this.fallback = config.fallback || ((): string => '<div>An error occurred</div>')
    this.onError = config.onError || null
    this.state = 'active' // active | errored | recovering
    this._error = null
    this._element = null
    this._originalContent = null
    this._autoRetries = 0
    this._failureCount = 0
    this.maximumErrorCount = typeof config.maximumErrorCount === 'number' && config.maximumErrorCount > 0
      ? config.maximumErrorCount
      : MAX_ERROR_COUNT
    this._limitReported = false
    this._nodes = []
    this._buildFallback = config.buildFallback || null
    this._region = config.region || null

    boundaryRegistry.set(this.scopeId, this)
  }

  /**
   * Register the builder for the group's `<Template #fallback>` arm.
   * The compiler hands in a generated function, so the arm's own bindings exist
   * exactly when the arm does — and a failure that arrives later (an update, a
   * bridge write) can render the same arm again instead of reporting into silence.
   */
  setFallback(build: (error?: Error | null) => Node | null): void {
    this._buildFallback = build
  }

  /**
   * Remember the region's anchor pair, when the server wrote one (`hydrateSSR` adopts
   * between `<!--loomor:boundary:…-->` and `<!--loomor:/boundary:…-->`).
   *
   * An adopted node list is a snapshot: a NESTED boundary that fails later inserts its
   * own arm into the region, and the outer list never learns about that node — so the
   * outer swap would leave the inner arm on screen while claiming the whole region
   * failed. The anchor pair is the region itself, read at swap time.
   */
  setRegion(start: Node, end: Node): void {
    this._region = { start, end }
  }

  /**
   * Remember the nodes this group mounted, so a failure AFTER the mount can put the
   * fallback in their place. Called with the group's `childNodes` right after the
   * subtree is complete — a half-built subtree is never adopted.
   */
  adopt(nodes: ArrayLike<Node> | null | undefined): void {
    const adopted: Node[] = []
    if (nodes) {
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i]
        if (node) adopted.push(node)
      }
    }
    this._nodes = adopted
  }

  /**
   * Run ONE generated step — the group's mount body, or an update operation whose
   * target lives under this boundary — and turn a throw into a boundary failure.
   *
   * This is the whole point of the runtime owning the mechanism: before, the mount
   * body had its own `try/catch` in generated code and an update had none, so a
   * computed that threw on a later frame killed every sibling write and left the
   * region showing stale markup (the fallback takes the subtree's place in every phase, not just the first one).
   * The PHASE is what the step is: the group's build and an update of its DOM are
   * `render`, while authored code that reacts to a change (`effects.*.onUpdate`) is
   * `effect` — the same failure through a boundary, named by the phase
   * it happened in.
   * @param phase - The report's phase (default `render`)
   * @returns true when the step completed
   */
  attempt(run: () => void, phase: ErrorPhase = 'render'): boolean {
    try {
      run()
      return true
    } catch (error) {
      this.fail(error, phase)
      return false
    }
  }

  /** The fallback arm's nodes, built once per call. Null when no arm was declared. */
  mountFallback(): Node | null {
    return this._buildFallbackNode()
  }

  /**
   * Report that the failure budget is spent — once, on the boundary that spent it.
   *
   * The same channel `E_BOUNDARY_RETRY_EXHAUSTED` uses, so a boundary that stopped
   * handling failures is not silent: it is a code the app (and the devtools overlay)
   * can branch on, not an invisible decision inside the runtime.
   */
  _reportFailureLimit(): void {
    if (this._limitReported) return
    this._limitReported = true
    const limit = new LoomorError(
      'E_BOUNDARY_FAILURE_LIMIT',
      `ErrorBoundary '${this.name}' handled ${this.maximumErrorCount} failures without a reset; it keeps its last fallback instead of repeating the report.`,
      { name: this.name, count: this.maximumErrorCount },
    )
    console.error(`[Loomor:E_BOUNDARY_FAILURE_LIMIT] ${limit.message}`)
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent('loomor:error', {
        detail: { code: limit.code, message: limit.message, phase: 'render' },
      }))
    }
  }

  /**
   * Report a failed step and, when the region is already in the DOM, replace it with
   * the fallback arm. During the mount the group has not been adopted yet, so the
   * generated `else` branch appends `mountFallback()` itself — nothing is built twice.
   */
  fail(error: unknown, phase: ErrorPhase = 'render'): void {
    // At the cap the boundary is TERMINAL: the arm it already shows stays, and later
    // failures are neither rebuilt nor re-reported — repeating them IS the loop the
    // budget exists to stop. `_reportFailureLimit()` is how the cap becomes visible.
    if (this._failureCount >= this.maximumErrorCount) {
      this._reportFailureLimit()
      return
    }
    this._failureCount += 1

    const report = createErrorReport(this.name, phase, error, {
      island: this.islandId,
      action: this.scopeId,
    })
    // The island error channel, not a private console line: a boundary failure is
    // the same kind of fact as any other render failure.
    reportError({
      message: `<ErrorBoundary name="${this.name}"> failed: ${report.error.message}`,
      islandId: this.islandId,
      phase,
    })

    this.state = 'errored'
    this._error = report

    if (this.onError) {
      try {
        this.onError(report, this)
      } catch {
        /* an error handler must not become a second error */
      }
    }

    if (this._nodes.length > 0 || this._region) this._swapToFallback()
  }

  /**
   * Build the `#fallback` arm; a throwing arm yields nothing rather than rethrowing.
   * The arm receives the error the boundary holds, so `{{ error.message }}` in an arm
   * is the failure that put it there — the parameter Marko's `<@catch|err|>` spells.
   */
  _buildFallbackNode(): Node | null {
    if (!this._buildFallback) return null
    try {
      return this._buildFallback(this._error ? this._error.error : null)
    } catch {
      return null
    }
  }

  /**
   * Replace the adopted region nodes with a freshly built fallback arm.
   *
   * The adoption list can hold nodes a NESTED boundary already took out: that
   * boundary's swap removed exactly its own region, and the outer list still names
   * those nodes. Anchoring on `_nodes[0]` therefore found a DETACHED node whenever
   * the inner area failed first, `parentNode` was null, and the outer fallback never
   * appeared — the outer failure was reported and its stale markup stayed on screen.
   * The swap anchors on the first adopted node still in the document, and removes
   * what is still attached to that parent.
   */
  _swapToFallback(): void {
    const fallback = this._buildFallbackNode()
    if (!fallback) return
    // An anchored region is read from the document, not from the adopted snapshot: the
    // nodes between the anchors ARE the region, including an arm a nested boundary put
    // there after the adoption. No anchors (a client-built group) → the snapshot, and
    // the first node still attached anchors the insertion.
    if (this._region) {
      const { start, end } = this._region
      const parent = start.parentNode
      // Both anchors must still be children of the SAME parent: a `<Portal>` move (or an
      // outer swap that took the start anchor) leaves them apart, and inserting before
      // an `end` that is no longer a child here would throw inside the failure path.
      if (!parent || end.parentNode !== parent) return
      // Empty the region first, then put the arm where its content was — inserting the
      // arm first would put it inside the range the removal loop is about to clear.
      let node = start.nextSibling
      while (node && node !== end) {
        const next = node.nextSibling
        parent.removeChild(node)
        node = next
      }
      parent.insertBefore(fallback, end)
      this._nodes = []
      return
    }
    let anchor: Node | null = null
    for (const node of this._nodes) {
      if (node.parentNode) { anchor = node; break }
    }
    const parent = anchor?.parentNode
    if (!anchor || !parent) return
    parent.insertBefore(fallback, anchor)
    for (const node of this._nodes) {
      if (node.parentNode === parent) parent.removeChild(node)
    }
    // The region is the fallback now; a second failure has nothing left to swap.
    this._nodes = []
  }

  /** Wrap an element with this boundary. */
  wrap(el: Element): void {
    this._element = el
    this._originalContent = el.innerHTML
  }

  /** Handle an error within this boundary. */
  handleError(error: ErrorReportInput | Error | string): void {
    // The element API spends the same budget as `fail()`: one boundary, one cap.
    if (this._failureCount >= this.maximumErrorCount) {
      this._reportFailureLimit()
      return
    }
    this._failureCount += 1

    const asReport = error as ErrorReportInput
    const report: ErrorReport = asReport && typeof asReport === 'object' && 'island' in asReport && asReport.island
      ? {
        island: asReport.island,
        phase: (asReport.phase || 'render') as ErrorPhase,
        error: asReport.error instanceof Error ? asReport.error : new Error(String(asReport.error ?? '')),
        timestamp: asReport.timestamp ?? Date.now(),
        context: asReport.context ?? {},
      }
      : createErrorReport(
        this.scopeId,
        'render',
        (asReport as { message?: string })?.message || error,
        {},
      )

    console.error(`[Loomor Error] ${this.scopeId}:`, report.error?.message || report)

    this.state = 'errored'
    this._error = report

    // Custom error handler
    if (this.onError) {
      try { this.onError(report, this) }
      catch { /* ignore */ }
    }

    // Mount fallback
    if (this._element) {
      this._mountFallback()
    }
  }

  /** Mount fallback content. */
  _mountFallback(): void {
    if (!this._element) return
    try {
      const html = typeof this.fallback === 'function'
        ? this.fallback(this._error)
        : String(this.fallback)
      this._element.innerHTML = html
    } catch {
      this._element.innerHTML = '<div>Error: Failed to render fallback</div>'
    }
  }

  /**
   * Attempt to recover by restoring the element's original markup.
   *
   * Only the ELEMENT API (a boundary created with `wrap(el)`) keeps that snapshot.
   * A compiled group has no such snapshot: a mounted group builds its nodes once and
   * does not keep the builder, and a hydrated group adopted the server's markup and has
   * no builder at all. Those boundaries therefore report `false` instead of claiming a
   * recovery that put nothing back.
   * @returns true when the original content was restored
   */
  recover(): boolean {
    if (!this._element || this._originalContent === null) return false
    this._element.innerHTML = this._originalContent
    this.state = 'active'
    this._error = null
    // A successful recovery starts a new budget: the count exists to stop a loop, and
    // the loop was broken (Blazor's `Recover()` clears its count for the same reason).
    this._failureCount = 0
    this._limitReported = false
    return true
  }

  /**
   * Start a fresh failure budget.
   *
   * On the element API this is `recover()` — the snapshot goes back, the state becomes
   * `active`, and `true` says markup was restored. A compiled group keeps no builder, so
   * it cannot rebuild the subtree the arm replaced: the arm stays, state and error stay
   * with it (claiming otherwise is the bug `recover()` already refuses), and `false`
   * says nothing was restored. What `reset()` always does is make the boundary able to
   * HANDLE failures again, so a region the app rebuilds from its own state is guarded by this boundary instead of being terminal for the session.
   * @returns true when the original content was restored
   */
  reset(): boolean {
    if (this.recover()) return true
    this._failureCount = 0
    this._limitReported = false
    return false
  }

  /**
   * AUTOMATIC retry — anti-loop guard: at most
   * MAX_AUTO_RETRIES (3) automatic retries per boundary; beyond that only
   * E_BOUNDARY_RETRY_EXHAUSTED is reported and manual retry() remains.
   * @returns true when a retry was performed
   */
  autoRetry(): boolean {
    if (this.state !== 'errored') return false
    if (this._autoRetries >= MAX_AUTO_RETRIES) {
      const exhausted = new LoomorError('E_BOUNDARY_RETRY_EXHAUSTED',
        `ErrorBoundary '${this.scopeId}' exceeded ${MAX_AUTO_RETRIES} automatic retries; only manual retry remains.`,
        { name: this.scopeId })
      console.error(`[Loomor:E_BOUNDARY_RETRY_EXHAUSTED] ${exhausted.message}`)
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent('loomor:error', { detail: { code: exhausted.code, message: exhausted.message, phase: 'render' } }))
      }
      return false
    }
    // A boundary that cannot restore anything must not spend the retry budget: the
    // counter exists to stop a loop, and a no-op retry is not a loop.
    if (!this.recover()) return false
    this._autoRetries++
    return true
  }

  /**
   * MANUAL retry — always available; the escape hatch after the automatic
   * guard is exhausted ("manual retry only").
   * @returns true when the boundary was recovered
   */
  retry(): boolean {
    if (this.state !== 'errored') return false
    return this.recover()
  }

  /** Destroy the boundary. */
  destroy(): void {
    boundaryRegistry.delete(this.scopeId)
    this._element = null
    this._originalContent = null
  }
}

/**
 * ──────────────────────────────────────────────
 * Boundary Registry & Helpers
 * ──────────────────────────────────────────────
 */

/** Find the nearest error boundary for an element. */
export function findNearestBoundary(el: Element): ErrorBoundary | null {
  for (const [, boundary] of boundaryRegistry) {
    if (boundary._element && boundary._element.contains(el)) {
      return boundary
    }
  }
  return null
}

/** Create an error boundary and (optionally) wrap an element. */
export function createErrorBoundary(config: ErrorBoundaryGroupConfig = {}): ErrorBoundary {
  const boundary = new ErrorBoundary({
    scopeId: config.scopeId,
    name: config.name,
    islandId: config.islandId,
    fallback: config.fallback,
    onError: config.onError,
    buildFallback: config.buildFallback,
    maximumErrorCount: config.maximumErrorCount,
  })

  if (config.element) {
    boundary.wrap(config.element)
  }

  return boundary
}

/** Get an error boundary by ID. */
export function getErrorBoundary(id: string): ErrorBoundary | undefined {
  return boundaryRegistry.get(id)
}

/**
 * Give a FAILED HANDLER to the boundary that owns its region.
 *
 * A click runs outside every region, so nothing unwinds into a boundary the way a
 * render or an update does. The compiler knows statically which `<ErrorBoundary>` owns
 * the element a listener is attached to and hands that id here; this resolves the live
 * boundary of THAT instance and reports the failure in the phase authored code reacting
 * to input has (`effect`), so the region swaps to its `#fallback` arm carrying the error
 * the arm can print.
 *
 * Returns whether a boundary took it. `false` means nothing replaced the failed work —
 * the failure is then reported here and the generated listener rethrows it, because an
 * error may only be left uncaught when it would otherwise vanish.
 * A handled failure is not silent either: `fail()` reports it through the platform
 * channel and the arm shows it, which is why it is NOT rethrown (a second, uncaught copy
 * would only duplicate the same fact in the browser console).
 *
 * @param error - What the handler threw
 * @param islandId - The island, named in the report when no boundary resolves
 * @param boundary - The live boundary the generated code captured for its region
 */
export function handleBoundaryFailure(
  error: unknown,
  islandId: string | undefined,
  boundary: ErrorBoundary | null | undefined,
): boolean {
  if (!boundary) {
    reportError({
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      islandId,
      phase: 'effect',
    })
    return false
  }
  boundary.fail(error, 'effect')
  return true
}

/** Report an error to the nearest boundary or the global channel. */
export function reportToBoundary(errorInfo: ErrorReportInput): void {
  // Try to find by islandId
  if (errorInfo.islandId) {
    for (const [, boundary] of boundaryRegistry) {
      if (boundary.scopeId === errorInfo.islandId) {
        boundary.handleError(errorInfo)
        return
      }
    }
  }

  // Global fallback: dispatch event
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('loomor:error', { detail: errorInfo }))
  }
}

/** Clear all boundaries (for testing/cleanup). */
export function clearBoundaries(): void {
  for (const [, boundary] of boundaryRegistry) {
    boundary.destroy()
  }
  boundaryRegistry.clear()
}

/**
 * SSR error handling: returns fallback HTML without crashing.
 * @param islandName - Island name
 * @param error - SSR error
 * @param fallbackFn - Custom fallback
 * @returns Fallback HTML
 */
export function ssrFallback(
  islandName: string,
  error: Error,
  fallbackFn?: (error: Error) => string,
): string {
  console.error(`[Loomor:SSR] ${islandName}:`, error.message)
  if (fallbackFn) return fallbackFn(error)
  return `<div data-loomor-island-error="${islandName}">Failed to render</div>`
}