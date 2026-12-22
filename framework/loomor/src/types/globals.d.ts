/**
 * The global surface Loomor installs or reads.
 *
 * Everything here is a HOST fact (a dev global, a page manifest, a bundler's env
 * object), not a framework contract — the contracts live in
 * docs/contracts/loomor.d.ts. Declared once so the runtime sources never
 * have to spell `globalThis` through a cast.
 */

export {}

declare global {
  /** Set by the server renderer: "this is not a page" (Bridge ladder step 3). */
  var __LOOMOR_SERVER__: boolean | undefined

  /** Deno, when the compiler runs under it instead of Node (portable file reads). */
  var Deno: { readTextFile(path: string): Promise<string> }

  /** The page manifest the server writes into the document. */
  var __LOOMOR_PAGE_MANIFEST__: {
    bridgeSnapshots?: Record<string, Record<string, unknown>>
    /** Those snapshots were read once at boot (`loomor serve`), so they are a cache, not this request's answer. */
    bridgeSnapshotsCached?: boolean
    /**
     * The project's declared fronts (`compiler/fronts.ts :: frontMapOf`) — where a SIBLING front
     * lives, so a cross-front link is absolute here and on a deployed origin alike. Absent on a
     * project that declares no `fronts`.
     */
    fronts?: Record<string, { origin: string, port?: number }>
    [field: string]: unknown
  } | undefined

  /** The programmatic devtools surface installed by runtime/devtools. */
  interface LoomorDevToolsApi {
    islands: Map<string, unknown>
    bridges: Map<string, unknown>
    bindings: Map<string, unknown>
    effects: Map<string, unknown>
    warnings: string[]
    trackIsland(name: string, instance: unknown): void
    trackBridge(id: string, api: unknown): void
    inspectIsland(id: string): unknown
    inspectBridge(id: string): unknown
  }

  /**
   * The visual overlay a dev page shows: a closed 15px-radius badge until something is
   * logged as an error, then the full-width footer panel.
   */
  interface LoomorDevOverlay {
    overlay: HTMLElement
    /** The idle circle that opens the panel. */
    badge?: HTMLElement
    logContainer: HTMLElement
    lineCount: number
    /** Show the footer panel (what an error does, and what the badge click does). */
    open?(): void
    /** Hide the panel and return to the badge. */
    close?(): void
    /** Empty the log and the collected warnings, then return to the badge. */
    clear?(): void
    /**
     * Error lines still treated as LIVE, by the HOME that raised them. A bridge write that
     * later lands on the same home marks its lines resolved (report F16).
     */
    unresolvedErrors?: Map<string, HTMLElement[]>
    /** The panel is on screen because of an error — the only case a recovery closes it. */
    openedByError?: boolean
    /**
     * Programmatic inspection. It is a FIELD of the one dev global,
     * not a global of its own — `__LOOMOR_DEVTOOLS__` was removed.
     */
    tools?: LoomorDevToolsApi
  }

  interface Window {
    /** Dev-only bridge handles — absent in production builds. */
    __LOOMOR_BRIDGES__?: Record<string, unknown>
    __LOOMOR_HYDRATION_MANAGER__?: { hydrateImmediate(islandId: string): void }
    __LOOMOR_DEV__?: LoomorDevOverlay
  }

  interface ImportMeta {
    /** A bundler's env object; absent outside a bundler. */
    env?: { DEV?: boolean; PROD?: boolean; [key: string]: unknown }
    /** A bundler's HMR channel; absent outside a dev bundler. */
    hot?: {
      on(event: string, cb: (data: unknown) => void): void
      accept?(cb?: () => void): void
    }
  }
}
