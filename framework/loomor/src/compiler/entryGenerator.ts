// entryGenerator.js — the compiler WRITES the default entry (Remix model).
//
// `<feature>.entry.js` is a framework convention, and every fact inside it is
// already in `.loomor/manifest.json` (scanProject):
//
//   which feature owns each marker   ← manifest.islands[name].feature
//   which bridges must be imported   ← the `bridges: [...]` each mounted island
// declares in its own source (//                                       "register what you mount")
//
// So the compiler generates the DEFAULT entry from the manifest, and a
// hand-written `apps/<app>/features/<f>/<f>.entry.js` OVERRIDES it — the same
// trade Remix makes with `entry.client.tsx` (`remix reveal`): zero-config by
// default, full control on demand. Nothing is written to the tree: dev servers
// and builders call `generateEntrySource()` and serve/bundle the result, which
// means deleting a hand-written entry never strands its pages.
//
// Why the bridge rule is sound: cabins are stateless and declare NO bridges
// (a cabin hands every action to its host island's handlers), so the
// host island's own `bridges:` list is the whole truth of what a page must
// register. `store-entry-generation.test.js` locks that invariant down
// (every runtime `c.bridge('x')` call is declared) before trusting it here.
//
// The generator never degrades silently: an island the scan does not know, or a
// declared bridge with no `.bridge.js` in the manifest, is a LOUD error — a
// generated default that skips a marker would recreate the exact dead-page class
// wiringCheck.js exists to catch.
import { readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { pageMarkers } from './ssrPage.js'
import { maskHtmlComments } from './parser.js'
import { applyLayouts, layoutDirsFor } from './layouts.js'
import { bundleUrlFor } from './pageBundle.js'
import { declaredBridges } from './ssrModules.js'

const ENTRY_SCRIPT = /<script\b[^>]*\bsrc="(\/features\/[^"]+\.js)"[^>]*>/g

/**
 * The entry modules a page loads, in document order.
 * Shared by the generator and the dead-page detector — the entry URL is the one
 * contract both sides speak.
 * @param {string} html - Page HTML (source or rendered)
 * @param {string} treeRoot - The page's tree (`apps/<app>`), so the file path is real
 * @returns {{ url: string, feature: string, name: string, relPath: string }[]}
 */
export function pageEntryRefs(html: any, treeRoot: string) {
  const refs: any[] = []
  // An HTML comment is prose (02 §2), and this list is what decides which FEATURES the page
  // loads and which entry files the build writes. Read raw, a note that QUOTES an entry tag
  // (`<!-- the shell loads <script src="/features/ghost/ghost.entry.js"></script> -->`) minted
  // an entry spec for a feature the tree does not have — measured, the only spec of such a
  // page was `apps/app:ghost`. The URL pattern cannot span a comment once comments are blanked,
  // so the capture is read from the masked copy (09 row 213).
  for (const [, url] of maskHtmlComments(html).matchAll(ENTRY_SCRIPT)) {
    const rel = url.replace(/^\//, '')
    const parts = rel.split('/')
    if (parts[0] !== 'features' || parts.length < 3) continue
    refs.push({
      url,
      feature: parts[1],
      name: parts[parts.length - 1].replace(/\.js$/, ''),
      relPath: `${treeRoot}/${rel}`,
    })
  }
  return refs
}

/**
 * The tree a page's files are read from: its app (`apps/admin`) or the core.
 *
 * An entry URL is per ORIGIN (`/features/<f>/<f>.entry.js`), so two trees may ship
 * the same entry URL and each is a real file under its own root. Reading them all
 * from one tree pointed an app page at a file that is not there.
 * @param {object} page - Manifest page entry
 * @param {object} manifest - Manifest from scanProject()
 * @returns {string} Project-relative tree root
 */
export function treeRootOf(page: any, _manifest?: any): string {
  // Every page records the tree it was read from; a page without one could not
  // have been scanned, so there is no fallback to invent.
  if (!page?.root) throw new Error(`[Loomor entry] page '${page?.route ?? '?'}' records no \`root\``)
  return page.root
}

/**
 * The island a marker name means for one page: its own app first, the core second.
 *
 * Island names are spoken bare downstream (markers, hydration registry, island
 * URLs), but a RAW scan keys an app's island `<app>/<Name>` so two trees may each
 * ship one. A front collapses those keys; a caller holding the scan
 * must apply the same rule here instead of assuming the core's spelling.
 * @param {object} manifest - Manifest from scanProject()
 * @param {string|null} app - The page's app (`apps/<app>`), or null for the core
 * @param {string} name - The marker's island name
 */
export function islandForName(manifest: any, app: string | null, name: string) {
  const islands = manifest?.islands || {}
  return (app ? islands[`${app}/${name}`] : undefined) || islands[name] || null
}

/**
 * The URL a bridge file is served from: the TREE is dropped, not a fixed folder.
 *
 * An entry is a served module (dev, `serve`), so its imports are URLs — and a
 * relative path from `apps/store/features/home/` to the shared root's bridges would need a
 * `..` climb that no origin has. `/shared/bridges/x.bridge.js` and
 * `/features/<f>/bridges/x.bridge.js` are the two addressable spaces every tree
 * shares, which is why the URL rewriter can leave them alone.
 * @param {string} file - Manifest-relative bridge file
 * @returns {string} Root-relative URL
 */
export function bridgeUrlOf(file: string): string {
  // Every tree's shared root is `<tree>/shared`, so `apps/<app>/shared/bridges/…`
  // addresses `/shared/bridges/…`: the TREE segment comes off and the folder keeps its
  // name. The `apps/__shared/…` spelling is the same rule for an artifact written before
  // that folder was removed (FIN-126 D3), where the folder itself WAS the shared root.
  const normal = String(file).replace(/\\/g, '/')
  // A bridge a mounted PACKAGE owns is a real file in `node_modules`.
  // No origin serves that tree; the package's files are addressed through the one
  // namespace `vendorFile` reads, with the scope kept as two segments
  // (`/vendor/@acme/shell/loomor/bridges/…`).
  const inPackage = /^node_modules\/((?:@[^/]+\/)?[^/]+)\/(.+)$/.exec(normal)
  if (inPackage) return `/vendor/${inPackage[1]}/${inPackage[2]}`
  return `/${normal
    .replace(/^apps\/__shared\//, 'shared/')
    .replace(/^apps\/[\w.-]+\//, '')}`
}

/**
 * The bridges an island's own source declares — the homes it reads/writes.
 *
 * Defined in `ssrModules.ts`, beside the module-grammar readers it shares, and
 * re-exported here where the rule is used: "register what you mount".
 * Exported because the rule belongs to the framework, not to each test that wants to
 * check it — and `ssrPage.ts` reads the SAME function to decide which records a page's
 * manifest may carry (F-19, loomor-permit), so a second copy would let two answers drift.
 */
export { declaredBridges }

/**
 * Resolve one feature's entry spec from the manifest: the pages that load its
 * entry, the markers they mount, and the bridges those markers' islands declare.
 * THROWS on anything it cannot state with certainty (unknown island, unknown
 * bridge id) — the caller decides how to surface that, but never gets a guess.
 *
 * @private
 * @param {object} spec - `{ feature, entryPath, pages, markers }` to fill and return
 * @param {object} manifest - Manifest from scanProject()/readManifest()
 * @param {string} rootDir - Project root
 * @returns {object} The same spec, completed
 */
function completeSpec(spec: any, { manifest, rootDir, bridgeCache }: any) {
  const app = spec.app ?? null
  const islandOf = (name: string) => islandForName(manifest, app, name)
  // One read per island FILE, not one per island per spec: a project with 22
  // entries and 69 islands used to re-read all 69 files 22 times, twice each
  // (markers pass + foreign pass), and every entrySpecsForProject() call repeated
  // the whole sweep.
  const bridgesOf = (name: string): string[] => {
    const island = islandOf(name)
    if (!island) {
      throw new Error(
        `[Loomor entry] cannot generate ${spec.entryPath}: page(s) ${spec.pages.join(', ')} ` +
        `mount island '${name}', which the scan does not know — run scanProject to regenerate .loomor/`,
      )
    }
    const file = island.file
    const cached = bridgeCache.get(file)
    if (cached) return cached
    const declared = declaredBridges(readFileSync(join(rootDir, file), 'utf8'))
    bridgeCache.set(file, declared)
    return declared
  }
  // EVERY island the scan found, not only the ones this entry's pages mount.
  // Soft navigation runs the INITIATOR's rehydrate hook after the swap (its entry
  // is the one still installed), so that hook is asked to mount the destination
  // page's markers. A per-entry map sent every island the initiator never mounted
  // to the fallback — its own feature — and the import 404'd
  // (`/islands/home/CartPage.mjs` from a /products → /cart move).
  // Names are per FRONT, not per project: an app's island is kept under its bare
  // name and another app's same-named island is left out, because the front this
  // entry runs on serves exactly one of them (the core is the fallback).
  const homes: Record<string, any> = {}
  for (const [key, island] of Object.entries<any>(manifest.islands || {})) {
    if (island?.app && island.app !== app) continue
    homes[island?.name || key] = island.feature
  }
  const bridgeIds = new Set<any>()
  for (const name of spec.markers) {
    const island = islandOf(name)
    if (!island) {
      throw new Error(
        `[Loomor entry] cannot generate ${spec.entryPath}: page(s) ${spec.pages.join(', ')} ` +
        `mount island '${name}', which the scan does not know — run scanProject to regenerate .loomor/`,
      )
    }
    for (const id of bridgesOf(name)) {
      const bridge = (manifest.bridges || []).find((candidate: any) => candidate.id === id)
      if (!bridge) {
        throw new Error(
          `[Loomor entry] cannot generate ${spec.entryPath}: island '${name}' declares bridge ` +
          `'${id}', which no .bridge.js in the manifest provides`,
        )
      }
      bridgeIds.add(bridge.id)
    }
  }
  spec.homes = homes
  spec.bridges = (manifest.bridges || [])
    .filter((bridge: any) => bridgeIds.has(bridge.id))
    .sort((a: any, b: any) => a.file.localeCompare(b.file))

  // Bridges of the islands this entry does NOT serve. Soft navigation mounts the
  // destination page's markers through the initiator's entry, and an island cannot
  // mount without its bridges registered — but a static import of every bridge in
  // the project would spend each page on bridges it never touches. So the foreign
  // islands' bridges are listed, and their modules are fetched on demand, once.
  const foreignIslandBridges: Record<string, string[]> = {}
  const lazyBridgeUrls: Record<string, string> = {}
  for (const name of Object.keys(homes).sort()) {
    if (spec.markers.includes(name)) continue
    const needed = bridgesOf(name).filter((id: string) => !bridgeIds.has(id))
    if (needed.length === 0) continue
    for (const id of needed) {
      const bridge = (manifest.bridges || []).find((candidate: any) => candidate.id === id)
      if (!bridge) {
        throw new Error(
          `[Loomor entry] cannot generate ${spec.entryPath}: island '${name}' declares bridge ` +
          `'${id}', which no .bridge.js in the manifest provides`,
        )
      }
      // ONE URL builder for both imports: the static import above and this lazy map
      // must address the same file, or a soft swap imports a URL nothing serves. A path
      // relative to `bridge.root` is the trap — the shared root sits one segment below the
      // tree (`apps/<app>/shared/…`), so a spelling built from the root asks for
      // `/bridges/…` instead of `/shared/bridges/…` (found in the browser: a bridge 404
      // left the destination island un-hydrated while its SSR markup looked perfect).
      lazyBridgeUrls[id] = bridgeUrlOf(bridge.file)
    }
    foreignIslandBridges[name] = needed
  }
  // island → the bridges its OWN source declares, for every island of this front.
  // `foreignIslandBridges` answers "what must be imported lazily"; this answers "what
  // does a live marker need", which is the question `scope: 'page'` asks after a soft
  // swap. Both read the same cached parse, so the second map costs one
  // object, not one more sweep of the tree.
  const islandBridges: Record<string, string[]> = {}
  for (const name of Object.keys(homes).sort()) islandBridges[name] = bridgesOf(name)

  spec.foreignIslandBridges = foreignIslandBridges
  spec.lazyBridgeUrls = lazyBridgeUrls
  spec.islandBridges = islandBridges
  return spec
}

/**
 * Every entry spec a project needs, in ONE pass over its pages.
 * An owner with no page loading its entry has no spec (and no entry file to
 * generate) — the shell's islands (`shared`) and a mounted package's are
 * hosted by the pages that mount them, so their registration is those pages'
 * entries' job. A project feature always has pages of its own, by definition.
 *
 * @param {object} spec
 * @param {object} spec.manifest - Manifest from scanProject()/readManifest()
 * @param {string} spec.rootDir - Project root
 * @returns {Map<string, {feature: string, entryPath: string, pages: string[], markers: string[], homes: Record<string,string>, bridges: {id: string, file: string}[]}>}
 */
/**
 * Memoized per (manifest, rootDir): the specs are a pure function of the manifest
 * plus the files it names, and callers ask for them once per page/feature. A
 * fresh scan produces a fresh manifest object, which is what invalidates this.
 * @private
 */
const SPEC_CACHE = new WeakMap<object, Map<string, Map<string, any>>>()

export function entrySpecsForProject({ manifest, rootDir }: any) {
  let byRoot = SPEC_CACHE.get(manifest)
  if (!byRoot) {
    byRoot = new Map()
    SPEC_CACHE.set(manifest, byRoot)
  }
  const cached = byRoot.get(rootDir)
  if (cached) return cached

  const specs = new Map<any, any>()
  const bridgeCache = new Map<string, string[]>()
  for (const page of manifest.pages) {
    // Shallow layout expansion: an island a shared header declares belongs to this
    // page's entry too, or the entry would hydrate everything except the header.
    const html = applyLayouts(
      readFileSync(join(rootDir, page.root, page.htmlFile), 'utf8'),
      { rootDir, appRoot: page.root, layoutDirs: layoutDirsFor(page), render: false },
    )
    const markers: any[] = []
    for (const { name } of pageMarkers(html)) if (!markers.includes(name)) markers.push(name)
    // An entry URL is per origin; its FILE is per tree, so two apps that both ship
    // `/features/orders/orders.entry.js` get one spec each (`apps/a:orders`,
    // `apps/b:orders`) rather than overwriting each other.
    const treeRoot = treeRootOf(page, manifest)
    for (const ref of pageEntryRefs(html, treeRoot)) {
      if (!ref.url.endsWith('.entry.js')) continue
      const key = `${treeRoot}:${ref.feature}`
      let spec = specs.get(key)
      if (!spec) {
        spec = {
          feature: ref.feature,
          entryPath: `${treeRoot}/features/${ref.feature}/${ref.feature}.entry.js`,
          app: page.app ?? null,
          root: treeRoot,
          pages: [] as any[],
          markers: [] as any[],
        }
        specs.set(key, spec)
      }
      if (!spec.pages.includes(page.route)) spec.pages.push(page.route)
      for (const name of markers) if (!spec.markers.includes(name)) spec.markers.push(name)
    }
  }
  for (const spec of specs.values()) completeSpec(spec, { manifest, rootDir, bridgeCache })
  byRoot.set(rootDir, specs)
  return specs
}

/**
 * One feature's entry spec, or null when no page loads that feature's entry.
 * @param {object} spec
 * @param {object} spec.manifest - Manifest from scanProject()/readManifest()
 * @param {string} spec.rootDir - Project root
 * @param {string} spec.feature - Feature directory name
 * @param {string} [spec.root] - The tree (`apps/<app>` or `packages`) the entry lives in,
 *   when two apps ship the same feature name
 */
export function entrySpecForFeature({ manifest, rootDir, feature, root }: any) {
  const specs = entrySpecsForProject({ manifest, rootDir })
  if (root) return specs.get(`${root}:${feature}`) ?? null
  for (const spec of specs.values()) if (spec.feature === feature) return spec
  return null
}

/**
 * The default `<feature>.entry.js` source, generated from the manifest. Same
 * skeleton the hand-written entries use (manifest script → store → FEATURE_OF →
 * per-marker dynamic import → per-marker reportError), so hydration semantics
 * are identical and wiringCheck.js can EXECUTE it like any other entry.
 *
 * @param {object} spec
 * @param {object} spec.manifest - Manifest from scanProject()/readManifest()
 * @param {string} spec.rootDir - Project root
 * @param {string} spec.feature - Feature directory name
 * @param {object} [spec.spec] - A precomputed spec (entrySpecForFeature), if any
 * @returns {string|null} Entry module source, or null when no page loads it
 */
export function generateEntrySource({ manifest, rootDir, feature, spec, root, bundles = true }: any) {
  const resolved = spec ?? entrySpecForFeature({ manifest, rootDir, feature, root })
  if (!resolved) return null
  const entryDir = posix.dirname(resolved.entryPath)
  // A bridge the entry's OWN feature owns is a sibling (`bridges/x.bridge.js`); one
  // from the core or another tree is reached by its URL, because no relative path can
  // climb out of a tree on an origin.
  const featureDir = `${resolved.root}/features/${resolved.feature}`

  // Every projection in the project, published so a page boundary can classify
  // `scope: 'page'` ids: a projection is read-only and has no record of its own.
  const derivedBridgeIds = (manifest.bridges || [])
    .filter((bridge: any) => bridge.derived)
    .map((bridge: any) => bridge.id)
    .sort()

  // Route → page bundle, for THIS tree only: `/` is three different pages on three
  // origins, and a table that mixed them would send one app's page to another app's
  // bundle. Sorted by route so an edit to an unrelated page cannot reorder the file.
  const pageBundles: [string, string][] = []
  // A CATCH-ALL page (`/docs/...rest`) is collected apart and appended after the sort,
  // for the reason the not-found row below is: the matcher returns on the first `...`
  // segment it meets, so a catch-all that sorted among the literal rows would shadow a
  // sibling that shares its prefix (`.` sorts before `g`, so `/docs/...rest` would have
  // swallowed `/docs/guide`).
  const catchAllBundles: [string, string][] = []
  for (const page of manifest.pages || []) {
    if (treeRootOf(page, manifest) !== resolved.root) continue
    if (pageBundles.some(([route]) => route === page.route)) continue
    if (catchAllBundles.some(([route]) => route === page.route)) continue
    const row: [string, string] = [page.route, bundleUrlFor(page.route)]
    if (String(page.route).split('/').some((segment: string) => segment.startsWith('...'))) catchAllBundles.push(row)
    else pageBundles.push(row)
  }
  pageBundles.sort((a, b) => a[0].localeCompare(b[0]))
  pageBundles.push(...catchAllBundles)
  // The not-found page answers pathnames no route matches, so its bundle needs a
  // CATCH-ALL row. Without one, `pageBundleUrl('/nope')` found no table row and the 404
  // page paid one fetch per island for a bundle it already had — measured on a field
  // project: 21.0 KB over three requests where `/404` itself used 6.3 KB over one.
  // Appended AFTER the sort: the matcher returns on the first `...` segment it meets, so
  // a catch-all that sorted early would shadow every real route.
  const notFoundPage = (manifest.pages || []).find(
    (page: any) => page.notFound && treeRootOf(page, manifest) === resolved.root,
  )
  if (notFoundPage) pageBundles.push(['...', bundleUrlFor(notFoundPage.route)])

  const lines = [
    `// ${resolved.feature}.entry.js — GENERATED by the Loomor compiler from .loomor/manifest.json.`,
    '// (Remix model): this default is produced from the manifest; a hand-written',
    `// ${resolved.entryPath} overrides it. Regenerated, never edited.`,
    `// Serves: ${resolved.pages.join(', ')}.`,
    '// Bridges registered: exactly what the mounted islands declare.',
  ]
  for (const bridge of resolved.bridges) {
    // A bridge inside the entry's OWN feature is imported relatively (the bundler can
    // fold it in), but a relative specifier must start with `./` or `../`: an entry
    // beside the file emitted `import 'bridges/audit.bridge.js'`, which the browser
    // reads as a BARE specifier and refuses with `Failed to resolve module specifier`
    // — the island stayed un-hydrated and `doctor` saw nothing wrong, because the
    // compile was green. Every other tree (an app's `shared/`, the shared root) keeps
    // its root-relative URL, where `bridgeUrlOf` is already the one builder.
    const local = posix.relative(entryDir, String(bridge.file))
    const specifier = String(bridge.file).startsWith(`${featureDir}/`)
      ? (local.startsWith('.') ? local : `./${local}`)
      : bridgeUrlOf(bridge.file)
    lines.push(`import '${specifier}'`)
  }
  lines.push(
    "import { reportError, wasErrorReported, applyPageBridgeSnapshots, readIslandProps, listBridges, revalidatePage, setIslandBridgeMap, setDerivedBridgeIds, syncPageBridgeScope } from 'loomor/runtime/RuntimeAPI'",
    "import { scheduleFromMarkers } from 'loomor/runtime/IslandLoader'",
    '',
    "const manifestScript = document.querySelector('script[type=\"loomor/manifest\"]')",
    'if (manifestScript) {',
    '  try { globalThis.__LOOMOR_PAGE_MANIFEST__ = JSON.parse(manifestScript.textContent) } catch { /* keep defaults */ }',
    '}',
    '',
    '// The bridge modules above are STATIC imports: they evaluate before this file',
    '// ever reads the manifest script, so a snapshot bridge was created with no',
    '// snapshot in sight (its only snapshot read happens in createBridge). Applying',
    '// the manifest here makes the server-rendered values the client\'s first paint',
    '// instead of a value that arrives after the first interaction.',
    'applyPageBridgeSnapshots()',
    '',
    '// A synced bridge POSTs its record; the page that record changed may',
    '// be cached (ISR), and nothing else on the client knows the page mode. So the',
    '// transport announces the write and this wiring revalidates once the burst settles',
    '// — one revalidation per burst of writes, not one per keystroke. `revalidatePage()`',
    '// returns immediately on a page that is not ISR, so the listener costs one timer.',
    'const REVALIDATE_DEBOUNCE_MS = 400',
    '// ...and a CONTINUOUS stream is not a burst. The debounce alone revalidates forever',
    '// while a record keeps moving — a page on an ISR route fetched ITSELF 35 times in 21',
    '// seconds against a 17/s stream, with no user writing anything (report C15). This',
    '// floor is what bounds that cost: at most one document revalidation per window, with',
    '// the LAST announcement still honoured (the trailing run), so a page settles on the',
    '// freshest record instead of on the one that happened to arrive after the cooldown.',
    '// A page that does not want the client revalidation at all declares',
    '// `data-loomor-revalidate="off"` on <body>: `revalidatePage()` returns before its',
    '// fetch, so neither this listener nor an island\'s own call reaches the server.',
    'const REVALIDATE_MIN_INTERVAL_MS = 5000',
    'let revalidateTimer = null',
    'let revalidateNotBefore = 0',
    'const runRevalidate = () => {',
    '  revalidateTimer = null',
    '  const wait = revalidateNotBefore - Date.now()',
    '  if (wait > 0) { revalidateTimer = setTimeout(runRevalidate, wait); return }',
    '  revalidateNotBefore = Date.now() + REVALIDATE_MIN_INTERVAL_MS',
    '  revalidatePage()',
    '}',
    'const scheduleRevalidate = () => {',
    '  if (revalidateTimer) clearTimeout(revalidateTimer)',
    '  revalidateTimer = setTimeout(runRevalidate, REVALIDATE_DEBOUNCE_MS)',
    '}',
    "document.addEventListener('loomor:bridge-synced', scheduleRevalidate)",
    '',
    'const entry = { instances: {} }',
    'window.__LOOMOR_STORE__ = entry',
    '',
    '// Every marker the served pages mount, mapped to the feature the scan found it in.',
    'const FEATURE_OF = {',
  )
  // Alphabetical: the map survives page edits and diffs stay readable.
  // Project-wide (see completeSpec): the map has to outlive the page that runs it.
  for (const name of Object.keys(resolved.homes).sort()) {
    lines.push(`  ${name}: '${resolved.homes[name]}',`)
  }
  lines.push(
    '}',
    "const featureOf = (name) => FEATURE_OF[name] || '" + resolved.feature + "'",
    '',
    '// One module per PAGE, when the server can give one (compiler/pageBundle.js): the same',
    '// islands, concatenated and compacted. A page that mounts eight islands paid eight',
    '// fetches and eight copies of the same generated scaffolding. Build writes the bundle',
    '// and dev serves the same URL from the same bundler; if it is missing anyway, the',
    '// per-island URL answers exactly as before — the fallback is the old path, not a',
    '// second implementation.',
    'const BUNDLES = new Map()',
    '// A route is a PATTERN (`/products/:id`) and a pathname is not one: `/products/p1` has',
    '// no bundle of its own, and asking for `/islands/bundles/products.p1.mjs` answered 404',
    '// and fell back to one fetch per island. So the compiler emits the table — the same',
    '// reason this file exists at all: a fact the manifest already states, written out',
    '// instead of inferred at runtime. Rows are [route, bundleUrl], one tree only.',
    'const PAGE_BUNDLES = [',
  )
  for (const [route, url] of (bundles === false ? [] : pageBundles)) {
    lines.push(`  [${JSON.stringify(route)}, ${JSON.stringify(url)}],`)
  }
  lines.push(
    ']',
    'function pageBundleUrl(pathname) {',
    '  const parts = String(pathname || \'/\').split(\'/\').filter(Boolean)',
    '  for (let row = 0; row < PAGE_BUNDLES.length; row += 1) {',
    '    const want = PAGE_BUNDLES[row][0].split(\'/\').filter(Boolean)',
    '    let index = 0',
    '    let ok = true',
    '    for (; index < want.length; index += 1) {',
    '      const segment = want[index]',
    // A catch-all is last by construction, so it swallows the rest of the pathname.
    '      if (segment.slice(0, 3) === \'...\') return PAGE_BUNDLES[row][1]',
    '      if (index >= parts.length) { ok = false; break }',
    '      if (segment[0] !== \':\' && segment !== parts[index]) { ok = false; break }',
    '    }',
    '    if (ok && index === parts.length) return PAGE_BUNDLES[row][1]',
    '  }',
    '  return null',
    '}',
    '// Two retries with backoff before the per-island fallback: a bundle URL can be briefly',
    '// absent while a deploy is mid-flight, and the import is the ONE fetch a page makes for',
    '// its islands. A failed import is NOT cached — caching the rejection kept THIS tab on',
    '// the per-island path for the rest of the session, which is the cost the bundle exists',
    '// to remove. The caller still falls back when all three attempts fail.',
    'const BUNDLE_RETRY_MS = [150, 400]',
    'function bundleFor(url) {',
    '  if (!BUNDLES.has(url)) {',
    '    BUNDLES.set(url, (async () => {',
    '      let last = null',
    '      for (let attempt = 0; attempt <= BUNDLE_RETRY_MS.length; attempt += 1) {',
    '        try { return await import(url) } catch (error) {',
    '          last = error',
    '          const wait = BUNDLE_RETRY_MS[attempt]',
    '          if (wait) await new Promise((done) => setTimeout(done, wait))',
    '        }',
    '      }',
    '      BUNDLES.delete(url)',
    '      throw last',
    '    })())',
    '  }',
    '  return BUNDLES.get(url)',
    '}',
    '// `location` is not guaranteed to exist: the DEAD-PAGE detector executes this entry',
    '// in a stub DOM (compiler/wiringCheck.js), and a throw here would be reported as',
    '// "entry never resolves marker" on every page. Without a location there is no page',
    '// to bundle, and the per-island URL is the whole answer.',
    '// `pathname` is the DESTINATION during a soft swap: navigation swaps the DOM before',
    '// the history entry moves, so `location` still names the page being left.',
    'async function loadIslandModule(feature, name, pathname) {',
    '  const here = pathname || (typeof location === \'object\' && location ? location.pathname : \'\')',
    '  const url = here ? pageBundleUrl(here) : null',
    '  // A bundle that is still missing after its retries is a fallback, not a page failure.',
    '  const bundle = url ? await bundleFor(url).catch(() => null) : null',
    '  const held = bundle && bundle.islands ? bundle.islands[name] : null',
    '  if (held && typeof held.hydrate === \'function\') return held',
    '  return import(`/islands/${feature}/${name}.mjs`)',
    '}',
    '',
    '// The bridges of islands this entry does not serve (see completeSpec). A bridge',
    '// already registered — by this entry or by a page we navigated away from — is',
    '// left alone: its live state is what soft navigation exists to keep.',
    'const ISLAND_BRIDGES = {',
  )
  for (const name of Object.keys(resolved.foreignIslandBridges).sort()) {
    lines.push(`  ${JSON.stringify(name)}: [${resolved.foreignIslandBridges[name].map((id: string) => `'${id}'`).join(', ')}],`)
  }
  lines.push(
    '}',
    '// What each island of this front declares, for `scope: \'page\'`: a soft swap keeps',
    '// this entry running, so the runtime asks the map (not a route table) which home',
    '// the live page still owns. Every island, not only the foreign ones:',
    '// the destination page may own a bridge this entry mounts itself.',
    'const ISLAND_BRIDGE_IDS = {',
  )
  for (const name of Object.keys(resolved.islandBridges || {}).sort()) {
    lines.push(`  ${JSON.stringify(name)}: [${resolved.islandBridges[name].map((id: string) => `'${id}'`).join(', ')}],`)
  }
  lines.push(
    '}',
    'setIslandBridgeMap(ISLAND_BRIDGE_IDS)',
    '// Which of those ids are READ-ONLY projections (`createDerivedBridge`). A boundary',
    '// classifies the page-scoped ids it finds; without the kind, a projection (which has',
    '// no record to re-seed) is indistinguishable from a home. The set',
    '// is project-wide on purpose: it answers "is this id a projection?", an identity',
    '// that must not change when the entry\'s basket of modules does.',
    'const DERIVED_BRIDGE_IDS = [',
  )
  for (const id of derivedBridgeIds) {
    lines.push(`  '${id}',`)
  }
  lines.push(
    ']',
    'setDerivedBridgeIds(DERIVED_BRIDGE_IDS)',
    '// Adopt the page this document booted on. Without it the first soft swap looks',
    '// like boot and every `scope: \'page\'` record would survive the move it exists to',
    '// not survive — including a swap driven by `navigate()` from an app that never',
    '// declared navigation on the page itself.',
    'syncPageBridgeScope()',
    'const LAZY_BRIDGES = {',
  )
  for (const id of Object.keys(resolved.lazyBridgeUrls).sort()) {
    // Bridge ids are not identifiers (`gift-cards`, `recently-viewed`): quoted keys.
    lines.push(`  ${JSON.stringify(id)}: '${resolved.lazyBridgeUrls[id]}',`)
  }
  lines.push(
    '}',
    'async function ensureIslandBridges(name) {',
    '  const ids = ISLAND_BRIDGES[name]',
    '  if (!ids) return',
    '  const live = new Set(listBridges())',
    '  for (const id of ids) {',
    '    if (live.has(id)) continue',
    '    const url = LAZY_BRIDGES[id]',
    '    if (url) await import(url)',
    '  }',
    '}',
    '',
    '// One marker at a time: props, the bridges it needs, its module, its markup.',
    '// The SCHEDULER decides WHEN each one runs: priority orders the',
    '// queue, preload decides the trigger (immediate / visible / interaction / idle /',
    '// manual). This function is what "hydrate" means for a compiled island.',
    'async function hydrateMarker(marker, name, pathname) {',
    '  try {',
    '    const props = readIslandProps(marker)',
    // A marker that came from a soft swap may need bridges this entry never
    // declared; without them the island's own `getBridge(...)` throws.
    '    await ensureIslandBridges(name)',
    '    const mod = await loadIslandModule(featureOf(name), name, pathname)',
    '    entry.instances[name] = { ctx: mod.hydrate(marker, props), compiled: true }',
    '  } catch (e) {',
    // One failure, one line. A computed reports itself with its island and its own name
    // (`readComputed`, F36) and then RETHROWS; this catch must not restate it as a nameless
    // mount failure — and it must not keep the failure here either, because an authored
    // throw on the mount path is a page error the browser has to see. A failure nothing
    // has spoken for is reported and absorbed, exactly as before.
    '    if (wasErrorReported(e)) throw e',
    // A chunk that answers 404 after a deploy (a lazy island renamed or removed) must
    // REACH the scheduler: `IslandLoader` reloads the page once when the failure is a
    // module-load error, and it can only do that when this catch does not absorb it.
    '    if (/Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Loading chunk|Module load timeout/i.test(String((e && e.message) || e))) throw e',
    '    reportError({ message: `mount "${name}" failed: ${e.message}`, islandId: name, phase: \'render\' })',
    '  }',
    '}',
    '',
    '// One pass over the document; navigation reuses it after a soft swap. Resolves',
    '// once the IMMEDIATE markers are hydrated — deferred ones keep their own trigger,',
    '// because a navigation must not block on a viewport.',
    '// `pathname` is the page being hydrated, passed by soft navigation (the DOM is already',
    '// the destination but `location` is not); a boot call omits it and the current',
    '// URL answers.',
    '// `root` is the BOUNDARY to hydrate: an ISR patch hands over the marker it just',
    '// re-rendered, and only that subtree is walked. A full-document pass re-hydrated every',
    '// marker on the page, so a page that patched more than one island grew a live instance',
    '// per patch (three patches, three instances — report C16). The root is walked',
    '// INCLUDING itself: `querySelectorAll` skips its own node, and the boundary IS a',
    '// marker — the one element the swap left in place, with its flag cleared.',
    'async function hydratePage(pathname, root) {',
    '  const scope = root && typeof root.getAttribute === \'function\' ? root : null',
    '  const self = scope && scope.getAttribute(\'data-loomor-island\') && scope.dataset?.loomorHydrated !== \'1\'',
    '    ? hydrateMarker(scope, scope.getAttribute(\'data-loomor-island\'), pathname)',
    '    : null',
    '  const rest = scheduleFromMarkers((marker, name) => hydrateMarker(marker, name, pathname), scope ? { root: scope } : undefined)',
    '  await Promise.all(self ? [self, rest] : [rest])',
    '}',
    '',
    '// Soft navigation is OPT-IN: a page that does not declare it keeps',
    "// the browser's full-load behaviour. `data-loomor-navigation` on <html>/<body>:",
    '//   "preserve" → ENHANCED (DOM reuse by island identity), "basic" → basic,',
    '//   "prefetch" → ENHANCED plus link prefetch.',
    "const navigationMode = document.documentElement?.getAttribute('data-loomor-navigation')",
    "  || document.body?.getAttribute('data-loomor-navigation')",
    '// Published for EVERY page, not only an opt-in one: a soft navigation mounts the markers',
    '// its swap brought in, and the ISR patch path re-hydrates fresh SSR output, and both need',
    '// THIS function rather than the runtime\'s bare hydrate call — the entry is the only code',
    '// that knows an island\'s module (its feature) and the bridges a fresh payload declares',
    '// (`ensureIslandBridges`). A page that never uses either keeps the assignment and nothing else.',
    'window.__LOOMOR_REHYDRATE__ = hydratePage',
    'if (navigationMode) {',
    "  const nav = await import('/runtime/navigation.js')",
    '  nav.setupNavigation({',
    "    level: navigationMode === 'basic' ? nav.NavigationLevel.BASIC : nav.NavigationLevel.ENHANCED,",
    "    prefetch: navigationMode === 'prefetch',",
    '  })',
    '}',
    'await hydratePage()',
    '',
    // Framework-neutral prefix: this default is generated for ANY project, not
    // only for the store example that happens to carry a hand-written twin.
    `console.log('[loomor:${resolved.feature}] islands hydrated:', Object.keys(entry.instances).join(', '))`,
    '',
  )
  return lines.join('\n')
}