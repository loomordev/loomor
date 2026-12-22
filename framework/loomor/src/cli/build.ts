// build.js — `loomor build`: the project, prerendered to static HTML.
//
// `loomor dev` answers each request from the tree; a build answers every route ONCE
// and writes the result. The two must not be two projects, so a build is not a new
// pipeline: it boots the SAME project model (`cli/projectModel.js` — data files,
// bridge registry, projections/validates, services) and renders through the SAME
// function the dev server calls (`renderRouteHTML`). The only difference is where the
// bytes go: a socket for `dev`, `dist/<route>/index.html` for `build`.
//
// That is the whole contract, and it is why a build can be trusted to be what was
// developed: byte-parity between a built file and the dev-served page is a
// consequence of there being ONE renderer, not a promise a second implementation
// keeps by hand. The build-parity suite locks it down.
//
// Scope, stated rather than implied: a STATIC route becomes one file. A route with a
// dynamic segment (`/products/:id`) is a pattern, not a page — it has no single
// output, and the tree declares no parameter source for it (a page is a file, not a
// generator), so a build SKIPS it and says so. It never invents a route.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { bundleIslandModules, bundleUrlFor, compactModule, compactRuntimeModule } from '../compiler/pageBundle.js'
import { buildServiceWorker, resolveServiceWorker } from '../compiler/serviceWorker.js'
import { dirname, join, relative, resolve } from 'node:path'
import { scanProject } from '../compiler/scan.js'
import { selectFront, apiBaseOf, frontMapOf } from '../compiler/fronts.js'
import { createExtensionHost } from '../compiler/extensions.js'
import { generateProjectTypes } from '../compiler/typegen.js'
import { checkProjectWiring, logWiringProblems } from '../compiler/wiringCheck.js'
import { isPageDataError, isPageDataRedirect, runPageLoader } from './pageData.js'
import { resolveSessionOptions } from './cookies.js'
import { applyLayouts, layoutDirsFor } from '../compiler/layouts.js'
import { pageMarkers } from '../compiler/ssrPage.js'
import { maskHtmlComments } from '../compiler/parser.js'
import { NAV_CLAIM_JS } from '../compiler/islandInjector.js'
import { notFoundRouteFor, routeIsDynamic } from '../compiler/route-map.js'
import { declaredPackages } from '../compiler/importMap.js'
import { RUNTIME_DIR, UTILS_DIR, BOOT_GUARD_JS, createFrameworkUrls, loadProjectConfig, sitemapXML } from './dev-server.js'
import { compileTailwind } from './tailwind.js'
import {
  dataDirFor, mocksDirFor, loadProjectEnv, loadProjectModel, loadFeatureServices, privateDirsFor,
  publicDirFor, tailwindOptionsFor,
  renderRouteHTML,
} from './projectModel.js'

/** The token after `--flag`, or `''` when it is missing or is itself a flag. @private */
function takeValue(rest: any[], at: number): string {
  const next = rest[at + 1]
  return next === undefined || String(next).startsWith('-') ? '' : String(next)
}

/**
 * Parse the arguments of `loomor build` into a project dir and an output dir.
 *
 * Same rule as `parseDevArgs`: a flag's VALUE is never read as the
 * project directory — `build --out dist` must not build `./dist`. A bare token is the
 * project dir; `--out`/`-o` names where the files go.
 *
 * @param {string[]} rest - argv after `build`
 * @returns {{ dir: string|null, outDir: string|null }}
 */
export function parseBuildArgs(rest: any[] = []) {
  let dir: any = null
  let outDir: any = null
  let front: any = null
  let keep = false
  let assets = true
  let gate = true
  let hostedOnly = false
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]
    // `--hosted-only`: build one front from a checkout that carries only its tree. The
    // sibling declarations stay as link targets and claim no pages.
    if (token === '--hosted-only') { hostedOnly = true; continue }
    // `--keep` keeps a non-empty output directory; the default cleans it, because a
    // stale page surviving a rebuild is a route the tree deleted still being served.
    if (token === '--keep') { keep = true; continue }
    // The artifact is the default: `--no-assets` is the opt-out for a
    // project deployed with `loomor serve`, where the server already answers every
    // module URL and a copy would only go stale.
    if (token === '--no-assets') { assets = false; continue }
    if (token === '--no-gate') { gate = false; continue }
    const inline = /^--out=(.*)$/.exec(token)
    if (inline) { outDir = inline[1]; continue }
    // A flag's value is never another flag: `build --out --front admin` is a missing
    // directory and a real `--front admin`, not `--out --front` under `./admin`.
    if (token === '--out' || token === '-o') {
      outDir = takeValue(rest, i)
      if (outDir !== '') i++
      continue
    }
    const frontInline = /^--front=(.*)$/.exec(token)
    if (frontInline) { front = frontInline[1]; continue }
    if (token === '--front') { front = takeValue(rest, i); if (front !== '') i++; continue }
    if (token.startsWith('-')) continue // some other flag; not a directory
    if (dir === null) dir = token
  }
  if (outDir === '') throw new Error('--out expects a directory')
  if (front === '') throw new Error('--front expects a front name')
  if (hostedOnly && (front === null || front === undefined)) {
    throw new Error('--hosted-only needs --front <name> — it names the front this checkout hosts')
  }
  return { dir, outDir, front, keep, assets, gate, hostedOnly }
}

/** `/products` → `index.html` in `dist/products`; `/` → `dist/index.html`. @private */
function fileForRoute(outDir: any, route: any) {
  const segments = route.split('/').filter(Boolean)
  return join(outDir, ...segments, 'index.html')
}

/**
 * The framework URLs a module's source imports.
 *
 * `/vendor/**` and `/utils/**` are in the list because leaving them out is exactly how
 * the docs site's own emit script shipped a module graph that 404'd its third-party
 * helper: the walk followed three prefixes and the fourth was a module the browser asked
 * for and the bundle did not contain.
 * @private
 */
function moduleSpecifiers(code: any) {
  const source = String(code)
  const specifiers: string[] = []
  const pattern = /(['"])(\/(?:runtime|features|shared|vendor|utils)\/[^'"]+\.(?:js|mjs))\1/g
  // A literal in a COMMENT is prose, not a request: compiling a package module rewrites
  // the URLs it documents (`import … from './lib/format.js'` inside a docblock became a
  // real `/vendor/...` path), and following those made the walk report a file no module
  // imports and no artifact needs.
  const commented = (index: number) => source.lastIndexOf('/*', index) > source.lastIndexOf('*/', index)
    || source.slice(source.lastIndexOf('\n', index) + 1, index).includes('//')
  for (const match of source.matchAll(pattern)) {
    if (commented(match.index ?? 0)) continue
    specifiers.push(match[2])
  }
  return specifiers
}

/** One artifact file, with its directories. @private */
function writeArtifactFile(outDir: any, pathname: any, content: any) {
  const target = join(outDir, pathname.replace(/^\//, ''))
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
  return target
}

/**
 * Emit the module graph the pages already reference: entries, compiled islands, project
 * sources, the runtime and third-party packages.
 *
 * The bytes are the DEV RESOLVER'S bytes (`createFrameworkUrls.moduleFor`), not a second
 * compiler's: `loomor build` and `loomor dev` cannot disagree about a module because
 * there is one module. The walk is imported from the same place the server answers from,
 * so "what does this page request" and "what does the artifact contain" are one question.
 * @private
 */
async function emitModules({ urls, manifest, outDir, log }: any) {
  const written = new Set<string>()
  const unresolved: string[] = []

  const emit = async (pathname: string) => {
    if (written.has(pathname)) return
    written.add(pathname)
    // `/runtime/…` is the directory copied as a whole (it imports its helpers
    // relatively, which no URL walk can see): a module that names one is satisfied by
    // that copy, and the gate verifies the file is really there.
    if (pathname.startsWith('/runtime/')) return
    // `/vendor/<pkg>/…` is a real file in `node_modules`. Its NON-code is copied as it
    // sits (a font is a font), while its JS is a module the resolver compiles: a
    // package bridge imports its siblings and the runtime, and those specifiers only
    // become URLs through the same rewriter the project's own sources use.
    if (pathname.startsWith('/vendor/') && !/\.(?:m?js)$/.test(pathname)) {
      const file = urls.vendorFile(pathname)
      if (!file) { unresolved.push(pathname); return }
      writeArtifactFile(outDir, pathname, readFileSync(file))
      return
    }
    const module = await urls.moduleFor(pathname)
    if (!module) { unresolved.push(pathname); return }
    // An island module is shipped compacted: the compiled template is mostly whitespace
    // and generated comments, and the browser never needs either. Nothing else is
    // reformatted, so an entry or a project source keeps the bytes dev served.
    const code = /^\/islands\/[^/]+\/[\w-]+\.mjs$/.test(pathname) ? compactModule(module.code) : module.code
    writeArtifactFile(outDir, pathname, code)
    for (const specifier of moduleSpecifiers(module.code)) await emit(specifier)
  }

  // The FRONT's islands, not the tree's: `manifest.islands` is the project's registry
  // (narrows pages, not this), and emitting a sibling front's island would
  // pull its imports into a bundle that cannot answer them.
  const frontApps = new Set((manifest.pages || []).map((page: any) => page.app).filter(Boolean))
  for (const [key, island] of Object.entries<any>(manifest.islands || {})) {
    if (island.app && frontApps.size > 0 && !frontApps.has(island.app)) continue
    const name = island.name || String(key).split('/').pop()
    if (!island.feature || !name) continue
    await emit(`/islands/${island.feature}/${name}.mjs`)
  }
  // An entry is generated from the islands a feature mounts, so a feature whose pages
  // mount nothing (`system/404.html`, a 404 shell) has none to emit. The guessed URL was
  // sent to `emit` unconditionally and reported as "the resolver could not answer" on
  // EVERY build of EVERY front (measured: one `system.entry.js` line per build, a URL no
  // page ever named). Ask whether the entry EXISTS instead of asserting it; a genuinely
  // missing entry still fails differently (the page names it and the artifact gate
  // refuses it), so this probe does not hide that class.
  for (const feature of new Set((manifest.pages || []).map((page: any) => page.name))) {
    const url = `/features/${feature}/${feature}.entry.js`
    if (await urls.moduleFor(url)) await emit(url)
  }

  // Two directories, not a walk: the runtime imports its DOM-free helpers relatively
  // (`../utils/props.js`), so those files are not URLs `moduleSpecifiers` can see.
  // Copied COMPACTED (F28): the artifact ships the runtime the browser reads, and the
  // runtime as `tsc` writes it is mostly comments — 487.4 KB raw / 153.6 KB gzip of the
  // framework's own graph becomes 173.8 KB / 55.5 KB, on EVERY route's first load.
  emitFrameworkTree(RUNTIME_DIR, join(outDir, 'runtime'))
  emitFrameworkTree(UTILS_DIR, join(outDir, 'utils'))
  // The pages reference `/runtime/boot-guard.js` (the chunk-reload guard) and, on a page
  // with soft navigation, `/runtime/nav-claim.js`; both are served from constants, not
  // files in `runtime/`, so the artifact has to write them here.
  writeArtifactFile(outDir, '/runtime/boot-guard.js', BOOT_GUARD_JS)
  writeArtifactFile(outDir, '/runtime/nav-claim.js', NAV_CLAIM_JS)
  if (unresolved.length > 0) {
    log.error(`[loomor] build: ${unresolved.length} module URL(s) the resolver could not answer: ${unresolved.join(', ')}`)
  }
  return { modules: written.size, unresolved }
}

/**
 * Copy one framework tree (`runtime/`, `utils/`) into the artifact, its `.js` COMPACTED.
 *
 * The framework's own modules used to be copied as they sit, comments included, and the
 * browser pays for them on every route's first load: measured over the 23 modules,
 * 487.4 KB raw / 153.6 KB gzip becomes 173.8 KB / 55.5 KB (F28, desk report). The island
 * modules have shipped compacted since the page bundler existed; this is the same
 * treatment for the graph every page shares.
 *
 * A `.d.ts` or a source map is not a module the browser parses, so it is copied as it is;
 * the runtime's real files are all `.js`.
 * @private
 */
function emitFrameworkTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) { emitFrameworkTree(source, target); continue }
    if (!entry.name.endsWith('.js')) { cpSync(source, target); continue }
    writeFileSync(target, compactRuntimeModule(source))
  }
}

/**
 * One module per PAGE: the page's islands, concatenated and compacted.
 *
 * The per-island files stay (a soft navigation may mount an island the destination
 * bundle does not carry, and the scheduler still prefetches by island), but a page that
 * mounts eight of them no longer downloads eight modules that each repeat the same
 * generated scaffolding. Measured on the reference store, the ISLAND JS of `/cart` drops
 * from 74.6 KB to 38.4 KB gzipped — the page's whole JS (which also pays the shared
 * runtime) goes 169.8 → 133.7 KB, so this is packaging, not the biggest lever:
 * the store-weight probe reports both packagings per page.
 *
 * Which islands belong to a page is read back out of the page it just wrote — the
 * manifest script the browser reads is the same list, so the bundle cannot disagree with
 * the markup about what a page mounts.
 * @private
 */
async function emitPageBundles({ urls, manifest, written, outDir, log, rootDir }: any) {
  // The page manifest carries the marker's name, not the module's URL (the entry resolves
  // `/islands/<feature>/<Name>.mjs` itself), so the feature comes from the scan registry.
  //
  // A marker names an ISLAND, and the registry keys one by name in two spellings: a
  // BARE-KEYED island carries no `name` field at all (`scan.ts` writes `{ feature: <owner> }`
  // for it, since `key === name`), while an app island is keyed `<app>/<Name>` and carries
  // its bare `name`. Bare keys are not a corner case: the project's SHELL is one (owner
  // `shared`) and every third-party PACKAGE island is another (a package names
  // its islands in its own manifest and the project's registry takes that name as the key).
  // Reading the field alone therefore returned null for both, and a page whose markers are
  // all the shell's (a static support page) or all a package's (a widget page) got NO page
  // bundle: its entry asked for `/islands/bundles/<page>.mjs`, the host answered 404, and
  // every island module was fetched one by one. On the reference store the same lookup
  // silently left the shell out of 15 of its 39 page bundles while those pages hydrated
  // through the fallback, so nothing failed and the wasted request was the whole symptom.
  //
  // The name is `island.name || key` — the same derivation `emitModules` above and the
  // entry's own `FEATURE_OF` map use. Any other reading lets the bundle disagree with the
  // module URL the entry asks for.
  const featureOf = (name: string) => {
    for (const [key, island] of Object.entries<any>(manifest?.islands || {})) {
      if ((island?.name || key) === name && island?.feature) return island.feature
    }
    return null
  }

  // Every page whose URL a browser can reach, with the markers it mounts. A WRITTEN page
  // answers from its own manifest script, so the bundle cannot disagree with the markup.
  const pages: { route: string, islands: string[] }[] = []
  for (const page of written) {
    const html = readFileSync(page.file, 'utf8')
    const script = /<script type="loomor\/manifest">([\s\S]*?)<\/script>/.exec(html)
    // A page with no island has no manifest script, and that is not a problem to report:
    // there is nothing to bundle. A page that MOUNTS markers and still carries no script
    // is the real finding (the injection was skipped), so the two are told apart by the
    // markup rather than by one message that reads like a missing entry on every static
    // page — a 404 page's `has no manifest script` next to a front that bundles silently.
    if (!script) {
      if (!/data-loomor-island\s*=/.test(html)) continue // static page: nothing to bundle
      log.log(`[loomor] bundle: ${page.route} mounts island(s) but carries no manifest script — nothing to bundle`)
      continue
    }
    let pageManifest: any
    try { pageManifest = JSON.parse(script[1]) } catch { log.log(`[loomor] bundle: ${page.route} manifest is not JSON`); continue }
    pages.push({ route: page.route, islands: (pageManifest.islands || []).map((island: any) => island.name) })
  }
  // A parameterized route has no single output, so it is not written — but its URL exists the
  // moment the page is SERVED (`loomor serve` renders `/products/p1` per request) and its
  // entry asks for the same page bundle there. Dev already answers it (dev-server's
  // pageBundle resolves any manifest route); a build that dropped it left the URL
  // 404ing in exactly the one place the fallback costs eight fetches. Markers come from
  // the source + layouts, the way dev reads them: there is no rendered HTML to parse.
  for (const page of manifest.pages || []) {
    // Every PATTERN page needs its bundle here: `loomor serve` answers it per request
    // (a `:param` route and a `...rest` catch-all alike) and the entry asks for the same
    // bundle URL there, so a build that skipped the catch-all left it paying one fetch
    // per island in exactly the one place the fallback costs most (`routeIsDynamic`).
    if (!routeIsDynamic(page.route)) continue
    const html = applyLayouts(
      readFileSync(join(rootDir, page.root, page.htmlFile), 'utf8'),
      { rootDir, appRoot: page.root, layoutDirs: layoutDirsFor(page), render: false },
    )
    const islands: string[] = []
    for (const marker of pageMarkers(html)) if (!islands.includes(marker.name)) islands.push(marker.name)
    pages.push({ route: page.route, islands })
  }

  const emitted: { route: string, url: string, islands: number, bytes: number }[] = []
  for (const page of pages) {
    const entries = page.islands
    const modules: { name: string, code: string }[] = []
    const seen = new Set<string>()
    for (const name of entries) {
      if (!name || seen.has(name)) continue
      const feature = featureOf(name)
      if (!feature) continue
      const module = await urls.moduleFor(`/islands/${feature}/${name}.mjs`)
      if (!module) continue
      seen.add(name)
      modules.push({ name, code: module.code })
    }
    if (modules.length === 0) {
      log.log(`[loomor] bundle: ${page.route} resolved 0 of ${entries.length} island module(s)`)
      continue
    }
    const bundle = bundleIslandModules(modules)
    const url = bundleUrlFor(page.route)
    writeArtifactFile(outDir, url, bundle.code)
    emitted.push({ route: page.route, url, islands: modules.length, bytes: bundle.bytes })
  }
  if (emitted.length > 0) {
    const total = emitted.reduce((n, entry) => n + entry.bytes, 0)
    log.log(`[loomor] bundles: ${emitted.length} page module(s), ${(total / 1024).toFixed(1)} KB (uncompressed)`)
  }
  return emitted
}

/** Every file under a directory, recursively. @private */
function deepFiles(dir: any, out: string[] = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) deepFiles(path, out)
    else if (entry.isFile()) out.push(path)
  }
  return out
}

/**
 * Every local URL an artifact names, resolved inside the artifact itself.
 *
 * This is the gate calls E, and it is the check that would have caught the class
 * of bug the artifact had from day one: 46 of 46 built pages named an entry the same
 * `dist` did not contain, and nothing failed. It reads the OUTPUT, not the tree, so it
 * works on a bundle built anywhere.
 *
 * A URL is local when it has no scheme and is not a bare fragment; `{{ … }}` is skipped
 * (it is a template, not a URL). A directory answers when it holds `index.html`, which is
 * what every static host does. An HTML comment is PROSE (02 §2), so the markup half is
 * scanned over a comment-blanked copy (`maskHtmlComments`) — a URL quoted in a comment to
 * explain why it is not linked is not a URL this bundle owes, and the same rule already
 * governs the block readers and this gate's own JS half.
 *
 * The page manifest is read too: `<script type="loomor/manifest">` names each island's
 * module (`islands[].entry`), and a manifest entry pointing at a URL nothing serves is
 * the same defect wearing a different hat — the runtime imports it during hydration, so
 * the page renders and its islands never mount (`islands[].entry` was `/assets/islands/<Name>.mjs`
 * for every page until F-18 in loomor-permit: 34 routes, 1–3 dead URLs each, invisible
 * because a generated entry imports the island itself). An island whose entry is empty
 * (`'%%'`, no manifest owner known) is skipped: that is a declared unknown, and the
 * runtime names it — there is nothing to fetch and therefore nothing to check.
 *
 * Four kinds of URL are answered by the TREE rather than by a file, and none is a
 * missing file:
 *
 * - a PARAMETERISED route (`/products/:id`) — a build skips those patterns on purpose
 *, reported as `dynamic`;
 * - another FRONT's route — a build publishes one front, and a link into
 *   a sibling front is answered by that front's own deployment, reported as `foreign`;
 * - a route the build was told NOT to write — `ssr.prerender` narrows the artifact on
 *   purpose, and the deployment's server renders the rest, reported as `excluded`;
 * - a route the PAGE ITSELF excluded by declaring `data-loomor-mode="ssr"`. The build reported it in `optedOut` and told the reader to serve it with
 *   `loomor serve`, so a bundle with no `/live/index.html` is exactly what was asked
 *   for — a link to it is not a missing file either, reported as `optedOut`. Without
 *   this the gate contradicted the build's own summary and a mixed ssg+ssr project
 *   could only ship with `--no-gate`, which throws away the gate it needs.
 *   Counting any of the four as missing would make the gate lie about a correct bundle.
 *
 * @param {string} outDir - The artifact root
 * @param {{routes?: string[], foreignRoutes?: string[], excludedRoutes?: string[], optedOutRoutes?: string[]}} [options] - Routes this front declares, its siblings declare, this build was told to leave out, and the ones their own pages opted out of
 * @returns {{missing: string[], dynamic: string[], foreign: string[], excluded: string[], optedOut: string[], checked: number, files: number}} The verdict
 * @public
 */
export function checkArtifact(outDir: any, options: any = {}) {
  const root = resolve(outDir)
  const files = deepFiles(root)
  const missing = new Set<string>()
  const dynamic = new Set<string>()
  const foreign = new Set<string>()
  const excluded = new Set<string>()
  const optedOut = new Set<string>()
  const matches = (route: any, pathname: string) => {
    const parts = pathname.split('/').filter(Boolean)
    const pattern = String(route).split('/').filter(Boolean)
    for (let index = 0; index < pattern.length; index += 1) {
      const segment = pattern[index]
      // A catch-all swallows the rest of the path — zero segments too (`/docs/...rest`
      // answers `/docs`), which is why it cannot be compared segment by segment.
      if (segment.startsWith('...')) return true
      if (index >= parts.length) return false
      if (!segment.startsWith(':') && segment !== decodeURIComponent(parts[index])) return false
    }
    return pattern.length === parts.length
  }
  const dynamicRoutes = (options.routes || []).filter((route: any) => routeIsDynamic(route))
  const foreignRoutes = options.foreignRoutes || []
  const excludedRoutes = options.excludedRoutes || []
  const optedOutRoutes = options.optedOutRoutes || []
  const isDynamicRoute = (pathname: string) => dynamicRoutes.some((route: any) => matches(route, pathname))
  const isForeignRoute = (pathname: string) => foreignRoutes.some((route: any) => matches(route, pathname))
  const isExcludedRoute = (pathname: string) => excludedRoutes.some((route: any) => matches(route, pathname))
  const isOptedOutRoute = (pathname: string) => optedOutRoutes.some((route: any) => matches(route, pathname))
  let checked = 0

  const exists = (path: string) => {
    if (!existsSync(path)) return false
    const stat = statSync(path)
    if (stat.isFile()) return true
    return stat.isDirectory() && existsSync(join(path, 'index.html'))
  }

  const local = (url: any) => {
    const clean = String(url).trim()
    if (!clean) return null
    if (clean.startsWith('#')) return null
    if (clean.includes('{{')) return null
    if (/^[a-z][a-z0-9+.-]*:/i.test(clean)) return null // http:, data:, mailto:, tel: …
    if (clean.startsWith('//')) return null
    return clean.split('#')[0].split('?')[0]
  }

  const check = (from: string, url: any) => {
    const path = local(url)
    if (path === null) return
    if (path === '') return
    checked++
    const target = path.startsWith('/') ? join(root, path.slice(1)) : join(dirname(from), path)
    if (exists(target)) return
    const relativePath = relative(root, target).split('\\').join('/')
    if (isDynamicRoute('/' + relativePath)) { dynamic.add(relativePath); return }
    if (isForeignRoute('/' + relativePath)) { foreign.add(relativePath); return }
    if (isExcludedRoute('/' + relativePath)) { excluded.add(relativePath); return }
    if (isOptedOutRoute('/' + relativePath)) { optedOut.add(relativePath); return }
    missing.add(relativePath)
  }

  for (const file of files) {
    if (file.endsWith('.html')) {
      const html = readFileSync(file, 'utf8')
      // The scan runs over a copy whose CLOSED HTML comments are blanked (`maskHtmlComments`
      // — the PARSER's rule, not a second regex): an HTML comment is prose (02 §2), so a
      // URL written inside one names nothing, exactly as the JS half of this gate already
      // treats a `from './x.js'` in a package's doc comment. Masking is the same length, so
      // a match still points at the original bytes; a blanked URL is whitespace and `local()`
      // drops it. Without this, a page that QUOTED a URL in a comment to explain why it is
      // not linked failed its own build with “build artifact is incomplete”.
      const scan = maskHtmlComments(html)
      for (const match of scan.matchAll(/\b(?:src|href|poster)="([^"]*)"/g)) check(file, match[1])
      for (const match of scan.matchAll(/\bsrcset="([^"]*)"/g)) {
        for (const candidate of match[1].split(',')) check(file, candidate.trim().split(/\s+/)[0])
      }
      // The manifest is the second place a page names a module, and the one hydration
      // reads. A malformed block is the renderer's problem and not this gate's: it is
      // skipped, because a JSON error here would report as a missing file. The block's
      // BOUNDARIES come from the comment-blanked copy (a `<script type="loomor/manifest">`
      // written inside a comment is prose and names nothing), but the JSON is read from the
      // page's own bytes: masking blanks a commented region, and a reader must never hand
      // the parser a doctored document.
      const manifestOpen = '<script type="loomor/manifest">'
      for (const match of scan.matchAll(/<script type="loomor\/manifest">([\s\S]*?)<\/script>/g)) {
        let manifest: any
        const body = html.slice(match.index + manifestOpen.length, match.index + match[0].length - '</script>'.length)
        try { manifest = JSON.parse(body) } catch { continue }
        for (const island of manifest?.islands || []) {
          if (island && typeof island.entry === 'string') check(file, island.entry)
        }
      }
    } else if (file.endsWith('.js') || file.endsWith('.mjs')) {
      const code = readFileSync(file, 'utf8')
      // Import STATEMENTS only: anchored at a line start, because a package's own doc
      // comment can quote `from './lib/format.js'` as prose and a loose match read it as
      // a dependency (the vendor file did exactly that).
      const statements = [
        ...code.matchAll(/^\s*(?:import|export)\b[^\n]*?\bfrom\s*['"]([^'"]+)['"]/gm),
        ...code.matchAll(/^\s*import\s*\(?\s*['"]([^'"]+)['"]/gm),
      ]
      for (const match of statements) {
        const specifier = match[1]
        // A LOCAL specifier is a file the artifact must hold. A bare one (`@babel/core`,
        // `loomor`) is resolved by the page's import map, not by this bundle.
        if (!specifier.startsWith('/') && !specifier.startsWith('./') && !specifier.startsWith('../')) continue
        check(file, specifier)
      }
    }
  }

  return {
    missing: [...missing].sort(),
    dynamic: [...dynamic].sort(),
    foreign: [...foreign].sort(),
    excluded: [...excluded].sort(),
    optedOut: [...optedOut].sort(),
    checked,
    files: files.length,
  }
}

/**
 * Prerender a project to static HTML.
 *
 * @param {object} [options]
 * @param {string} [options.rootDir=process.cwd()] - Project root (holds `loomor.config.js`)
 * @param {string} [options.outDir='dist'] - Output dir, relative to rootDir unless absolute
 * @param {object} [options.config] - Pre-loaded config (otherwise read from rootDir)
 * @param {{log: Function, error: Function}} [options.log] - Console replacement (tests)
 *
 * `sourcemaps` is deliberately NOT read here (row 61): this command writes static
 * HTML (`dist/<route>/index.html`) and no JS module, so there is no generated module
 * to map. The paths that emit/serve compiled modules — `dev` and `serve` — resolve
 * the SAME `sourcemaps` key through `resolveSourcemap()`.
 * @returns {Promise<{outDir: string, written: {route: string, file: string, bytes: number}[],
 *                    skipped: string[], excluded: string[], wiring: object}>}
 * @throws {Error} when a route cannot be rendered (the caller reports it, as dev does)
 */
export async function buildProject(options: any = {}) {
  const rootDir = resolve(options.rootDir || process.cwd())
  const log = { log: console.log, error: console.error, ...(options.log || {}) }
  // `.env` before the config: `backend.origin` is baked into the artifact, so the
  // address has to be readable by the config module when it evaluates, and the shell
  // still wins because Node's loader never overwrites an existing variable.
  loadProjectEnv(rootDir)
  const config = options.config || await loadProjectConfig(rootDir)
  const extensions = createExtensionHost(config.compiler?.extensions)

  // The same boot order the dev server uses, so a build's model is the model a dev
  // session would have: manifest → model (data + bridges) → services → wiring.
  // A build answers ONE front: its pages, into its own `outDir`.
  // Serving two fronts from one `dist` would publish pages neither front declares.
  // The scan answers for the TREE; a front narrows what is PUBLISHED. Both are kept,
  // because typegen is a project-level contract: a per-front registry
  // must not make one front's `c.bridge('x')` typing disappear after the other front
  // builds.
  const tree = scanProject({ rootDir, config, extensions, hostedOnly: options.hostedOnly ? options.front : null })
  const selection = selectFront({ manifest: tree, config, front: options.front, hostedOnly: options.hostedOnly })
  const manifest = selection.manifest
  const selectedFront = selection.front
  // The records this BUILD bakes in: the front's own folder when declared, else the
  // project's. A build is already per front, so a per-front folder needs no extra gate.
  const dataDir = dataDirFor(selectedFront, tree)
  const mocksDir = mocksDirFor(selectedFront, tree)
  // The front this process renders for: every request snapshot is scoped by it, so a
  // write addressed to a SIBLING front's namespace cannot paint a page here — the
  // client reads its own namespace, and the first paint must agree with it
  // (`paintsRequest` in cli/projectModel.ts).
  const frontName = selectedFront?.name ?? null
  // The session cookie this front would write, resolved here so a project
  // whose `session` block is half declared refuses at the BOOT of the build — and so a
  // loader that writes one meets the same scope it meets on `serve`.
  const session = resolveSessionOptions(config, frontName)
  const apiBase = apiBaseOf(config)
  // Where a SIBLING front lives, for a cross-front link: baked into every page manifest this build
  // writes, because the artifact has no request to learn it from (`frontMapOf`).
  const fronts = frontMapOf(selection.fronts)
  // A built page CARRIES `apiBase` in its manifest, so an origin missing HERE cannot be
  // supplied by the host later: the transport resolves it from the page and every
  // `synced` write lands on the static origin, where nothing mounts `/api/bridges`.
  // `serve` may stay same-origin (it mounts that route and the feature services behind
  // it); an artifact cannot, so the build refuses instead of shipping a page whose
  // writes fail silently — the failure `defaults` and fixtures are banned for. A tree with no synced bridge in this front has nothing to own.
  if (!apiBase) {
    const synced = (manifest.bridges || []).filter((bridge: any) => bridge.sync)
    if (synced.length > 0) {
      throw new Error(
        `[loomor build] ${synced.length} synced bridge(s) leave the browser and no \`backend.origin\` is ` +
        `declared: ${synced.map((bridge: any) => bridge.id).join(', ')}. A built page carries its ` +
        `\`apiBase\` in the manifest, so the artifact cannot learn the owner afterwards — every write ` +
        `would be sent to the static origin and answer 404. Declare \`backend: { origin: 'https://api.example.com' }\` ` +
        `in loomor.config.js (an env var read by that file works too) and rebuild.`)
    }
  }

  // Declarations are part of the build (row 57): a build that wrote pages but no
  // types left every editor in the project with stale IntelliSense. Generation is
  // static and runs from the same manifest; `types.enabled: false` opts out.
  const types = options.types === false || config.types?.enabled === false
    ? null
    : generateProjectTypes({
      rootDir,
      manifest: tree,
      outDir: options.typesOutDir || config.types?.outDir || '.loomor/types',
      dataDir,
    })
  const context = { rootDir, config, manifest, log }
  const model = await loadProjectModel({ rootDir, config, manifest, dataDir, mocksDir, log })
  // The build boots the services too (a page rendered from a service's record must
  // have that record), so the front decides which ones: a sibling's service is not
  // this deploy's code.
  const services = await loadFeatureServices({ rootDir, manifest, log, front: selectedFront, project: tree })
  for (const boot of services.boot) await boot(context)

  // A dead page must be reported by a build too: it renders HTML that never hydrates,
  // and shipping that is worse than failing the build.
  const wiring = await checkProjectWiring({ manifest, rootDir, generateEntries: true })

  const outDir = resolve(rootDir, options.outDir || selectedFront?.outDir || 'dist')
  // A build OWNS its output directory: a page the tree deleted must not
  // survive in the artifact. Measured before this: a marker file written into `dist`
  // outlived the next build, so a rebuild served routes nothing declared any more.
  // `--keep` is the escape hatch for a directory the project also writes into.
  if (options.keep !== true) rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  // `ssr.prerender` is an OPTIONAL narrowing, not the switch: the
  // default is every static route, and an explicit non-empty list must NAME real
  // routes — a typo that silently built nothing would be the worst kind of green.
  const prerender = config.ssr?.prerender
  const only = Array.isArray(prerender) && prerender.length > 0 ? new Set(prerender) : null
  if (only) {
    for (const route of only) {
      if (!manifest.pages.some((page) => page.route === route)) {
        throw new Error(`[loomor] ssr.prerender names '${route}', which no page in the manifest serves ` +
          `(routes: ${manifest.pages.map((page) => page.route).join(', ')})`)
      }
    }
  }

  // One snapshot for the whole build: a static route has no session, and every page
  // must paint from the same truth — the same object `snapshotsForRequest()` returns
  // per request in dev when nothing has been written.
  //
  // A record whose bridge declares `record: 'none'` is not here at all: the project
  // model withheld it at boot, for dev, serve and build alike, so the page renders the
  // bridge's declared state. The build adds no rule of its own — a second
  // place to decide would be a second answer to the same question.
  const bridges = model.snapshotsForRequest({ front: frontName })

  // The dev resolver: every module URL below is answered by the SAME function the dev
  // server and `serve` use, so an emitted module cannot be a second compilation of it.
  const urls = options.assets === false
    ? null
    // The same resolver `dev` and `serve` use, with the same closed folders: a record
    // is not a module, so it is never emitted from the tree that happens to hold it.
    : createFrameworkUrls({
      rootDir, manifest, log: { log() {}, error() {} },
      privateDirs: privateDirsFor(tree, config),
    })
  // The front's static files (`fronts.<name>.public`, default `./public`) — favicon,
  // fonts, images. Copied BEFORE the pages so a page file always wins a name collision;
  // a front that serves with `loomor serve` does not need this (the same folder is
  // served there), but a static deploy does, and its absence is silent: an `<img src>`
  // 404s with no build error.
  const publicAssets = urls ? publicDirFor(selectedFront, config, manifest) : null
  if (publicAssets) {
    const from = resolve(rootDir, publicAssets)
    if (existsSync(from)) cpSync(from, outDir, { recursive: true })
  }

  // The offline shell, emitted from its DECLARATION (compiler/serviceWorker.ts) and written
  // AFTER the static copy, so a `public/sw.js` from before the declaration cannot win by
  // being copied last. The bytes are the same ones `dev` and `serve` answer at the same
  // URL, stamped with a version this build derived from the entry and the static folder;
  // that stamp is the whole point — `public/` is copied verbatim, so a cache name written
  // there is a name no deploy ever changes, and a client keeps last release's runtime.
  // `--no-assets` skips it: that output has no module URLs at all, and the tree is served
  // by `loomor serve`, which answers the worker itself.
  let worker: any = null
  if (urls) {
    const declaration = resolveServiceWorker({ config, front: selectedFront })
    if (declaration.problems.length > 0) {
      throw new Error(`[loomor build] ${declaration.problems.join('\n  - ')}`)
    }
    if (declaration.worker) {
      const built = buildServiceWorker({ rootDir, worker: declaration.worker, publicDir: publicAssets })
      if (built.problems.length > 0 || built.code === null) {
        throw new Error(`[loomor build] ${built.problems.join('\n  - ')}`)
      }
      const file = join(outDir, declaration.worker.url.replace(/^\/+/, ''))
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, built.code)
      worker = {
        url: declaration.worker.url,
        version: built.version,
        bytes: Buffer.byteLength(built.code),
        file,
      }
    }
  }

  const written: any[] = []
  const skipped: any[] = []
  const excluded: any[] = []
  const optedOut: any[] = []
  // The front's OWN answer for a URL it does not have (the same resolver `dev` and
  // `serve` read), so a built tree can publish it at the one name a static host
  // looks for. Null when the tree authors no such page: nothing is invented.
  const notFoundRoute = notFoundRouteFor(config, manifest)
  for (const page of manifest.pages) {
    // A pattern is not a page: no single output, and the tree declares no param
    // source for it. Reported, never guessed.
    if (routeIsDynamic(page.route)) { skipped.push(page.route); continue }
    if (only && !only.has(page.route)) { excluded.push(page.route); continue }
    // An EXPLICIT `ssr` declaration opts a page out of the build: a
    // frozen snapshot of a page that says "render me per request" is exactly the
    // drift this command exists to avoid. An UNDECLARED page still builds — the tree
    // saying nothing is not the tree saying no.
    if (page.modeDeclared && page.mode === 'ssr') { optedOut.push(page.route); continue }
    const url = new URL(page.route, 'http://localhost')
    // Page Data Loader: a static route has no session, so the loader
    // gets a synthesized GET with no headers. A throw fails the build loudly — the
    // output must not pretend the page had no data.
    let pageData: any
    try {
      pageData = await runPageLoader({
        rootDir, page, url, request: new Request(url.href), session,
        // A built page has NO visitor, so a header the loader declares (a cookie) has nothing
        // to carry it. It is dropped with ONE line rather than accepted and forgotten: a page
        // that needs one is a page that should be rendered per request.
        onHeader: (name: string) => log.log?.(`[loomor build] '${page.route}' declares the response header ` +
          `'${name}', which a built page cannot carry — declare data-loomor-mode="ssr" to render it per request`),
        // The same sentence for the JAR (criterion 8/10): a `cookies.set` here is
        // not a dropped header but a refusal, because a page whose loader believes it minted
        // an identity and shipped a file instead is the believable-wrong-output failure this
        // project refuses. `cookies.canWrite()` is the branch a tree that builds such a page wants.
        noResponse: 'a built page is a file, not a response (loomor build)',
      })
    } catch (error: any) {
      // A file cannot redirect and cannot refuse. Both answers mean the page
      // is a RESPONSE, so the build names the one declaration that makes it one instead of
      // writing a file whose loader said no.
      if (isPageDataRedirect(error) || isPageDataError(error)) {
        const answer = isPageDataRedirect(error)
          ? `redirects to '${error.location}'`
          : `answers ${error.status}`
        throw new Error(`[loomor build] '${page.route}' ${answer} from its page data loader, and a built ` +
          'page is a file, not a response. Declare data-loomor-mode="ssr" on it so the answer is ' +
          'produced per request.')
      }
      throw error
    }
    const html = renderRouteHTML({ rootDir, manifest, page, url, bridges, pageData, extensions, apiBase, fronts })
    const file = fileForRoute(outDir, page.route)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, html)
    written.push({ route: page.route, file, bytes: Buffer.byteLength(html) })
    // A static host answers an unknown URL with `404.html` — the file's name is the
    // host's convention, but the PAGE in it is the front's own, so this is the tree's
    // page made reachable, not a host artifact the framework invented.
    // Same bytes as the route's own file: one render, two names. A tree without a
    // not-found page gets no file — the host's default stands.
    if (page.route === notFoundRoute) {
      writeFileSync(join(outDir, '404.html'), html)
      log.log(`[loomor build] not-found page: /404.html ← '${page.route}'`)
    }
  }

  // A feature's static files travel with it: `features/admin/assets/logo.svg` is
  // served at `/features/admin/assets/logo.svg` in dev, and a build that skipped the
  // file would publish a page whose asset 404s. The URL is the path under the app, so
  // the copy preserves it as-is.
  const assets: string[] = []
  // Every tree the build publishes: the app(s) the front's pages come from. The URL is
  // `/features/<f>/assets/…`, so a front that publishes one app's pages copies that
  // app's assets and never a sibling's.
  const treesToCopy = [
    ...new Set<string>([...new Set((manifest.pages || []).map((page: any) => page.app).filter(Boolean))]
      .map((app: any) => `apps/${app}`)),
  ]
  for (const tree of treesToCopy) {
    const featuresDir = join(rootDir, tree, 'features')
    if (!existsSync(featuresDir)) continue
    for (const entry of readdirSync(featuresDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const from = join(featuresDir, entry.name, 'assets')
      if (!existsSync(from)) continue
      cpSync(from, join(outDir, 'features', entry.name, 'assets'), { recursive: true })
      if (!assets.includes(entry.name)) assets.push(entry.name)
    }
  }
  // `/assets/…` is one URL space per tree: an app's own shell assets travel with the
  // app the front publishes, at the identical URL dev answers.
  const sharedAssetRoots = treesToCopy.map((tree: any) => join(rootDir, tree, 'shared', 'assets'))
  for (const sharedAssets of sharedAssetRoots) {
    if (existsSync(sharedAssets)) cpSync(sharedAssets, join(outDir, 'assets'), { recursive: true })
  }
  // The PROJECT asset root (optional): `media/images/hero.jpg` is served at
  // `/media/images/hero.jpg` in dev, so the build writes the same URL.
  const projectAssets = join(rootDir, 'media')
  if (existsSync(projectAssets)) {
    cpSync(projectAssets, join(outDir, 'media'), { recursive: true })
  }
  // A mounted package's declared asset folders (`loomor.assets`). The URL is the path
  // INSIDE the package, which is what `/vendor/<spec>/…` serves in dev — so the copy is
  // the identity and a stylesheet's `url(/vendor/<spec>/fonts/x.woff2)` answers from the
  // artifact without a second URL scheme. Copied per declared folder rather than by
  // walking the module graph: a font or an icon is never named by an import.
  let packageAssets = 0
  for (const entry of manifest.thirdParty || []) {
    for (const dir of entry.assets || []) {
      const from = join(rootDir, dir)
      if (!existsSync(from)) continue
      cpSync(from, join(outDir, dir.replace(/^node_modules\//, 'vendor/')), { recursive: true })
      packageAssets += 1
    }
  }

  // ── The artifact proper: the module graph, the stylesheet, the sitemap.
  // Without these a build produced prerendered HTML whose every hydration and style
  // request 404'd — a page that looks right and does nothing, the hardest failure to
  // diagnose. The bytes are the dev resolver's, so parity is structural.
  let artifact: any = null
  if (urls) {
    const modules = await emitModules({ urls, manifest, outDir, log })
    const bundles = await emitPageBundles({ urls, manifest, written, outDir, log, rootDir })

    // The stylesheet: compiled by the same Tailwind pass the dev server and `serve`
    // run, then written at the URL the pages already declare.
    let stylesheet: string | null = null
    const tailwind = tailwindOptionsFor(selectedFront, config, manifest)
    if (tailwind?.url && tailwind?.out) {
      const built = await compileTailwind(rootDir, tailwind, log, declaredPackages(manifest, config))
      const from = resolve(rootDir, tailwind.out)
      if (built && existsSync(from)) {
        const target = writeArtifactFile(outDir, tailwind.url, readFileSync(from))
        stylesheet = relative(outDir, target).split('\\').join('/')
      } else {
        // A declared stylesheet that could not be compiled is a FAILED build, not a
        // warning: every page links `tailwind.url`, so shipping the pages anyway would
        // publish an unstyled site and leave the gate to report a 404 URL as the symptom.
        throw new Error(
          `[loomor] build: '${tailwind.url}' is declared in dev.tailwind, but the stylesheet was not ` +
          `produced (${tailwind.input} → ${tailwind.out}). Is '@tailwindcss/cli' installed for this project?`)
      }
    }

    // `/sitemap.xml`: one definition with `dev`'s and `serve`'s (`sitemapXML`).
    const origin = selectedFront?.origin || `http://localhost:${config.dev?.port ?? 3000}`
    writeArtifactFile(outDir, '/sitemap.xml', sitemapXML({ manifest, origin, exclude: config.sitemap?.exclude }))

    artifact = { modules: modules.modules, unresolved: modules.unresolved, stylesheet, bundles }
  }

  extensions.run('onBuildComplete', { rootDir, outDir, manifest, written, skipped, excluded, optedOut })

  // The gate (option E): every URL the artifact NAMES must resolve INSIDE it.
  // It reads the output rather than the tree, so it also works on a bundle built
  // elsewhere — and it is the assertion that would have failed on day one of the bug.
  // `--no-assets` is a deployment story of its own (`loomor serve` answers every module
  // URL), so the artifact gate has nothing to assert there and says nothing rather than
  // reporting a bundle nobody claimed was complete.
  const gate = options.gate === false || !urls
    ? null
    : checkArtifact(outDir, {
      routes: manifest.pages.map((page: any) => page.route),
      // A link into a sibling front is answered by that front's deployment.
      foreignRoutes: (tree.pages || [])
        .map((page: any) => page.route)
        .filter((route: any) => !manifest.pages.some((page: any) => page.route === route)),
      // A route `ssr.prerender` left out is answered by the server that renders it.
      excludedRoutes: excluded,
      // So is one whose own page declared `mode="ssr"`: the build
      // deliberately did not freeze it, and the log already points at `loomor serve`.
      optedOutRoutes: optedOut,
    })
  if (gate && gate.missing.length > 0) {
    throw new Error(
      `[loomor] build artifact is incomplete: ${gate.missing.length} URL(s) the output names do not exist in ${outDir}:\n` +
      gate.missing.slice(0, 20).map((path) => `  - ${path}`).join('\n') +
      (gate.missing.length > 20 ? `\n  … ${gate.missing.length - 20} more` : '') +
      '\n  Pass `--no-gate` only when the missing files are served by another host.')
  }

  return { outDir, written, skipped, excluded, optedOut, wiring, types, assets, packageAssets, artifact, gate, worker }
}

/**
 * `loomor build` — prerender a project and print what it wrote.
 *
 * @param {object} [options] - Same options as buildProject(), minus the log defaults
 * @returns {Promise<object>} The buildProject() result
 */
export async function startBuild(options: any = {}) {
  const log = { log: console.log, error: console.error, ...(options.log || {}) }
  const result = await buildProject({ ...options, log })

  if (result.wiring.problems.length > 0) {
    log.error(`[loomor] ✖ ${result.wiring.deadRoutes.length} DEAD PAGE(S): they would render and never hydrate`)
    logWiringProblems(result.wiring, 'build')
  }
  const bytes = result.written.reduce((sum, page) => sum + page.bytes, 0)
  log.log(`[loomor] build: ${result.written.length} page(s), ${bytes} bytes → ${result.outDir}`)
  if (result.artifact) {
    log.log(`[loomor] artifact: ${result.artifact.modules} module(s), ` +
      `${result.artifact.stylesheet ? result.artifact.stylesheet : 'no stylesheet'}, sitemap.xml`)
  } else {
    log.log('[loomor] build: HTML only (--no-assets) — deploy `dist` beside the tree\'s own files')
  }
  if (result.gate) log.log(`[loomor] artifact gate: ${result.gate.checked} URL(s) checked in ${result.gate.files} file(s), all resolve`)
  if (result.worker) {
    log.log(`[loomor] service worker: ${result.worker.url} (${result.worker.bytes} bytes, cache stamped ` +
      `'${result.worker.version}')`)
  }
  if (result.packageAssets > 0) {
    log.log(`[loomor] assets: ${result.packageAssets} package folder(s) copied as-is → ${join(result.outDir, 'vendor')}`)
  }
  if (result.assets.length > 0) {
    log.log(`[loomor] assets: ${result.assets.length} feature folder(s) copied as-is → ${join(result.outDir, 'features')}`)
  }
  if (result.types) {
    log.log(`[loomor] types: ${result.types.islands.length} island(s), ${result.types.bridges.length} bridge(s) → ${result.types.outDir}`)
  }
  if (result.skipped.length > 0) {
    log.log(`[loomor] build: ${result.skipped.length} parameterized route(s) not prerendered — a dynamic route is a ` +
      `pattern with no single output and the tree declares no param source for it: ${result.skipped.join(', ')}. ` +
      'They are not missing: `loomor serve` renders each of them per request, and a static host needs a fallback route.')
  }
  if (result.excluded.length > 0) {
    log.log(`[loomor] build: ${result.excluded.length} static route(s) left out by ssr.prerender: ${result.excluded.join(', ')}`)
  }
  if (result.optedOut.length > 0) {
    log.log(`[loomor] build: ${result.optedOut.length} page(s) declared mode="ssr" and were not frozen: ` +
      `${result.optedOut.join(', ')} — serve them with \`loomor serve\``)
  }
  return result
}
