// Soft navigation — the ONE mechanism for preserving Island state.
//
// A soft navigation fetches the next page's HTML, swaps the shell, and keeps the
// SAME element for every island marked `data-loomor-preserve="true"`. Moving the
// node (not copying it, not serializing state) is what keeps closures, listeners
// and bridge subscriptions alive.
//
// Identity is `data-loomor-island` + ordinal within the document — NOT
// `data-loomor-id`, which encodes the page and therefore changes on every
// navigation. The planner below decides which old elements
// survive; `applyPreservation` performs the move. Both are exported because the
// DOM behaviour is testable without a browser, and the E2E walk only needs the
// `setupNavigation` wrapper.
//
// Host invalidation outranks preserve: a nested island
// survives only while its host chain survives AND the new host output still has a
// marker for it. A host that keeps its DOM but drops the slot is a dev warning —
// the navigation path never injects markup into an island.
//
// Preservation only helps an island that appears in BOTH documents. A page the
// visitor left entirely has no survivor — its instances are gone before the return
// navigation starts. `pageMemory` covers that case: leaving a page
// records each island's `getState()` and the scroll offset under the page's path, and
// arriving at a page with a record replays both — unless the arriving URL carries a query
// the record was not taken at, which is the page rendering from that URL rather than from
// where the visitor had been. Together with preserve, that is the whole depth story: a feed
// that grew in island state comes back at the same depth without the page having to encode
// its window in the URL.
import { reportError } from './RuntimeAPI.js'
import { isDev } from './errors.js'
import { releaseDetachedTriggers } from './IslandLoader.js'
import { syncPageBridgeScope, adoptPageBridgeScope, capturePageScopeState, restorePageScopeState } from './Bridge.js'

/** The three navigation levels — basic replaces the body, the others preserve. */
export const NavigationLevel = {
  BASIC: 'basic',
  ENHANCED: 'enhanced',
  ADVANCED: 'advanced',
} as const

export type NavigationLevelValue = typeof NavigationLevel[keyof typeof NavigationLevel]

/** An island instance exposing the optional snapshot hooks navigation reads. */
export interface IslandNavigationInstance {
  name?: string
  getState?(): unknown
  restoreState?(snapshot: unknown): void
  unmount?(): void
}

/** A DOM node that may carry an island instance (set by both mount paths). */
type IslandElement = HTMLElement & { __loomorInstance?: IslandNavigationInstance }

export interface NavigationOptions {
  level?: NavigationLevelValue
  prefetch?: boolean
}

/** One island marker, identified by name + ordinal within its document. */
export interface IslandMarker {
  identity: string
  name: string
  ordinal: number
  preserve: boolean
  el: HTMLElement
}

/** A preserved marker that survived: the old element moves to `target`. */
export interface PreservedIsland extends IslandMarker {
  target: IslandMarker
  snapshot?: unknown
}

/** One element that survives a soft navigation by declaration, not by being an island. */
export interface PermanentElement {
  key: string
  el: HTMLElement
}

/** A permanent element that survived, with the counterpart it replaces. */
export interface PreservedPermanent extends PermanentElement {
  target: PermanentElement
}

export interface PreservationPlan {
  /** Preserved islands, in document order (hosts before their nested islands). */
  survivors: PreservedIsland[]
  /** Old markers that must unmount, bottom-up (reverse document order). */
  unmount: HTMLElement[]
  /** Host preserved but the new output has no marker for the nested island. */
  missingSlots: Array<{ host: string; nested: string }>
  /**
   * Non-island elements kept by `data-loomor-permanent`, in document order.
   *
   * An island is preserved as a whole (state, listeners, instance); everything else
   * that must survive a swap had no way to say so — an open `<details>`, a partly
   * filled control, a scrolled sidebar. The attribute is the declarative answer and
   * the reason this list is separate: a permanent has no instance, no snapshot and
   * no unmount, so the motion is all it needs.
   */
  permanents: PreservedPermanent[]
}

/** Markers in document order with their per-name ordinal. */
export function islandMarkers(root: any): IslandMarker[] {
  if (!root || typeof root.querySelectorAll !== 'function') return []
  const ordinals = new Map<string, number>()
  const markers: IslandMarker[] = []
  for (const el of Array.from<any>(root.querySelectorAll('[data-loomor-island]'))) {
    const name = el.getAttribute?.('data-loomor-island')
    if (!name) continue
    const ordinal = ordinals.get(name) ?? 0
    ordinals.set(name, ordinal + 1)
    markers.push({
      identity: `${name}#${ordinal}`,
      name,
      ordinal,
      preserve: el.getAttribute?.('data-loomor-preserve') === 'true',
      el,
    })
  }
  return markers
}

/** The nearest ancestor island boundary, or null. */
function islandAncestor(el: any): HTMLElement | null {
  let node = el?.parentNode
  while (node) {
    if (node.nodeType === 1 && typeof node.getAttribute === 'function' && node.getAttribute('data-loomor-island')) {
      return node
    }
    node = node.parentNode
  }
  return null
}

/** True when `identity` still appears inside `host` in the next page's output. */
function hostKeeps(host: HTMLElement, identity: string): boolean {
  return islandMarkers(host).some((marker) => marker.identity === identity)
}

/** The nearest ancestor carrying `data-loomor-permanent`, or null. */
function permanentAncestor(el: any): HTMLElement | null {
  let node = el?.parentNode
  while (node) {
    if (node.nodeType === 1 && typeof node.getAttribute === 'function' && node.getAttribute('data-loomor-permanent') !== null) {
      return node
    }
    node = node.parentNode
  }
  return null
}

/**
 * Elements marked `data-loomor-permanent` OUTSIDE every island marker.
 *
 * The attribute's value is the key the two documents agree on; an empty value falls
 * back to the ordinal among unnamed permanents (`#0`, `#1`), the same shorthand island
 * identity uses. An element inside an island marker is not a permanent: the island owns
 * that subtree, and `data-loomor-preserve` is what decides whether it survives — two
 * mechanisms claiming one element would move the same node twice.
 */
export function permanentElements(root: any): PermanentElement[] {
  if (!root || typeof root.querySelectorAll !== 'function') return []
  const out: PermanentElement[] = []
  let unnamed = 0
  for (const el of Array.from<any>(root.querySelectorAll('[data-loomor-permanent]'))) {
    if (islandAncestor(el) || el.getAttribute?.('data-loomor-island')) continue
    const name = (el.getAttribute('data-loomor-permanent') || '').trim()
    out.push({ key: name || `#${unnamed++}`, el })
  }
  return out
}

/** Read the optional snapshot hook off the old element (never throws). */
function snapshotOf(el: HTMLElement): unknown {
  const instance = (el as IslandElement).__loomorInstance
  if (!instance || typeof instance.getState !== 'function') return undefined
  try {
    return instance.getState()
  } catch (error: any) {
    reportError({ message: `Island "${instance.name || '?'}" getState failed: ${(error as Error).message}`, islandId: instance.name, phase: 'effect' })
    return undefined
  }
}

/**
 * Decide which old islands survive into the new document.
 *
 * Rules, in order:
 * 1. only `data-loomor-preserve="true"` markers are candidates;
 * 2. the next page must have a preserve marker with the same name + ordinal;
 * 3. a nested island needs an ancestor that is itself a survivor;
 * 4. if that ancestor survives but its new output lost the nested marker, the
 *    nested island is unmounted and the loss is reported (dev) — a host that keeps
 *    its DOM cannot re-render a slot that no longer exists.
 *
 * Everything else unmounts. The caller runs `unmount` in reverse document order.
 */
export function planPreservation(oldRoot: any, newRoot: any): PreservationPlan {
  const oldMarkers = islandMarkers(oldRoot)
  const nextByIdentity = new Map(islandMarkers(newRoot).map((marker) => [marker.identity, marker]))
  const oldByElement = new Map(oldMarkers.map((marker) => [marker.el, marker]))
  const survivors: PreservedIsland[] = []
  const survivorIds = new Set<string>()
  const unmount: HTMLElement[] = []
  const missingSlots: Array<{ host: string; nested: string }> = []
  // Permanents are matched by key, not by position: two documents agree on
  // `data-loomor-permanent="cart-drawer"` regardless of what moved around it.
  const oldPermanents = permanentElements(oldRoot)
  const oldPermanentEls = new Set(oldPermanents.map((entry) => entry.el))
  const nextPermanents = new Map(permanentElements(newRoot).map((entry) => [entry.key, entry]))
  const permanents: PreservedPermanent[] = []
  for (const entry of oldPermanents) {
    const parentPermanent = permanentAncestor(entry.el)
    // A nested permanent rides along inside its surviving parent — same node.
    if (parentPermanent && oldPermanentEls.has(parentPermanent)) continue
    const target = nextPermanents.get(entry.key)
    if (!target) continue
    permanents.push({ ...entry, target })
  }

  for (const marker of oldMarkers) {
    if (!marker.preserve) {
      unmount.push(marker.el)
      continue
    }

    const ancestorEl = islandAncestor(marker.el)
    const ancestor = ancestorEl ? oldByElement.get(ancestorEl) : null
    const ancestorSurvives = !!ancestor && survivorIds.has(ancestor.identity)
    if (ancestor && !ancestorSurvives) {
      // Host invalidation: a nested island never outlives its host.
      unmount.push(marker.el)
      continue
    }

    const target = nextByIdentity.get(marker.identity)
    if (ancestorSurvives) {
      // A preserved host keeps its OLD DOM; the new host output is the evidence of
      // what the next render still contains. No marker there → the slot is gone.
      const ancestorTarget = nextByIdentity.get(ancestor!.identity)
      const slotGone = !target || !target.preserve ||
        (!!ancestorTarget && !hostKeeps(ancestorTarget.el, marker.identity))
      if (slotGone) {
        missingSlots.push({ host: ancestor!.identity, nested: marker.identity })
        unmount.push(marker.el)
        continue
      }
    } else if (!target || !target.preserve) {
      unmount.push(marker.el)
      continue
    }

    const snapshot = snapshotOf(marker.el)
    survivors.push({ ...marker, target, ...(snapshot === undefined ? {} : { snapshot }) })
    survivorIds.add(marker.identity)
  }

  return { survivors, unmount: unmount.reverse(), missingSlots, permanents }
}

/**
 * True when a permanent host this plan MOVES contains `el`, at any depth.
 *
 * Such an island must NOT be relocated: the permanent's own move carries the old
 * subtree (the island included) back into the document, while `survivor.target` was
 * resolved from the pre-swap destination tree — that target disappears together with
 * the destination node the permanent replaces, taking a just-moved island with it.
 *
 * The walk keeps going past a nearer `data-loomor-permanent` ancestor: a nested
 * permanent rides inside its parent (see `planPreservation`), so the moving host can be
 * several levels above the island.
 */
function permanentMoveCarries(el: any, moved: Set<any>): boolean {
  let node = el?.parentNode
  while (node) {
    if (node.nodeType === 1 && typeof node.getAttribute === 'function' &&
        node.getAttribute('data-loomor-permanent') !== null && moved.has(node)) return true
    node = node.parentNode
  }
  return false
}

/**
 * Move every surviving element into its counterpart's position in `newRoot`.
 * Nested survivors ride along inside their host element; only top-level survivors
 * (no surviving ancestor) are moved explicitly.
 */
export function applyPreservation(plan: PreservationPlan): void {
  const survivorEls = new Set(plan.survivors.map((survivor) => survivor.el))
  // Permanents move AFTER the islands: an island swap can only take nodes that were
  // inside its own region, and permanents live outside every marker by definition.
  const movedPermanents = new Set(plan.permanents.map((entry) => entry.el))
  for (const survivor of plan.survivors) {
    const ancestorEl = islandAncestor(survivor.el)
    if (ancestorEl && survivorEls.has(ancestorEl)) continue // travels inside its host
    if (permanentMoveCarries(survivor.el, movedPermanents)) continue // travels inside its permanent
    const target = survivor.target.el
    const parent = target.parentNode
    if (!parent) continue
    parent.insertBefore(survivor.el, target)
    if (typeof target.remove === 'function') target.remove()
    else parent.removeChild(target)
  }
  for (const permanent of plan.permanents) {
    const parentPermanent = permanentAncestor(permanent.el)
    if (parentPermanent && movedPermanents.has(parentPermanent)) continue // travels inside its parent
    const target = permanent.target.el
    const holder = target.parentNode
    if (!holder) continue // the destination dropped the counterpart around it
    holder.insertBefore(permanent.el, target)
    if (typeof target.remove === 'function') target.remove()
    else holder.removeChild(target)
  }
}

/** Run the optional restore hook for every survivor that carried a snapshot. */
export function restorePreserved(plan: PreservationPlan): void {
  for (const survivor of plan.survivors) {
    if (survivor.snapshot === undefined) continue
    const instance = (survivor.el as IslandElement).__loomorInstance
    if (!instance || typeof instance.restoreState !== 'function') continue
    try {
      instance.restoreState(survivor.snapshot)
    } catch (error: any) {
      reportError({ message: `Island "${instance.name || '?'}" restoreState failed: ${(error as Error).message}`, islandId: instance.name, phase: 'effect' })
    }
  }
}

/**
 * What a soft navigation remembers about a page it left.
 *
 * `islands` is keyed by the SAME identity preservation uses (`name#ordinal`), because
 * it describes the same thing: which island instance of this document the state came
 * from. `scrollY` is the offset, measured after the state was captured, so a feed
 * that renders more rows on restore still lands where the visitor was.
 */
export interface PageMemory {
  path: string
  /**
   * The URL the page was left at — PATH **and** QUERY.
   *
   * `path` is the key (see `rememberPage`); this is what the record DESCRIBES, and the
   * difference is the whole of `memoryMissesDestination`: a record taken at the bare
   * path and replayed onto an arrival that carries a query of its own is a record of a
   * different rendering.
   */
  url: string
  scrollY: number
  islands: Record<string, unknown>
  /**
   * Page-scoped CLIENT-owned bridge records (a feed cursor, a tab). A page's depth
   * does not have to live in an island: as soon as it lives in a bridge, the bridge
   * is what the return has to put back.
   */
  bridges: Record<string, Record<string, unknown>>
}

/**
 * How many pages one document remembers. A feed → detail → feed walk is two; the cap
 * is what keeps a long browsing session from pinning every island snapshot it ever
 * saw. Oldest is dropped first, and a revisit refreshes the entry's position.
 */
const PAGE_MEMORY_LIMIT = 20
const pageMemory = new Map<string, PageMemory>()

/**
 * The path of the document currently on screen.
 *
 * Not `location.pathname`: a `popstate` has already moved `location` to the
 * destination by the time `navigate()` runs, so reading it there would file the page
 * being LEFT under the incoming page's name and then restore it onto that page.
 */
let currentPath: string | null = null

/** The path AND query of the document on screen (see `isSameDocument`). */
let currentURL: string | null = null

/** The page a memory belongs to: its PATH, not its query (see `rememberPage`). */
function pagePath(url?: string): string {
  try {
    const base = typeof location === 'undefined' ? 'http://loomor.invalid' : location.href
    return new URL(url ?? base, base).pathname || '/'
  } catch { return '/' }
}

/** The scroll offset the visitor is at, or 0 where there is no scrolling. */
function readScrollY(): number {
  const win: any = (globalThis as any).window
  const y = win && typeof win.scrollY === 'number' ? win.scrollY : (globalThis as any).scrollY
  return typeof y === 'number' && Number.isFinite(y) ? y : 0
}

/** Ask the platform to move the document. Best-effort: a DOM double has no layout. */
function writeScrollY(y: number): void {
  const win: any = (globalThis as any).window
  if (win && typeof win.scrollTo === 'function') {
    try { win.scrollTo(0, y) } catch { /* not scrollable in this environment */ }
  }
}

/** True when `href` names the document already on screen, fragment aside. */
function isSameDocument(href: string): boolean {
  try {
    const url = new URL(href)
    // Compared against the page the RUNTIME has on screen, not `location`: on a `popstate`
    // `location` has already moved, so any comparison to it is true by construction — and
    // a query-only move (`/rules` → `/rules?tab=2`) would then be skipped as if the page
    // had not changed.
    return url.pathname + url.search === (currentURL ?? documentLocation())
  } catch { return false }
}

/** Path AND query of a URL — the page memory's key is the path alone. */
function documentLocation(url?: string): string {
  try {
    const base = typeof location === 'undefined' ? 'http://loomor.invalid/' : location.href
    const parsed = new URL(url ?? base, base)
    return parsed.pathname + parsed.search
  } catch { return '/' }
}

/** A URL's query, `''` when it has none. */
function queryOf(url: string): string {
  try {
    const base = typeof location === 'undefined' ? 'http://loomor.invalid/' : location.href
    return new URL(url, base).search
  } catch { return '' }
}

/**
 * True when the record was taken at a URL the destination is not.
 *
 * The record is filed under the page's PATH (see `rememberPage`), which is deliberate:
 * `/products?page=3` and `/products` are one page for a returning visitor, and that is
 * what lets a feed keep its depth without the address bar keeping it too. The same
 * sharing is also how a record taken at the BARE path came to be replayed onto an
 * arrival that carries state of its own — `?subscribed=<email>` on `/docs/forms` is a
 * verdict the page renders FROM, and the record of an earlier, query-less visit wrote
 * its stale verdict over the one the destination had just built (measured on the docs
 * site with real clicks: the receipt printed `reader@example.com` while the island's own
 * props held `swap@example.com`).
 *
 * So a destination URL that carries a query is one the page RENDERS from, and a record
 * taken at another query is not a description of it. Two arrivals still replay: the bare
 * path (the link that lost its `?page=N` — what the memory exists for) and the very
 * query the record was taken at (a return to the URL as it was left).
 */
function memoryMissesDestination(memory: PageMemory, destination: string): boolean {
  const arriving = queryOf(destination)
  if (arriving === '') return false
  return arriving !== queryOf(memory.url)
}

/** The browser restores scroll on `popstate` too; the runtime's own restore must win. */
function useManualScrollRestoration(): void {
  const win: any = (globalThis as any).window
  const hist: any = win && win.history ? win.history : (globalThis as any).history
  if (hist && 'scrollRestoration' in hist) hist.scrollRestoration = 'manual'
}

/**
 * What had focus when a navigation started, and the link it belonged to.
 *
 * The swap destroys that element (a shell link), and the browser drops focus on
 * `body` with it, so a keyboard visitor loses their place mid-task. Kept as the
 * narrower pair — the node and its href — because the node may not exist in the
 * destination and the href is how the same link is found there again.
 */
interface FocusOrigin {
  el: Element
  href: string | null
}

/** The nearest `<a>` at or above `node` — what a keyboard activation actually hit. */
function anchorOf(node: any): any {
  let el: any = node
  while (el) {
    if (el.nodeType === 1 && String(el.tagName).toLowerCase() === 'a') return el
    el = el.parentNode
  }
  return null
}

/** An anchor's href as an absolute URL, or null when it has none / cannot be parsed. */
function absoluteHref(el: any): string | null {
  const href = el?.getAttribute?.('href')
  if (!href) return null
  try {
    const base = typeof location === 'undefined' ? 'http://loomor.invalid/' : location.href
    return new URL(href, base).href
  } catch { return null }
}

/** True while `node` is still part of the live document. */
function isAttached(node: any): boolean {
  const root: any = typeof document === 'undefined' ? null : document.documentElement
  if (!root || !node) return false
  let el = node
  while (el) {
    if (el === root) return true
    el = el.parentNode
  }
  return false
}

/** What had focus when the navigation started. Null for `body` — that is "nowhere". */
function focusOrigin(): FocusOrigin | null {
  if (typeof document === 'undefined') return null
  const active: any = (document as any).activeElement
  if (!active || active === (document as any).body || active === (document as any).documentElement) return null
  const anchor = anchorOf(active)
  return { el: active, href: anchor ? absoluteHref(anchor) : null }
}

/** The destination's `<a>` for an absolute URL, when it has one. */
function linkFor(href: string): any {
  if (typeof document === 'undefined' || typeof document.documentElement?.querySelectorAll !== 'function') return null
  for (const el of Array.from<any>(document.documentElement.querySelectorAll('a[href]'))) {
    if (absoluteHref(el) === href) return el
  }
  return null
}

/**
 * Put focus back after the swap.
 *
 * Three declarative steps, in order, and no guessing:
 *
 *   1. the node that had focus, when the swap KEPT it (a preserved island moves its
 *      element instead of replacing it, so the same node is still the right answer);
 *   2. the destination's `[data-loomor-focus]` — the page says where focus belongs,
 *      and the author is the one who makes it focusable (`tabindex="-1"`);
 *   3. the same link, found in the destination by its resolved URL, so the caret stays
 *      in the navigation that was used.
 *
 * Nothing else: inventing a target is worse than leaving `body` focused. And this
 * only runs when focus was actually LOST — an island's `autofocus`, a preserved input
 * or a dialog that just opened already owns focus, and taking it away is the same bug
 * in the other direction.
 */
function focusAfterSwap(origin: FocusOrigin | null): void {
  if (typeof document === 'undefined' || typeof document.documentElement === 'undefined') return
  const active: any = (document as any).activeElement
  const lost = !active || active === (document as any).body || active === (document as any).documentElement
  if (!lost) return
  let target: any = null
  if (origin && isAttached(origin.el)) target = origin.el
  if (!target) target = (document as any).documentElement.querySelector?.('[data-loomor-focus]') || null
  if (!target && origin?.href) target = linkFor(origin.href)
  if (!target || typeof target.focus !== 'function') return
  try {
    target.focus({ preventScroll: true })
  } catch {
    try { target.focus() } catch { /* a focus target that refuses is not a navigation failure */ }
  }
}

/** Snapshot every mounted island under `root`, keyed by its navigation identity. */
export function capturePageState(root: any): Record<string, unknown> {
  const islands: Record<string, unknown> = {}
  for (const marker of islandMarkers(root)) {
    const snapshot = snapshotOf(marker.el)
    if (snapshot !== undefined) islands[marker.identity] = snapshot
  }
  return islands
}

/**
 * Remember the page being LEFT, under the path it was left at.
 *
 * The key is the pathname, deliberately: `/products?page=3` and `/products` are the
 * same page for a returning visitor, and the reason this memory exists is that the
 * feed's depth must not have to live in the URL to survive the round trip. Query
 * variants still get their own islands (`name#ordinal` of what they actually
 * rendered), and a restore only touches identities the destination really has.
 *
 * The URL it was taken at travels with the record (`url`), because the key alone cannot
 * say whether the arrival is the same rendering — see `memoryMissesDestination`. Pass the
 * page's URL (path AND query), so the record describes the document it was captured from.
 *
 * Call it BEFORE the swap: island state lives in the live instances, so after the
 * swap there is nothing left to read.
 */
export function rememberPage(url?: string): PageMemory | null {
  return rememberPageAt(pagePath(url), documentLocation(url))
}

/**
 * `rememberPage` with the key and the URL already resolved — the runtime's own entry point.
 *
 * `navigate()` tracks the page on screen as a path AND a URL (`currentPath`/
 * `currentURL`), because a `popstate` has already moved `location` to the destination by
 * the time it runs: the record is KEYED by the tracked path and has to DESCRIBE the tracked
 * URL, and reading either out of `location` there would file the page being left under the
 * incoming page's name.
 */
function rememberPageAt(path: string, url: string): PageMemory | null {
  if (typeof document === 'undefined' || typeof document.documentElement === 'undefined') return null
  const memory: PageMemory = {
    path,
    url,
    scrollY: readScrollY(),
    islands: capturePageState(document.documentElement),
    bridges: capturePageScopeState(),
  }
  // Re-insert so Map order stays "least recently left first" — the cap drops that one.
  pageMemory.delete(path)
  pageMemory.set(path, memory)
  while (pageMemory.size > PAGE_MEMORY_LIMIT) {
    const oldest = pageMemory.keys().next().value
    if (oldest === undefined) break
    pageMemory.delete(oldest)
  }
  return memory
}

/** The memory recorded for `url`, without consuming it — a page can be revisited. */
export function pageMemoryFor(url?: string): PageMemory | undefined {
  return pageMemory.get(pagePath(url))
}

/**
 * Drop every record, and forget which path (and query) the document is on.
 *
 * That second half is not housekeeping: the records and the path they are filed under
 * are one piece of state. A caller that starts a NEW document (a test, an embed, a
 * runtime reused across boots) must not have its first navigation file the page under
 * the path of the document it replaced.
 */
export function clearPageMemory(): void {
  pageMemory.clear()
  currentPath = null
  currentURL = null
}

/**
 * Put the destination page back the way the visitor left it.
 *
 * Order matters, and it is the order the page grew in: bridge records first (a cursor
 * restored here is what the grid renders from), then island state, then scroll — a
 * restored feed window ADDS rows and therefore height, so scrolling first would land at
 * a position the page did not have yet. Islands that survived the swap (`bothDocuments`)
 * are still the live instances whose state was never lost, so their snapshot is stale by
 * definition.
 */
function restorePageMemory(memory: PageMemory | undefined, bothDocuments: Set<Element>, destination: string): void {
  if (!memory || memoryMissesDestination(memory, destination)) {
    // No record for this URL: either the visitor has not been to the page in this document,
    // or the record describes a rendering this URL is not (see `memoryMissesDestination`) —
    // and the browser would have started either at the top. The swap does not do that by
    // itself, so an arrival that replays nothing still lands at 0.
    writeScrollY(0)
    return
  }
  // Bridges first: an island binding a restored cursor renders the deeper window in
  // the same frame, instead of growing it after the first island pass ran.
  restorePageScopeState(memory.bridges)
  if (typeof document !== 'undefined' && typeof document.documentElement !== 'undefined') {
    for (const marker of islandMarkers(document.documentElement)) {
      if (bothDocuments.has(marker.el)) continue
      const snapshot = memory.islands[marker.identity]
      if (snapshot === undefined) continue
      const instance = (marker.el as IslandElement).__loomorInstance
      if (!instance || typeof instance.restoreState !== 'function') continue
      try {
        instance.restoreState(snapshot)
      } catch (error: any) {
        reportError({ message: `Island "${instance.name || '?'}" restoreState failed: ${(error as Error).message}`, islandId: instance.name, phase: 'effect' })
      }
    }
  }
  writeScrollY(memory.scrollY)
}

/**
 * Tear down every island under `root` — the BASIC path's entire plan.
 *
 * BASIC keeps nothing: `morph` assigns `body.innerHTML`, so every marker in the
 * document being left is detached whatever its preserve attribute says. Detached is
 * not torn down, though, and this path used to skip the teardown altogether — the
 * instance stayed in `activeInstances` (`isMounted()` true for a node that is no
 * longer in the document) and its `ctx.__cleanups`, `onDestroy` effects and capsule
 * disposers never ran, once per navigation.
 *
 * Reverse document order, the same as `planPreservation(...).unmount`: a nested
 * island is torn down before its host, so a host's own teardown is never the only
 * door a child gets.
 */
function unmountAllIslands(root: any): void {
  const doomed = islandMarkers(root).map((marker) => marker.el).reverse()
  if (doomed.length === 0) return
  unmountDoomed({ survivors: [], unmount: doomed, missingSlots: [], permanents: [] })
}

/** Unmount the doomed markers bottom-up; nested instances are torn down by their host. */
function unmountDoomed(plan: PreservationPlan): void {
  for (const el of plan.unmount) {
    const instance = (el as IslandElement).__loomorInstance
    if (!instance) continue
    if (typeof instance.unmount === 'function') {
      try { instance.unmount() } catch (error: any) {
        reportError({ message: `Island "${instance.name || '?'}" unmount failed: ${(error as Error).message}`, islandId: instance.name, phase: 'effect' })
      }
    }
  }
}

/**
 * Fetch a destination's bytes AND the URL they really came from.
 *
 * `fetch` follows redirects, and a page loader may ANSWER with one —
 * `throw redirect('/login')` — so the bytes that arrive can belong to the
 * TARGET while the URL this call asked for names the page that refused. Returning only the
 * text made the swap adopt the target's body under the requested URL: the address bar, the
 * page bundle `rehydrate` mounted, the page memory and the `loomor:navigated` detail all
 * described a page the visitor is not on (measured on the reference store: a soft
 * navigation to the redirecting loader left `/system/status` painted at
 * `/system/loader-lab?gate=exit`, and the destination's markers were handed the requested
 * page's bundle). `response.url` IS that difference, so it travels back with the bytes.
 */
async function fetchHTML(url: string, opts?: RequestInit): Promise<{ html: string; url: string }> {
  const response = await fetch(url, opts)
  if (!response.ok) throw new Error(`Navigation request failed (${response.status})`)
  const contentType = response.headers.get('content-type')
  if (contentType && !contentType.toLowerCase().includes('text/html')) {
    throw new Error(`Navigation expected HTML, received ${contentType}`)
  }
  // `response.url` is the FINAL url; a runtime without it (a shim, a test double) keeps the
  // requested one, which is what every non-redirecting navigation already got.
  return { html: await response.text(), url: response.url || url }
}

/**
 * Scripts a soft swap keeps.
 *
 * A destination page's scripts are dropped on purpose: its entry module is not the
 * one running, and a second copy would boot the app again. Two of them are not
 * that — the framework's own data blocks, which no engine ever executes:
 *
 *   - `<script type="application/json" data-loomor-props>`: the page's id→props
 *     map. Hydration reads it out of the LIVE document (`readPagePropsMap`), so
 *     dropping it mounted every island the swap brought in with `{}` — a page whose
 *     props carry the route param (`/products/:id` → `{ id }`) mounted with
 *     `undefined` and died on its first read of it.
 *   - `<script type="loomor/manifest">`: the manifest the runtime scans for the
 *     islands and bridges a page declares.
 *
 * `data-loomor-safe` remains the app's explicit opt-in for anything else it needs
 * to survive a navigation. Only these three are kept; everything else still goes.
 */
function keptScript(script: any): boolean {
  return script.hasAttribute('data-loomor-safe')
    || script.hasAttribute('data-loomor-props')
    || script.getAttribute?.('type') === 'loomor/manifest'
}

/** The destination page's manifest, as the served HTML declared it. */
function manifestOf(doc: Document): { page?: string; bridgeSnapshots?: Record<string, Record<string, unknown>> } | undefined {
  if (typeof (doc as any).querySelector !== 'function') return undefined
  const script = doc.querySelector('script[type="loomor/manifest"]')
  if (!script) return undefined
  try {
    const parsed = JSON.parse(script.textContent || '')
    return parsed && typeof parsed === 'object' ? parsed : undefined
  } catch { return undefined }
}

function sanitizeHTML(html: string): Document {
  const parser = new DOMParser()
  const doc = parser.parseFromString(html, 'text/html')

  const scripts = doc.querySelectorAll('script')
  scripts.forEach((script) => {
    if (!keptScript(script)) {
      script.remove()
    }
  })

  const dangerousAttrs = ['onerror', 'onload', 'onclick', 'onmouseover']
  const allElements = doc.querySelectorAll('*')
  allElements.forEach((el) => {
    dangerousAttrs.forEach((attr) => {
      if (el.hasAttribute(attr) && !el.hasAttribute('data-loomor-island')) {
        el.removeAttribute(attr)
      }
    })

    if (el.hasAttribute('href')) {
      const href = el.getAttribute('href')
      if (href && href.trim().toLowerCase().startsWith('javascript:')) {
        el.removeAttribute('href')
      }
    }
  })

  return doc
}

/** Replace the shell's children with the parsed document's body (node move, no re-parse). */
function swapBody(target: HTMLElement, doc: Document): void {
  const nodes = Array.from(doc.body.childNodes)
  while (target.firstChild) target.removeChild(target.firstChild)
  for (const node of nodes) target.appendChild(node)
}

/**
 * The level THIS DOCUMENT moves at, as the newest entry declared it.
 *
 * Not the `level` a single entry passed: a soft navigation boots the DESTINATION's entry
 * module, and a project whose pages live in different features has one entry per feature — so
 * `setupNavigation()` legitimately runs again inside the document the previous call already
 * wired. The listeners therefore read this, and the newest declaration wins, because the page
 * now on screen is the one that declared it.
 */
let navigationLevel: NavigationLevelValue = NavigationLevel.BASIC

/** The document property that says `setupNavigation()` already wired THIS document. */
const NAV_SETUP_MARK = '__loomorNavigationSetup'
/** The same, for the one-time prefetch observer (`data-loomor-navigation="prefetch"`). */
const NAV_PREFETCH_MARK = '__loomorNavigationPrefetch'

export function setupNavigation({ level = NavigationLevel.BASIC, prefetch = false }: NavigationOptions = {}): void {
  navigationLevel = level
  const doc = document as any
  // Wired ONCE per document. A second entry calling this used to add a second delegated click
  // handler and a second `popstate` handler beside the first, so every click and every back
  // move ran TWO navigations: two fetches, two swaps and two `loomor:navigated` events for one
  // gesture (measured on the reference store: back to `/products` dispatched a stale `/cart`
  // completion and then `/products`). The level above still moves on every call.
  const wired = doc[NAV_SETUP_MARK] === true
  if (!wired) {
    // Adopt the page the document booted with, so the FIRST swap has a page to compare
    // against. Without it the first navigation is indistinguishable from boot and every
    // `scope: 'page'` record would survive the move it exists to not survive.
    // On the SECOND call neither is boot: the document has moved since, and resetting them
    // here would file the page on screen under the path of the entry that just loaded.
    syncPageBridgeScope()
    // The platform restores scroll itself on `popstate`, from a position it measured
    // before the swap the runtime owns. Both writing means one of them always loses.
    useManualScrollRestoration()
    // Boot: the document on screen is this path until a navigation replaces it.
    currentPath = pagePath()
    currentURL = documentLocation()
    doc[NAV_SETUP_MARK] = true
  }
  if (prefetch && doc[NAV_PREFETCH_MARK] !== true) {
    doc[NAV_PREFETCH_MARK] = true
    setupPrefetch()
  }
  if (wired) return

  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || (e as MouseEvent).button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    const target = e.target
    const a = target instanceof Element ? target.closest('a[href]') : null
    if (!(a instanceof HTMLAnchorElement) || a.hasAttribute('download')) return
    if (a.target && a.target.toLowerCase() !== '_self') return
    const url = new URL(a.href)
    // Another origin is not ours to move between.
    if (url.origin !== location.origin) return
    // A same-page anchor stays the browser's business: it moves focus and scrolls inside
    // THIS document, which is the whole reason the author wrote it.
    if (url.pathname === location.pathname && url.search === location.search && url.hash) return
    // Where the visitor already is, there is nothing to swap TO — and a browser told to
    // navigate to the URL it is already showing does not sit still: it RELOADS the
    // document. That is a full load (fresh module graph, every island remounted, an open
    // drawer and a scrolled feed gone) for a click that changes nothing — measured on the
    // reference store: clicking the header's cart link while on `/cart` replaced the
    // document. Claim the click and stop; the page stays exactly as it is.
    if (url.href === location.href) { e.preventDefault(); return }
    e.preventDefault()
    void navigate(url.toString(), { level: navigationLevel })
  })

  window.addEventListener('popstate', () => {
    // A move inside THIS document is not a page change. The click handler above leaves
    // `<a href="#x">` to the browser, the browser scrolls to the target — and then the
    // fragment's own history entry fires `popstate` too. Navigating on that event
    // re-fetches the document the visitor is already reading and restores its remembered
    // scroll (0), so the jump is undone by a page that never changed: measured on the
    // field project, `scrollY` 380 → 0 in 21 ms and one extra GET of the same URL.
    if (isSameDocument(location.href)) return
    void navigate(location.href, { level: navigationLevel, history: false })
  })

  // A click made BEFORE this call is not lost. The entry reaches this module with a DYNAMIC
  // import, so "the page is painted" and "the listeners above exist" are not the same moment —
  // and a browser that is not stopped answers a click in between the only way it can: a full
  // document load (fresh module graph, every island remounted, the page's live state gone). The
  // page therefore carries an inline bootstrap (`compiler/islandInjector.ts :: NAV_CLAIM_SCRIPT`)
  // that claimed such a click and held its URL; that bootstrap applies the SAME filters the
  // listener above applies, so the URL taken here is one this runtime would have claimed itself
  // (a same-page anchor was never held). `take()` also removes that listener and cancels its
  // release valve, which leaves this one the only owner of every later click.
  const claim = (document as any).__loomorNavigationClaim
  if (claim && typeof claim.take === 'function') {
    const pending = claim.take()
    if (typeof pending === 'string' && pending) void navigate(pending, { level: navigationLevel })
  }
}

/** Only the newest navigation may touch the document. */
let navigationSeq = 0
let inflightNavigation: AbortController | null = null

export async function navigate(
  url: string,
  { level = NavigationLevel.BASIC, history: updateHistory = true }: NavigationOptions & { history?: boolean } = {},
): Promise<void> {
  const seq = ++navigationSeq
  // Adopt the page being LEFT when nothing else has: `setupNavigation()` and a generated
  // entry do it at boot, but `navigate()` is exported, and a hand-written boot that calls
  // it directly would otherwise make this first swap look like boot — every
  // `scope: 'page'` record surviving the move it exists to not survive.
  // A no-op once the page is recorded, so the cost is one comparison.
  adoptPageBridgeScope()
  // Read before the swap detaches it: the link the visitor activated (or whatever had
  // focus), and the href that finds the same link in the destination.
  const origin = focusOrigin()
  // A second click (or a popstate) supersedes the fetch already in flight: abort
  // it so the network is not spent on a page the user has left, and so its late
  // response can never overwrite the newer document.
  inflightNavigation?.abort()
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
  inflightNavigation = controller
  const isCurrent = (): boolean => seq === navigationSeq

  // Remember the page being LEFT before anything is fetched or unmounted: its depth
  // (a feed window grown in island state) exists only in the live instances. Doing it
  // here, not after the response, also means the offset is the one the visitor clicked
  // from, and a superseded navigation cannot overwrite it with a later position.
  useManualScrollRestoration()
  // The document still shows `currentPath`/`currentURL` — the destination only reaches
  // `location` on a pushState (and already did on a popstate). Both, not just the path: the
  // record is keyed by the path and describes the URL, or a replay cannot tell this page
  // from a query variant of it.
  const leavingPath = currentPath ?? pagePath()
  const leavingURL = currentURL ?? documentLocation()
  rememberPageAt(leavingPath, leavingURL)

  /** Elements that survived this swap — their live state must not be overwritten. */
  let keptSurvivors: Set<Element> = new Set()

  const performNavigation = async (): Promise<void> => {
    // The destination the swap will be built from. A loader's `redirect()` is followed by
    // the browser's own fetch, so the bytes can belong to another URL than the one asked
    // for — and the FINAL url is the one the document must claim (see `fetchHTML`).
    let destination = url
    let html: string
    try {
      const answer = await fetchHTML(url, {
        headers: { 'X-Loomor-Navigation': 'soft' },
        ...(controller ? { signal: controller.signal } : {}),
      })
      html = answer.html
      destination = answer.url
    } catch (error) {
      if (controller?.signal.aborted || !isCurrent()) return // superseded, not a failure
      console.error('[Loomor Navigation] Soft navigation failed; falling back to a full page load.', error)
      location.assign(url)
      return
    }

    if (!isCurrent()) return // a newer navigation already owns the document
    if (destination !== url && isDev()) {
      console.warn(
        `[Loomor Navigation] the destination's page loader answered a redirect: ${url} → ` +
        `${destination} — the swap adopts the answering URL.`,
      )
    }
    const doc = sanitizeHTML(html)
    document.title = doc.title || document.title
    // The destination's manifest, read from the parsed document: a BASIC swap replaces
    // the body only, so the destination's <head> script never reaches the live DOM and
    // reading it later would describe the page being left.
    const nextManifest = manifestOf(doc)

    if (level !== NavigationLevel.BASIC) {
      const plan = planPreservation(document.documentElement, doc.documentElement)
      unmountDoomed(plan)
      applyPreservation(plan)
      // The parsed body's children are MOVED into the live document, so surviving
      // elements keep their identity (an innerHTML swap would re-parse them).
      swapBody(document.body, doc)
      restorePreserved(plan)
      keptSurvivors = new Set(plan.survivors.map((survivor) => survivor.el))

      for (const slot of plan.missingSlots) {
        if (isDev()) {
          console.warn(
            `[Loomor Navigation] host "${slot.host}" was preserved but its new output no longer ` +
            `contains "${slot.nested}" — the nested island was unmounted.`,
          )
        }
      }
    } else {
      // Before the swap: after `morph` the old nodes are gone, and with them the only
      // handles to the instances that own them.
      unmountAllIslands(document.documentElement)
      morph(document.body, html)
    }

    // The page being left is gone NOW, and its markers with it: release everything the
    // runtime deferred on them — an IntersectionObserver, an idle callback, a
    // pre-hydration submit guard, and a parked `preload="manual"` task, which holds its
    // marker and through it the whole discarded tree (desk F27: one page per visit,
    // +120,954 nodes over 40 soft navigations). The destination's own entry runs a pass
    // and would release these on its own, but a destination that brings no entry runs no
    // pass — this boundary is the one every soft navigation crosses.
    releaseDetachedTriggers(document)

    // `scope: 'page'` ends here: the swap is the page boundary the declaration means,
    // and it must be settled BEFORE the destination's markers mount, so an island
    // hydrating into the new page never reads the previous one's record.
    let destinationPath = ''
    try { destinationPath = new URL(destination).pathname } catch { /* keep '' */ }
    syncPageBridgeScope(destinationPath, nextManifest)

    // The URL moves WITH the body, and before anything async below. Hydrating the
    // destination is the longest step of a navigation, and a document that shows the new
    // page while `location` still names the page being left is not cosmetic: a reload, a
    // copied link or a share there serves the PREVIOUS page (measured in the field as 3–6
    // painted frames). It is also what the NEXT navigation reads — `rememberPage()` files
    // the live document under `currentPath`, so a navigation starting inside that window
    // used to record the swapped page's island state, offset and page-scoped bridges under
    // the path of the page before it, and the page actually left got no record at all.
    // Supersession is unaffected: a newer navigation pushes its own entry below, and this
    // entry is true of the body this call swapped in.
    if (!isCurrent()) return
    if (updateHistory) history.pushState({}, '', destination)
    currentPath = pagePath(destination)
    currentURL = documentLocation(destination)

    // New markers (anything not preserved) are mounted by the entry's rehydrate hook;
    // the runtime never mounts an island behind the entry's back. The destination path
    // is HANDED OVER rather than read from `location`, so a hand-written runtime that
    // never pushed (or a caller passing another origin's path) still mounts the right
    // page bundle: a param route has no bundle of its own.
    const rehydrate = (window as any).__LOOMOR_REHYDRATE__
    if (typeof rehydrate === 'function') {
      try { await rehydrate(destinationPath) } catch (error: any) {
        reportError({ message: `Navigation rehydrate failed: ${(error as Error).message}`, phase: 'hydration' })
      }
    }
    // A navigation that started meanwhile (a back move while this one was hydrating) owns the
    // document from here on: the URL and the path already describe THIS swap, but the
    // destination's own state, focus and the announcement belong to the newest call. The
    // announcement used to be dispatched BEFORE this check, so one gesture announced two pages
    // — the abandoned one LAST of all (measured on the reference store: back to `/products`
    // reported a stale `/cart` completion, then `/products`).
    if (!isCurrent()) return
    window.dispatchEvent(new CustomEvent('loomor:navigated', { detail: { url: destination } }))


    // Depth and offset last: the destination's islands are mounted (rehydrate) and the
    // history entry exists, so what is restored describes the page now on screen.
    restorePageMemory(pageMemoryFor(destination), keptSurvivors, destination)
    // Last, after the destination's own state and offset: focusing scrolls an element
    // into view unless told not to, and the offset just restored is the better answer.
    focusAfterSwap(origin)
  }

  const transitionCapable = document as Document & {
    startViewTransition?: (cb: () => Promise<void> | void) => unknown
  }
  if (level === NavigationLevel.ADVANCED && transitionCapable.startViewTransition) {
    transitionCapable.startViewTransition(performNavigation)
  } else {
    await performNavigation()
  }
}

function morph(target: HTMLElement, html: string): void {
  const doc = sanitizeHTML(html)
  document.title = doc.title || document.title
  target.innerHTML = doc.body.innerHTML
}

/** Absolute URLs already prefetched in this document — one hint per page. */
const prefetched = new Set<string>()

/** True when a link is one the soft-navigation click handler would take. */
function prefetchableHref(a: Element): string | null {
  if (a.hasAttribute?.('download')) return null
  const target = a.getAttribute?.('target')
  if (target && target.toLowerCase() !== '_self') return null
  const href = a.getAttribute?.('href')
  if (!href) return null

  let url: URL
  try { url = new URL(href, location.href) } catch { return null }
  if (url.origin !== location.origin) return null
  if (url.href === location.href) return null
  // A same-document hash is not a page to fetch.
  if (url.pathname === location.pathname && url.search === location.search && url.hash) return null
  return url.href
}

function setupPrefetch(): void {
  document.addEventListener('mouseover', (e) => {
    const target = e.target
    const a = target instanceof Element ? target.closest('a[href]') : null
    if (!a) return
    const href = prefetchableHref(a)
    // Same-origin only (a cross-origin prefetch leaks a request the click would
    // never make), and once per URL: hovering a link ten times is one hint.
    if (!href || prefetched.has(href)) return
    prefetched.add(href)
    const link = document.createElement('link')
    link.rel = 'prefetch'
    link.as = 'document'
    link.href = href
    document.head.appendChild(link)
  })
}
