// devtrack.ts — the DevTools channel, one lazy link away from the page's graph.
//
// `devtools.ts` is an overlay only a `loomor dev` page can use, but it used to be
// reached by STATIC imports from Island, hydration, IslandLoader, Bridge, every
// compiled island module and the runtime barrel — so a built page downloaded it on
// every request, because `IS_DEV` is true in any browser without a bundler (report
// R-07). Callers now ask THIS module and it imports the real one only on a page the
// dev server served (`errors.ts :: isDevChannel`). Every call below is a diagnostic:
// a queue keeps ordering, and nothing ever awaits the panel.
import { isDevChannel } from './errors.js'

let loaded: any = null
let loading: Promise<any> | null = null
const pending: Array<(devtools: any) => void> = []

function begin(): Promise<any> | null {
  if (!isDevChannel()) return null
  if (loading) return loading
  loading = import('./devtools.js').then((module: any) => {
    loaded = module
    for (const call of pending.splice(0)) call(module)
    return module
  }).catch(() => null)
  return loading
}

function whenReady(call: (devtools: any) => void): void {
  if (!begin()) return
  if (loaded) {
    call(loaded)
    return
  }
  pending.push(call)
}

/** Resolve when the module has arrived — or at once when this page has no channel. */
export function devtrackReady(): Promise<void> {
  const inFlight = begin()
  return inFlight ? inFlight.then(() => undefined) : Promise.resolve()
}

/** Boot the panel/tools registry if this page can have one. */
export function ensureDevTools(): void {
  whenReady((devtools) => devtools.ensureDevTools())
}

/** Record a mounted island for the panel. */
export function devTrackIsland(instance: { name?: string } | null | undefined): void {
  if (!instance?.name) return
  whenReady((devtools) => devtools.devTrackIsland(instance))
}

/** Drop a destroyed island from the panel's registry. */
export function devUntrackIsland(instance: { name?: string } | null | undefined): void {
  if (!instance?.name) return
  whenReady((devtools) => devtools.devUntrackIsland(instance))
}

/** Record a resolved bridge API for the panel. */
export function devTrackBridge(id: string, api: unknown): void {
  if (!id) return
  whenReady((devtools) => devtools.devTrackBridge(id, api))
}

/** The `ssr` adoption report — reached from `RuntimeAPI`. */
export function reportAdoption(island: string, refs: Record<string, any>, checks: any[]): void {
  whenReady((devtools) => devtools.verifyAdoption(island, refs, checks))
}