// route-map.ts — THE page→URL rule, in one place.
//
// Two subsystems used to answer "what URL does this page own?" separately: the
// project scan (which `loomor dev`/`build` serve from) read the path UNDER `pages/`
// and dropped the feature folder, while an older route table prefixed the feature
// name. On the store's tree that disagreed on every nested page. This module is the
// single answer; `compiler/scan.ts` and the CLI's route matching both call it.
//
//   apps/<app>/features/<feature>/pages/<path>/index.html → /<feature>/<path>
//   apps/<app>/features/<feature>/pages/<path>/<name>.html → /<feature>/<path>/<name>
//
// A feature owns its URL PREFIX. `index.html` collapses into its own folder, and a
// leaf page may also simply be named after its route (`orders.html` ≡
// `orders/index.html`), so a route family never needs a folder just to hold one
// file.
//
// Two segment spellings are PATTERNS rather than URLs, and `routeIsDynamic` is the one
// predicate for both:
//
//   [id].html                        → :id            one segment
//   [...rest]/index.html             → ...rest        a catch-all: it matches `/docs`
//                                                      (rest = '') and `/docs/a/b`
//                                                      (rest = 'a/b'), and it must be
//                                                      the LAST segment of the route
//   [[id]].html                       → REFUSED        brackets are syntax, not literal URL
//                                                      text: a bracketed segment must be
//                                                      exactly `[param]` or `[...rest]`
//
// Two declared exceptions, both in `loomor.config.js` under `routing`:
//
//   base: 'home'                     — the ONE feature mounted at `/` (its pages
//                                      skip the prefix: `home/pages/index.html` → `/`)
//   routes: { 'system/pages/sitemap.html': '/sitemap' }
//                                    — one page whose URL is not under its feature
//
// Everything else is mechanical: no magic feature names, no silent first-wins.

/** How `routing` in `loomor.config.js` bends the page rule. */
export interface PageRouteRules {
  /** The feature mounted at the URL root; every other feature keeps its prefix. */
  base?: string
  /** Page-level exceptions, keyed `'<feature>/pages/<path>.html'` → absolute route. */
  routes?: Record<string, string>
  /**
   * One sample URL per PATTERN, keyed by the manifest route (`'/products/:id'` →
   * `'/products/p1'`): the URL a tool that must make a request uses for a route no
   * single URL owns. `loomor doctor`'s render pass is the reader today — it renders
   * the sample and reports the finding under the pattern, so a family's SSR is
   * measured instead of skipped.
   */
  samples?: Record<string, string>
}

/** Read the page rule's two knobs off a loaded project config. */
export function routeRulesOf(config: any): PageRouteRules {
  const routing = config?.routing || {}
  return {
    ...(typeof routing.base === 'string' && routing.base ? { base: routing.base } : {}),
    ...(routing.routes && typeof routing.routes === 'object' ? { routes: routing.routes } : {}),
    ...(routing.samples && typeof routing.samples === 'object' ? { samples: routing.samples } : {}),
  }
}

/** `'features/admin/pages/orders.html'` → `'admin/pages/orders.html'`. */
function pageKey(feature: string, relUnderPages: string): string {
  return `${feature}/pages/${relUnderPages.replace(/\\/g, '/').replace(/^\/+/, '')}`
}

/** Accept the short (`'system/pages/x.html'`) and feature-rooted (`'features/system/pages/x.html'`) spellings. */
function normalizeOverrideKey(key: string): string {
  return key
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^features\//, '')
    .replace(/^\/+/, '')
}

/**
 * The URL segments one page owns, in page spelling (dynamic segments stay `[id]`).
 *
 * @param feature - Feature directory name (the page's owner)
 * @param relUnderPages - File path relative to the feature's `pages/`, forward slashes
 * @param rules - `routing.base` / `routing.routes` of the project
 */
export function routeSegmentsForPage(feature: string, relUnderPages: string, rules: PageRouteRules = {}): string[] {
  const rel = relUnderPages.replace(/\\/g, '/').replace(/^\/+/, '')

  // An explicit exception is the whole URL — it is not re-prefixed or collapsed.
  const overrides = rules.routes || {}
  const declared = overrides[pageKey(feature, rel)] ?? overrides[normalizeOverrideKey(pageKey(feature, rel))]
  if (typeof declared === 'string') {
    return declared.split('/').filter(Boolean)
  }

  const segments = rel.replace(/\.html$/, '').split('/').filter(Boolean)
  // `index.html` is the route of its own folder — at any depth, including the root.
  if (segments[segments.length - 1] === 'index') segments.pop()

  // The base feature is the root route's single exception: no prefix.
  const prefix = feature === rules.base ? '' : feature
  return prefix ? [prefix, ...segments] : segments
}

/**
 * Whether a route names a CONCRETE URL, or is a pattern a request has to be matched to.
 *
 * Two pattern segments exist, and every subsystem that asks "can a URL name this route
 * directly?" must answer with this one predicate: a build that has no single output for
 * it (`cli/build.ts`), a render pass that cannot request it (`commands/doctor.ts`), a
 * sitemap entry that would name infinitely many URLs (`cli/dev-server.ts :: sitemapXML`).
 * A `:param` is ONE segment; a `...rest` is a catch-all that swallows the rest, zero
 * segments included.
 *
 * @param {string} route - Manifest route (`/products/:id`, `/docs/...rest`, `/cart`)
 * @returns {boolean} True when the route is a pattern, not a URL
 */
export function routeIsDynamic(route: any): boolean {
  return /(^|\/)(:|\.\.\.)/.test(String(route || ''))
}

/**
 * The declared sample URL for a route pattern, or `null` when the project named none.
 *
 * A pattern has no URL of its own, so any consumer that must MAKE a request (the
 * render pass in `doctor`) needs one declared, not invented: a sample that guessed a
 * parameter would measure a page the app may not have. Reading it here rather than in
 * the consumer keeps the rule with the route table it describes.
 *
 * @param rules - `routeRulesOf(config)`
 * @param route - Manifest route (`/products/:id`)
 */
export function sampleURLFor(rules: PageRouteRules, route: string): string | null {
  const sample = rules?.samples?.[route]
  return typeof sample === 'string' && sample ? sample : null
}

/**
 * Match a manifest route pattern against a URL pathname.
 *
 * The grammar is the one `pageRoute()` writes: literal segments, `:name` (exactly one
 * segment) and `...name` — a CATCH-ALL that swallows the rest of the path, zero segments
 * included, and only ever as the last segment (`/docs/...rest` answers `/docs` with
 * `rest === ''` and `/docs/a/b` with `rest === 'a/b'`; segments are decoded one by one,
 * the `/` between them is the join). A catch-all that is NOT last is refused where the
 * route is minted, so a pattern here is a declaration this reads and never guesses at.
 *
 * It lives here, beside the rule that writes the pattern, because three subsystems ask
 * it (`dev`, `serve`, and the scan's own check that a declared sample fits its route).
 *
 * @public
 * @returns {Record<string,string>|null} The route params, or null when it does not match
 */
export function matchRoute(route: any, pathname: any) {
  const pattern = route === '/' ? [] : route.split('/').filter(Boolean)
  const parts = pathname === '/' ? [] : pathname.split('/').filter(Boolean)
  const params: Record<string, any> = {}
  for (let i = 0; i < pattern.length; i++) {
    const expected = pattern[i]
    if (expected.startsWith('...')) {
      if (i !== pattern.length - 1) return null
      params[expected.slice(3)] = parts.slice(i).map((part: any) => decodeURIComponent(part)).join('/')
      return params
    }
    if (i >= parts.length) return null
    if (expected.startsWith(':')) { params[expected.slice(1)] = decodeURIComponent(parts[i]); continue }
    if (expected !== decodeURIComponent(parts[i])) return null
  }
  return pattern.length === parts.length ? params : null
}

/** The page's route in manifest spelling (`/admin/orders/:id`). */
export function pageRoute(feature: string, relUnderPages: string, rules: PageRouteRules = {}): string {
  const segments = routeSegmentsForPage(feature, relUnderPages, rules)
  const malformedBracket = segments.find((segment) =>
    /[\[\]]/.test(segment) && !/^\[(?:\.\.\.)?[\w-]+\]$/.test(segment),
  )
  if (malformedBracket !== undefined) {
    throw new Error(
      `[Loomor route] '${relUnderPages}' of feature '${feature}' uses unsupported bracket segment '${malformedBracket}'. ` +
      `A bracketed segment must be exactly '[param]' (one segment) or '[...rest]' (catch-all); ` +
      `optional and malformed bracket syntax is not supported.`,
    )
  }
  const routeSegments = segments
    // The manifest spells a catch-all `...slug` (the CLI's route matcher
    // resolves it) and a dynamic segment `:id`.
    .map((segment) => /^\[\.{3}([\w-]+)\]$/.test(segment) ? `...${segment.slice(4, -1)}`
      : /^\[([\w-]+)\]$/.test(segment) ? `:${segment.slice(1, -1)}`
      : segment)
  // A catch-all swallows the REST of the path, so a segment after one could never be
  // reached: the route exists and no request can name it — the silent dead page this
  // spelling produced before the matcher understood it (09 row 174). Refused at the
  // page rule, where the file name is still in hand.
  const catchAllAt = routeSegments.findIndex((segment) => segment.startsWith('...'))
  if (catchAllAt !== -1 && catchAllAt !== routeSegments.length - 1) {
    throw new Error(
      `[Loomor route] '${relUnderPages}' of feature '${feature}' puts a catch-all segment in the ` +
      `middle of the route ('/${routeSegments.join('/')}'). A catch-all swallows the rest of the path, so ` +
      `only the LAST segment may be one: move the pages below it out of ` +
      `'[...rest]/', or name that folder '[param]' when it is exactly one segment.`,
    )
  }
  return '/' + routeSegments.join('/')
}

/** The page's route in router spelling (`/admin/orders/[id]`), where `[id]` compiles to a regex. */
export function pagePattern(feature: string, relUnderPages: string, rules: PageRouteRules = {}): string {
  const segments = routeSegmentsForPage(feature, relUnderPages, rules)
    // The router compiles bracket segments into a regex (`mapper.ts`).
    .map((segment) => /^\.{3}([\w-]+)$/.test(segment) ? `[...${segment.slice(3)}]`
      : /^:([\w-]+)$/.test(segment) ? `[${segment.slice(1)}]`
      : segment)
  return '/' + segments.join('/')
}

/**
 * The route a front serves when no route matches — `dev.notFound`, else the tree's own
 * not-found page.
 *
 * ONE resolver, because `dev` and `serve` each carried their own default (`/system/not-found`
 * and `/404`) and the scaffold ships the first while a custom tree often ships the second:
 * the same project answered an unknown URL with its own page in `dev` and with plain text in
 * `serve`. A declared key still wins; without one, the tree's own page decides, and a tree
 * with neither returns null so a caller serves the generic 404 rather than a page it invented.
 *
 * The page the resolver names is marked `notFound` in the manifest by the scan, which is how
 * the generated entry knows to map an UNKNOWN pathname onto its bundle (the 404 page mounts
 * its own islands; without the marker every 404 paid one fetch per island).
 *
 * @param {object} config - The project config (`dev.notFound`)
 * @param {object} manifest - The scanned tree (its page routes)
 * @returns {string|null} A route, or null when the tree has no not-found page
 */
export function notFoundRouteFor(config: any = {}, manifest: any = null): string | null {
  const declared = config?.dev?.notFound
  if (typeof declared === 'string' && declared.trim() !== '') return declared
  const routes = new Set<string>((manifest?.pages || []).map((page: any) => page.route))
  if (routes.has('/404')) return '/404'
  for (const route of routes) {
    if (route === '/system/not-found' || route.endsWith('/not-found') || route.endsWith('/404')) return route
  }
  return null
}

/**
 * The page a FRONT authors for a status it refuses with — the not-found rule, generalised.
 *
 * `404` was the only refusal a tree could design, because it is the only one an unknown URL
 * needs. A loader can refuse with any code (`error(500)`, `error(403)`), and a front with a
 * localized `pages/500.html` had that page ignored while the origin's default page stood in
 * for it. The rule is the same one `notFoundRouteFor` already applies: a page NAMED after
 * the status is that status's body — `/<status>` at the app root, else the tree's own
 * `<feature>/<status>` — and the file name is the whole declaration, so nothing new is
 * written into a page or a manifest entry.
 *
 * `404` keeps its resolver (a declared `dev.notFound` wins over the file name), and a tree
 * that names no page for the code returns `null`, so the caller answers with its own page
 * rather than inventing one.
 *
 * @param {object} config - The project config (`dev.notFound`)
 * @param {object} manifest - The scanned tree (its page routes)
 * @param {number} status - The code the loader refused with
 * @returns {string|null} A route, or null when the front authors no page for that code
 */
export function statusRouteFor(config: any = {}, manifest: any = null, status: number): string | null {
  const code = Number(status)
  if (!Number.isInteger(code) || code < 400 || code > 599) return null
  if (code === 404) return notFoundRouteFor(config, manifest)
  const routes: string[] = (manifest?.pages || []).map((page: any) => page.route)
  const named = `/${code}`
  if (routes.includes(named)) return named
  // A feature's own page (`/orders/500`) answers for that front the way `…/404` already
  // does; the comparison is on whole segments, so `/prices/1500` is not a 500 page.
  for (const route of routes) if (route.endsWith(named)) return route
  return null
}

/** Parameter names of a page's route, in order. */
export function pageParams(feature: string, relUnderPages: string, rules: PageRouteRules = {}): string[] {
  return routeSegmentsForPage(feature, relUnderPages, rules)
    .map((segment) => /^\[(?:\.\.\.)?([\w-]+)\]$/.exec(segment)?.[1] || /^(?::|\.\.\.)([\w-]+)$/.exec(segment)?.[1])
    .filter((name): name is string => Boolean(name))
}
