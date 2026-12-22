/**
 * Island Scanner — the MANIFEST-DRIVEN entry: an adapter, not a scheduler.
 *
 * Loomor has exactly one hydration scheduler (`runtime/IslandLoader.ts`). Two existed
 * until 2026-10-26: this file carried `IslandScheduler` — its own DOM scan, its own
 * visible/interaction/idle triggers, its own observer teardown, its own manual-hydration
 * map and its own event queue — while the generated entry used `IslandLoader`. They
 * disagreed on every one of those, and only one of them is what a compiled page runs.
 *
 * What is genuinely different about a hand-written page is one thing: **where a marker's
 * module lives**. A compiled entry knows `/islands/<feature>/<Name>.mjs` from its
 * generated map; a page without a generated entry reads `data-loomor-module` or the
 * `<script type="loomor/manifest">` island list. That is a resolver, so it is expressed
 * as a resolver: this module reads the manifest, and hands the pass to
 * `scheduleFromMarkers(activate)`.
 *
 * Ordering, the per-frame budget, the four preload triggers, the trigger teardown and
 * `manual` semantics therefore cannot drift between the two entries again. See the
 * hydration-paths note.
 *
 * @module runtime/island-scanner
 */

import { IS_DEV } from './errors.js'
import { syncPageBridgeScope } from './Bridge.js'
import { hydrateManual, scheduleFromMarkers } from './IslandLoader.js'
import { readIslandProps } from './propsTransport.js'
import { reportError } from './RuntimeAPI.js'

/**
 * Island Manifest — maps island names to module paths.
 * Supplied by a hand-written entry; a compiled entry carries its own generated map.
 */
let islandManifest: Record<string, any> = {}

/** Publish the name → module-path map. Merged under the page manifest's entries. */
export function setIslandManifest(manifest: any) {
  islandManifest = manifest
}

/**
 * Parse `<script type="loomor/manifest">` and publish it on
 * `globalThis.__LOOMOR_PAGE_MANIFEST__`; the island `entry` fields feed the resolver.
 */
function loadPageManifest() {
  const script = document.querySelector('script[type="loomor/manifest"]')
  if (!script) return
  try {
    const manifest = JSON.parse(script.textContent as string)
    if (!manifest || typeof manifest !== 'object') return
    ;(globalThis as any).__LOOMOR_PAGE_MANIFEST__ = manifest
    const entries: Record<string, any> = {}
    for (const island of manifest.islands || []) {
      if (island?.name && island.entry) entries[island.name] = island.entry
    }
    islandManifest = { ...entries, ...islandManifest }
  } catch (e: any) {
    console.warn('[Loomor Scanner] Failed to parse page manifest:', e.message)
  }
}

/**
 * The one thing this entry owns: which module hydrates this marker.
 * Authored attribute first, then the manifest map.
 */
function modulePathFor(element: HTMLElement, name: string): string | null {
  return element.getAttribute('data-loomor-module')
    || element.getAttribute('data-module')
    || islandManifest[name]
    || null
}

/**
 * Import the island module and run its generated `hydrate(element, props)` — the SAME
 * module contract a compiled entry uses, so both entries run the same island code.
 */
async function activateMarker(element: HTMLElement, name: string): Promise<void> {
  const modulePath = modulePathFor(element, name)
  if (!modulePath) {
    console.warn('[Loomor Scanner] No module path for Island:', name)
    return
  }

  try {
    // Cache-busting in dev, gated by the runtime's own dev flag: a browser served by
    // `loomor dev` has no bundler-defined `import.meta.env`, so reading that made an
    // edited module come back from cache (BUG-19).
    const moduleUrl = IS_DEV ? `${modulePath}?t=${Date.now()}` : modulePath
    const module: any = await import(moduleUrl)
    if (typeof module.hydrate !== 'function') {
      throw new Error(`Island module "${name}" has no hydrate() function`)
    }
    await module.hydrate(element, readIslandProps(element))
    element.dataset.loomorHydrated = '1'
  } catch (error: any) {
    reportError({
      message: `mount "${name}" failed: ${error?.message ?? String(error)}`,
      islandId: name,
      phase: 'hydration',
    })
    showFallback(element, name, error)
  }
}

/**
 * Visible, in-place failure banner. The registry path reports through `reportError`;
 * a page without a generated entry has no DevTools overlay mounted, so the marker says
 * what broke where the author can see it.
 */
function showFallback(element: HTMLElement, name: string, error: any): void {
  const fallback = document.createElement('div')
  fallback.style.cssText = 'padding:12px 16px;margin:8px 0;background:#fff3cd;border:1px solid #ffc107;border-radius:4px;color:#856404;font-size:13px;font-family:system-ui, sans-serif'
  fallback.innerHTML = `<strong>⚠️ Hydration Error</strong><br>Island "${name}" failed to load.<br><small>${error?.message ?? String(error)}</small>`
  element.appendChild(fallback)
}

/**
 * Main entry for a page without a generated entry: load the manifest, resolve each
 * marker to its module, and let the ONE scheduler decide when it hydrates.
 */
export function hydrateIslands(manifest: any = {}): void {
  if (typeof document === 'undefined') return

  loadPageManifest()
  if (Object.keys(manifest).length > 0) setIslandManifest(manifest)
  // Adopt the page this document booted on, so the first `navigate()` is a boundary
  // and not a second boot — the same half of page scope the generated entry takes
  // This entry publishes no island → bridges map, so a boundary here
  // REPORTS that it cannot classify rather than guessing.
  syncPageBridgeScope()

  // One scheduler, one pass: the triggers, their teardown, the budget and the
  // pre-hydration guard (`installEarlyActivation`) all come from `IslandLoader`; this
  // entry only resolves a marker to its module. There is no second interception layer
  // and no event queue here (see the guard's comment in IslandLoader.ts).
  void scheduleFromMarkers(activateMarker)
}

/** Manual trigger (`preload="manual"`) — every instance of that name, via the scheduler. */
export function hydrateIsland(islandName: string): Promise<void> {
  return hydrateManual(islandName)
}
