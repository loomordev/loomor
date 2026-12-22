// wiringCheck.js — the DEAD-PAGE detector.
//
// makes `<feature>.entry.js` a framework convention: the page loads
// the entry, the entry maps every `data-loomor-island` marker to the feature that
// OWNS that island and first registers the bridges the island's source declares.
// All three facts are already in the `.loomor/` manifest (scanProject),
// so the manifest is the EXPECTED wiring and the entry is the ACTUAL one:
//
//   expected manifest.islands[marker].feature — the island's real home
//             the island's `bridges: [...]`      — what must be registered first
//   actual    the entry EXECUTED in a stub DOM   — the same querySelectorAll loop,
//             the same `await import(...)` specifier, the same FEATURE_OF lookup the
//             browser runs. Comments, formatting and helper indirection
//             (`const featureOf = (n) => …`) are therefore irrelevant to the check,
//             while a reader that regex-parsed the map would go green on a rewrite.
//
// Why a detector at all: every failure below is INVISIBLE. The page answers 200,
// the HTML carries the marker, the wrapper renders — and the island never appears.
// Four admin pages shipped that way (their entries did not exist), and `SeoMeta` was
// dead on eight routes because no entry registered the `articles` home its schema
// reads. No HTTP status, smoke walk or screenshot budget can see it.
//
// The failure kinds it names (every one of them invisible the same way):
//   no-entry            — the page mounts islands and loads no entry at all
//   missing-entry       — the page names an entry module that does not exist
//   entry-crashed       — the entry threw before it mounted anything
//   unknown-island      — the page mounts an island no `.island.loomor` declares
//   wrong-home          — the entry looks for the island under another feature, so
//                         the module it imports does not exist (the `shared-status`
//                         bug: `/admin/*` mapped SessionStatus to a feature nobody
//                         ever created)
//   missing-bridge      — the entry never registers a bridge the island declares
//   missing-bridge-file — the entry imports a bridge file that does not exist
//   unregistered-bridge — an imported bridge declares no id, so it registers nothing
// foreign-bridge — the island reads a bridge owned by ANOTHER feature (a feature's bridge is private to its own islands)

// RESOLVED (proven by the runtime-computed-synced probe, task D): a computed that reads a synced bridge is LIVE — the extractor
// normalizes the functional read to bridge.<id>.<key>, the compiled
// module subscribes that source, and both a local set() and a remote snapshot
// adoption (reapplyBridgeSnapshot) reach the memoized getter. never
// banned the shape; the island comments that claimed a freeze were wrong, and the
// undeclared shape fails LOUD (E_BRIDGE_SUGAR_UNDECLARED at wiring time in dev),
// which the missing-bridge checks below already report. The computed-synced-bridge
// WARNING is therefore retired — it fired on ~150 provably healthy cases.
import { existsSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { pageMarkers } from './ssrPage.js'
import { applyLayouts, layoutDirsFor } from './layouts.js'
import { pageEntryRefs, declaredBridges, generateEntrySource, treeRootOf, islandForName } from './entryGenerator.js'

// The entry-wiring primitives live with the generator; re-exported so the
// detector's own consumers keep one import site.
export { pageEntryRefs, declaredBridges } from './entryGenerator.js'

const RUNTIME_SPEC = 'loomor/runtime/RuntimeAPI'
// The generated entry delegates WHEN each marker hydrates to the scheduler
// (compiled/entryGenerator → runtime/IslandLoader). It is still the runtime's own
// surface, so it is shimmed from the same object — not treated as a foreign import.
const SCHEDULER_SPEC = 'loomor/runtime/IslandLoader'
// The owner segment is not a feature FOLDER name: a third-party package owns its
// islands under its package name, which may be scoped (`@acme/loomor-charts`) and
// therefore contains `@` and `/`. Reading a feature-shaped owner
// here reported every package island as "Cannot find module".
const ISLAND_SPEC = /^\/islands\/(.+)\/([\w-]+)\.mjs$/

/**
 * A URL path back to the file it names: `/vendor/<pkg>/<path>` is the package
 * namespace the browser can reach, while the scan records the same file as
 * `node_modules/<pkg>/<path>`. Every other URL path is its own file.
 * @private
 */
function packagePathOf(rel: string) {
  const vendor = /^vendor\/((?:@[^/]+\/)?[^/]+)\/(.+)$/.exec(rel)
  return vendor ? `node_modules/${vendor[1]}/${vendor[2]}` : rel
}


/** A marker stub the entry's own loop can consume (attributes + dataset). */
function markerStub(name: any, props: any) {
  return {
    getAttribute: (attr: any) => (attr === 'data-loomor-island' ? name : (attr === 'data-loomor-id' ? `${name}-stub-1` : null)),
    // The entry reads the page props map through `readIslandProps`; the stub hands
    // it the same object the real map would, keyed by the marker itself.
    __props: props && Object.keys(props).length > 0 ? props : {},
    dataset: props && Object.keys(props).length > 0 ? { loomorProps: JSON.stringify(props) } : {},
  }
}

/**
 * EXECUTE one entry module against a stub DOM and report the wiring it really
 * performs. The entry is not parsed: static imports are shimmed, `await import(...)`
 * is intercepted, and the module body runs as written — so `featureOf(name)`,
 * computed specifiers and future formatting all behave as they do in the browser.
 *
 * Throws when the entry uses an import form the shim does not understand: a silent
 * skip would make this detector claim a page is fine when it never read the entry.
 *
 * @param {string} source - The entry module source
 * @param {object} options
 * @param {object} options.manifest - Manifest from scanProject()/readManifest()
 * @param {string} options.rootDir - Project root (manifest paths are relative to it)
 * @param {string} [options.entryRelPath] - Manifest-relative path of the entry file
 * @param {{name: string, props: object}[]} [options.markers] - Markers the page mounts
 * @returns {Promise<{
 *   islands: Map<string, { spec: string, feature: string, name: string, file: string, exists: boolean }>,
 *   bridges: { spec: string, file: string, exists: boolean, id: string|null }[],
 *   mounted: string[], failures: { name: string, message: string }[],
 *   manifestSeen: boolean, store: object,
 *   listeners: Record<string, Function[]>, revalidations: unknown[][]
 * }>}
 */
export async function loadEntryWiring(source: any, options: any = {}) {
  const { manifest = { bridges: [] as any[] }, rootDir, entryRelPath = '', markers = [] } = options
  // `entryRelPath` is project-relative and already names its tree (`apps/<app>/…`):
  // one structure, one spelling, so there is nothing to guess here.
  const entryDir = posix.dirname(entryRelPath)

  const bridges: any[] = []
  const islandSpecs = new Map<any, any>()
  const failures: any[] = []
  const mounted: any[] = []
  let manifestSeen = false

  /**
   * The file a bridge specifier names: a relative sibling, or a root-relative URL
   * (`/shared/bridges/…`, `/features/<f>/bridges/…`) — the generated entry's own
   * spelling, because the tree prefix is not part of any origin's URL space.
   * @private
   */
  const resolveBridgeFile = (spec: any) => {
    if (!String(spec).startsWith('/')) return posix.normalize(posix.join(entryDir, spec))
    const rel = packagePathOf(String(spec).slice(1))
    const hit = (manifest.bridges || []).find((b: any) => b.file === rel || b.file.endsWith(`/${rel}`))
    if (hit) return hit.file
    // Not a bridge the manifest knows: still report a real path so the message says
    // which FILE is missing rather than which URL.
    const tree = entryRelPath.split('/').slice(0, 2).join('/')
    return rel.startsWith('shared/') ? `${tree}/${rel.slice('shared/'.length)}` : `${tree}/${rel}`
  }

  /** `__registerBridge(spec)` — one side-effect import of a bridge module. @private */
  const registerBridge = (spec: any) => {
    const file = resolveBridgeFile(spec)
    const known = (manifest.bridges || []).find((b: any) => b.file === file)
    bridges.push({ spec, file, exists: existsSync(join(rootDir, file)), id: known ? known.id : null })
  }

  /** `__loadIsland(spec)` — the dynamic import the entry performs per marker. @private */
  const loadIsland = (spec: any) => {
    // An entry fetches a foreign island's bridge on demand (absolute URL, see
    // ISLAND_BRIDGES in the generator): it is a side-effect import like any other,
    // so it must go through the same existence + id checks instead of "not a module".
    const lazyBridge = /^\/(.+\.bridge\.js)$/.exec(spec)
    if (lazyBridge) {
      // The URL is relative to the bridge's OWN tree (the shell → `/shared/…`, an
      // app → `/features/…`), so the file is found by its suffix rather than by
      // assuming one tree's prefix.
      const rel = packagePathOf(lazyBridge[1])
      const known = (manifest.bridges || []).find((b: any) => b.file === rel || b.file.endsWith(`/${rel}`))
      const file = known?.file || `${entryRelPath.split('/').slice(0, 2).join('/')}/${rel}`
      bridges.push({ spec, file, exists: existsSync(join(rootDir, file)), id: known ? known.id : null })
      if (!known) throw new Error(`Cannot find module '${spec}'`)
      return {}
    }
    const match = ISLAND_SPEC.exec(spec)
    if (!match) throw new Error(`Cannot find module '${spec}'`)
    const [, feature, name] = match
    // The manifest is the only place that knows where an island's source lives:
    // a feature's islands follow the tree convention, but a third-party package's
    // live under `node_modules/<pkg>/…`. Reading the convention first
    // reported every package island as a dead page whose file "does not exist".
    // A raw scan keys an app's island `<app>/<Name>`; the bare name is the runtime's
    // spelling, so a prefixed key is found by its `name` field. A marker whose feature
    // is `shared` is an app-shell island, and its file is found by that owner, never by
    // a fixed root.
    const known = manifest.islands?.[name]
      || Object.values<any>(manifest.islands || {}).find((island) => island?.name === name)
    const tree = entryRelPath.split('/').slice(0, 2).join('/')
    const file = known?.file || `${tree}/features/${feature}/islands/${name}.island.loomor`
    const exists = existsSync(join(rootDir, file))
    islandSpecs.set(name, { spec, feature, name, file, exists })
    // The browser's outcome, exactly: a 404 on the module puts the marker's mount
    // into the catch block, which is where the island dies.
    if (!exists) throw new Error(`Cannot find module '${spec}'`)
    return { hydrate: () => ({ name }) }
  }

  const unsupported: any[] = []
  const body = String(source)
    // `import { a, b } from 'loomor/runtime/…'` → the runtime supplied below.
    .replace(/^[ \t]*import\s*\{([^}]*)\}\s*from\s*(['"])([^'"]+)\2[^\n]*$/gm, (_full, names, _q, spec) => {
      if (spec !== RUNTIME_SPEC && spec !== SCHEDULER_SPEC) { unsupported.push(spec); return '' }
      return `const {${names}} = __runtime`
    })
    // `import '…/x.bridge.js'` → registration is the whole point of the statement.
    .replace(/^[ \t]*import\s*(['"])([^'"]+)\1[^\n]*$/gm, (_full, q, spec) => `__registerBridge(${q}${spec}${q})`)
    // The per-marker dynamic import (kept as an expression: `featureOf(name)` works).
    .replace(/\bimport\s*\(/g, '__loadIsland(')

  if (/^[ \t]*import\b/m.test(body) || unsupported.length > 0) {
    throw new Error(
      `[Loomor wiring] unsupported import form in ${entryRelPath || 'entry'}: ` +
      `${(unsupported.length ? unsupported : ['(multi-line import)']).join(', ')} — ` +
      'extend loadEntryWiring() instead of skipping the entry',
    )
  }

  // Page-level listeners are wiring too: the entry registers exactly one for the
  // bridge write-through confirmation and nothing dispatches it here. Collected,
  // not called — a test that wants to see the entry react dispatches them itself.
  const listeners: Record<string, any[]> = {}
  const revalidations: any[] = []
  const document = {
    querySelector: (selector: any) => (selector.includes('loomor/manifest')
      ? { textContent: JSON.stringify({ page: options.pageName || '', mode: 'hybrid' }) }
      : null),
    querySelectorAll: (selector: any) => (selector === '[data-loomor-island]'
      ? markers.map((m: any) => markerStub(m.name, m.props))
      : []),
    // The entry listens for a bridge's write-through confirmation so an ISR page can
    // revalidate. Nothing here dispatches it: the listener is collected and dropped,
    // which is exactly the browser's state until a synced bridge actually writes.
    addEventListener: (type: string, fn: any) => {
      (listeners[type] ||= []).push(fn)
    },
    removeEventListener: (type: string, fn: any) => {
      listeners[type] = (listeners[type] || []).filter((entry: any) => entry !== fn)
    },
  }
  const islandBridgeMap: any[] = []
  const window: Record<string, any> = {}
  const globalObject = {
    set __LOOMOR_PAGE_MANIFEST__(value) { manifestSeen = true; (this as any).__manifest = value },
    get __LOOMOR_PAGE_MANIFEST__() { return (this as any).__manifest },
  }
  const runtime = {
    reportError: (report: any) => failures.push({ name: report.islandId || '', message: report.message || '' }),
    // The entry asks whether a failure already has a line before it restates one (a
    // computed reports itself, project F36). Nothing here has been reported, so the
    // detector's failures all take the entry's own sentence — but the export must exist,
    // or every healthy entry is reported as crashed.
    wasErrorReported: () => false,
    readIslandProps: (marker: any) => marker.__props || {},
    // The entry applies the manifest's SSR bridge snapshots right after parsing it.
    // Here the stub manifest carries no snapshots, so there is nothing to apply —
    // but the call must exist or a healthy entry would be reported as crashed.
    applyPageBridgeSnapshots: () => [] as string[],
    // Entries read the live bridge ids before fetching a foreign island's bridge.
    listBridges: () => [] as string[],
    // The island → bridges map an entry publishes for `scope: 'page'` re-basing. The
    // detector never navigates, so the map is accepted and dropped — but the call must
    // exist, or a healthy entry is reported as crashed.
    setIslandBridgeMap: (map: any) => { islandBridgeMap.push(map) },
    // Which of those ids are read-only projections. The detector never reaches a
    // boundary, so the set is accepted and dropped — but the call must exist, or a
    // healthy entry would be reported as crashed.
    setDerivedBridgeIds: () => {},
    // The boot-time half of page scope. The detector never navigates, so the call is
    // accepted and has nothing to adopt.
    syncPageBridgeScope: () => [] as string[],
    // Reached only from the bridge-synced listener above; recorded so a test can
    // prove the entry revalidates once per burst of writes, not once per write.
    revalidatePage: async (...args: any[]) => { revalidations.push(args) },
    // The real scheduler reads each marker's priority/preload and defers some of
    // them. Scheduling is not what this detector measures — the WIRING is — so it
    // runs the activation of every marker once, in document order, immediately.
    scheduleFromMarkers: async (activate: any) => {
      for (const marker of document.querySelectorAll('[data-loomor-island]')) {
        await activate(marker, (marker as any).getAttribute('data-loomor-island'))
      }
    },
  }
  const silent = { log() {}, warn() {}, error() {} }

  const factory = new Function(
    '__runtime', '__registerBridge', '__loadIsland', 'document', 'window', 'globalThis', 'console',
    `"use strict";\nreturn (async () => {\n${body}\n})()`,
  )
  await factory(runtime, registerBridge, loadIsland, document, window, globalObject, silent)

  const store = window.__LOOMOR_STORE__ || {}
  for (const name of Object.keys(store.instances || {})) if (!mounted.includes(name)) mounted.push(name)
  return { islands: islandSpecs, bridges, mounted, failures, manifestSeen, store, listeners, revalidations }
}

/**
 * Check ONE page: does the wiring its entry performs hydrate every marker it mounts?
 * Reads the expected side from the manifest and never throws on a bad page — it
 * reports, so the caller decides how loud to be.
 *
 * @param {object} spec
 * @param {object} spec.manifest - Manifest from scanProject()/readManifest()
 * @param {string} spec.rootDir - Project root
 * @param {string} spec.html - The page's own HTML (markers + entry script tags)
 * @param {string} [spec.route] - Route label for the report
 * @param {Record<string, string>} [spec.entrySources] - Entry source by manifest-relative
 *   path, when the caller wants a candidate entry checked before it is written (the
 *   conformance suite's mutation cases use this to prove the detector's teeth)
 * @param {boolean} [spec.generateEntries] - Remix model: when an entry
 *   file is absent, generate the compiler default from the manifest and validate
 *   THAT — a page is dead only when neither a hand-written nor a generated entry
 *   can hydrate it. Dev servers that can serve generated entries pass true.
 * @returns {Promise<{ route: string, entries: string[], markers: string[], problems: object[], wiring: object[], generated: string[] }>}
 */
export async function checkPageWiring(spec: any) {
  const { manifest, rootDir } = spec
  const route = spec.route || ''
  // A caller may hand over only the route (the dev server's per-request check): the
  // manifest page it names is what says which TREE the entry and its islands live in.
  const page = spec.page || (route ? (manifest.pages || []).find((p: any) => p.route === route) : undefined)
  // Markers a shared layout brings in are the page's markers for every check here:
  // an unwired entry leaves the header dead just as visibly as the body.
  const html = applyLayouts(spec.html, {
    rootDir,
    appRoot: page.root,
    layoutDirs: layoutDirsFor(page),
    render: false,
  })
  const markers = pageMarkers(html)
  // The entry's FILE lives in the page's tree (`apps/<app>` or the core); its URL is
  // per origin and identical in both, so only the path needs the tree.
  const treeRoot = treeRootOf(page, manifest)
  const refs = pageEntryRefs(html, treeRoot)
  /** The island this page's marker means: its own app first, the core second. */
  const islandOf = (name: string) => islandForName(manifest, page?.app ?? null, name)
  const problems: any[] = []
  const warnings: any[] = []
  const wiring: any[] = []
  const generated: any[] = []

  const problem = (kind: any, message: any, extra: any = {}) => problems.push({ kind, route, message, ...extra })
  const warn = (kind: any, message: any, extra: any = {}) => warnings.push({ kind, route, message, ...extra })

  if (markers.length > 0 && refs.length === 0) {
    problem('no-entry',
      `page mounts ${markers.length} island(s) but loads no entry module — every marker stays empty`)
  }

  // The mirror case is not a failure but it is worth reporting: the page ships an
  // entry module (and its static bridges) for a page that mounts nothing, which is
  // dead weight on every request. `warnings` reached the log through
  // logWiringProblems() but nothing ever added to it, so this class of report was
  // silently empty (the dead-code matrix, row 5).
  if (refs.length > 0 && markers.length === 0) {
    warn('no-markers',
      `page loads ${refs.length} entry module(s) but mounts no islands — the entry ships for nothing`)
  }

  for (const ref of refs) {
    const path = join(rootDir, ref.relPath)
    const supplied = spec.entrySources ? spec.entrySources[ref.relPath] : undefined
    let source = supplied
    if (source === undefined) {
      if (!existsSync(path)) {
        // Remix model: the hand-written override is absent, so the compiler default
        // is the entry this page would actually run on a server that generates.
        // The generator REFUSES to emit an entry for a page that mounts an island
        // the scan does not know (entryGenerator's own gate) — and that refusal is
        // the page's finding, never a crash of the sweep itself: the dev server
        // runs this at boot, and a ghost marker must not take the server down.
        let fallback: any = null
        if (spec.generateEntries) {
          try {
            fallback = generateEntrySource({ manifest, rootDir, feature: ref.feature, root: treeRoot })
          } catch (error: any) {
            problem('missing-entry',
              `page loads ${ref.url} and no entry exists — generating one failed: ${error.message}`,
              { entry: ref.url })
            continue
          }
        }
        if (fallback === null) {
          problem('missing-entry',
            `page loads ${ref.url} but that file does not exist` +
            (spec.generateEntries
              ? ` and the manifest has no default to generate for feature '${ref.feature}'`
              : ''),
            { entry: ref.url })
          continue
        }
        source = fallback
        generated.push(ref.url)
      } else {
        source = readFileSync(path, 'utf8')
      }
    }
    let loaded
    try {
      loaded = await loadEntryWiring(source, {
        manifest, rootDir, entryRelPath: ref.relPath, markers, pageName: ref.name,
      })
    } catch (error: any) {
      // The entry threw OUTSIDE its per-marker try/catch (a bad static import, a
      // top-level error): the browser gets the same rejection and hydrates nothing.
      problem('entry-crashed', `${ref.url} failed to run: ${error.message}`, { entry: ref.url })
      continue
    }
    wiring.push({ url: ref.url, ...loaded })

    // A static import that 404s or registers nothing takes the WHOLE page down,
    // not one marker — so it is reported before the marker loop.
    for (const bridge of loaded.bridges) {
      if (!bridge.exists) {
        problem('missing-bridge-file',
          `${ref.url} imports '${bridge.spec}', which does not exist (the entry module itself fails to load)`,
          { bridge: bridge.spec })
      } else if (bridge.id === null) {
        problem('unregistered-bridge',
          `${ref.url} imports '${bridge.file}', which declares no bridge id in the manifest — ` +
          `islands reading it throw "Unknown bridge"`,
          { bridge: bridge.spec })
      }
    }

    for (const marker of markers) {
      const expected = islandOf(marker.name)
      if (!expected) {
        problem('unknown-island',
          `marker '${marker.name}' has no .island.loomor in the manifest (run scanProject)`,
          { marker: marker.name })
        continue
      }
      const actual = loaded.islands.get(marker.name)
      if (!actual) {
        problem('wrong-home',
          `entry never resolves marker '${marker.name}' at all (island lives in '${expected.feature}') — ` +
          'the marker renders and stays empty',
          { marker: marker.name, expected: expected.feature, actual: null })
        continue
      }
      if (actual.feature !== expected.feature || !actual.exists) {
        // The entry's own catch block is the closest thing to a browser trace, so
        // quote it when it spoke: `Cannot find module '/islands/shared-status/…'`.
        const why = loaded.failures.find((failure) => failure.name === marker.name)
        problem('wrong-home',
          `entry looks for marker '${marker.name}' under feature '${actual.feature}' but the scan found ` +
          `it in '${expected.feature}' — ${actual.spec} does not exist, so the marker stays empty` +
          (why ? ` (the entry reported: ${why.message})` : ''),
          { marker: marker.name, expected: expected.feature, actual: actual.feature })
        continue
      }
      // Bridges are per-island: the island's own source says what it reads, and an
      // unregistered home throws `Unknown bridge` at mount (the SeoMeta failure).
      const islandSource = readFileSync(join(rootDir, expected.file), 'utf8')
      const registered = new Set(loaded.bridges.map((b) => b.id))
      for (const bridge of declaredBridges(islandSource)) {
        if (!registered.has(bridge)) {
          problem('missing-bridge',
            `island '${marker.name}' reads bridge '${bridge}' but ${ref.url} never registers it ` +
            `(mount throws "Unknown bridge '${bridge}'")`,
            { marker: marker.name, bridge })
          continue
        }
        // A feature's own bridge is not a project-wide one: the
        // island may read a bridge it owns or a shared one, never another
        // feature's. The registry records the owner, so the boundary is checkable
        // instead of a convention.
        const record = (manifest.bridges || []).find((b: any) => b.id === bridge)
        const owner = record?.owner
        // A bridge a mounted PACKAGE owns is project-wide, exactly like `shared`: the
        // shell travels with every front instead of living in one feature.
        if (owner && owner !== 'shared' && !record?.package && !record?.shared && owner !== expected.feature) {
          problem('foreign-bridge',
            `island '${marker.name}' lives in feature '${expected.feature}' but reads bridge '${bridge}', ` +
            `which belongs to feature '${owner}' — a feature's bridge is private to its own islands ` +
            `(declare it in a mounted package to share it)`,
            { marker: marker.name, bridge, owner })
        }
      }
    }
  }
  return { route, entries: refs.map((r) => r.url), markers: markers.map((m) => m.name), problems, warnings, wiring, generated }
}

/**
 * Sweep every page of a project. The dev server runs this at boot (its manifest is
 * scanned once, so this is exactly the view it serves) and the conformance suite
 * runs it in CI.
 *
 * @param {object} spec
 * @param {object} spec.manifest - Manifest from scanProject()/readManifest()
 * @param {string} spec.rootDir - Project root
 * @param {(page: object) => boolean} [spec.filter] - Which manifest pages to check
 * @param {Record<string, string>} [spec.entrySources] - Passed through to checkPageWiring
 * @param {boolean} [spec.generateEntries] - Passed through to checkPageWiring
 * @returns {Promise<{ pages: object[], problems: object[], deadRoutes: string[], generated: string[] }>}
 */
export async function checkProjectWiring(spec: any) {
  const { manifest, rootDir } = spec
  const pages: any[] = []
  for (const page of manifest.pages) {
    if (spec.filter && !spec.filter(page)) continue
    const html = readFileSync(join(rootDir, page.root, page.htmlFile), 'utf8')
    pages.push(await checkPageWiring({
      manifest, rootDir, html, route: page.route, page,
      entrySources: spec.entrySources, generateEntries: spec.generateEntries,
    }))
  }
  const problems = pages.flatMap((p) => p.problems)
  const warnings = pages.flatMap((p) => p.warnings || [])
  const generated = [...new Set(pages.flatMap((p) => p.generated))]
  return { pages, problems, warnings, deadRoutes: [...new Set(problems.map((p) => p.route))], generated }
}

/**
 * One loud line per problem — the dev server's report. `console.error` on purpose:
 * a page that loads fine and stays empty is a failure, not a note.
 * @param {{problems: object[]}} report - Result of checkPageWiring()/checkProjectWiring()
 * @param {string} [context] - Where the report came from ('boot', 'GET /cart', …)
 */
export function logWiringProblems(report: any, context = '') {
  for (const p of report.problems) {
    console.error(`[loomor] ✖ DEAD PAGE ${p.route} [${p.kind}]${context ? ` (${context})` : ''}: ${p.message}`)
  }
  // Warnings are review hints, not verdicts: same visibility, different severity,
  // so a warning-heavy project stays green while the pattern stays in sight.
  for (const w of report.warnings || []) {
    console.error(`[loomor] ⚠ ${w.route} [${w.kind}]${context ? ` (${context})` : ''}: ${w.message}`)
  }
}
