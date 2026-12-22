// serve.js — `loomor serve`: the production HTTP process.
//
// Scope, agreed before code was written:
//
//   PAGES   — the SAME renderer `loomor dev` and `loomor build` use:
//             `runPageLoader` → `renderRouteHTML` over the project model. No second
//             template path, so a served page cannot drift from a built one.
//   API     — exactly the `api` routes a feature service already declares
//             (`apps/<app>/features/<f>/services/*.service.js`), mounted
//             from the same registry `loomor dev` mounts. The framework owns routing
//             and one boot; authorization, validation and business logic stay in the
//             app's handler. There is no framework API abstraction, no proxy and no
//             second config surface — that is the whole decision. The one framework URL
//             beside them is `/api/<bridgeId>` (the bridge's own snapshot, the same
//             pattern `DATA_API` in dev-server.ts matches) and the record-events stream:
//             both answer the value the page was rendered from, which is what makes a
//             production page able to re-read it without a second convention. Serving a
//             raw snapshot is unauthenticated by design — a record that must not be
//             public belongs behind the app's own backend at `apiBase`, not in `data/`.
//   ISR     — a page opts in with `<body data-loomor-ttl="N">` (seconds). N = 0 or
//             absent means plain SSR (`no-store`). N > 0 means the rendered page is
//             stored by cli/isrStore.js and served:
//               fresh           → HIT
//               expired         → STALE (served now) + background regeneration
//               missing         → MISS (rendered, stored)
//               X-Loomor-Revalidate: true → REVALIDATED (synchronous regeneration,
//                                 the header runtime/revalidation.ts already sends)
//
// Keys include the normalized query because URL seeds make query
// strings part of the page. Only GET/HEAD are cached; a POST is never answered from
// a page cache.
//
//   ASSETS — the front's own files (`fronts.<name>.public`, `./public` by default: favicon,
//   fonts, `/stitch/img/*`). `build` copies that folder into its output for a static
//   host, and its own comment says a `serve` front does not need the copy because the
//   URL is answered HERE. It was not: a preview showed every page with its images
//   404ing, which reads as a broken design rather than a missing route. One resolved
//   directory at boot, the same traversal guard as `dev`, and the same `sendFile`
//   sender with a production cache policy.
//
//   The stylesheet is the framework's own exception: `dev.tailwind` is generated from
//   the project's sources, not an app asset a host could be expected to
//   publish. `dev` compiles and serves it; so does this, through the same
//   cli/tailwind.js — without it every page of a Tailwind project 404'd its only
//   <link> here while dev was styled.
//
//   SITEMAP — `/sitemap.xml`, from the one `sitemapXML` definition: `dev` answers it and
//   `build` writes it into the artifact, and this process answers the same document. It
//   used to be the ONE URL of the artifact a served front did not answer (measured: the
//   project's own gate printed "`serve` answers /sitemap.xml with 404"), so the only way
//   to close it in a tree was a hand-written `public/sitemap.xml` that `dev` and `build`
//   both overwrite — two sitemaps with one name, which is the drift the shared definition
//   exists to prevent. Served BEFORE the static folder, as in `dev`: the generated list
//   wins a collision, and it is the file `build` writes.
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { scanProject } from '../compiler/scan.js'
import { selectFront, apiBaseOf, frontMapOf } from '../compiler/fronts.js'
import { createExtensionHost } from '../compiler/extensions.js'
import { checkProjectWiring, logWiringProblems } from '../compiler/wiringCheck.js'
import { isPageDataError, isPageDataRedirect, runPageLoader } from './pageData.js'
import { requestUrl, resolveSessionOptions } from './cookies.js'
import { compileTailwind } from './tailwind.js'
import { declaredPackages } from '../compiler/importMap.js'
import { notFoundRouteFor, statusRouteFor } from '../compiler/route-map.js'
import { BRIDGE_WRITE_LIMIT, BRIDGES_API, BRIDGES_BATCH, DATA_API, bridgeReadDecision, createFrameworkUrls, loadProjectConfig, matchRoute, readWriteBody, routeScore, sendFile, sitemapXML } from './dev-server.js'
import { resolveSourcemap } from '../config/config.js'
import { dataDirFor, loadProjectEnv, loadProjectModel, loadFeatureServices, mocksDirFor, privateDirsFor, publicDirFor, recordCoverage, renderRouteHTML, tailwindOptionsFor } from './projectModel.js'
import { bridgeEventOptions, createBridgeEventHub } from './bridgeEvents.js'
import { IsrStore, isrKey } from './isrStore.js'
import { applyLayouts } from '../compiler/layouts.js'
import { cabinSignature, pageMarkers } from '../compiler/ssrPage.js'
import { buildServiceWorker, resolveServiceWorker } from '../compiler/serviceWorker.js'
import { cachedText } from '../compiler/renderCache.js'
import { freshnessNote, installFreshImports } from './freshImports.js'

/** The token after `--flag`, or `''` when it is missing or is itself a flag. @private */
function takeValue(rest: any[], at: number): string {
  const next = rest[at + 1]
  return next === undefined || String(next).startsWith('-') ? '' : String(next)
}

/**
 * Parse `loomor serve [dir] [--port N] [--cache DIR] [--host H] [--watch]`.
 *
 * `--watch` is the OPT-IN to "an edit is the next request's truth" on a served origin:
 * each project module resolves to a URL keyed by its own mtime, so a long-running demo
 * picks up a redeploy without a restart. It is off by default because the opposite is
 * also a promise: an answer that stood for hours must not change because a file moved
 * under it unless the operator asked for that.
 */
export function parseServeArgs(rest: any[] = []) {
  let dir: any = null
  let port: any = null
  // What the user actually typed for the port, so a refusal can quote it.
  let portRaw: string | null = null
  let cacheDir: any = null
  let host: any = null
  let front: any = null
  let hostedOnly = false
  let watch = false
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]
    const frontInline = /^--front=(.*)$/.exec(token)
    if (frontInline) { front = frontInline[1]; continue }
    // A flag's value is never another flag — `serve --front --port 4311` is a missing
    // name and a real port, not a front called `--port`.
    if (token === '--front') { front = takeValue(rest, i); if (front !== '') i++; continue }
    // `--hosted-only`: this deployment hosts `--front`; the other declared fronts run
    // on their own servers, so their trees are not required on this one.
    if (token === '--hosted-only') { hostedOnly = true; continue }
    if (token === '--watch') { watch = true; continue }
    const portInline = /^--port=(.*)$/.exec(token)
    if (portInline) { portRaw = portInline[1]; port = Number(portInline[1]); continue }
    if (token === '--port' || token === '-p') {
      const value = takeValue(rest, i)
      portRaw = value
      port = value === '' ? NaN : Number(value)
      if (value !== '') i++
      continue
    }
    const cacheInline = /^--cache=(.*)$/.exec(token)
    if (cacheInline) { cacheDir = cacheInline[1]; continue }
    if (token === '--cache') { cacheDir = takeValue(rest, i); if (cacheDir !== '') i++; continue }
    const hostInline = /^--host=(.*)$/.exec(token)
    if (hostInline) { host = hostInline[1]; continue }
    if (token === '--host') { host = takeValue(rest, i); if (host !== '') i++; continue }
    if (token.startsWith('-')) continue
    if (dir === null) dir = token
  }
  if (port !== null && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    throw new Error(`--port expects a port number between 0 and 65535, got '${portRaw ?? ''}'`)
  }
  if (cacheDir === '') throw new Error('--cache expects a directory')
  if (host === '') throw new Error('--host expects a host')
  if (front === '') throw new Error('--front expects a front name')
  if (hostedOnly && (front === null || front === undefined)) {
    throw new Error('--hosted-only needs --front <name> — it names the front this checkout hosts')
  }
  return { dir, port, cacheDir, host, front, hostedOnly, watch }
}

/**
 * The delivery a page declared, as the SERVER applies it.
 *
 * `measure` is the response's freshness window in seconds; Infinity means the entry
 * never expires by time (an `ssg` page is refreshed only by an explicit revalidate).
 * @private
 */
function pagePolicies(manifest: any): Map<string, { mode: string, ttl: number, measure: number }> {
  const policies = new Map<string, { mode: string, ttl: number, measure: number }>()
  for (const page of manifest.pages || []) {
    const mode = page.mode || 'ssr'
    const ttl = mode === 'isr' ? Number(page.ttl) || 0 : 0
    policies.set(page.route, {
      mode,
      ttl,
      // `ssr`/`csr` are never stored; `isr` lives for its TTL; `ssg` lives until the
      // next explicit revalidation.
      measure: mode === 'ssg' ? Number.POSITIVE_INFINITY : ttl,
    })
  }
  return policies
}

/**
 * Boot the production server.
 *
 * @param {object} [options]
 * @param {string} [options.rootDir] - Project root
 * @param {object} [options.config] - Pre-loaded config
 * @param {number} [options.port] - 0 picks a free port (tests)
 * @param {string} [options.host] - Bind address
 * @param {boolean} [options.hostedOnly] - Host only `options.front`; the sibling fronts'
 *   trees are not required here (`--hosted-only`)
 * @param {string} [options.cacheDir] - ISR storage dir (default `.loomor/cache`)
 * @param {object} [options.log] - Console replacement
 * @returns {Promise<{server, port, url, manifest, store, listen, close}>}
 */
export async function createServeServer(options: any = {}) {
  const rootDir = resolve(options.rootDir || process.cwd())
  const log = { log: console.log, error: console.error, ...(options.log || {}) }
  // `--watch` is the ONE thing that makes a served origin answer from the files as they
  // are now (a page loader's import graph included). Installed before the first request,
  // and deliberately NOT the default: see `parseServeArgs`.
  const fresh = options.watch === true ? installFreshImports(rootDir) : false
  // `.env` before the config: the config module reads the environment (the backend
  // origin is a deployment address, never a placeholder), and Node's loader never
  // overwrites a value the shell already set.
  loadProjectEnv(rootDir)
  const config = options.config || await loadProjectConfig(rootDir)
  // F39: the credential a `read: 'owner'` record demands — resolved once, like the other
  // server-side secret this process reads (`session.secret`).
  const readToken = config.bridges?.ownerToken

  const extensions = createExtensionHost(config.compiler?.extensions)
  // Production serves ONE front: its pages, its 404, its ISR cache.
  const tree = scanProject({ rootDir, config, extensions, hostedOnly: options.hostedOnly ? options.front : null })
  const selection = selectFront({ manifest: tree, config, front: options.front, hostedOnly: options.hostedOnly })
  const manifest = selection.manifest
  const selectedFront = selection.front
  // The record folder THIS server boots: the front's own when declared, else the
  // project's. Resolved once, like the tree, because `serve` watches nothing.
  const dataDir = dataDirFor(selectedFront, tree)
  const mocksDir = mocksDirFor(selectedFront, tree)
  // The front this process renders for: every request snapshot is scoped by it, so a
  // write addressed to a SIBLING front's namespace cannot paint a page here — the
  // client reads its own namespace, and the first paint must agree with it
  // (`paintsRequest` in cli/projectModel.ts).
  const frontName = selectedFront?.name ?? null
  // The session cookie THIS front writes: the project's declaration with the
  // front's own override, VALIDATED here — a name without a secret, a scope a front is not
  // inside, or a `__Host-` name with a `domain` refuses at boot instead of minting an
  // identity nobody can verify.
  const session = resolveSessionOptions(config, frontName)
  const apiBase = apiBaseOf(config)
  // Where a SIBLING front lives, for a cross-front link: `serve` publishes the same map `dev` and
  // `build` do, from the same selection, so a served page and a built page link alike.
  const fronts = frontMapOf(selection.fronts)
  const context = { rootDir, config, manifest, log }
  // The record-events stream, the same URL `dev` answers: a page that is
  // already open hears about a record a service changed and re-reads it. Read here and
  // not later because the hub is the only thing that wants the relay.
  const bridgeOptions = bridgeEventOptions(config, 'serve')
  const bridgeEvents = createBridgeEventHub(bridgeOptions)
  if (bridgeOptions.relay) {
    log.log(`[loomor] record stream: fanning out across instances (instance ${bridgeEvents.instanceId})`)
  }
  const model = await loadProjectModel({ rootDir, config, manifest, treeManifest: tree, dataDir, mocksDir, log, onRecordWritten: bridgeEvents.publish })
  // A server-owned record (`durability: 'snapshot'`) that no file supplies is not
  // "empty": the render ladder falls through to the bridge's declared `state`, so the
  // page paints values nothing confirmed — and `serve` never opens `mocks/`, which is
  // exactly where a dev session would have found them. Reported at boot, never fatal
  // (an intentionally empty record is a real shape, and a project waiting for
  // `ssr.snapshots.source: 'remote'` is not broken yet), because the operator is the
  // only one who can tell the two apart.
  const coverage = recordCoverage({ rootDir, config, manifest, dataDir, mocksDir })
  if (coverage.missing.length > 0) {
    // The FILE, not just the id: an operator acting on this line needs the path to write.
    // Beyond four names the line stops being readable, and the count plus ids is enough
    // to find the rest in `doctor`'s own section.
    const ids = coverage.missing.length <= 4
      ? coverage.missing.map((entry: any) => `${entry.id} (${entry.file})`).join(', ')
      : coverage.missing.map((entry: any) => entry.id).join(', ')
    const mockOnly = coverage.missing.filter((entry: any) => entry.mock).map((entry: any) => entry.id)
    const hint = mockOnly.length > 0
      ? ` (a dev mock covers ${mockOnly.join(', ')}; serve never reads it)`
      : ''
    log.error(coverage.exists
      ? `[loomor] ⚠ ${coverage.missing.length} server-owned bridge(s) have no record in '${coverage.dir}' — ` +
        `pages paint their declared state: ${ids}${hint}`
      : `[loomor] ✖ data directory '${coverage.dir}' does not exist — ` +
        `${coverage.missing.length} server-owned bridge(s) have no record, so pages paint their declared state: ` +
        `${ids}${hint}`)
  }
  ;(context as any).bridgeEvents = bridgeEvents
  // A feature's endpoint writes through `ctx.model.write`, the same
  // call `dev` hands its services — without it every write route answered 500 in
  // production (`Cannot read properties of undefined (reading 'write')`) while dev
  // was fine.
  ;(context as any).model = model
  // `front` and not only the narrowed manifest: the manifest already drops a sibling's
  // pages, but its FEATURES still carry services, and a service is code the process
  // boots.
  const services = await loadFeatureServices({ rootDir, manifest, log, front: selectedFront, project: tree })
  for (const boot of services.boot) await boot(context)

  // Dead pages are a serving risk, not only a build risk: a page that renders and
  // never hydrates is exactly what this server would ship. Reported, not fatal.
  const wiring = await checkProjectWiring({ manifest, rootDir, generateEntries: true })
  if (wiring.problems.length > 0) logWiringProblems(wiring, 'serve')

  // One compiler-written declaration per route: `serve` never re-reads a page file to
  // rediscover how it wants to be delivered.
  const policies = pagePolicies(manifest)

  // A shared cache dir would let one front serve another front's HTML under a key
  // that only looks the same — the cache is per front.
  const cacheDir = resolve(rootDir,
    options.cacheDir || config.serve?.cacheDir
      || (selectedFront ? join('.loomor', 'cache', selectedFront.name) : join('.loomor', 'cache')))
  const store = new IsrStore({ dir: cacheDir })

  /**
   * The SOURCE an entry was rendered from, as one short stamp.
   *
   * The store lives on disk and outlives the process, and its key — path + query —
   * says nothing about the files behind the page. So an edited page, or a new layout
   * around it, kept being answered from the previous render: measured on a project that
   * added `#anchor` links to a page, `serve` kept returning the pre-edit document for the
   * whole TTL, and after a restart too, until `.loomor/cache/<front>` was deleted by
   * hand. Stamping each entry with its page's layout-applied source turns a REBUILD into
   * a miss and a restart of the same build into a hit — which is what a cache keyed by
   * URL is supposed to mean.
   *
   * `cachedText` (not `readFileSync`) so the stamp and the renderer read the same bytes;
   * it re-reads on an mtime change, so a page edited while the server runs is a miss too.
   *
 * An island's SOURCE is part of the page's bytes: SSR compiles it INTO the document, so
 * an edited island (a shell head that gained a `<link>`, a badge whose markup moved) is
 * a different page even when the page file never changed. It used to be excluded, on
 * the theory that an island-only change can wait for a revalidate — measured in the
 * field after a `<link rel="icon">` moved into a shell's head island: cached entries
 * kept answering the pre-edit document until `.loomor/cache/<front>` was deleted by
 * hand. The store cannot tell (its key is the URL), so the STAMP is the half that must.
 *
 * The walk follows the page's markers, then the markers inside those islands one step
 * further, so a shell island that mounts a nested one is covered. A CABIN is addressed
 * by NAME (`<Cabin name="X">`, a compile-time include) with no marker to walk, so the
 * tree's cabins join the stamp through `cabinSignature` — deliberately the SAME
 * definition the SSR and browser compile caches invalidate on, because a second
 * definition of "the cabins changed" could disagree with the module the render actually
 * used. One limit stays deliberate: a PACKAGED island is stamped as `name@version`
 * rather than by bytes under `node_modules` (a dependency update is a rebuild, and
 * reading it per request would be a stat per page for a file the project does not own).
 * @private
 */
  function sourceStampOf(page: any): string {
    try {
      const source = applyLayouts(cachedText(join(rootDir, page.root, page.htmlFile)), {
        rootDir,
        appRoot: page.root,
        ...(page.layoutDirs ? { layoutDirs: page.layoutDirs } : {}),
        // The same reading marker discovery does: raw layout markup, no island compile.
        render: false,
      })
      const parts = [source]
      const seen = new Set<string>()
      const walk = (markup: string, depth: number) => {
        if (depth > 2) return
        for (const { name } of pageMarkers(markup)) {
          // One definition, one contribution: an island mounted twice (a page's own and a
          // nested copy) is hashed once, so the stamp cannot depend on marker order.
          if (seen.has(name)) continue
          seen.add(name)
          // The page's own tree wins over the bare key, exactly as `urlSeeds` reads it:
          // two apps may each ship a `Cart`, and the runtime speaks the bare name.
          const island = (page.app ? manifest.islands?.[`${page.app}/${name}`] : undefined)
            || manifest.islands?.[name]
          if (!island) continue
          const file = island.file ? join(rootDir, island.file) : null
          if (file && existsSync(file)) {
            let islandSource = ''
            try { islandSource = cachedText(file) } catch { islandSource = '' }
            parts.push(`\u0000${name}\u0000${islandSource}`)
            walk(islandSource, depth + 1)
          } else if (island.package) {
            parts.push(`\u0000${name}\u0000${island.package}@${island.packageVersion || ''}`)
          }
        }
      }
      walk(source, 0)
      // The cabins THIS tree compiles with: name + mtime of each, exactly what
      // `renderPageHTML` invalidates its own compile cache on.
      parts.push(`\u0000cabins\u0000${cabinSignature(rootDir, manifest, page.app)}`)
      return createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 16)
    } catch {
      // An unreadable page file is a render failure, and the render below reports it.
      return ''
    }
  }

  // Pages link `/css/tailwind.css` (or whatever `dev.tailwind.url` says); the file
  // does not exist until something compiles it. `dev` does it at boot and on reload;
  // production has no reload, so boot is the one moment. A failure is logged, never
  // fatal: a project without the CLI still serves its pages.

  // Production keeps source maps only when the project asked for them
  // (`sourcemaps: true`); `auto` is OFF here, and `loomor build` never asks because
  // it writes no JS module (row 61).
  const framework = createFrameworkUrls({
    rootDir, manifest, log, extensions, sourcemap: resolveSourcemap(config.sourcemaps, 'serve'),
    // Per-island modules carry inline maps; the bundle and the generated entry do not.
    skipBundles: resolveSourcemap(config.sourcemaps, 'serve'),
    // The runtime is shipped the way `build` ships it: compacted (F28 — 487.4 KB raw /
    // 153.6 KB gzip of the framework's own graph becomes 173.8 KB / 55.5 KB, and the
    // browser downloads it on the FIRST page of a visit). `dev` keeps the authored bytes.
    compactRuntime: true,
    // The records are read at boot by the project model; a URL that answers one is a
    // leak of the same tree, whatever the project declared the folder to be. EVERY
    // declared folder is closed, so a per-front one is no exception.
    privateDirs: privateDirsFor(tree, config),
  })

  // The folder the app owns, resolved once at boot exactly as `dev` resolves it: one
  // declaration (`fronts.<name>.public`) cannot mean two directories. A project without one simply
  // has no file URL to answer, and the check below proves that per request.
  const assetsDir = resolve(rootDir, publicDirFor(selectedFront, config, manifest))

  // The offline shell, stamped NOW — one boot, one version: production has no reload, and
  // a worker whose bytes change while a client holds the old one is exactly the cache this
  // declaration exists to keep honest. The version is derived from the entry and the static
  // folder, so two boots of the same tree ship the same cache name.
  const serviceWorkerDeclaration = resolveServiceWorker({ config, front: selectedFront })
  if (serviceWorkerDeclaration.problems.length > 0) {
    throw new Error(`[loomor serve] ${serviceWorkerDeclaration.problems.join('\n  - ')}`)
  }
  const serviceWorkerAsset = serviceWorkerDeclaration.worker
    ? buildServiceWorker({
      rootDir,
      worker: serviceWorkerDeclaration.worker,
      publicDir: publicDirFor(selectedFront, config, manifest),
    })
    : null
  if (serviceWorkerAsset && (serviceWorkerAsset.problems.length > 0 || serviceWorkerAsset.code === null)) {
    throw new Error(`[loomor serve] ${serviceWorkerAsset.problems.join('\n  - ')}`)
  }

  const tailwind = tailwindOptionsFor(selectedFront, config, manifest)
  if (tailwind) {
    try {
      if (await compileTailwind(rootDir, tailwind, log, declaredPackages(manifest, config))) {
        log.log(`[loomor] tailwind: compiled ${tailwind.url}`)
      }
    } catch (error: any) {
      log.error(`[loomor] tailwind compile FAILED: ${error.message}`)
    }
  }
  // Most specific route first: a static segment beats a parameter at the same position, a
  // longer route beats a shorter one (`/a/b` before `/a/:x`), and a catch-all pattern is
  // asked LAST. The score and the ordering are `cli/dev-server.ts :: routeScore` — a local
  // copy here resolved one URL to a DIFFERENT page than `loomor dev` did as soon as a
  // catch-all existed (both servers answer the same tree, so they must order it alike).
  const routes = [...manifest.pages].sort((a, b) => {
    const sa = routeScore(a.route)
    const sb = routeScore(b.route)
    return sa.catchAll - sb.catchAll || sb.static - sa.static || sb.length - sa.length || a.route.localeCompare(b.route)
  })

  /** GET/HEAD → a web Request the page loader expects. @private */
  function webRequestFor(req: any, url: URL, visitorBlind = false): Request {
    if (req.method === 'HEAD') return new Request(url.href, { method: 'HEAD' })
    const headers = new Headers()
    for (const [name, value] of Object.entries<any>(req.headers)) {
      if (value === undefined) continue
      // A STORED render must not learn WHO is asking (see VISITOR_HEADERS below).
      if (visitorBlind && VISITOR_HEADERS.has(name.toLowerCase())) continue
      headers.set(name, Array.isArray(value) ? value.join(', ') : String(value))
    }
    return new Request(url.href, { headers })
  }

  /**
   * The identity channels a stored render must not see.
   *
   * A stored answer is replayed for whoever asks next, so a page whose BODY depends on
   * the visitor must never be stored — but until 1.103 nothing stopped one from being
   * stored: the loader received the real request, cookie and all, and
   * `storeIfVisitorBlind` only knew about headers the loader WROTE. So a `ttl` page
   * whose loader read the cookie cached one visitor's name and served it to the next,
   * silently (the leak R39's second half named).
   *
   * The fix is the rule `build` and `doctor` already follow — they render a header-less
   * GET — so all three renderers of a stored page agree on what "no visitor" means.
   * Identity on a stored route is a contradiction, and the way out is one declaration:
   * `data-loomor-mode="ssr"`, which the first affected render says once.
   * @private
   */
  const VISITOR_HEADERS = new Set(['cookie', 'authorization'])

  /** Routes already told they render blind, so the line is printed once each. @private */
  const blindNoted = new Set<string>()

  /** Say ONCE, per route, that a stored render could not see who asked. @private */
  function noteVisitorBlind(route: string, req: any) {
    if (blindNoted.has(route)) return
    const carried = req?.headers?.cookie || req?.headers?.authorization
    if (!carried) return
    blindNoted.add(route)
    log.log?.(`[loomor serve] '${route}' is STORED, so its loader was rendered visitor-blind: ` +
      'a cached answer is replayed for whoever asks next, and identity on a stored route needs ' +
      'data-loomor-mode="ssr"')
  }

  /**
   * One page render through the one renderer.
   *
   * `headers` is the loader's own out-channel: the loader never writes the
   * response, so a header it DECLARES (`set-cookie`) is collected here and merged by
   * whoever sends the bytes — one place, so `dev` and `serve` cannot disagree.
   * @private
   */
  async function renderPageHTML(page: any, url: URL, params: any, req: any, headers: Record<string, string[]> = {}, options: { visitorBlind?: boolean } = {}): Promise<string> {
    if (options.visitorBlind === true) noteVisitorBlind(page.route, req)
    const request = webRequestFor(req, url, options.visitorBlind === true)
    const pageData = await runPageLoader({
      rootDir, page, params, url, request, session,
      // One entry per LINE the loader declared: `set-cookie` may answer more than once
      // (a session plus a flag), and an object keyed by name kept only the last one.
      onHeader: (name: string, value: string) => { (headers[name] ??= []).push(value) },
    })
    return renderRouteHTML({
      extensions,
      rootDir,
      manifest,
      page,
      params,
      pageData,
      url,
      bridges: model.snapshotsForRequest({ front: frontName }),
      apiBase,
      fronts,
      // THIS process's snapshots are a boot-time read: the page is rendered per request,
      // but the data it paints from was read once, when the model loaded, and `serve`
      // does not watch the data directory (dev does, and reloads the model on a change).
      // `mode: 'ssr'` alone would tell the runtime its snapshot is this request's answer
      // and skip the boot read — right for a server that just read the data, wrong here,
      // where a record another process rewrote is simply absent from the bytes we serve.
      // With the flag the client reconciles each `synced` bridge once at boot, so a
      // second browser never keeps the queue of the `serve` the process started with.
      bridgeSnapshotsCached: true,
    })
  }

  /**
   * Store a rendered page — unless that render answered for ONE visitor.
   *
   * A stored entry is replayed for whoever asks next, and it cannot carry the response
   * headers the render produced. So a page whose loader DECLARED one (a cookie — the case
   * this channel exists for) is NOT stored: the route behaves as `ssr` while its loader
   * stays visitor-aware. One line says so, because silently serving A's answer to B is the
   * leak this guard exists to prevent.
   * @private
   */
  function storeIfVisitorBlind(key: string, route: string, html: string, ttl: number, source: any, headers: Record<string, string[]>): boolean {
    const declared = Object.keys(headers)
    if (declared.length > 0) {
      log.log?.(`[loomor serve] '${route}' declared the response header '${declared.join(', ')}', so this ` +
        'render is NOT stored: a cached page cannot carry one visitor\u2019s answer to the next')
      return false
    }
    store.write({ key, route, html, createdAt: Date.now(), ttl, source })
    return true
  }

  /** In-flight background regenerations, one per key (no stampede). @private */
  const regenerating = new Map<any, Promise<void>>()
  function regenerateInBackground(key: any, page: any, url: URL, params: any, ttl: number) {
    if (regenerating.has(key)) return
    const task = (async () => {
      try {
        const collected: Record<string, string[]> = {}
        const html = await renderPageHTML(page, url, params, { method: 'GET', headers: {} }, collected)
        // Stamped with the source read AFTER the render was queued: the entry describes
        // the bytes it actually holds, not the ones the stale response was served from.
        // A background render has no visitor, so a header it declares means the page
        // should not be stored at all — the same guard the request path uses.
        storeIfVisitorBlind(key, page.route, html, ttl, sourceStampOf(page), collected)
      } catch (error: any) {
        // A loader that redirects or refuses is a DECISION, and a background refresh has no
        // visitor to hand it to: the stale entry is DROPPED so the next request answers with
        // the loader's decision (a page that was unpublished must not keep serving its old
        // HTML until the process restarts). Logged as what happened, not as a failure.
        if (isPageDataRedirect(error) || isPageDataError(error)) {
          store.invalidate(key)
          log.log?.(`[loomor serve] ISR regeneration for ${key} was answered by its page data ` +
            `loader (${error.status}${isPageDataRedirect(error) ? ` ${error.location}` : ''}); the cached entry was dropped`)
        } else {
          log.error(`[loomor serve] ISR regeneration failed for ${key}: ${error.message}`)
        }
      } finally {
        regenerating.delete(key)
      }
    })()
    regenerating.set(key, task)
  }

  /**
   * Answer a loader's `redirect()` / `error()` in PRODUCTION.
   *
   * A redirect is the framework's response, not the loader's: status plus `location` and no
   * body, never stored. `error(status)` answers that status with the body the FRONT authors
   * for it, in the same order `notFound` resolves a URL it does not have: `404` renders the
   * front's not-found page, and any other code renders the front's own page NAMED for that
   * status (`statusRouteFor`: `/500`, or a feature's `/checkout/500`) when the tree has one.
   * Only a tree that authors no such page gets the generic page AT THAT STATUS (`errorPage`)
   * — the reason stays in the log either way, because a production origin does not hand its
   * internals to a visitor.
   *
   * The status is the loader's in every arm. The generic page used to print `500` whatever
   * the loader had chosen, so `error(403)` answered a 403 whose body claimed a server crash.
   *
   * `headers` is what the loaders that already ran DECLARED (`set-cookie`). It rides this
   * answer too: a loader that clears a dead session and then refuses is telling the browser
   * what to drop while it says no, and dropping the line left the visitor holding a cookie
   * that made every later request fail the same way.
   *
   * @returns true when it wrote the response, so the caller re-throws anything else
   * @private
   */
  async function sendPageDataAnswer(req: any, res: any, route: string, error: any, headers: Record<string, string[]> = {}): Promise<boolean> {
    if (isPageDataRedirect(error)) {
      res.writeHead(error.status, { 'cache-control': 'no-store', ...headers, location: error.location })
      res.end(req.method === 'HEAD' ? undefined : '')
      return true
    }
    if (isPageDataError(error)) {
      log.log?.(`[loomor serve] '${route}' answered ${error.status} from its page data loader: ${error.reason}`)
      // A page that is not there is the one refusal a front already authors an answer for.
      // An unknown URL renders `pages/404.html`; a loader saying "this page is not there"
      // is the same answer at the same status, so it must not fall back to a generic body
      // in a different language from the rest of the site.
      if (error.status === 404) {
        await notFound(req, res, headers)
        return true
      }
      // The same rule for every other code, generalised from 404: a front that ships
      // `pages/500.html` answers its own refusals with it. A page refusing with the status
      // it IS would render itself again, so that one case falls through to the generic
      // page instead.
      const statusRoute = statusRouteFor(config, manifest, error.status)
      const statusPage = statusRoute && statusRoute !== route
        ? manifest.pages.find((candidate: any) => candidate.route === statusRoute)
        : null
      if (statusPage) {
        try {
          const html = await renderPageHTML(statusPage, requestUrl(req), {}, req, headers)
          res.writeHead(error.status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers })
          return res.end(req.method === 'HEAD' ? undefined : html), true
        } catch (failure: any) {
          // The status page's own answer or crash is not the visitor's: it is logged, and
          // the generic page stands in, exactly as a failing not-found page is handled.
          log.error(`[loomor serve] ${error.status} page failed: ${failure?.message || String(failure)}`)
        }
      }
      res.writeHead(error.status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers })
      res.end(req.method === 'HEAD' ? undefined : errorPage(req, error.status))
      return true
    }
    return false
  }

  function cacheHeaders(measure: number) {
    const window = Number.isFinite(measure) ? measure : 31536000
    return { 'cache-control': `public, max-age=0, s-maxage=${window}, stale-while-revalidate=${window}` }
  }

  const server = createServer((req, res) => {
    serve(req, res).catch((error) => {
      log.error(`[loomor serve] ${req.method} ${req.url} failed: ${error.stack || error.message}`)
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(errorPage(req))
    })
  })

  /**
   * The page a crashed render answers with in PRODUCTION.
   *
   * The opposite rule of `loomor dev` (dev-server.ts): a real page, so a visitor sees
   * something a browser can render and a monitor can assert on, and NO internals — no
   * message, no stack, not even a route. The detail is in the server log, where an
   * operator reads it. `dev` is the one origin allowed to show the failure on the URL.
   * @private
   */
  function errorPage(req: any, status = 500) {
    const code = Number.isInteger(status) ? status : 500
    const heading = code >= 500 ? 'server error' : 'page refused'
    const detail = code >= 500
      ? 'This page could not be rendered. The error has been logged on the server; try again in a moment.'
      : 'This page answered with a refusal of its own. Try another page, or come back later.'
    const escape = (value: any) => String(value ?? '')
      .replace(/&/g, '&' + 'amp;').replace(/</g, '&' + 'lt;').replace(/>/g, '&' + 'gt;').replace(/"/g, '&' + 'quot;')
    return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>${code} — ${heading}</title>
<style>
  body { margin: 0; padding: 40px; font: 15px/1.6 system-ui, sans-serif; color: #1f2937; background: #f8fafc; text-align: center; }
  h1 { margin: 0 0 8px; font-size: 20px; }
  p { margin: 0 auto; max-width: 40rem; color: #4b5563; }
  code { color: #111827; }
</style>
</head>
<body data-loomor-error="${code}">
  <h1>Something went wrong</h1>
  <p>${detail}</p>
  <p><code>${escape(req?.url || '/')}</code></p>
</body>
</html>
`
  }

  async function serve(req: any, res: any) {
    const url = requestUrl(req)
    const pathname = decodeURIComponent(url.pathname)
    // The same guarded write a service gets in `dev`: one definition,
    // so the production path cannot be the lenient one.
    const ctx = { ...context, url, pathname, request: req, readWrite: (writeReq: any) => readWriteBody(writeReq, config, BRIDGE_WRITE_LIMIT, frontName) }

    // 1. The app's own endpoints. Same registry, same boot as `dev`; the handler
    //    owns the response and returns true when it wrote one.
    const service = services.routes.get(pathname)
    if (service) {
      if (await service(req, res, ctx)) return
    }

    // 1b. The record-events stream — the URL `dev` answers too, so an
    //     app moves between them without a client-side change.
    if (pathname === bridgeEvents.path && bridgeEvents.handle(req, res)) return

    // 1b2. A bridge's RECORD: `/api/bridges/<namespace>` is the URL the runtime's
    //      `sync.read()` asks for, and `dev` answers it from this same model. `serve`
    //      answered only `/api/<bridgeId>` below, so a served page's boot read fell
    //      through to the tree's own 404 page: 171 KB of HTML per bridge, whose body the
    //      client never reads, i.e. one of the six connections a page gets against an
    //      origin and over half the page's budget on a route with five bridges
    //      (measured: /cart held 7 — the stream plus six unread 404s, so the document of
    //      the seventh tab queued). What the FRAMEWORK mounts is the READ; it mounts no
    //      write, on purpose — a served app's records belong to its own backend, and the
    //      one way to answer a POST here is a feature service that claims
    //      this exact URL (step 1 above). An unclaimed POST falls through this branch
    //      (the method test). That test no longer falls through to the tree's HTML 404:
    //      an API namespace this server owns answers its non-read methods with a JSON
    //      404 saying the record is read-only (F-15) — the status is still deliberately
    //      not a 405 this framework invented, only the body is now readable.
    // 1b3. The COLLECTION URL of the same read (`BRIDGES_BATCH`): what a multi-home
    //      `commit()` sends as ONE request. `serve` mounts no write — the record belongs
    //      to the app's own backend, and a feature service that claims this
    //      URL took it in step 1. An unclaimed POST is answered as an API, like the
    //      per-namespace branch below: the runtime treats the `404` as "this owner has no
    //      transaction route" and writes per home, which is the documented boundary —
    //      it must not have to parse the tree's HTML 404 to learn that.
    if (pathname === BRIDGES_BATCH) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(JSON.stringify({
        ok: false,
        code: 'E_BRIDGE_WRITE_READ_ONLY',
        error: `transactions are READ-ONLY on 'loomor serve': a write belongs to the app's own ` +
          `backend. A feature service that answers this URL takes it before this step; ` +
          `an app that needs the framework's own all-or-nothing store mounts ` +
          `'loomor/server/bridgeBatch' instead.`,
      }))
    }

    const bridgeNamespace = BRIDGES_API.exec(pathname)
    if (bridgeNamespace) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        // The record's declared read contract (F39). `dev` answers the same URL through
        // the same function, because a policy one server enforces and the other forgets is
        // not a policy: the bytes a served page reads are the bytes it must be allowed to.
        const decision = bridgeReadDecision({ req, read: model.readForNamespace(bridgeNamespace[1]), config, front: frontName, token: readToken })
        if (decision.status) {
          res.writeHead(decision.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...decision.headers })
          return res.end(JSON.stringify({ ok: false, code: decision.code, error: decision.error }))
        }
        const record = model.recordFor(bridgeNamespace[1])
        res.writeHead(record ? 200 : 404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...decision.headers })
        return res.end(req.method === 'HEAD' ? undefined : JSON.stringify(record ?? null))
      }
      // Any other method on a URL this server owns as an API is answered as an API,
      // not with the tree's HTML 404 page (F-15, loomor-permit): the runtime's client
      // then parsed 171 KB of HTML as a JSON error and reported "invalid response"
      // instead of "this server does not accept writes". The STATUS stays 404 — a
      // served app's records belong to its own backend, and `serve`
      // invents no `405` (see the request-order note above) — but the BODY now says
      // so in the format the caller is speaking.
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(JSON.stringify({
        ok: false,
        code: 'E_BRIDGE_WRITE_READ_ONLY',
        error: `bridge records are READ-ONLY on 'loomor serve': a write belongs to the app's own ` +
          `backend. A feature service that answers this URL takes it before this step.`,
      }))
    }

    // 1c. One truth per bridge: `/api/<bridgeId>` IS that bridge's snapshot — the value
    //     SSR painted and hydration adopts, and the URL `dev` answers from the same
    //     pattern (`DATA_API`). A production page that re-reads it therefore cannot
    //     drift from the record it was rendered with.
    //     Guarded by the registry, so `/api/<anything else>` falls through to the tree's
    //     own 404 instead of a route the framework invented, and `no-store`: the value
    //     carries this session's writes, so a proxy must not hand it to the next visitor.
    const dataId = DATA_API.exec(pathname)
    if (dataId) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const value = model.snapshotsForRequest({ front: frontName })[dataId[1]]
        if (value !== undefined) {
          // The snapshot URL is the SAME record under another name, so the contract is
          // asked twice on purpose (F39 §5): one enforced URL and one open one is a bypass.
          const decision = bridgeReadDecision({ req, read: model.readForId(dataId[1]), config, front: frontName, token: readToken })
          if (decision.status) {
            res.writeHead(decision.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...decision.headers })
            return res.end(JSON.stringify({ ok: false, code: decision.code, error: decision.error }))
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...decision.headers })
          return res.end(req.method === 'HEAD' ? undefined : JSON.stringify(value))
        }
      } else {
        // Same rule as the bridge record above: an API URL is answered as an API.
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        return res.end(JSON.stringify({
          ok: false,
          code: 'E_BRIDGE_WRITE_READ_ONLY',
          error: `bridge snapshots are READ-ONLY on 'loomor serve': a write belongs to the app's own backend.`,
        }))
      }
    }

    // 2. Framework module URLs (compiled islands, runtime, project modules). This
    //    is how the browser gets the code the page references.
    if (await framework.handle(req, res, pathname)) return

    // 2. The compiled stylesheet — the same URL `dev` answers, from the same file.
    //    `max-age=0, must-revalidate` + an ETag: a redeploy changes the bytes and the
    //    tag, and an unchanged build still costs only a 304.
    if (tailwind && pathname === tailwind.url) {
      const file = resolve(rootDir, tailwind.out)
      if (!existsSync(file)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        return res.end('tailwind build missing — boot compile failed')
      }
      const body = readFileSync(file)
      const etag = `W/"${body.length.toString(16)}-${Math.floor(statSync(file).mtimeMs).toString(16)}"`
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { etag, 'cache-control': 'public, max-age=0, must-revalidate' })
        return res.end()
      }
      res.writeHead(200, {
        'content-type': 'text/css; charset=utf-8',
        'content-length': String(body.length),
        etag,
        'cache-control': 'public, max-age=0, must-revalidate',
      })
      return res.end(req.method === 'HEAD' ? undefined : body)
    }

    // 2b. The machine-readable sitemap — the SAME document `dev` answers and `build`
    //     writes (dev-server.ts :: sitemapXML, one definition for three readers). A
    //     front with a declared public origin must not mint its URLs from this
    //     request's Host: behind a proxy that is the wrong host, so the
    //     declaration wins and the request's own origin is only the fallback.
    if (pathname === '/sitemap.xml') {
      const origin = selectedFront?.origin || `http://${req.headers.host || 'localhost'}`
      res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8' })
      return res.end(req.method === 'HEAD' ? undefined : sitemapXML({ manifest, origin, exclude: config.sitemap?.exclude }))
    }

    // 2d. The front's static files (`public`): a favicon, a font, an image.
    //     The resolved path must stay inside the assets dir — a decoded `..` is a
    //     traversal, not a file name — the same guard `dev` applies, because a preview
    //     is reachable from a browser too. Checked BEFORE the route table, so an asset
    //     the app ships wins over a page at the same path, exactly as in dev.
    //     `public, max-age=0, must-revalidate` matches the stylesheet: a redeploy can
    //     replace a file at the same URL, so a cache may keep it but must ask first.
    // 2c. The offline shell, BEFORE the static folder: a `public/sw.js` from before the
    //     declaration must not be what a browser installs. `no-cache` is not optional —
    //     a worker is the one response a browser re-validates on every navigation.
    if (serviceWorkerAsset?.code && pathname === serviceWorkerDeclaration.worker?.url) {
      const body = serviceWorkerAsset.code
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'content-length': String(Buffer.byteLength(body)),
        'cache-control': 'no-cache',
        'service-worker-allowed': serviceWorkerDeclaration.worker?.scope || '/',
      })
      return res.end(req.method === 'HEAD' ? undefined : body)
    }

    if (assetsDir && (req.method === 'GET' || req.method === 'HEAD')) {
      const rel = pathname.replace(/^\/+/, '')
      const file = resolve(assetsDir, rel)
      const inside = relative(assetsDir, file)
      if (rel && !inside.startsWith('..') && !isAbsolute(inside) && existsSync(file) && statSync(file).isFile()) {
        return sendFile(res, file, 200, req, 'public, max-age=0, must-revalidate')
      }
    }

    // 3. A manifest page, most specific route first.
    let matched: any = null
    let params: any = {}
    for (const page of routes) {
      const hit = matchRoute(page.route, pathname)
      if (hit === null) continue
      matched = page
      params = hit
      break
    }
    if (!matched) return notFound(req, res)

    // The page's declared delivery decides the cache policy:
    //   ssr / csr → rendered per request, never stored
    //   isr       → stored, regenerated after its TTL
    //   ssg       → stored once, refreshed only by an explicit revalidate
    const policy = policies.get(matched.route) || { mode: 'ssr', ttl: 0, measure: 0 }
    const cached = policy.mode === 'isr' || policy.mode === 'ssg'
    const ttl = policy.ttl
    const key = isrKey(pathname, url.searchParams)

    if (!cached) {
      const headers: Record<string, string[]> = {}
      let html: string
      try {
        html = await renderPageHTML(matched, url, params, req, headers)
      } catch (error: any) {
        // A loader that redirects or refuses ANSWERS the request; anything else is a crash
        // and belongs to the server's boundary above. The headers it already
        // declared ride that answer, not the page that was never rendered.
        if (await sendPageDataAnswer(req, res, matched.route, error, headers)) return
        throw error
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-loomor-cache': 'BYPASS', ...headers })
      return res.end(req.method === 'HEAD' ? undefined : html)
    }

    const force = String(req.headers['x-loomor-revalidate'] || '').toLowerCase() === 'true'
    // The bytes this route would render FROM, now. An entry stamped with anything else
    // was rendered from a page that no longer exists (`sourceStampOf`).
    const source = sourceStampOf(matched)
    let html: string
    let state: string
    let age = 0
    let headers: Record<string, string[]> = {}

    if (force) {
      // `runtime/revalidation.ts` asks for a synchronous refresh: the caller wants
      // the NEW page, not the stale one.
      const collected: Record<string, string[]> = {}
      try {
        html = await renderPageHTML(matched, url, params, req, collected, { visitorBlind: true })
      } catch (error: any) {
        // A forced revalidation that answers a refusal (the page was unpublished or
        // moved) must not leave the old bytes in the cache: a later plain request
        // would otherwise serve them again until the TTL ends.
        if (isPageDataRedirect(error) || isPageDataError(error)) store.invalidate(key)
        if (await sendPageDataAnswer(req, res, matched.route, error, collected)) return
        throw error
      }
      headers = collected
      storeIfVisitorBlind(key, matched.route, html, ttl, source, collected)
      state = 'REVALIDATED'
    } else {
      const entry = store.read(key)
      // A store from a previous build is not this page's cache: its key matches and its
      // bytes do not. Treat it as missing, so the file is replaced instead of trusted.
      if (!entry || entry.source !== source) {
        const collected: Record<string, string[]> = {}
        try {
          html = await renderPageHTML(matched, url, params, req, collected, { visitorBlind: true })
        } catch (error: any) {
          // A stored route can refuse too (a session expired between renders). It is an
          // answer, not a cache: nothing is written and the status is the loader's.
          if (await sendPageDataAnswer(req, res, matched.route, error, collected)) return
          throw error
        }
        headers = collected
        storeIfVisitorBlind(key, matched.route, html, ttl, source, collected)
        state = 'MISS'
      } else if (policy.mode === 'ssg' || store.fresh(entry)) {
        html = entry.html
        state = 'HIT'
        age = store.age(entry)
      } else {
        // Serve what we have and refresh behind the request: the visitor never
        // waits for the renderer, and the next request gets the new bytes.
        html = entry.html
        state = 'STALE'
        age = store.age(entry)
        regenerateInBackground(key, matched, url, params, ttl)
      }
    }

    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      ...cacheHeaders(policy.measure),
      'x-loomor-cache': state,
      'x-loomor-cache-age': String(age),
      // Last, because it is the LOADER's: the framework's delivery is written above and
      // the closed set (`PAGE_DATA_HEADERS`) cannot collide with it.
      ...headers,
    })
    res.end(req.method === 'HEAD' ? undefined : html)
  }

  async function notFound(req: any, res: any, headers: Record<string, string[]> = {}) {
    // The tree names its own fallback body (`dev.notFound`) — the same
    // resolver `loomor dev` and the scan use, so one project cannot answer an unknown URL
    // with its page in dev and plain text here.
    const fallbackRoute = notFoundRouteFor(config, manifest)
    const page = fallbackRoute
      ? manifest.pages.find((candidate: any) => candidate.route === fallbackRoute)
      : null
    if (page) {
      try {
        // `headers` carries what a loader that already ran declared (a refusal's own
        // `set-cookie`), and collects the 404 page's own lines into the same map: one
        // answer, one place that writes it.
        const html = await renderPageHTML(page, requestUrl(req), {}, req, headers)
        res.writeHead(404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers })
        return res.end(req.method === 'HEAD' ? undefined : html)
      } catch (error: any) {
        log.error(`[loomor serve] 404 page failed: ${error.message}`)
      }
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers })
    res.end('404 — not found')
  }

  const port = options.port
    ?? Number(process.env.LOOMOR_PORT || selectedFront?.port || config.serve?.port || 3000)
  const host = options.host || config.serve?.host || '127.0.0.1'

  const api = {
    server,
    store,
    manifest,
    wiring,
    /** Did `--watch` get the mtime-keyed module hook on this runtime? */
    freshness: fresh,
    port,
    host,
    url: `http://${host}:${port}`,
    listen: () => new Promise<void>((ok) => server.listen(port, host, () => {
      const address = server.address()
      if (address && typeof address === 'object') api.port = address.port
      api.url = `http://${host}:${api.port}`
      ok()
    })),
    close: async () => {
      // Let in-flight background renders finish before the test's temp dir goes
      // away; then close the socket. A failed regeneration is already logged.
      await Promise.allSettled([...regenerating.values()])
      // A stream subscription never ends on its own: end them first, or
      // `server.close()` waits for a page that is already gone.
      bridgeEvents.close()
      await new Promise<void>((ok) => server.close(() => ok()))
    },
  }
  return api
}

/**
 * `loomor serve [dir] [--port N] [--cache DIR] [--host H]`
 *
 * @param {object} [options] - Same as createServeServer, minus the log defaults
 * @returns {Promise<object>} The createServeServer() handle
 */
export async function startServe(options: any = {}) {
  const log = { log: console.log, error: console.error, ...(options.log || {}) }
  const serve = await createServeServer({ ...options, log })
  await serve.listen()
  log.log(`[loomor] serve: ${serve.manifest.pages.length} route(s) → ${serve.url}`)
  log.log(`[loomor] ISR cache: ${serve.store.dir}`)
  // The freshness promise is STATED at boot, in both directions: an operator who passed
  // `--watch` needs to know when it could not be honoured, and one who did not needs to
  // know the answer is frozen.
  log.log(`[loomor] ${serve.freshness ? freshnessNote(true) : 'freshness: frozen — the tree is read once at boot; pass --watch to answer from the files as they are'}`)
  return serve
}
