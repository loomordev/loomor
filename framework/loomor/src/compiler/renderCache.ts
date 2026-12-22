// renderCache.ts — mtime-keyed caches for the SSR path (dev speed, zero contract risk).
//
// The render pipeline used to redo its stable work on EVERY request: read the page
// file (twice), read every cabin, and recompile every island's SSR function through
// the whole compiler + `vm.compileFunction`. None of that output changes until a
// file changes — and "an edit is the next request's truth" already names the exact
// invalidation key: the file's mtime. These caches hold the STABLE half of a render
// (text and compiled functions); the live half (bridge snapshots, params, props,
// state) stays per request, so served bytes are byte-identical to an uncached render
// — `build-parity` is the lock for that claim.
import { readFileSync, statSync } from 'node:fs'

/**
 * The mtime of a file, or 0 when it does not exist.
 *
 * Exported despite the audit's "dead code" note: `compiler/ssrPage.ts` calls it to build the
 * island-render cache key, so it has a live consumer outside this module. `@private` marks
 * it as internal to the render path, not as unused.
 */
export function mtimeMs(file: string): number {
  try { return statSync(file).mtimeMs } catch { return 0 }
}

const CAP = 2048

const textCache = new Map<string, { mtime: number; text: string }>()

/**
 * A file's text, cached while its mtime is unchanged.
 *
 * A `statSync` per read is the whole cost of the cache — an order of magnitude
 * cheaper than reading and re-holding the file, and it is exactly the watcher's
 * own notion of "changed".
 */
export function cachedText(file: string): string {
  const mtime = mtimeMs(file)
  const hit = textCache.get(file)
  if (hit && hit.mtime === mtime) return hit.text
  const text = readFileSync(file, 'utf8')
  if (textCache.size > CAP) textCache.clear()
  textCache.set(file, { mtime, text })
  return text
}

// One compiled SSR render function per island, keyed by its full signature (file
// mtime + cabin signature). Editing an island or any cabin mints a new key, so a
// stale compiled function can never be served.
const renderCache = new Map<string, Function>()

/**
 * The compiled SSR function of one island, or `compile()` when the key is new.
 *
 * @param key - `${file}@${mtime}#${cabinSignature}` — everything the compiled
 *   function closed over at compile time
 * @param compile - Runs the pipeline and returns the island's `renderToString`
 */
export function cachedIslandRender(key: string, compile: () => Function): Function {
  const hit = renderCache.get(key)
  if (hit) return hit
  const fn = compile()
  if (renderCache.size > CAP) renderCache.clear()
  renderCache.set(key, fn)
  return fn
}

/** Test/inspection hook: how many compiled island functions the cache holds. */
export function islandRenderCacheSize(): number {
  return renderCache.size
}
