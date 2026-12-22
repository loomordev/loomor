// fronts.ts — multiple independent fronts over ONE backend.
//
// A front is a DEPLOYABLE render unit: a set of pages from the
// project's `apps/` trees, served on its own origin, with its own `dist` and its own
// process. This module turns the tree's manifest into that selection and refuses
// the three declarations that would make a front a half-front:
//
//   • a route nobody serves (a typo in `fronts.<name>.routes`)
//   • a page nobody owns (the tree grew a page no front publishes)
//   • a page two fronts claim (two copies of one page, drifting in silence)
//
// It is PURE: no filesystem, no config loading. `scanProject` writes the artifact
// and the servers read the selection, so the rule lives in one place and every
// command (dev/serve/build/doctor) measures the same thing.

import type { ServiceWorkerDeclaration } from '../config/config.js'
import { resolveServiceWorker } from './serviceWorker.js'

/** One page as `scanProject` discovers it. */
export interface ScannedPage {
  name: string
  /** The tree the page was read from (`packages`, `apps/<app>`) — see `app`. */
  root?: string
  /** The app whose tree holds this page; absent on the shared core. */
  app?: string
  route: string
  params?: string[]
  htmlFile: string
  dataFile?: string
  /**
   * The export `runPageLoader` calls, when the page NAMED its loader
   * (`data-loomor-pagedata="name#export"`). ABSENT means the default export —
   * the shape a sibling `<stem>.page.data.*` file always has.
   */
  dataExport?: string
  /** The page's declared delivery; `ssr` when it declares nothing. */
  mode?: 'ssr' | 'ssg' | 'isr' | 'csr'
  /** Seconds; non-zero only for `isr`. */
  ttl?: number
  /** True when the author wrote `data-loomor-mode` (a `ttl` alone does not count). */
  modeDeclared?: boolean
  /**
   * Features that own the islands this page mounts, sorted and de-duplicated.
   *
   * `scanProject` writes it from the page's markers (`data-loomor-island`), which is
   * the only place the tree records that a page in one feature pulls UI from
   * another. A front narrows its island and bridge registries by it (see
   * `bridgeRegistryForFront`), and ABSENT means "the scan that wrote this manifest
   * predates that rule" — the registries are then left whole rather than emptied.
   */
  islandOwners?: string[]
  /**
   * The island NAMES this page mounts, sorted — the page's own markers and any a
   * shared layout supplies.
   *
   * A SHELL island (under `<tree>/shared/`) belongs to its tree rather than to a route
   * family, so ownership cannot say WHICH of them a page shows: a front selects those by
   * mount (`islandsForFront`) instead of by owner, or one shell island would drag the whole
   * bucket into every front. ABSENT means the same thing it means for `islandOwners`.
   */
  islandNames?: string[]
}

/**
 * One entry of the bridge registry, as `compiler/scan.ts` writes it.
 *
 * Only what the bridge FILE states is here: `bridgeDeclarationsInSource` reads literals out
 * of the declaration and leaves a key out when the file did not say it, so an absent field
 * means "not stated", never a default. The ids and files are the whole registry; the rest is
 * what a reader (`dev`, `build`, `doctor`, `snapshot`) avoids opening the file again for.
 */
export interface ManifestBridge {
  id: string
  file: string
  owner?: string
  root?: string
  package?: string
  shared?: boolean
  derived?: boolean
  durability?: string
  scope?: string
  record?: string
  namespace?: string
  sync?: boolean
  /**
   * The declared read contract (`same-origin` | `public` | `owner`, F39). Absent means
   * the declaration stated none, which the servers read as today's bytes:
   * `same-origin`.
   */
  read?: string
  /**
   * The record's declared key names — `state`'s literal top-level keys and a derived
   * bridge's literal `keys`. `null` means the value was computed ("not stated").
   */
  stateKeys?: string[] | null
  projectionKeys?: string[] | null
  /** The SHIPPED record's keys (`__data/<id>.json`), both shapes (F39). */
  recordKeys?: string[] | null
  /** `doctor: { allowPublic: [...] }` — the per-key opt-out from the credential lint. */
  allowPublic?: string[]
}

/** The tree's manifest (`.loomor/manifest.json`) — the shape every front selects from. */
export interface ProjectManifest {
  version: number
  pages: ScannedPage[]
  islands: Record<string, any>
  cabins: Record<string, any>
  /** `namespace` is the record's address when the bridge states one (`bridgeDeclarationsInSource`). */
  bridges: ManifestBridge[]
  [key: string]: any
}

/** A front's declaration in `loomor.config.js`. */
export interface FrontOptions {
  /**
   * The app tree this front publishes (`'apps/shop'`), when the project splits its UI.
   *
   * An app is a second root the scanner walks (`apps/<app>/features`, `apps/<app>/shared`)
   * into ONE manifest, so a front selects one by name instead of re-scanning. `routes`
   * and `features` still add core pages, which is how a shop front keeps the shared
   * shell's pages while publishing the shop app's own.
   */
  root?: string
  /** Route patterns from the manifest (`'/products/:id'`), exactly as scanned. */
  routes?: string[]
  /** Feature names; pages of those features are selected (union with `routes`). */
  features?: string[]
  /** Public origin of THIS front — used by sitemap/canonical and link checks. */
  origin?: string
  /** dev/serve port for this front (`--port` and LOOMOR_PORT still win). */
  port?: number
  /** `build` output directory, relative to the project root. */
  outDir?: string
  // No `data`/`mocks` here: the folders are derived from `root` —
  // `apps/<app>/__data` and `apps/<app>/__mocks` — so two fronts cannot share one and
  // one front cannot shadow another's path.
  /**
   * This front's OWN static folder (what it serves at `/`), relative to the project
   * root. Unset means "use the project's `./public`".
   *
   * Declared per front because a front's favicon, fonts and images are ITS payload:
   * a build copies this folder into the artifact and no sibling's copy travels with it.
   */
  public?: string
  /**
   * This front's offline shell (`compiler/serviceWorker.ts`). Unset means the project's
   * `serviceWorker`, and neither means the front ships no worker.
   */
  serviceWorker?: ServiceWorkerDeclaration
}

/** The `backend` declaration: ONE origin, read by the client and by first paint. */
export interface BackendOptions {
  origin?: string
}

/** Keys a front may declare. An unknown key is an error, not a shrug. */
const FRONT_KEYS = new Set(['root', 'routes', 'features', 'origin', 'port', 'outDir', 'public', 'mocks', 'session', 'serviceWorker'])

/** `fronts.default` is a selector, not a front. */
const FRONT_RESERVED = new Set(['default'])

/** One resolved front: its declaration plus the pages it owns. */
export interface ResolvedFront {
  name: string
  /**
   * Whether THIS checkout hosts the front.
   *
   * A front is declared once, in the one config, but a deployment hosts a subset: the
   * server that serves `store` carries `apps/store` and not `apps/admin`. Under that
   * scope the other fronts stay DECLARED — their `origin` is still the link target a
   * served page needs — and are resolved with no pages, no islands and no bridges, so a
   * missing sibling tree is a deployment shape rather than a declaration error. The
   * default is `true`: without a scope every declared front is hosted here.
   */
  hosted: boolean
  /** The app tree it publishes (`apps/<app>`), or `null` for the shared-only front. */
  root: string | null
  /** The app name behind `root` — what a page's `app` field is compared with. */
  app: string | null
  origin: string
  port: number | null
  outDir: string
  /** `fronts.<name>.public` as declared, or null for the project's `./public`. */
  public: string | null
  /** `fronts.<name>.mocks` as declared, or null for the derived `apps/<app>/__mocks`. */
  mocks: string | null
  /** `fronts.<name>.serviceWorker` as declared; null means the project's key, if any. */
  serviceWorker: ServiceWorkerDeclaration | null
  routes: string[]
  features: string[]
  pages: ScannedPage[]
  /** The island registry this front serves — see `islandsForFront`. */
  islands: Record<string, any>
  /** The bridge registry this front boots — see `bridgeRegistryForFront`. */
  bridges: ManifestBridge[]
}

export interface FrontsResolution {
  declared: boolean
  fronts: Map<string, ResolvedFront>
  defaultFront: string | null
  problems: string[]
}

/**
 * The bridge registry a front serves.
 *
 * A front's pages pull islands by NAME, and an island may belong to a feature the
 * front publishes no page for — so "the bridges of the features I publish" is not
 * the rule, and applying it would strand a page whose island comes from elsewhere.
 * What a front can boot is what its pages reach:
 *
 *   1. every `shared` bridge — the project's registry, readable by every front;
 *   2. bridges declared in the app's OWN shell (`apps/<app>/shared/bridges/`, owner
 *      `<app>`) — the shell ships with the tree, so its front is the one that boots
 *      it, and no sibling front does;
 *   3. bridges owned by a feature that owns an island one of the front's pages
 *      mounts (`page.islandOwners`);
 *   4. bridges owned by a feature the front publishes pages for — its services may
 *      read them server-side even when no island does;
 *   5. bridges a mounted third-party package DECLARES it requires (`requires.bridges`
 *      in its `loomor` block) — resolved INSIDE this front: the id is kept when the
 *      bridge is the project's, a mounted package's, this app's own shell, or a
 *      feature's in THIS app's tree. A sibling app's file with the same id is never
 *      pulled in (see the note on `resolvesInThisFront` below).
 *
 * Everything else stays out, so two fronts over one tree do not boot each other's
 * state modules — the reason a registry was filtered at all (makes a feature's bridge private; this makes the front respect that boundary).
 *
 * A selection with no `islandOwners` anywhere (an older artifact, or a hand-built
 * manifest in a test) is left UNFILTERED: a guess here would drop the bridge a page
 * needs and fail at boot, which is worse than carrying a registry too large.
 *
 * @param {object} spec
 * @param {object} spec.manifest - Manifest from scanProject()
 * @param {object[]} spec.pages - The pages this front publishes
 * @returns {object[]} The registry entries this front may boot
 */
export function bridgeRegistryForFront({ manifest, pages, app = null }: any) {
  const registry: any[] = manifest?.bridges || []
  const owners = reachableOwners(pages)
  // An older artifact names no island owners. It still must not boot a SIBLING app's
  // bridges: with no reachability data, keep the project's own, the app's
  // shell, and the mounted packages — never a feature whose page is not on this front.
  if (!owners) {
    return registry.filter((bridge) =>
      !bridge?.owner ||
      bridge.owner === 'shared' ||
      (typeof app === 'string' && bridge.owner === app) ||
      (typeof bridge.package === 'string' &&
        (manifest?.thirdParty || []).some((pkg: any) => pkg?.name === bridge.package)))
  }

  // A package declares the bridges its own islands read; a package cannot name a FILE,
  // so the requirement is an id — and an id is resolved per front, never globally.
  const packageBridges = new Set<string>()
  const mounted = new Set<string>()
  for (const pkg of manifest?.thirdParty || []) {
    if (typeof pkg?.name === 'string') mounted.add(pkg.name)
    if (!owners.has(pkg?.name)) continue
    for (const id of pkg?.requiresBridges || []) packageBridges.add(id)
  }
  /**
   * Whether an id a package requires can be resolved by THIS front's own tree.
   *
   * A package names ids, so the naive reading — "keep every bridge with this id" —
   * hands every front every app's file. In a project where each app declares its own
   * `session` (the multi-front shape of), a package that requires `session`
   * therefore broke the boot: `scan` refuses a bridge file reachable by two fronts, and
   * the message names two apps that never asked for each other's file (measured in the
   * field: unrelated front declarations — the requirement pulled every app's copy).
   *
   * The file's own path decides: a bridge under `apps/<app>/` belongs to that app's
   * front, and a bridge with no app of its own (the project's shared registry, a
   * mounted package's own module) belongs to everyone. Sibling apps are out.
   *
   * The apps of this front are its declared app AND the apps of the pages it owns: a
   * front declared by `routes` alone (no `root`) still publishes one app's pages, and
   * the requirement has to resolve there — that is the shape `fronts.test.js` pins.
   */
  const frontApps = new Set<string>()
  if (typeof app === 'string') frontApps.add(app)
  for (const page of pages || []) {
    if (typeof page?.app === 'string') frontApps.add(page.app)
  }
  const resolvesInThisFront = (bridge: any): boolean => {
    const dir = /^apps\/([^/]+)\//.exec(String(bridge?.file || ''))?.[1] ?? null
    return dir === null || frontApps.has(dir)
  }

  return registry.filter((bridge) =>
    !bridge?.owner ||
    bridge.owner === 'shared' ||
    // The app's own shell (`apps/<app>/shared/bridges`) belongs to the front that
    // publishes that app. Without this half, the scan records `owner: <app>` and no
    // registry ever boots it — the bridge exists, is documented, and is dead.
    (typeof app === 'string' && bridge.owner === app) ||
    // A bridge a MOUNTED package owns travels with the package: the project mounted
    // it, so every front boots it, whether or not a page happens to mount one of its
    // islands (a shell's header bridge has no island of its own).
    (typeof bridge.package === 'string' && mounted.has(bridge.package)) ||
    owners.has(bridge.owner) ||
    (packageBridges.has(bridge.id) && resolvesInThisFront(bridge)))
}

/**
 * The island registry a front serves — the same owners as its bridge registry.
 *
 * An island is served by URL (`/islands/<feature>/<Name>.mjs`), so two fronts
 * over one tree still share UI: each has its own copy of the tree. What a front
 * does NOT need is the islands of a feature none of its pages mount or publish — and
 * carrying them is not harmless, because the entry generator must be able to
 * resolve a bridge for every island it lists.
 *
 * A SHELL island is the exception to "by owner": it lives under `<tree>/shared/`, so it
 * belongs to the app and not to a route family, and ownership cannot say which of its
 * islands a page shows. Those are selected by MOUNT (`page.islandNames`), or one shell
 * island would pull the bucket into every front.
 *
 * `cabins` are left whole: they are compile-time includes of an island, not
 * separately addressable units, and a cabin may legitimately be shared.
 *
 * @param {object} spec
 * @param {object} spec.manifest - Manifest from scanProject()
 * @param {object[]} spec.pages - The pages this front publishes
 * @returns {object} Island name → its manifest entry
 */
export function islandsForFront({ manifest, pages, app = null }: any) {
  const islands: Record<string, any> = manifest?.islands || {}
  const selected: any[] = pages || []
  const owners = reachableOwners(selected)
  const known = selected.some((page) => Array.isArray(page?.islandNames))
  const mounted = new Set<string>()
  for (const page of selected) for (const name of page?.islandNames || []) mounted.add(name)

  // One island per NAME in the answer, because every consumer downstream — the marker
  // grammar, the hydration registry, `/islands/<feature>/<Name>.mjs` — speaks bare
  // names. The manifest may hold `admin/Cart` and `store/Cart`; a front serves one, and
  // its own app wins over the core (the layout rule, one level over).
  const answer: Record<string, any> = {}
  let narrowed = false
  for (const [key, island] of Object.entries<any>(islands)) {
    const name = island?.name || key
    // A SHELL island (under `<tree>/shared/`) belongs to the tree, not to a feature:
    // its owner is the app, so `owners` cannot say which of them a page shows. Two
    // shapes qualify — the per-app shell stamped by the scan, and the legacy
    // project-wide `shared` owner of a single-tree project.
    const shellIsland = typeof island?.root === 'string' &&
      String(island.file || '').replace(/\\/g, '/').startsWith(`${island.root}/shared/`)
    // A feature NAME is unique inside one app, not across the project (`home` exists in
    // all three apps), so `owners.has(feature)` alone would hand an admin front the
    // seller's `home` islands. The tree a front names is the boundary.
    const sameApp = typeof app !== 'string' || !island?.app || island.app === app
    const keep = !sameApp
      ? false
      : !owners
      ? true
      : shellIsland
        // `known` guards the same way `owners === null` does: an older artifact has no
        // names, and a guess here would drop the island a page is showing.
        ? (known ? mounted.has(name) : true)
        : island?.feature === 'shared'
          ? (known ? mounted.has(name) : owners.has('shared'))
          : owners.has(island?.feature)
    if (!keep) {
      narrowed = true
      continue
    }
    const existing = answer[name]
    if (!existing) {
      if (key !== name) narrowed = true
      answer[name] = island
      continue
    }
    narrowed = true
    if (preferIsland(island, existing, app)) answer[name] = island
  }
  // Nothing filtered and nothing collapsed (the single-tree project): hand back the
  // registry itself, so "islands stay shared" remains an identity, not a copy.
  return narrowed ? answer : islands
}

/**
 * Whether `incoming` beats `incumbent` for one island name in a front of `app`.
 *
 * The front's own app first, the project's core second. Two OTHER apps' islands tie, so
 * the first one scanned wins — which is why `resolveFronts` refuses that ambiguity for a
 * front that never named its app (see `ambiguousIslandNames`), instead of picking one
 * silently.
 * @private
 */
function preferIsland(incoming: any, incumbent: any, app: string | null): boolean {
  const rank = (island: any) => (app && island?.app === app ? 0 : 1)
  return rank(incoming) < rank(incumbent)
}

/**
 * The features a selection reaches: those it publishes pages for, and those that
 * own an island one of those pages mounts.
 *
 * Returns `null` when the selection carries no `islandOwners` at all — the signal
 * that this manifest cannot be filtered (`bridgeRegistryForFront` and
 * `islandsForFront` both leave it whole).
 * @private
 */
function reachableOwners(pages: any): Set<string> | null {
  const selected: any[] = pages || []
  if (!selected.some((page) => Array.isArray(page?.islandOwners))) return null
  const owners = new Set<string>()
  for (const page of selected) {
    if (typeof page?.name === 'string') owners.add(page.name)
    // The page's own TREE is an owner too: its shell bridges (`apps/<app>/shared/`,
    // owner `<app>`) travel with the tree, and no page mounts them as an island.
    if (typeof page?.app === 'string') owners.add(page.app)
    for (const owner of page?.islandOwners || []) owners.add(owner)
  }
  return owners
}

/** A list declaration: a single string is accepted, anything else is ignored. @private */
function asList(value: any): any[] {
  if (Array.isArray(value)) return value.filter((entry) => typeof entry === 'string')
  if (typeof value === 'string') return [value]
  return []
}

/**
 * Routes that are per-front INFRASTRUCTURE, not published content.
 *
 * A not-found page is how a front answers an unknown URL; requiring one front to
 * "own" it would make the other front's 404 a plain text line. Every front serves
 * the tree's fallback, and ownership rules skip it.
 * @private
 */
function fallbackRoutes(manifest: any, config: any): Set<string> {
  const routes = new Set<string>(['/404'])
  const notFound = config?.dev?.notFound
  if (typeof notFound === 'string') routes.add(notFound)
  if (manifest?.pages?.some((page: any) => page.route === '/system/not-found')) routes.add('/system/not-found')
  return routes
}

/** An origin must be `http(s)://host[:port]` with no path — a path is not an origin. @private */
function originProblem(value: any): string | null {
  let parsed: URL
  try {
    parsed = new URL(String(value))
  } catch {
    return `is not a URL ('${value}')`
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return `must be http(s), got '${parsed.protocol}'`
  if (parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
    return `must be an origin with no path, query or credentials ('${value}')`
  }
  return null
}

/**
 * The app trees this checkout does NOT carry, read from the front declarations.
 *
 * A front another deployment hosts stays DECLARED here — its `origin` is the link target the
 * hosted front's pages already emit — but its pages are not in this tree. Its app name is the
 * answer to every question that has to know that: `resolveFronts` exempts those pages from
 * "every page has an owner", and the scan DEFERS a project-level declaration whose key names
 * one of them (`scan.ts :: checkRouteRules`) instead of refusing a deployment that is merely
 * incomplete.
 *
 * Empty without a scope (`only`), so a command that declared no deployment scope relaxes
 * nothing — a sparse checkout is then scanned as the half-deployed tree it is.
 *
 * @param {object} spec
 * @param {object} [spec.config] - The project config (`fronts`)
 * @param {string|null} [spec.only] - The one front THIS checkout hosts, or null
 * @returns {Set<string>} App names (`'store'`) whose tree is not in this checkout
 */
export function foreignAppNames({ config = {}, only = null }: any): Set<string> {
  const apps = new Set<string>()
  const hostedOnly = only === null || only === undefined || only === '' ? null : String(only)
  if (hostedOnly === null) return apps
  const declared = config?.fronts
  if (!declared || typeof declared !== 'object' || Array.isArray(declared)) return apps
  for (const [name, spec] of Object.entries<any>(declared)) {
    // `default` is a selector, not a front, and a malformed declaration is `resolveFronts`'
    // to report: this reads app names, never declarations.
    if (FRONT_RESERVED.has(name) || name === hostedOnly) continue
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue
    const declaredRoot = typeof spec.root === 'string'
      ? spec.root.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
      : ''
    const matched = /^apps\/([\w.-]+)$/.exec(declaredRoot)
    if (matched) apps.add(matched[1])
  }
  return apps
}

/**
 * Resolve `config.fronts` against the manifest.
 *
 * @param {object} spec
 * @param {object} spec.manifest - Manifest from scanProject()
 * @param {object} [spec.config] - The project config (only `fronts` and `dev.notFound` are read)
 * @param {string|null} [spec.only] - The one front THIS checkout hosts (`--hosted-only`).
 *   Every other declared front is returned with `hosted: false` and no selection.
 * @returns {FrontsResolution} The selection plus every declaration problem
 */
export function resolveFronts({ manifest, config = {}, only = null }: any): FrontsResolution {
  const problems: string[] = []
  const fronts = new Map<string, ResolvedFront>()
  const declared = config?.fronts

  if (declared === undefined) return { declared: false, fronts, defaultFront: null, problems }
  if (!declared || typeof declared !== 'object' || Array.isArray(declared)) {
    return { declared: true, fronts, defaultFront: null, problems: ['`fronts` must be an object of front declarations'] }
  }

  const pages: any[] = manifest?.pages || []
  const fallback = fallbackRoutes(manifest, config)
  // The deployment scope (`--hosted-only --front <name>`): this checkout contains one
  // front's tree and the rest run on other servers, so their pages are not here to
  // claim. Their declarations are still read for `origin`, and their app trees — when
  // the checkout is complete — are exempt from the "every page has an owner" rule,
  // because in this deployment they are nobody's business.
  const hostedOnly = only === null || only === undefined || only === '' ? null : String(only)
  const foreignApps = foreignAppNames({ config, only: hostedOnly })

  // Which apps ship an island by each NAME. A front that never names its app cannot
  // answer "my `Cart` or theirs?", and picking one silently is the kind of believable
  // wrong page this codebase refuses.
  const appIslandNames = new Map<string, Set<string>>()
  for (const [key, island] of Object.entries<any>(manifest?.islands || {})) {
    if (!island?.app) continue
    const name = island?.name || key
    const set = appIslandNames.get(name) || new Set<string>()
    set.add(island.app)
    appIslandNames.set(name, set)
  }

  for (const [name, spec] of Object.entries<any>(declared)) {
    if (FRONT_RESERVED.has(name)) continue
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      problems.push(`fronts.${name} must be an object`)
      continue
    }
    for (const key of Object.keys(spec)) {
      if (!FRONT_KEYS.has(key)) {
        problems.push(`fronts.${name}.${key} is not a front declaration (allowed: ${[...FRONT_KEYS].join(', ')})`)
      }
    }

    // A front another deployment hosts. Nothing about its selection is validated here —
    // its pages are not in this tree — but its origin still is: that string is the link
    // target the hosted front keeps in its own pages.
    if (hostedOnly !== null && hostedOnly !== name) {
      let origin = ''
      if (spec.origin !== undefined) {
        const problem = originProblem(spec.origin)
        if (problem) problems.push(`fronts.${name}.origin ${problem}`)
        else origin = String(spec.origin).replace(/\/$/, '')
      }
      const declaredRoot = typeof spec.root === 'string'
        ? spec.root.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
        : ''
      const matched = /^apps\/([\w.-]+)$/.exec(declaredRoot)
      fronts.set(name, {
        name,
        hosted: false,
        root: matched ? declaredRoot : null,
        app: matched ? matched[1] : null,
        origin,
        port: null,
        outDir: typeof spec.outDir === 'string' && spec.outDir ? spec.outDir : `dist/${name}`,
        public: null,
        mocks: null,
        serviceWorker: null,
        routes: [],
        features: [],
        pages: [],
        islands: {},
        bridges: [],
      })
      continue
    }

    const routes = asList(spec.routes)
    const features = asList(spec.features)
    let root: string | null = null
    let app: string | null = null
    if (spec.root !== undefined) {
      const declared = String(spec.root).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
      const matched = /^apps\/([\w.-]+)$/.exec(declared)
      if (!matched) {
        problems.push(`fronts.${name}.root must name an app tree like 'apps/admin', got '${spec.root}'`)
      } else if (!pages.some((page) => page.app === matched[1])) {
        const found = [...new Set(pages.map((page) => page.app).filter(Boolean))]
        problems.push(`fronts.${name}.root names '${declared}', which is not an app tree in this project ` +
          `(apps with pages: ${found.length > 0 ? found.join(', ') : 'none'})`)
      } else {
        root = declared
        app = matched[1]
      }
    }
    if (routes.length === 0 && features.length === 0 && app === null) {
      problems.push(`fronts.${name} selects no pages — declare \`root\`, \`routes\` or \`features\``)
    }

    for (const route of routes) {
      if (!pages.some((page) => page.route === route)) {
        problems.push(`fronts.${name}.routes names '${route}', which no page in the manifest serves`)
      }
    }
    for (const feature of features) {
      if (!pages.some((page) => page.name === feature)) {
        problems.push(`fronts.${name}.features names '${feature}', which has no pages in the manifest`)
      }
    }

    let origin = ''
    if (spec.origin !== undefined) {
      const problem = originProblem(spec.origin)
      if (problem) problems.push(`fronts.${name}.origin ${problem}`)
      else origin = String(spec.origin).replace(/\/$/, '')
    }

    // The static folder and the fixture folder: declared, not resolved, because every
    // reader resolves against the project root. The RECORD folder is not declared here
    // at all: it is derived from the app tree (`apps/<app>/__data`) so one front cannot
    // shadow another's path. `mocks` is the one exception, and only because a
    // fixture never ships: it is read by `dev` alone, so moving it costs nothing at
    // deploy time and is what lets a checkout keep its fixtures outside the tree.
    const declaredFolder = (key: 'public' | 'mocks', example: string): string | null => {
      const value = spec[key]
      if (value === undefined) return null
      if (typeof value !== 'string' || value.trim() === '') {
        problems.push(`fronts.${name}.${key} must be a folder path like '${example}', got '${value}'`)
        return null
      }
      return value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '') || null
    }
    const publicDir = declaredFolder('public', 'apps/store/public')
    const mocksDir = declaredFolder('mocks', 'apps/store/__mocks')

    // The offline shell's SHAPE is settled here, at boot: its entry is read only by a
    // command that has a filesystem, but a string where an object belongs is a mistake
    // no command should discover later with a different message.
    const serviceWorker = spec.serviceWorker ?? null
    for (const message of resolveServiceWorker({ config: {}, front: { name, app, serviceWorker } }).problems) {
      problems.push(message)
    }

    let port: number | null = null
    if (spec.port !== undefined) {
      port = Number(spec.port)
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        problems.push(`fronts.${name}.port must be a port number between 0 and 65535, got '${spec.port}'`)
        port = null
      }
    }

    // `root` is a BASE selection (the app's pages); `routes` and `features` add to it,
    // so a front can publish its app plus a core page without listing the app again.
    // A fallback page comes from the app too: the store's 404 must not be the admin's
    // 404, because that page carries the store's islands and bridges with it.
    const selected = pages.filter((page) =>
      routes.includes(page.route) ||
      features.includes(page.name) ||
      (app !== null && page.app === app) ||
      (fallback.has(page.route) && (app === null || page.app === app)))

    if (app === null) {
      const ambiguous = new Map<string, Set<string>>()
      for (const page of selected) {
        for (const name of page.islandNames || []) {
          const apps = appIslandNames.get(name)
          if (apps && apps.size > 1) ambiguous.set(name, apps)
        }
      }
      for (const [islandName, apps] of ambiguous) {
        problems.push(`fronts.${name} publishes island '${islandName}', which apps ${[...apps].join(' and ')} ` +
          `both ship — declare \`fronts.${name}.root\` so the front serves one app's UI`)
      }
    }

    // A FALLBACK page is infrastructure every front serves, not a page this front
    // publishes. Counting it as reachable would put its app's bridges in every registry
    // the store's 404 page would make the admin boot the store's cart.
    const owned = selected.filter((page: any) =>
      !(fallback.has(page.route) && !routes.includes(page.route)))

    fronts.set(name, {
      name,
      hosted: true,
      root,
      app,
      origin,
      port,
      outDir: typeof spec.outDir === 'string' && spec.outDir ? spec.outDir : `dist/${name}`,
      public: publicDir,
      mocks: mocksDir,
      serviceWorker,
      routes,
      features,
      pages: selected,
      // The fallback page still RENDERS here, so its islands must be in the registry;
      // only its bridges are kept out (a 404 page must not import a sibling's state).
      islands: islandsForFront({ manifest, pages: selected, app }),
      bridges: bridgeRegistryForFront({ manifest, pages: owned, app }),
    })
  }

  if (fronts.size === 0) problems.push('`fronts` declares no front')
  else if (hostedOnly === null && ![...fronts.values()].some((entry) => entry.hosted)) {
    problems.push('`fronts` declares no hosted front')
  }

  let defaultFront: string | null = null
  if (hostedOnly !== null) {
    if (!fronts.has(hostedOnly)) {
      problems.push(`--hosted-only names '${hostedOnly}', which is not a declared front ` +
        `(declared: ${[...fronts.keys()].join(', ') || 'none'})`)
    } else {
      // The scope IS the selection: a deployment that hosts one front does not fall back
      // to whatever the repository declared as the default for a developer's machine.
      defaultFront = hostedOnly
    }
  } else if (declared.default !== undefined) {
    if (typeof declared.default !== 'string' || !fronts.has(declared.default)) {
      problems.push(`fronts.default names '${declared.default}', which is not a declared front`)
    } else {
      defaultFront = declared.default
    }
  }
  if (defaultFront === null) {
    // Only a front this checkout HOSTS can be the default; a page-less sibling is not a
    // candidate just because it is the only remaining declaration.
    const hosted = [...fronts.values()].filter((entry) => entry.hosted)
    if (hosted.length === 1) defaultFront = hosted[0].name
  }

  // Ownership: every published page belongs to exactly one front. Fallback pages
  // are per-front infrastructure and are exempt (they are in every front's list).
  //
  // A route claimed by two fronts is refused only when both claims are the SAME page.
  // With app trees, two different apps may both serve `/orders`: they are two pages on
  // two origins, so the duplicate is the deployment shape working, not a
  // conflict. One page on two fronts is still two copies of one truth, and is refused.
  const owners = new Map<string, { front: string; app: string | null }[]>()
  for (const front of fronts.values()) {
    if (!front.hosted) continue
    for (const page of front.pages) {
      if (fallback.has(page.route) && !front.routes.includes(page.route)) continue
      const list = owners.get(page.route) || []
      if (!list.some((entry) => entry.front === front.name)) list.push({ front: front.name, app: page.app ?? null })
      owners.set(page.route, list)
    }
  }
  for (const page of pages) {
    if (fallback.has(page.route)) continue
    // A sibling app's page is in the tree only when the checkout is complete; the
    // deployment that hosts only this front is not responsible for it.
    if (page.app && foreignApps.has(page.app)) continue
    const list = owners.get(page.route) || []
    if (list.length === 0) {
      problems.push(`page '${page.route}' belongs to no front — add it to a front's root/routes/features, or remove it from the tree`)
    } else if (list.length > 1 && list.every((entry) => entry.app === list[0].app)) {
      problems.push(`page '${page.route}' is claimed by both '${list[0].front}' and '${list[1].front}' — one page, one front`)
    }
  }

  return { declared: true, fronts, defaultFront, problems }
}

/**
 * The manifest a command serves: the tree's manifest with only the front's pages.
 *
 * `cabins` stay whole on purpose. The island and bridge
 * registries are narrowed to what this front's pages reach
 * (`islandsForFront`, `bridgeRegistryForFront`): a feature's state must not boot
 * in another front, and an island list that names bridges the registry dropped
 * makes entry generation fail for a page that will never mount them.
 *
 * @throws when `--front` is given for a project without fronts, when the
 *         declarations are invalid, or when the named front does not exist
 */
export function selectFront({ manifest, config = {}, front, hostedOnly = false }: {
  manifest: ProjectManifest
  config?: any
  front?: string | null
  /** `--hosted-only`: the named front is the ONE this checkout hosts. */
  hostedOnly?: boolean
}): {
  manifest: ProjectManifest
  front: ResolvedFront | null
  fronts: Map<string, ResolvedFront>
} {
  // The flag is meaningless without a name: "only the hosted ones" and "only this one"
  // are different sentences, and only the second one can be acted on.
  if (hostedOnly && (front === undefined || front === null || front === '')) {
    throw new Error('[loomor] --hosted-only needs --front <name> — it names the front this checkout hosts')
  }
  const resolved = resolveFronts({ manifest, config, only: hostedOnly ? front : null })
  if (!resolved.declared) {
    if (front !== undefined && front !== null) {
      throw new Error(`[loomor] --front ${front}: this project declares no fronts (add a \`fronts\` object to loomor.config.js)`)
    }
    return { manifest, front: null, fronts: resolved.fronts }
  }
  if (resolved.problems.length > 0) {
    throw new Error(`[loomor] front declarations are invalid:\n  - ${resolved.problems.join('\n  - ')}`)
  }
  const name = front ?? resolved.defaultFront
  if (name === null || name === undefined) {
    throw new Error(`[loomor] no front selected — pass --front <name> (declared: ${[...resolved.fronts.keys()].join(', ')})`)
  }
  const chosen = resolved.fronts.get(String(name))
  if (!chosen) {
    throw new Error(`[loomor] unknown front '${name}' (declared: ${[...resolved.fronts.keys()].join(', ')})`)
  }
  return {
    // The front's pages, islands and bridges; cabins stay whole.
    manifest: { ...manifest, pages: chosen.pages, islands: chosen.islands, bridges: chosen.bridges },
    front: chosen,
    fronts: resolved.fronts,
  }
}

/**
 * The page-manifest `apiBase` a front publishes.
 *
 * One declaration (`backend.origin`) becomes the prefix the bridge transport adds
 * to a page-relative endpoint. No origin declared → `''`, today's same-origin
 * behaviour, byte for byte.
 */
export function apiBaseOf(config: any): string {
  const origin = config?.backend?.origin
  if (typeof origin !== 'string' || origin === '') return ''
  const problem = originProblem(origin)
  if (problem) throw new Error(`[loomor] backend.origin ${problem}`)
  return origin.replace(/\/$/, '')
}

/** One front's address as the page manifest publishes it. */
export interface FrontOrigin {
  /** The front's deployed origin (`https://admin.store.com`) — the link target its own pages emit. */
  origin: string
  /**
   * The dev port this checkout resolved for the front, when it resolved one.
   *
   * Absent under `--hosted-only` for a front this checkout does not host: its loopback port is a
   * fact about THAT deployment's working copy, and a checkout that cannot run it has no answer.
   */
  port?: number
}

/**
 * The project's front map, as the page manifest publishes it: `{ name: { origin, port? } }`.
 *
 * It is the ONE place a page can learn where a SIBLING front lives, which is what a cross-front
 * link needs: the target of such a link is that front's `origin`, published at build time, and no
 * request or environment variable can supply it afterwards. Every declared front is in the map —
 * the ones this checkout does not host included, whose `origin` is exactly why they stay declared
 * under `--hosted-only`. `port` rides along only when this checkout resolved one, and the whole key
 * is absent when the project declares no `fronts` at all, so a single-front tree's page manifest is
 * byte for byte what it was.
 *
 * Publishing all of them discloses nothing: each `origin` is the address its own front puts in its
 * sitemap and canonical links, and the same address is the target of the link being built.
 *
 * @param {Map<string, ResolvedFront>} fronts - The map a resolution carries
 *   (`resolveFronts(...).fronts`, or `selectFront(...).fronts`)
 * @returns {Record<string, FrontOrigin>} Front name → its address; `{}` when none are declared
 */
export function frontMapOf(fronts: Map<string, ResolvedFront> | undefined): Record<string, FrontOrigin> {
  const map: Record<string, FrontOrigin> = {}
  if (!fronts) return map
  for (const front of fronts.values()) {
    map[front.name] = front.port === null || front.port === undefined
      ? { origin: front.origin }
      : { origin: front.origin, port: front.port }
  }
  return map
}
