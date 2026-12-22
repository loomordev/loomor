// ssrPage.js — manifest-driven page rendering.
//
// Replaces the hand-written `ssr.mjs` each example used to carry: the caller
// passes the `.loomor/` manifest from scanProject() plus the bridge snapshots
// for THIS request; page discovery, island location, cabin resolution and
// wrapper injection are all core duties.
//
//   manifest (build artifacts) + page HTML + bridge snapshots
//     → annotate markers (deterministic ids)
//     → compileIslandFile({ target: 'ssr' })         → renderIslandSSR
//     → injectContentIslands(..., { ssr, propsById }) → wrappers + props + manifest
//
// Route params and author marker props are resolved ONCE, per
// instance, and emitted as the page-level `<script type="application/json"
// data-loomor-props>` map (`id → props`). The marker itself carries no props, so
// the client hydrates with exactly the object the server rendered with.
import { dirname, join, relative, resolve } from 'node:path'
import { cachedText, mtimeMs } from './renderCache.js'
import { declaredBridges, referencedBridges, moduleImportSpecifiers } from './ssrModules.js'
import { annotateMarkers, renderIslandSSR, injectContentIslands } from './islandInjector.js'
import { pageTagPattern, readAttributes, readMarker } from './markerAttrs.js'
import { maskHtmlComments } from './parser.js'
import { applyLayouts, layoutDirsFor } from './layouts.js'
import { parseMarkerProps, resolveMarkerProps } from './propsTransport.js'
import { islandPropsSchema } from './codegen-script.js'
import { applyPropDefaults } from '../utils/props.js'
import { createExtensionHost } from './extensions.js'
import { buildImportMap } from './importMap.js'

/**
 * One import map per (manifest, specifier set).
 *
 * The manifest is the scan's answer for this process, so caching against the OBJECT
 * (not the path) means a re-scan — `loomor dev` after an edit — gets a fresh map,
 * while every page render in between resolves nothing twice.
 * @private
 */
const IMPORT_MAP_CACHE = new WeakMap<any, Map<string, any>>()

/** The import map a page needs, or null when none of its islands imports a package. @private */
function importMapFor(rootDir: any, manifest: any, markers: any[], page?: any) {
  // The page's OWN app wins over the shell, the same rule SSR and the front selection
  // use: an app island is keyed `<app>/<Name>`, while the marker keeps speaking the
  // bare name.
  const islandOf = (name: string) => (page?.app ? manifest.islands?.[`${page.app}/${name}`] : undefined)
    || manifest.islands?.[name]
  const specifiers = [...new Set(
    markers.flatMap((marker) => islandOf(marker.name)?.imports || []),
  )].sort() as string[]
  if (specifiers.length === 0) return null
  let byKey = IMPORT_MAP_CACHE.get(manifest)
  if (!byKey) { byKey = new Map(); IMPORT_MAP_CACHE.set(manifest, byKey) }
  const key = specifiers.join('|')
  if (!byKey.has(key)) byKey.set(key, buildImportMap({ rootDir, specifiers }))
  return byKey.get(key)
}

/** Marker divs in document order: `{ name, props }`.
 *
 * The name comes from the shared marker reader, so the sugar spelling (`name=X;
 * key=value`) is understood here exactly like everywhere else. The
 * outer attribute text is intentionally broader than the island-name grammar for
 * that reason.
 */
export function pageMarkers(html: any) {
  const source = String(html ?? '')
  // A comment is PROSE (02 §2): a note that quotes a marker is not one the browser can
  // see, and reading it as one made a document whose comment named
  // `<div data-loomor-island="Ghost">` fail its render ("references island 'Ghost' with no
  // .island.loomor in the manifest") and put a phantom name in the page's manifest list.
  const scan = maskHtmlComments(source)
  const out: any[] = []
  // Any host element, not only a `<div>`: this list is what the entry's markers, the
  // URL seeds and the wiring check read, so a `<main data-loomor-island="X">` that
  // was invisible here got no entry listing and no SSR body — silently.
  // Quote-aware: a props value may contain `>` (`</script>`, `q > 3`) and the tag is
  // still one attribute list — the short pattern ended it inside the JSON (F1).
  const re = pageTagPattern()
  let m: any
  while ((m = re.exec(scan)) !== null) {
    // Read the ORIGINAL bytes at the scan's indices: the mask is only the scan's copy
    // (a props value may itself contain something comment-shaped).
    const tag = source.slice(m.index, m.index + m[0].length)
    if (!('data-loomor-island' in readAttributes(tag))) continue
    out.push({ name: readMarker(tag).name, props: parseMarkerProps(tag) })
  }
  return out
}

/**
 * The cabins ONE tree compiles with, keyed by the bare name an island writes.
 *
 * A cabin is a compile-time include, so it is addressed by NAME — and two trees may
 * each ship a `Button`, because each front compiles its own tree (the rule islands already follow). `app` is the tree doing the compiling: its own cabin
 * wins, a mounted package's bare-named cabin is the fallback, and a sibling app's
 * cabin is not this tree's business.
 *
 * `undefined` means "the caller does not know its tree" and keeps the old flat
 * behaviour rather than dropping cabins in silence; `null` means a tree-less compile
 * (the core), which sees the packages' cabins and no app's.
 *
 * @param {object} manifest - Manifest from scanProject()
 * @param {string|null|undefined} app - The app compiling, or null/undefined
 * @returns {Record<string, object>} Cabin name → its manifest entry
 */
export function cabinsForApp(manifest: any, app: any) {
  const filter = app === undefined ? undefined : app
  const answer: Record<string, any> = {}
  for (const [key, cabin] of Object.entries<any>(manifest?.cabins || {})) {
    const name = cabin?.name || key
    const owner = typeof cabin?.app === 'string' && cabin.app !== '' ? cabin.app : null
    // Another tree's cabin is not this tree's: each front compiles its own.
    if (filter !== undefined && owner !== null && owner !== filter) continue
    const held = answer[name]
    // The app's own cabin wins over a package's bare-named one (the layout rule).
    if (!held || (owner !== null && held.app !== owner)) answer[name] = cabin
  }
  return answer
}

/** Read every cabin ONE tree compiles with — mtime-cached, so a render re-reads
 *  a cabin only when the file actually changed. @private */
export function cabinSources(rootDir: any, manifest: any, app: any = undefined) {
  const sources: Record<string, any> = {}
  for (const [name, cabin] of Object.entries<any>(cabinsForApp(manifest, app))) {
    sources[name] = cachedText(join(rootDir, cabin.file))
  }
  return sources
}

/**
 * The page's island settings, keyed by the name a marker speaks.
 *
 * Settings live in each island's declaration, so the manifest — not the page — is
 * where they are read. An app's island overrides the core of the same name, which is
 * the same precedence `renderPageHTML` applies when it resolves a marker's island, so
 * the settings and the source always belong to the same file.
 * @private
 */
function islandSettingsFor(manifest: any, page: any) {
  const settings: Record<string, any> = {}
  for (const [key, island] of Object.entries<any>(manifest.islands || {})) {
    const bare = island.name || key
    const fromApp = page.app && key.startsWith(`${page.app}/`)
    if (!fromApp && bare !== key) continue
    if (!fromApp && settings[bare]) continue
    if (island.settings) settings[bare] = island.settings
  }
  return settings
}

/**
 * The bridge ids of the bridge registry, by file path.
 *
 * Cached against the manifest OBJECT (a re-scan mints a new one), like the import map:
 * one page render per request must not rebuild an index of the whole registry.
 * @private
 */
const BRIDGE_IDS_BY_FILE = new WeakMap<any, Map<string, string[]>>()

function bridgeIdsByFile(manifest: any): Map<string, string[]> {
  const cached = BRIDGE_IDS_BY_FILE.get(manifest)
  if (cached) return cached
  const index = new Map<string, string[]>()
  for (const bridge of manifest?.bridges || []) {
    if (!bridge?.file || !bridge.id) continue
    // Registry paths are root-relative with forward slashes; a project built on Windows
    // would otherwise index `apps\shared\x.bridge.js` and match nothing.
    const key = String(bridge.file).replace(/\\/g, '/')
    if (!index.has(key)) index.set(key, [])
    index.get(key)!.push(bridge.id)
  }
  BRIDGE_IDS_BY_FILE.set(manifest, index)
  return index
}

/**
 * The bridge records THIS page's manifest carries — the ones its own islands declare.
 *
 * The manifest used to carry the front's WHOLE snapshot, so every page shipped the
 * records of features it never touches: `field /403` was 396 KB, 392 KB of it the
 * manifest, carrying a 1200-row table (`inspections.rows`) into a page with no table on
 * it (`F-19`, loomor-permit; `/reports` 484 KB, `/queue` 481 KB). gzip hid the weight,
 * but the browser still parsed and held it, and a role-filtered record sat in a page
 * that must not have it.
 *
 * The set is what the page's islands DECLARE (the same `declaredBridges` the entry
 * generator reads, so "what is registered" and "what is seeded" cannot disagree) plus
 * what their markup READS through `bridge.<id>.<path>` (`referencedBridges` — a page must
 * seed the records it loads even when the island forgot to declare one; declaring is the
 * contract, but this half only ever ADDS a record the page was loading anyway).
 *
 * Then the ids of the bridge files those bridges import relatively: a `createDerivedBridge`
 * projects its `sources`' records, and the projection must start from the data its SSR
 * render used. The walk follows only files the REGISTRY knows (a bridge file, not a
 * helper module), so it stays inside the bridge graph.
 *
 * A record outside that set is not lost: `Bridge.ts` reads a page-relative endpoint for
 * any bridge it registers (`sync.read()`), and a soft navigation seeds the destination
 * page from ITS manifest — the page is the unit that decides the seed, which is the
 * whole point.
 * @private
 */
function pageBridgeSnapshots(bridges: any, declaredIds: Set<string>, manifest: any, rootDir: any) {
  if (!bridges || typeof bridges !== 'object') return bridges
  const idsByFile = bridgeIdsByFile(manifest)
  const registry = new Map<any, any>((manifest?.bridges || []).map((bridge: any) => [bridge.id, bridge]))
  const wanted = new Set(declaredIds)
  const queue = [...declaredIds]
  const read = new Set<string>()
  while (queue.length > 0) {
    const bridge = registry.get(queue.pop())
    if (!bridge?.file) continue
    const file = String(bridge.file).replace(/\\/g, '/')
    if (read.has(file)) continue
    read.add(file)
    let source = ''
    try { source = cachedText(join(rootDir, file)) } catch { continue }
    for (const specifier of moduleImportSpecifiers(source)) {
      if (!specifier.startsWith('.')) continue // a bare specifier is not another bridge
      const target = relative(rootDir, resolve(dirname(join(rootDir, file)), specifier)).replace(/\\/g, '/')
      for (const nested of idsByFile.get(target) || []) {
        if (wanted.has(nested)) continue
        wanted.add(nested)
        queue.push(nested)
      }
    }
  }
  const out: Record<string, any> = {}
  for (const [id, value] of Object.entries(bridges)) if (wanted.has(id)) out[id] = value
  return out
}

/**
 * The cabin half of an island's compile key: name + mtime of every cabin.
 *
 * Shared by both compile caches — the SSR function here and the browser module the
 * dev server builds — so the two halves of one island invalidate together and there
 * is one definition of "the cabins changed" (a length-based sum was the other one,
 * and it missed a same-size edit).
 */
export function cabinSignature(rootDir: any, manifest: any, app: any = undefined) {
  return Object.entries<any>(cabinsForApp(manifest, app))
    .map(([name, cabin]) => `${name}:${mtimeMs(join(rootDir, cabin.file))}`)
    .sort()
    .join('|')
}

/**
 * Render one project page: every island's body is pre-rendered from the
 * bridge snapshots, wrapped with the `data-loomor-*` contract, and the page
 * manifest is appended.
 *
 * Props merge order: route params < page data loader
 * < author marker props < `propsByName[name]`. They are resolved per marker, so
 * two instances of the same island carry their own props and their own SSR body.
 * The page's loader output is page-level data: every island on the page receives
 * it, and an authored prop of the same name is the explicit override.
 *
 * @param {object} spec
 * @param {string} spec.rootDir - Project root (paths in the manifest are relative to it)
 * @param {object} spec.manifest - Manifest from scanProject()/readManifest()
 * @param {object|string} spec.page - Page entry from the manifest, or a route/name to resolve
 * @param {object} spec.bridges - Bridge snapshots (server truth for this request)
 * @param {object} [spec.params={}] - Route params merged into every island's props
 * @param {object} [spec.pageData] - Output of the page's `*.page.data.ts` loader
 * @param {object} [spec.propsByName={}] - Explicit per-island props (highest precedence)
 * @param {object} [spec.stateByName={}] - Per-island initial state (SSR only, transient)
 * @param {string} [spec.mode] - Manifest render mode; the page's own declaration when absent
 * @param {Object<string, {origin: string, port?: number}>} [spec.fronts] - The project's front map
 *   as the page manifest publishes it (`compiler/fronts.ts :: frontMapOf`); absent for a project
 *   with no `fronts`. Both halves of that channel are written from here: the key inside the page
 *   manifest, and — because SSR has no document to parse — the same key on
 *   `globalThis.__LOOMOR_PAGE_MANIFEST__`, before the islands below are compiled
 * @returns {string} Fully injected page HTML
 */
export function renderPageHTML(spec: any) {
  const { rootDir, manifest } = spec
  if (!manifest?.pages) throw new Error('[Loomor SSR] renderPageHTML requires a manifest (run scanProject first)')

  const page = typeof spec.page === 'string'
    ? manifest.pages.find((p: any) => p.route === spec.page || p.name === spec.page)
    : spec.page
  if (!page) throw new Error(`[Loomor SSR] unknown page '${spec.page}' (manifest routes: ${manifest.pages.map((p: any) => p.route).join(', ')})`)

  // BEFORE the islands are compiled, because they are the readers: a project's own island module
  // runs IN THIS PROCESS during SSR, and reaches for the sibling front's address the same way the
  // browser does — through `__LOOMOR_PAGE_MANIFEST__` (see `publishFrontMap`).
  publishFrontMap(spec.fronts)

  const sourceHtml = cachedText(join(rootDir, page.root, page.htmlFile))
  const params = spec.params || {}
  // Page data is already validated JSON by the runner (cli/pageData.ts); merging
  // happens per marker so the page map carries exactly what SSR rendered with.
  const pageData = spec.pageData || {}
  const propsByName = spec.propsByName || {}
  const cabins = cabinSources(rootDir, manifest, page.app)
  const extensions = createExtensionHost(spec.extensions)
  // Shared layout first: the regions are filled from the page's own shell
  // (`apps/<app>/shared/layout`, then the mounted packages' folders), then
  // annotation/render run over the finished page — so a marker a layout
  // brought in is rendered and hydrated exactly like one the page wrote.
  const rawHtml = applyLayouts(sourceHtml, {
    rootDir,
    appRoot: page.root,
    layoutDirs: layoutDirsFor(page),
    bridges: spec.bridges,
    cabins,
    extensions,
    // A shell root is server-rendered and never hydrates, so it can carry a
    // value that only the request knows — a route param or the page loader's
    // output — on a page that ships no module at all (02 §2).
    params,
    pageData,
    onWarn: (message: string) => console.warn(`[Loomor layout] ${message}`),
  })

  // One id allocation pass, then one resolved props object and one SSR body per
  // marker. The marker list is the page's document order; `injectContentIslands`
  // re-reads the already-annotated HTML (idempotent) and keeps these ids.
  // The declaration's answer for every island this page mounts: the page
  // itself configures nothing, so the map is built once here and read twice — for SSR
  // (ssr=false skips the body) and for the attributes the runtime hydrates from.
  const islandSettings = islandSettingsFor(manifest, page)
  const annotated = annotateMarkers(rawHtml, page.name, { settings: islandSettings })
  const propsById: Record<string, any> = {}
  const ssr: Record<string, any> = {}
  // The URL each island's module is served at, per marker name. It is read off the
  // island's OWNER in the manifest (`feature`; a mounted package's name for a package island), because that is the URL space all three origins answer:
  // `dev` resolves `/islands/<feature>/<Name>.mjs`, `serve` falls through to the same
  // resolver, and `build` writes the file there. The injector has no manifest and used
  // to invent `/assets/islands/<Name>.mjs`, an address NO origin ever served: every page
  // shipped 1–3 dead module URLs in its manifest (F-18, loomor-permit), which only stayed
  // invisible because a generated entry imports the island itself.
  const entries: Record<string, string> = {}
  // The bridges this page's own islands declare — read from the same source text the
  // SSR render compiles, and the input to the manifest's snapshot set (see
  // `pageBridgeSnapshots`).
  const pageBridges = new Set<string>()
  for (const marker of annotated.markers) {
    // A RAW scan keys an app's island `<app>/<Name>`; this page's own app wins over
    // the core, the same rule the front selection applies.
    const island = (page.app ? manifest.islands[`${page.app}/${marker.name}`] : undefined)
      || manifest.islands[marker.name]
    if (!island) throw new Error(`[Loomor SSR] page '${page.route}' references island '${marker.name}' with no .island.loomor in the manifest — run scanProject to regenerate .loomor/`)
    entries[marker.name] = `/islands/${island.feature || page.app}/${marker.name}.mjs`
    const source = cachedText(join(rootDir, island.file))
    for (const id of declaredBridges(source)) pageBridges.add(id)
    for (const id of referencedBridges(source)) pageBridges.add(id)
    // Defaults are part of the EFFECTIVE props: the map emitted for hydration must
    // carry exactly what SSR rendered. A manifest from an older scan
    // may not carry the schema, so the source is the fallback.
    const schema = island.propsSchema?.schema || islandPropsSchema(source).schema
    const props = applyPropDefaults(
      schema,
      resolveMarkerProps({ ...params, ...pageData }, marker.props, propsByName[marker.name]),
    )
    propsById[marker.id] = props
    ssr[marker.id] = renderIslandSSR(source, {
      name: marker.name,
      bridges: spec.bridges,
      props,
      state: spec.stateByName?.[marker.name] || {},
      cabins,
      extensions,
      filePath: island.file,
      // Sibling modules of the island (`./lib/format.js`) are inlined for this
      // pass; a relative path resolves against the project root.
      rootDir,
      // The compile cache key: the island's own mtime plus the mtime of every
      // cabin it may inline. Any edit mints a new key; nothing stale can serve.
      cacheKey: `${island.file}@${mtimeMs(join(rootDir, island.file))}#${cabinSignature(rootDir, manifest, page.app)}`,
    })
  }

  const html = injectContentIslands(annotated.html, [], {
    page: page.name,
    islandSettings,
    // name → module URL, so the manifest names a module that exists (see `entries` above).
    entries,
    // The page's declared delivery, never an invented 'hybrid': the
    // runtime's PageMode enum is closed, and an undeclared page is SSR.
    mode: spec.mode || spec.page?.mode || 'ssr',
    ssr,
    propsById,
    // Only the records this page can read (see `pageBridgeSnapshots`): the manifest is
    // per page, and a snapshot is the page's data, not the front's.
    bridgeSnapshots: pageBridgeSnapshots(spec.bridges, pageBridges, manifest, rootDir),
    // Whether those snapshots are a CACHED answer rather than this render's own read
    // (`loomor serve` reads the data once, at boot): the runtime reconciles a `synced`
    // bridge at boot when it is set, instead of trusting a possibly stale snapshot.
    bridgeSnapshotsCached: spec.bridgeSnapshotsCached,
    // The project's hydration budget, read off the project manifest the
    // scan wrote: the entry does not get a second copy of the config, and a renderer
    // that forgot to pass it would silently serve the default budget.
    hydrationBudget: manifest.hydrationBudget,
    // One declaration (`backend.origin`) reaches the browser here: the bridge
    // transport resolves its page-relative endpoint against this.
    apiBase: spec.apiBase,
    // And the project's fronts reach it on the same key a project's own code reads for a
    // cross-front link (`frontMapOf`); absent unless the tree declares `fronts`.
    fronts: spec.fronts,
    // Bare npm specifiers this page's islands import (`import 'chart.js'`): the
    // browser has no resolver, so the page carries an import map built from the
    // project's own installed packages (null when no island imports one).
    importMap: importMapFor(rootDir, manifest, annotated.markers, page),
  })
  extensions.run('onPageRendered', { page, html, manifest })
  return html
}

/**
 * Put the project's front map where SSR can read it.
 *
 * The browser gets the map inside the page manifest script, which the entry parses into
 * `globalThis.__LOOMOR_PAGE_MANIFEST__` — one channel, one shape. SSR has no document to parse, so
 * the same key goes on that global BEFORE the islands are compiled, and a project's own island
 * module reads a sibling front's origin with one expression in both environments (the way
 * `cli/commands/snapshot.ts` publishes `apiBase` to a renderless process).
 *
 * Written only when the tree declares `fronts`: a single-front render adds no key, exactly as its
 * page manifest adds none.
 *
 * @param {Object<string, {origin: string, port?: number}>} [fronts] - The resolved front map
 * @private
 */
function publishFrontMap(fronts: any) {
  if (!fronts || typeof fronts !== 'object' || Object.keys(fronts).length === 0) return
  globalThis.__LOOMOR_PAGE_MANIFEST__ = { ...(globalThis.__LOOMOR_PAGE_MANIFEST__ || {}), fronts }
}
