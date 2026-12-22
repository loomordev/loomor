// dev-server.js — Loomor's own development server.
//
// Every duty this file performs used to be hand-written glue inside each example
// app (`examples/*/server.mjs`, three near-identical copies that drifted): scan
// the tree, mount the manifest's routes, SSR each page from the server's own
// bridge snapshots, compile islands on demand, resolve `loomor/runtime/*` and
// relative imports into URLs, fall back to the compiler-generated entry, serve
// sitemap.xml, answer an unknown route with the tree's own not-found page, and
// report dead pages at boot. Those are FRAMEWORK duties: they are the same for
// every project, and the app that repeated them could not keep them in step with
// the compiler. They live here now, reachable as `loomor dev`.
//
// What stays the app's is DATA, and the tree already says where it lives — one
// declaration per owner, read by cli/projectModel.js:
//
//   data/<bridgeId>.json          the records that bridge holds
//   services/*.service.js         a feature's own calls to the outside world
// urlProps / urlState an island's own URL-query seeds
//   <bridge file>.js `projection` how a home turns its raw record into its state
//
// There is no hooks module and no `app.js`. A global module carrying framework
// duties is banned outright, and every duty it
// used to perform is derivable from the declarations above: the app.js this file
// once asked for was a second way to say what the tree already said.
//
// Config the server reads (the config module holds the class-based
// schema; these are the keys `loomor dev` honors). The complete read surface — every
// key, its reader and its default, for both servers — is the ONE table in the site's
// configuration reference (nothing else documents it):
//
//   dev.port, dev.host        — where to listen (STORE_PORT-style env override:
//                               LOOMOR_PORT, then dev.port, then 3000)
//   dev.reload, dev.reloadDebounce — watch mode on by default; a save storm collapses
//                               into one rebuild (60ms)
//   dev.bridgeEvents          — { relay, instanceId }: the record stream's fan-out,
//                               the same key `serve` reads (`bridgeEventOptions`)
//   data                      — the bridge data directory (default './data')
//   dev.notFound              — route served (status 404) for unknown URLs
//   dev.tailwind              — { input, out, url }: compiled at boot, recompiled on reload
//   fronts.<name>.public      — static files the front owns ('apps/<app>/public' by default)
//   types.enabled, types.outDir — declaration files (opt-in in dev, '.loomor/types')
//   sitemap.exclude           — routes sitemap.xml must not list
//   sourcemaps                — compiled-module maps: 'auto' (dev only), true, false
//
// Import rewriting is the framework's because the compiler OWNS both sides of it:
// the compiler is what writes `loomor/runtime/…` and `/islands/<feature>/<name>.mjs`
// into generated code, so the URLs that make those imports work
// belong with the compiler's output, not with each app server.
import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, readFileSync, readdirSync, statSync, watch } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { exec } from 'node:child_process'
import { dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { scanProject } from '../compiler/scan.js'
import { cabinSignature, cabinSources } from '../compiler/ssrPage.js'
import { compileIslandFile } from '../compiler/index.js'
import { inlineSourceMapComment, SourceMapBuilder } from '../compiler/sourceMap.js'
import {
  ERROR_ENDPOINT,
  ERROR_REPORTER_URL,
  errorReporterModule,
  formatIslandError,
  resolveIslandErrorReport,
} from './devErrorReporter.js'
import { createExtensionHost } from '../compiler/extensions.js'
import { declaredPackages, dependencyNames } from '../compiler/importMap.js'
import { matchRoute, notFoundRouteFor, routeIsDynamic, statusRouteFor } from '../compiler/route-map.js'

// `matchRoute` is defined in `compiler/route-map.ts`, beside the rule that writes the
// pattern, and re-exported here because this module has always been its public door
// (`serve`, the entry's bundle table and the conformance suites import it from `dev`).
export { matchRoute }
import { generateProjectTypes } from '../compiler/typegen.js'
import { checkProjectWiring, logWiringProblems } from '../compiler/wiringCheck.js'
import { failureReport } from '../compiler/errorHandler.js'
import { generateEntrySource } from '../compiler/entryGenerator.js'
import { NAV_CLAIM_JS } from '../compiler/islandInjector.js'
import { applyLayouts, layoutDirsFor } from '../compiler/layouts.js'
import { freshnessNote, installFreshImports } from './freshImports.js'
import { pageMarkers } from '../compiler/ssrPage.js'
import { bundleIslandModules, bundleUrlFor, compactRuntimeModule } from '../compiler/pageBundle.js'
import { buildServiceWorker, resolveServiceWorker } from '../compiler/serviceWorker.js'
import { assertFrameworkModuleGraph } from './frameworkGraph.js'
import { mtimeMs } from '../compiler/renderCache.js'
import { isPageDataError, isPageDataRedirect, runPageLoader } from './pageData.js'
import { requestUrl, resolveSessionOptions } from './cookies.js'
import { compileTailwind } from './tailwind.js'
import { selectFront, apiBaseOf, frontMapOf } from '../compiler/fronts.js'
import { LoomorConfig, resolveSourcemap } from '../config/config.js'
import {
  dataDirFor, devMocksOf, loadProjectEnv, loadProjectModel, loadFeatureServices, mocksDirFor,
  privateDirsFor, publicDirFor, renderRouteHTML, tailwindOptionsFor,
} from './projectModel.js'
import { bridgeEventOptions, createBridgeEventHub } from './bridgeEvents.js'

/**
 * The trees a manifest serves, each with the two folders a URL can reach: its
 * `features/` and its own shell (`<tree>/shared`).
 *
 * A front serves the app(s) its pages come from — there is no project-wide tree to fall
 * back to.
 * @private
 */
function servedTrees({ rootDir, manifest }: any) {
  const roots = [
    ...new Set<string>((manifest?.pages || []).map((page: any) => page.app).filter(Boolean)),
  ].map((app) => `apps/${app}`)
  return roots.map((tree) => ({ dir: join(rootDir, tree), sharedDir: join(rootDir, tree, 'shared') }))
}

/**
 * The web `Request` a page loader receives.
 *
 * App code gets the platform object, not Node's `IncomingMessage`: the same
 * `request.headers`/`request.url` shape works in dev, in a static build
 * (synthesized GET) and behind any adapter the app later deploys.
 * @private
 */
function pageRequestFor(ctx: any): Request {
  const headers = new Headers()
  for (const [name, value] of Object.entries<any>(ctx?.request?.headers || {})) {
    if (typeof value === 'string') headers.set(name, value)
  }
  const target = ctx?.url?.href || 'http://localhost/'
  return new Request(target, { method: ctx?.request?.method || 'GET', headers })
}

/**
 * The runtime modules this server serves; the compiler's imports point here.
 *
 * Exported because `loomor build` copies the SAME directory into the artifact — a
 * second path to "the runtime" is how a bundle and a server drift apart. @public
 */
export const RUNTIME_DIR = fileURLToPath(new URL('../runtime/', import.meta.url))
const RUNTIME_URL = '/runtime'
/**
 * The framework's DOM-free helpers (the prop rules runtime/Island.js imports as
 * `../utils/props.js`). Served under its own URL so the browser follows the same
 * relative import Node does, instead of a 404 the module graph cannot explain.
 *
 * Exported for `loomor build`: the runtime's RELATIVE import (`../utils/…`) is not a
 * framework URL the walk can see, so the artifact copies this directory to the same
 * place — otherwise the gate below catches a `/utils/…` the bundle does not hold.
 * @public
 */
export const UTILS_DIR = fileURLToPath(new URL('../utils/', import.meta.url))
const UTILS_URL = '/utils'
/**
 * `/vendor/<pkg>/<path>` — files that live INSIDE a declared third-party package.
 *
 * A package island is served at `/islands/<pkg>/<Name>.mjs`, and its siblings (a
 * helper module, a stylesheet, an image) need a URL of their own: their real home is
 * `node_modules/<pkg>/…`, which the browser cannot ask for by path. This URL is that
 * home, restricted to the packages the project declared — a URL scheme is not a
 * directory listing of `node_modules`.
 * @private
 */
const VENDOR_URL = '/vendor'
/** `/islands/<feature>/<name>.mjs` — the URL every entry (hand-written or generated) imports. @private */
// `feature` is a URL owner, not necessarily a folder under `apps/<app>/features`: a
// third-party package owns its islands under its own package name, which may be
// scoped (`@acme/loomor-charts`) and therefore contains a slash.
const ISLAND_URL = /^\/islands\/(.+)\/([\w-]+)\.mjs$/

/**
 * `/islands/bundles/<page>.mjs` — one page's islands as one module
 * (compiler/pageBundle.js). The slug may carry `$` (a dynamic segment: `products.$id`),
 * which `\w` does not match — a param page's bundle URL then failed this regex and
 * answered 404 from the very server that could build it.
 * @private
 */
const BUNDLE_URL = /^\/islands\/bundles\/([\w.$-]+)\.mjs$/
/** `/features/**` and `/shared/**` — project sources, served with rewritten imports. @private */
const SOURCE_URL = /^\/(features|shared)\/(.+)$/
/** `/features/<feature>/assets/**` — the feature's own static files, served as files. @private */
const FEATURE_ASSET_URL = /^\/features\/([\w-]+)\/assets\/(.+)$/
/** `/assets/<path>` — a tree's SHARED asset root (`apps/<app>/shared/assets`), open to every feature. @private */
const SHARED_ASSET_URL = /^\/assets\/(.+)$/
/**
 * `/media/<path>` — the PROJECT asset root (`media/**` at the project root).
 *
 * Optional, and separate from `public/` on purpose: `public/` is the flat, stable
 * surface every deployment understands, while this root is the project's own
 * organization of big or many files (image sets, fonts, uploads) with a namespaced
 * URL that survives a multi-front build. Nothing scans it; it is copied as-is.
 * @private
 */
const PROJECT_ASSET_URL = /^\/media\/(.+)$/
const ENTRY_URL = /^features\/([\w-]+)\/[\w-]+\.entry\.js$/
// Bridge ids carry a namespace (`store:cart`, file 05 §1.1), so ':' is part of the path.
/**
 * `/api/bridges/<namespace>` — a bridge's RECORD, what the runtime's `sync.read()` asks
 * for.
 *
 * Exported because `serve` answers the same URL: a served page's boot read asking a
 * server that only mounts `/api/<bridgeId>` fell through to the tree's 404 page, and
 * that page is 171 KB of HTML per bridge whose body a client never drains — one of the
 * browser's six connections per page, held for the page's whole life.
 */
export const BRIDGES_API = /^\/api\/bridges\/([\w:-]+)$/
/**
 * The COLLECTION route: several homes in ONE request.
 *
 * A multi-home `commit()` is atomic in the client's store by construction. Atomicity on
 * the OWNER is a different fact — N requests can each be accepted or refused on their
 * own, so N of them can never add up to a transaction (measured on a field project: a
 * three-home commit answered `200`/`400`/`200` and two homes stayed changed). This URL
 * is the one request that can: `POST { writes: [{ namespace, data, timestamp, version }] }`,
 * validated in full before any record is applied, answered `{ ok: true }` or with the
 * CURRENT record of every namespace named. The client's transport offers it as
 * `ServerSync.transaction`; an owner that answers `404` here simply has no
 * transactions and the runtime writes per home (`runtime/Bridge.ts :: flushCommitWrites`).
 */
export const BRIDGES_BATCH = '/api/bridges'
/**
 * `/api/<bridgeId>` — the bridge's own snapshot value served as JSON.
 *
 * Exported because `serve` answers the same URL (a page re-reading the value it was
 * painted from must get that value in production too): one pattern, two servers.
 */
export const DATA_API = /^\/api\/([\w-]+)$/
const RELOAD_CLIENT_URL = '/__loomor/client.js'
/** The one dev-only tag a served page carries; build parity strips exactly this. @private */
const RELOAD_TAG = `  <script src="${RELOAD_CLIENT_URL}"></script>\n`
/** The one dev-only PAGE marker — what boots the DevTools overlay in dev. */
const DEV_PAGE_MARKER = 'data-loomor-dev="1"'

/**
 * The browser half of live reload, served as a plain dev-only module.
 *
 * It subscribes to the RECORD stream (`bridgeEvents.path`), not to a channel of its
 * own. A browser allows six connections per origin and an SSE connection is held for
 * the life of the page, so a second stream per page halved the number of tabs a
 * developer could open: with zero connections left, the next request queued forever
 * and the page never committed — no console error, no failed request, nothing that
 * names the cause. One stream carries both kinds of news (records by identity, reload
 * by name) and the page costs the same as it does in production.
 *
 * @param eventsPath - The record stream's path (`bridgeEvents.path`)
 * @private
 */
function reloadClientModule(eventsPath: string) {
  return `// ${RELOAD_CLIENT_URL} — dev only. The server pushes; the page only listens.
// A successful reload NAMES the files that changed and refreshes the page; a FAILED one
// surfaces the reason here, because the server log is not where the developer is looking.
//
// The frames ride the page's OWN record stream. The bridges hold one POOLED connection
// per page and this client adds its two named frames to it, instead of opening a second
// socket: a browser allows six connections per origin and queues the seventh in silence
// — no console error, no failed request, nothing that names the cause. The pool lives in
// the runtime bundle, which is not loaded yet (this file is injected as a plain script;
// island modules are fetched after it), so the client waits briefly for that entry point
// and keeps a connection of its own for a page that never loads one: a static page, a
// project whose islands never mount, or a runtime that failed.
//
// The wait is a BOOT WINDOW, not a verdict, so that connection of its own is PROVISIONAL:
// a cold dev server compiles a heavy page's runtime on demand and can publish the pool
// AFTER the window has run out, and a page that then keeps both sockets spends two of the
// origin's six for the rest of its life — the half-budget this client exists to remove
// (measured on the store front: a cold /products held two). The client therefore keeps
// re-checking at a slower cadence and hands the frames over the moment the pool appears.
;(() => {
  const PATH = ${JSON.stringify(eventsPath)}
  const WAIT_MS = 25
  const WAIT_TRIES = 40
  // How often the client re-checks for the pool once it is already carrying the frames
  // itself: the boot window above is over, so this is a hand-over watch, not a wait.
  const ADOPT_MS = 200
  // What the dev server rebuilt, said where the developer is looking: a page that reloads
  // itself in the middle of a gesture IS the dev server's live reload, and without this line
  // it is a mystery with no error to name it (the injected claim script's own full load is
  // silent too, but only after its few seconds are up). The files are capped the way the
  // server's own line caps them — one content build rewrites a hundred pages at once.
  const reload = (payload) => {
    const files = payload && Array.isArray(payload.files) ? payload.files : []
    const names = files.slice(0, 3).join(', ') + (files.length > 3 ? ' (+' + (files.length - 3) + ')' : '')
    console.log('[loomor] reload: ' + (names || 'a watched file changed') +
      ' \u2014 dev live reload; this page reloads in full')
    try { location.reload() } catch {}
  }
  const report = (payload) => {
    const message = payload && typeof payload === 'object' ? payload.message : String(payload)
    console.error('[loomor] reload FAILED (still serving the previous data):', message)
    let bar = document.getElementById('__loomor-reload-error')
    if (!bar) {
      bar = document.createElement('div')
      bar.id = '__loomor-reload-error'
      bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;' +
        'background:#7f1d1d;color:#fff;font:12px/1.5 monospace;padding:10px 14px;white-space:pre-wrap;'
      document.body.appendChild(bar)
    }
    bar.textContent = '[loomor] reload FAILED — the tree is invalid, the previous page is still being served:\\n' + message
  }
  // One frame in, one report out, whichever half delivered it: the pooled subscription
  // hands over the PARSED payload, an EventSource of this client's own hands over the
  // MessageEvent.
  const failed = (frame) => {
    if (frame && typeof frame === 'object' && 'data' in frame) { try { report(JSON.parse(frame.data)) } catch { report(frame.data) } return }
    report(frame)
  }
  const ride = () => {
    const subscribe = globalThis.__LOOMOR_BRIDGE_STREAM_SUBSCRIBE__
    if (typeof subscribe !== 'function') return false
    subscribe(PATH, 'reload', reload)
    subscribe(PATH, 'reload-error', failed)
    return true
  }
  // Frames move onto the pool the instant it exists, and the private socket is closed
  // only AFTER they are on it — a watch that closed first would drop the save that
  // arrived in the gap. It is null until the boot window runs out.
  let own = null
  const adopt = () => {
    if (!ride()) return false
    if (own) { try { own.close() } catch {} own = null }
    return true
  }
  if (adopt()) return
  let tries = 0
  const race = () => {
    if (adopt()) return
    if (++tries < WAIT_TRIES) { setTimeout(race, WAIT_MS); return }
    if (!own) {
      own = new EventSource(PATH)
      own.addEventListener('reload', (frame) => {
        let payload = null
        try { payload = JSON.parse(frame.data) } catch { payload = null }
        try { own.close() } catch {}
        reload(payload)
      })
      own.addEventListener('reload-error', failed)
    }
    // The runtime may still arrive — it is compiled and fetched on demand, and a heavy
    // page takes longer than the window. Keep asking until it does.
    setTimeout(race, ADOPT_MS)
  }
  race()
})()\n`
}


const MIME: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
}

/** The token after `--flag`, or `''` when it is missing or is itself a flag. @private */
function takeValue(rest: any[], at: number): string {
  const next = rest[at + 1]
  return next === undefined || String(next).startsWith('-') ? '' : String(next)
}

/**
 * Parse the arguments of `loomor dev` into a project dir and a port.
 *
 * A flag's VALUE is not a positional. That is not pedantry: `dev --port 4396` used to
 * hand the port to the scanner as the project root, so the run served an empty project
 * and wrote `.loomor/manifest.json` (0 pages) into a directory NAMED AFTER THE PORT —
 * found in the tree as `apps/store/4396/`. Returns `dir: null` when no directory
 * was given, which means "the current directory" (the caller resolves it).
 *
 * @param {string[]} rest - argv after `dev`
 * @returns {{ dir: string|null, port: number|undefined }}
 * @throws {Error} when a port is not a usable number
 */
export function parseDevArgs(rest: any[] = []) {
  let dir: any = null
  let port
  // What the user actually typed for the port, so a refusal can quote it (a bare
  // `--port` has no value at all, and `NaN` is not an answer).
  let portRaw: string | null = null
  let front
  let hostedOnly = false
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]
    const inline = /^--port=(.*)$/.exec(token)
    if (inline) { portRaw = inline[1]; port = Number(inline[1]); continue }
    // A flag's value is never another flag: `dev --port --front admin` is a missing
    // port, not a port called `--front` (and `--front admin` still works).
    if (token === '--port' || token === '-p') {
      const value = takeValue(rest, i)
      portRaw = value
      port = value === '' ? NaN : Number(value)
      if (value !== '') i++
      continue
    }
    // `--hosted-only`: this checkout hosts `--front` and nothing else — the siblings
    // are declared, deployed elsewhere, and their app trees need not exist here.
    if (token === '--hosted-only') { hostedOnly = true; continue }
    // `--front` selects which front of a multi-front project this process serves
    // Its VALUE is never read as the project directory — the same
    // failure the port flag already guards against.
    const frontInline = /^--front=(.*)$/.exec(token)
    if (frontInline) { front = frontInline[1]; continue }
    if (token === '--front') { front = takeValue(rest, i); if (front !== '') i++; continue }
    if (token.startsWith('-')) continue // some other flag; not a directory
    if (dir === null) dir = token
  }
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    throw new Error(`--port expects a port number between 0 and 65535, got '${portRaw ?? ''}'`)
  }
  if (front === '') throw new Error('--front expects a front name')
  if (hostedOnly && (front === null || front === undefined)) {
    throw new Error('--hosted-only needs --front <name> — it names the front this checkout hosts')
  }
  // `--open`: open the served origin in the default browser once it listens.
  const open = rest.includes('--open')
  return { dir, port, front, hostedOnly, open }
}

/**
 * Config file names every command accepts, in precedence order (router/config.js
 * uses the same list; one project must not have two answers).
 */
const CONFIG_NAMES = ['loomor.config.ts', 'loomor.config.mjs', 'loomor.config.js']

/** The local overlay beside a config name: `loomor.config.js` → `loomor.config.local.js`. @private */
const localNameOf = (name: string) => name.replace(/(\.[^.]+)$/, '.local$1')

/**
 * The `default` (or `config`) export of one config-shaped file.
 * @private
 */
async function readConfigFile(file: string): Promise<any> {
  const mod = await import(pathToFileURL(file).href)
  return mod.default ?? mod.config ?? {}
}

/**
 * The project's LOCAL overlay, when there is one: `loomor.config.local.{ts,mjs,js}` beside the
 * committed config, looked for in the same order.
 *
 * It exists for what is true on ONE machine or ONE deployment and not in the repository — a port,
 * `backend.origin`, `sourcemaps` — which is why a project commits the config and ignores this file.
 * Two refusals keep it from becoming a second truth, and both are boot errors rather than quiet
 * guesses:
 *
 *   - `fronts` is not a local override. The front map is the REPOSITORY's declaration: it is the
 *     link target a front's pages EMIT at build time and the topology every deployment resolves, so
 *     a per-machine copy would either lose the project's fronts or disagree with the tree it ships.
 *   - the file must be a PLAIN object. A `defineConfig` result carries every default, and merging
 *     one would replace the project's own values with defaults it never wrote.
 *
 * @param {string} rootDir - Project root
 * @returns {Promise<{name: string, value: object}|null>} The overlay's FILE NAME and its export,
 *   or null when the project has none — the name travels with the value so a report can say which
 *   file changed the run
 */
async function loadLocalOverlay(rootDir: any): Promise<{ name: string, value: any } | null> {
  for (const name of CONFIG_NAMES) {
    const localName = localNameOf(name)
    const file = join(rootDir, localName)
    if (!existsSync(file)) continue
    const raw = await readConfigFile(file)
    if (raw instanceof LoomorConfig) {
      throw new Error(
        `[loomor config] \`${localName}\` exported a \`defineConfig\` result. A local overlay ` +
        `declares ONLY the keys it overrides, so declare a plain object: the builder fills every ` +
        `default, and merging one would replace the project's own values with defaults it never wrote.`,
      )
    }
    if (raw && typeof raw === 'object' && 'fronts' in raw) {
      throw new Error(
        `[loomor config] \`${localName}\` declares \`fronts\`, which is not a local override: the ` +
        `front map is the repository's declaration — the link target a front's pages emit at build ` +
        `time, and the topology every deployment resolves — so a copy of it per machine would either ` +
        `lose the project's fronts or become a second truth. Keep \`fronts\` in \`loomor.config.js\`.`,
      )
    }
    return { name: localName, value: raw }
  }
  return null
}

/**
 * The local overlay each config was built with, keyed by the config object itself.
 *
 * The overlay is merged before any command sees the config, so without this record the one file
 * that changed the run leaves no trace: a `dev` boot and a `doctor` report would read exactly the
 * same on a checkout with `loomor.config.local.js` as on a clean one. The pair is held (never the
 * values) so a report can name both files without re-reading either.
 * @private
 */
const localOverlays = new WeakMap<object, { base: string | null, overlay: string }>()

/**
 * The local overlay applied to a config from `loadProjectConfig`, or null.
 *
 * `loadProjectConfig` records the pair — the committed file it read (`base`, null when the project
 * has no config file at all) and the `.local` sibling that refined it — on the config OBJECT it
 * returns, so the record describes the config and not the tree. An embedder's own config
 * (`options.config`) therefore answers null, while a config the loader built keeps its pair wherever
 * it is passed. Callers report it so "which file did this run actually read?" has an answer that is
 * not silence.
 *
 * @param {object} config - A config, from `loadProjectConfig` or handed in
 * @returns {{base: string|null, overlay: string}|null} The pair, or null when no overlay applies
 * @public
 */
export function localOverlayOf(config: any): { base: string | null, overlay: string } | null {
  return (config && typeof config === 'object' ? localOverlays.get(config) : undefined) ?? null
}

/**
 * The project's config, with its local overlay applied when one exists.
 *
 * ONE definition of "the project's config". A file that used `defineConfig` already IS a
 * `LoomorConfig`; a plain object export — the shape most projects write — now goes through the SAME
 * constructor. Before, the two spellings had two behaviours: `defineConfig` applied the defaults and
 * refused the removed `features`/`cabins` keys, while a plain object arrived raw and every command
 * re-guessed `config.data || './data'`. The class is the only place that knows; returning anything
 * else makes it dead weight.
 *
 * The overlay refines that config through `LoomorConfig.merge`, so the committed file stays the
 * truth for the project and the local one wins only for the keys it names. What cannot be refined is
 * refused while the overlay is READ (`loadLocalOverlay`), which is where the author can still see it.
 *
 * @param {string} rootDir - Project root
 * @returns {Promise<LoomorConfig>} The config every command reads
 */
export async function loadProjectConfig(rootDir: any): Promise<LoomorConfig> {
  let config = new LoomorConfig()
  let base: string | null = null
  for (const name of CONFIG_NAMES) {
    const file = join(rootDir, name)
    if (!existsSync(file)) continue
    const raw = await readConfigFile(file)
    config = raw instanceof LoomorConfig ? raw : new LoomorConfig(raw)
    base = name
    break
  }
  const overlay = await loadLocalOverlay(rootDir)
  if (overlay === null) return config
  const merged = config.merge(overlay.value)
  // Recorded on the RETURNED config, so `localOverlayOf` answers for exactly the object every
  // command reads — and so a caller that passes its own config (`options.config`) is not told about
  // a file this run never opened.
  localOverlays.set(merged, { base, overlay: overlay.name })
  return merged
}

/**
 * Every runtime module, keyed without its extension and lower-cased: the compiler
 * emits `loomor/runtime/Bridge` (never `…/Bridge.js`), so the lookup must not care
 * how the file is spelled on disk. Subdirectories are walked — a subsystem such as
 * `runtime/motion/` is addressable both by its path (`motion/index`) and by its
 * directory (`motion`), which is how its package export is written.
 * @private
 */
function runtimeModuleFiles(dir = RUNTIME_DIR, prefix = '', out = new Map<any, any>()): Map<any, any> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      runtimeModuleFiles(join(dir, entry.name), `${prefix}${entry.name}/`, out)
      continue
    }
    if (!entry.name.endsWith('.js')) continue
    const rel = `${prefix}${entry.name.replace(/\.js$/, '')}`
    out.set(rel.toLowerCase(), `${prefix}${entry.name}`)
    if (rel.endsWith('/index')) out.set(rel.slice(0, -'/index'.length).toLowerCase(), `${prefix}${entry.name}`)
  }
  return out
}

/** The bare barrel specifier, as a constant so no template placeholder is a literal. @private */
const RUNTIME_BARREL = 'loomor/runtime'
/** The symbol→module map `runtimeBarrelExports()` fills once. @private */
let barrelExports: Map<string, { module: string, imported: string }> | null = null

/**
 * The barrel's exported names and the module each one actually comes from.
 *
 * Read from the barrel's OWN re-export statements (`runtime/index.js`), not from a
 * second hand-kept table: a name added there is split by `splitRuntimeBarrelImports`
 * without anyone remembering this pass exists, and a name removed there cannot be
 * split into a module that no longer holds it. `hydrateManual as hydrateManualIsland`
 * is stored with both names — a split import has to write the module's name and keep
 * the barrel's local binding.
 *
 * Cached for the process: this is the framework's own packaging, not a project source,
 * and a dev server does not rebuild the package under itself.
 * @private
 */
function runtimeBarrelExports(): Map<string, { module: string, imported: string }> {
  if (barrelExports) return barrelExports
  barrelExports = new Map()
  const file = join(RUNTIME_DIR, 'index.js')
  if (!existsSync(file)) return barrelExports
  const source = readFileSync(file, 'utf8')
  for (const match of source.matchAll(/export\s*\{([^}]*)\}\s*from\s*['"]\.\/([^'"]+)['"]/g)) {
    const module = match[2].replace(/\.js$/, '')
    for (const part of match[1].split(',')) {
      const [imported, exported] = part.trim().split(/\s+as\s+/)
      if (!imported) continue
      barrelExports.set((exported || imported).trim(), { module, imported: imported.trim() })
    }
  }
  return barrelExports
}

/**
 * Split a bare `loomor/runtime` name import into the modules that define its symbols.
 *
 * A static re-export is not free: importing the barrel evaluates EVERY module it
 * re-exports, so one `import { revalidatePage } from 'loomor/runtime'` put seven
 * modules the route never calls on the wire — 17,480 B gzip on the field route that
 * named it (`BARREL-SLIMMING.md`). The compiler already emits a deep specifier for
 * every import IT writes (`loomor/runtime/RuntimeAPI`); this pass gives an author's
 * own import the same shape, at the ONE rewriter `dev`, `build` and `serve` share.
 *
 * Only the NAMED, single-line form is split. That is the shape the compiler emits into
 * an island module (babel prints one line per import), so the rewrite keeps the line
 * count the island's source map is built from. A namespace import (`import * as rt`), a
 * side-effect import and a multi-line list have no single defining module per name; they
 * stay as written. A symbol the barrel does not export also stays in a barrel import —
 * it is already a compile-time mistake, and dropping it here would turn that into a
 * different one at runtime.
 * @internal Exported for the conformance suite; the project-facing door is
 * `createFrameworkUrls`, which calls it through `rewriteSpecifiers`.
 */
export function splitRuntimeBarrelImports(code: any): string {
  const barrel = runtimeBarrelExports()
  if (barrel.size === 0) return String(code)
  return String(code).replace(
    /^([ \t]*)import\s*\{([^}\n]*)\}\s*from\s*(['"])loomor\/runtime\3[ \t]*;?[ \t]*$/gm,
    (statement: string, indent: string, clause: string) => {
      const grouped = new Map<string, string[]>()
      const loose: string[] = []
      for (const raw of clause.split(',')) {
        const part = raw.trim()
        if (!part) continue
        const [imported, alias] = part.split(/\s+as\s+/)
        const found = barrel.get(imported.trim())
        if (!found) { loose.push(part); continue }
        const local = (alias || imported).trim()
        const name = local === found.imported ? found.imported : `${found.imported} as ${local}`
        const names = grouped.get(found.module) || []
        names.push(name)
        grouped.set(found.module, names)
      }
      // Built from a constant so the COMPILED source carries no `loomor/runtime/${…}`
      // literal: the emitted-specifier gate reads a template placeholder as a real
      // import (`runtime-specifier-exports.test.js`), and this function emits code, not a
      // module. The deep specifier still goes through the same URL mapping below.
      const statements = [...grouped].map(([module, names]) =>
        `import { ${names.join(', ')} } from '${RUNTIME_BARREL}/${module}';`)
      if (loose.length > 0) statements.push(`import { ${loose.join(', ')} } from '${RUNTIME_BARREL}';`)
      if (statements.length === 0) return statement
      return indent + statements.join(' ')
    },
  )
}

/**
 * `loomor/runtime` / `loomor/runtime/X` → the URL that serves it, or null for any
 * other specifier.
 *
 * The BARE form is the package's index (`useBridge`, `optimistic`, `navigate` — the
 * specifier recipes recommend), and it is a module like any other: reading only the
 * slash form left it in the served source, where the browser answered `Failed to
 * resolve module specifier "loomor/runtime"` and the whole page's islands stayed
 * unmounted (report R-02).
 * @private
 */
function runtimeSpecifierUrl(spec: any, runtimeFiles: any) {
  const match = /^loomor\/runtime(?:\/(.+))?$/.exec(spec)
  if (!match) return null
  const wanted = (match[1] || 'index').replace(/\.js$/, '')
  const file = runtimeFiles.get(wanted.toLowerCase())
  if (!file) throw new Error(`[loomor dev] '${spec}' has no module in ${RUNTIME_DIR}`)
  return `${RUNTIME_URL}/${file}`
}

/**
 * Rewrite the module specifiers a browser cannot resolve on its own: the
 * `loomor/runtime/…` imports the compiler emits, and the relative paths between
 * project sources (`../../shared/bridges/x.bridge.js`). Relative paths are
 * resolved in PACKAGES space and then prefixed with '/', so `/features/…`,
 * `/shared/…` and `/` addresses come out right without special cases.
 * @private
 * @param {string} code - Module source
 * @param {string} packagesRelDir - The module's directory, packages-relative ('features/home')
 * @param {Map<string, string>} runtimeFiles - lower-cased runtime file name → real name
 */
function rewriteSpecifiers(code: any, packagesRelDir: any, runtimeFiles: any, options: any = {}) {
  const relative = options.relative !== false
  // The barrel is split BEFORE the specifier rewrite, so the deep names it produces go
  // through the same `loomor/runtime/X` → `/runtime/X.js` mapping every compiler-written
  // import already takes (see `splitRuntimeBarrelImports`).
  return splitRuntimeBarrelImports(code).replace(/(\bfrom\s*|\bimport\s*\(?\s*)(['"])([^'"]+)\2/g, (full, lead, quote, spec) => {
    const runtimeUrl = runtimeSpecifierUrl(spec, runtimeFiles)
    if (runtimeUrl) return `${lead}${quote}${runtimeUrl}${quote}`
    if (!relative) return full
    if (!spec.startsWith('./') && !spec.startsWith('../')) return full
    const packagesRel = posix.normalize(posix.join(packagesRelDir, spec))
    if (packagesRel.startsWith('..')) return full
    // The URL space drops the TREE, not a fixed folder name: `apps/<app>/shared/…` is
    // `/shared/…` on the origin, exactly as an island's URL drops its tree. The
    // `apps/__shared/…` form is the same rule for an artifact written before that folder was
    // removed (FIN-126 D3), where the folder itself WAS the shared root.
    const urlPath = packagesRel
      .replace(/^packages\//, '')
      .replace(/^apps\/__shared\//, 'shared/')
      .replace(/^apps\/[\w.-]+\//, '')
    return `${lead}${quote}/${urlPath}${quote}`
  })
}

/**
 * Serve one file with a MIME type, an ETag and a 304 path.
 *
 * The tag is the cheap-but-honest `<mtime>-<size>`: revalidation costs one `stat`,
 * and an unchanged file never crosses the wire twice in a session. `no-cache`
 * (not `no-store`) is what lets the browser ASK "changed?" without ever being
 * served a stale file — the watcher stays the only writer of truth.
 *
 * `cacheControl` is a parameter because `serve` shares this sender: production wants
 * `public, max-age=0, must-revalidate` (a shared cache may keep the bytes, but a
 * redeploy can change a file at the same URL), while dev must never let anything
 * reuse a file it is about to rewrite.
 *
 * `compact` ships a framework module as `compactRuntimeModule` prints it (F28). The tag
 * carries a `-c` then: compacted bytes and the file as authored are two different bodies
 * at one URL, and a tag that named only the file would let a client revalidate one into
 * the other.
 * @internal Exported for `cli/serve.ts`; not part of the project-facing surface.
 */
export async function sendFile(res: any, file: any, status = 200, req: any = null, cacheControl = 'no-cache', compact = false) {
  const compressed = compact && /\.m?js$/.test(String(file))
  const body = compressed ? Buffer.from(compactRuntimeModule(file), 'utf8') : await readFile(file)
  const stats = statSync(file)
  const etag = `W/"${stats.mtimeMs}-${stats.size}${compressed ? '-c' : ''}"`
  if (req?.headers?.['if-none-match'] === etag) {
    res.writeHead(304, { etag, 'cache-control': cacheControl })
    return res.end()
  }
  res.writeHead(status, {
    'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
    'cache-control': cacheControl,
    etag,
  })
  res.end(body)
}

/**
 * Read a bounded JSON body (the error reporter's POST).
 *
 * A dev-server endpoint is reachable from the page itself, so the body is capped and a
 * body that is not JSON is `null` rather than an exception: the reporter never makes a
 * request that could take the server down with it.
 * @private
 */
async function readJsonBody(req: any, limit = 64 * 1024): Promise<any> {
  const chunks: any[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) return null
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
}

/**
 * Longest-static-first: `/products` must win over `/products/:id`.
 *
 * A pattern that carries a CATCH-ALL loses to every other candidate: `/docs/...rest`
 * matches `/docs/guide` too, so it may only be asked once nobody more specific answered.
 * Neither a `:param` nor a `...rest` segment counts as static. Exported, and used by
 * `loomor serve`, because two servers must resolve one URL to the same page.
 * @public
 */
export function routeScore(route: any) {
  const segments = route.split('/').filter(Boolean)
  return {
    static: segments.filter((s: any) => !s.startsWith(':') && !s.startsWith('...')).length,
    catchAll: segments.some((s: any) => s.startsWith('...')) ? 1 : 0,
    length: segments.length,
  }
}

/**
 * URL → module for the URLs the compiler writes: `/islands/<feature>/<name>.mjs`
 * (compiled on demand), `/runtime/*`, and the project's own sources under
 * `/features/**` and `/shared/**` with their imports rewritten — including the
 * compiler-generated entry that stands in for a `<feature>.entry.js` nobody wrote.
 *
 * Shared by `loomor dev` and `loomor serve` on purpose: two servers that each
 * answer these URLs is how `apps/store` grew three hand-written copies of one
 * import rewriter, and the copies drifted from the compiler that emits them. A
 * static export (the docs site's build-assets step) uses it too, so the deployed
 * bytes match what `dev` served.
 *
 * @param {object} spec
 * @param {string} spec.rootDir - Project root
 * @param {object} spec.manifest - Manifest from scanProject()
 * @param {{log: Function, error: Function}} [spec.log] - Console replacement
 * @returns {{ handle: (req, res, pathname: string) => Promise<boolean>, islandModule: Function,
 *   moduleFor: Function, runtimeFile: Function, featureAsset: Function, sharedAsset: Function,
 *   vendorFile: Function }}
 *   `handle` answers true when the URL belonged to the framework; the readers are exported
 *   separately so `serve` and the conformance walk ask the same questions.
 */
/**
 * The page's chunk guard: a module script whose fetch fails (a deploy changed the files
 * while the page was open) reloads the page once. Served as an external same-origin
 * script so a strict `script-src 'self'` allows it, unlike an inline onerror handler.
 */
export const BOOT_GUARD_JS = `(function () {
  function reloadOnce() {
    try {
      var key = 'loomor:chunk-reload:' + location.pathname
      if (sessionStorage.getItem(key)) return
      sessionStorage.setItem(key, '1')
      location.reload()
    } catch (e) { /* no storage: cannot guard */ }
  }
  window.addEventListener('error', function (event) {
    var target = event && event.target
    if (target && target.tagName === 'SCRIPT') reloadOnce()
  }, true)
})()`

/**
 * A map for a module the framework GENERATES (the synthetic entry and the boot guard):
 * every generated line maps to the same line of its own served text, so a stack trace
 * names the module URL and the line the browser ran. Written only when `sourcemaps`
 * resolves true for the consumer.
 * @private
 */
function identitySourceMap(sourceName: string, code: string): any {
  const builder = new SourceMapBuilder({ sourceName, sourceText: code })
  const lines = code.split('\n').length
  for (let line = 1; line <= lines; line++) builder.addMapping(line, line)
  return builder.toJSON()
}

export function createFrameworkUrls({ rootDir, manifest, log = console, extensions, sourcemap = false, errorReporter = false, privateDirs = [], recordlessHomes = null, compactRuntime = false, skipBundles = false }: any) {
  // The trees this manifest serves, in resolution order: a front's own app first, the
  // shared root next. Both answer the same URL space (`/features/<f>/assets/…`,
  // `/shared/…`). Derived from the pages rather than from the directory listing, so it
  // is the SELECTION that decides — an app no page comes from is not served (the shared
  // root is, because it is the fallback for every front).
  const treeRoots = () => servedTrees({ rootDir, manifest })

  /**
   * The folders NO URL may answer from: this front's records and its dev fixtures
   * (`apps/<app>/__data`, `apps/<app>/__mocks`).
   *
   * They are PATHS, not reserved places, so a project may legally put a record folder
   * INSIDE a tree. But `/shared/**` and
   * `/features/**` answer every file under a tree, whatever its extension, and a
   * record is the server's to read, never a URL: measured on the reference store,
   * `/shared/data/session.json` answered `200` with the session record in both `dev`
   * and `serve`. A declared folder therefore beats the tree, wherever the project put it.
   * @private
   */
  const closedRoots = (Array.isArray(privateDirs) ? privateDirs : [privateDirs])
    .filter((dir: any) => typeof dir === 'string' && dir !== '')
    .map((dir: string) => resolve(rootDir, dir))

  /** Is this file inside a folder the project declared private? @private */
  function isPrivate(file: any) {
    if (closedRoots.length === 0) return false
    const target = resolve(file)
    return closedRoots.some((root: any) => {
      const inside = relative(root, target)
      return inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))
    })
  }

  const islandCache = new Map<any, any>()
  const entryCache = new Map<any, any>()
  /** Page bundles, keyed by page slug and stamped with their islands' mtimes. @private */
  const bundleCache = new Map<string, { signature: string, code: string }>()

  const runtimeFiles = runtimeModuleFiles()

  /**
   * One feature's own static file, addressed by the path it already has in the tree:
   * `features/admin/assets/logo.svg` → `/features/admin/assets/logo.svg`.
   *
   * No manifest entry and no copy step: an asset is a file the FEATURE owns, the same
   * way the shared `assets/` folder holds files the APP owns. The URL says where the
   * file lives, and the resolved path must stay inside that feature's `assets/` — a
   * decoded `..` is a traversal, not a file name.
   * @private
   */
  function featureAsset(pathname: string) {
    const match = FEATURE_ASSET_URL.exec(pathname)
    if (!match) return null
    // The URL is the same for every tree (`/features/<f>/assets/…`), and a front serves
    // ONE app tree — so the trees this front serves are tried in order, exactly as a
    // layout and an island name resolve.
    for (const tree of treeRoots()) {
      const assetsDir = join(tree.dir, 'features', match[1], 'assets')
      const file = resolve(assetsDir, match[2])
      const inside = relative(assetsDir, file)
      if (!inside || inside.startsWith('..') || isAbsolute(inside)) continue
      if (existsSync(file) && statSync(file).isFile()) return file
    }
    return null
  }

  /**
   * One file from the PROJECT asset root: `media/images/hero.jpg` →
   * `/media/images/hero.jpg`. Optional: a project that keeps everything in
   * `public/` answers 404 here, which is the correct answer for a folder it does
   * not have.
   * @private
   */
  function projectAsset(pathname: string) {
    const match = PROJECT_ASSET_URL.exec(pathname)
    if (!match) return null
    const dir = join(rootDir, 'media')
    const file = resolve(dir, match[1])
    const inside = relative(dir, file)
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) return null
    return existsSync(file) && statSync(file).isFile() ? file : null
  }

  /**
   * One file from a tree's SHARED asset root: `apps/<app>/shared/assets/logo.svg` →
   * `/assets/logo.svg`. This is the one asset URL every feature may use — a
   * feature's own `assets/` folder is private to its files (the scan rejects a
   * cross-feature reference), so shared material needs a shared home.
   * @private
   */
  function sharedAsset(pathname: string) {
    const match = SHARED_ASSET_URL.exec(pathname)
    if (!match) return null
    // `/assets/…` is one URL space per front, and a front serves the trees its pages come
    // from: the FIRST tree that ships the file wins, so an app may ship a feature without a
    // shared logo and still resolve one from another served tree — the very split `apps/`
    // exists for.
    for (const tree of treeRoots()) {
      const dir = join(tree.sharedDir, 'assets')
      const file = resolve(dir, match[1])
      const inside = relative(dir, file)
      if (!inside || inside.startsWith('..') || isAbsolute(inside)) continue
      if (existsSync(file) && statSync(file).isFile()) return file
    }
    return null
  }

  /**
   * The URL-space folder an island's relative imports resolve against.
   *
   * `apps/<app>/features/<f>/islands/X.island.loomor` → `features/<f>/islands`
   * `node_modules/@acme/pkg/loomor/islands/X.island.loomor`, package `@acme/pkg`
   *   → `vendor/@acme/pkg/loomor/islands`
   * @private
   */
  function islandBaseUrl(island: any) {
    const file = String(island.file).replace(/\\/g, '/')
    // The base keeps the TREE (`apps/admin/…`) even though the URL does
    // not, because relative imports are resolved here and then flattened by
    // `rewriteSpecifiers`. Dropping the tree at this point made depth wrong: an app island
    // climbing out of its feature (`../../../../shared/logic/x.js`) hit the
    // top of the tree, stayed RELATIVE, and the browser resolved it against
    // `/islands/cart/…` — a 404 that silently killed the whole island's mount.
    if (!island.package) return posix.dirname(file)
    const inside = file.replace(`node_modules/${island.package}/`, '')
    return `${VENDOR_URL.slice(1)}/${island.package}/${posix.dirname(inside)}`
  }

  /**
   * The packages this project opted into — the ONLY ones `/vendor` will read.
   *
   * Built from the manifest (island/cabin owners and the `thirdParty` list), so a
   * URL can never reach a package the project did not declare — otherwise the route
   * would be a reader of every `node_modules` tree in the repo.
   * @private
   */
  const vendorPackages = new Set<any>()
  for (const entry of Object.values<any>(manifest.islands || {})) if (entry?.package) vendorPackages.add(entry.package)
  for (const entry of Object.values<any>(manifest.cabins || {})) if (entry?.package) vendorPackages.add(entry.package)
  for (const entry of manifest.thirdParty || []) vendorPackages.add(entry.name)
  // An island may also import a plain npm package by name (`import 'chart.js'`);
  // its resolved file is served here too, and the page's import map points at it.
  for (const name of dependencyNames(rootDir)) vendorPackages.add(name)

  /**
   * `/vendor/<pkg>/<path>` → the file inside that declared package, or null.
   *
   * A scoped name is two segments (`@acme/loomor-charts`), so the split is not
   * `parts[0]`. The resolved path must stay inside the package: a decoded `..` is a
   * traversal, not a file name.
   * @private
   */
  function vendorFile(pathname: any) {
    if (!pathname.startsWith(`${VENDOR_URL}/`)) return null
    const rest = pathname.slice(VENDOR_URL.length + 1)
    if (POSIX_TRAVERSAL.test(rest)) return null
    const parts = rest.split('/')
    const pkg = parts[0]?.startsWith('@') ? `${parts[0]}/${parts[1] || ''}` : parts[0]
    if (!pkg || !vendorPackages.has(pkg)) return null
    const subpath = rest.slice(pkg.length + 1)
    if (!subpath) return null
    const pkgDir = join(rootDir, 'node_modules', pkg)
    const file = resolve(pkgDir, subpath)
    const inside = relative(pkgDir, file)
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) return null
    return existsSync(file) && statSync(file).isFile() ? file : null
  }

  /**
   * Compile ONE island for the browser, cache it against its sources.
   *
   * Returns `{ code, map }`; `map` is the standard v3 map the compiler built from
   * authored positions (row 61) and is null when this server does not serve maps.
   * The specifier rewrite below only replaces strings INSIDE import statements, so
   * it leaves the line count — and therefore every mapping — untouched.
   * @private
   */
  async function islandModule(feature: any, name: any) {
    // The manifest says where the island LIVES; this function must not guess.
    // A third-party package's island sits in `node_modules/<pkg>/…` and reaches the
    // same URL, carting only a different `feature`, so rebuilding the
    // path from `feature` would serve every project island and no package island.
    // Names are spoken bare (the URL is `/islands/<owner>/<Name>.mjs`), but a RAW
    // scan keys an app's island `<app>/<Name>`. The URL carries the owner, so it can
    // pick the right one: the owner+name wins, the bare key is the fallback.
    const islands = manifest.islands || {}
    const bare = islands[name]
    const island = (bare && (!feature || bare.feature === feature) ? bare : null)
      || Object.values<any>(islands).find((entry) => entry?.name === name && (!feature || entry?.feature === feature))
      || bare
    const file = island?.file ? join(rootDir, island.file) : null
    if (!file || !existsSync(file)) return null
    const source = await readFile(file, 'utf8')
    // Shared cabins are compile-time includes, so they key the cache
    // with the island itself. Both halves of the key are MTIME — the same notion of
    // "changed" the SSR path keys on (renderCache) and the watcher fires on.
    //
    // The old key was the source LENGTH, and it lied: an edit that kept the file the
    // same size (a one-letter rename, `'a'` → `'b'`, a swapped operator) re-read the
    // bytes, found a key it had seen, and served the previous module until something
    // else rebuilt the map. A cache may be stale only when the file is unchanged.
    // The tree compiling: an app island carries its app in the manifest, a package
    // island does not (a package is mounted by its hosts). Two trees may each ship a
    // `Button`, so the compile must ask for ITS tree's cabins, not every cabin there is.
    const app = typeof island.app === 'string' && island.app !== '' ? island.app : null
    const cabins = cabinSources(rootDir, manifest, app)
    // The homes with no record (`record: 'none'`) and the defaults they DECLARE, so the
    // compiler can say when a template read will paint one arm on the server and another
    // in the browser (W_COMPILE_RECORDLESS_DEFAULT). A provider: the tree and the bridges
    // both move on reload, and a captured object would answer for the boot's tree forever.
    // It joins the cache key for the same reason the cabin signature does — a default this
    // pass cannot see is a warning nobody re-emits after an edit.
    const homes = typeof recordlessHomes === 'function' ? recordlessHomes() : recordlessHomes
    const homesKey = homes && Object.keys(homes).length > 0 ? JSON.stringify(homes) : ''
    const key = `${feature}/${name}@${mtimeMs(file)}:${cabinSignature(rootDir, manifest, app)}:${sourcemap ? 'map' : 'plain'}:${homesKey}`
    if (islandCache.has(key)) return islandCache.get(key)
    const result = compileIslandFile(source, {
      mode: 'csr',
      fineGrained: true,
      name,
      cabins,
      extensions,
      sourcemap,
      sourceFile: island.file,
      fileName: `${name}.mjs`,
      recordlessHomes: homes,
    })
    // Compile-time warnings are the author's, not the server's: logged once per cached
    // compile (the cache key includes the mtime, so a fix silences the next one). An
    // `<Image>` without `alt` is the case this exists for — the page still serves.
    for (const warning of result.warnings || []) {
      log.log(`[loomor] ${warning.file || island.file || name}: ${warning.message}`)
    }
    // Relative imports resolve against the island's own folder, in URL space. A
    // project island lives under `/features/**`; a package island's sibling is a
    // real file in `node_modules/<pkg>/…`, served at `/vendor/<pkg>/…`.
    // Either way the base comes from the manifest path — never from `feature`.
    const code = rewriteSpecifiers(result.code, islandBaseUrl(island), runtimeFiles)
    const asset = { code, map: result.map || null }
    islandCache.set(key, asset)
    return asset
  }

  /** The scan's entry for an island name, spoken bare in a page's markup. @private */
  function islandEntry(name: any) {
    const islands = manifest.islands || {}
    const bare = islands[name]
    if (bare) return bare
    return Object.values<any>(islands).find((entry) => entry?.name === name) || null
  }

  /**
   * One page's islands, bundled — the URL `loomor build` writes.
   *
   * The island list is the page's own markup plus its layouts, read the same way the
   * entry generator reads it (`pageMarkers` over `applyLayouts`), so dev and build agree
   * about what a page mounts. The bundle is cached against every island's mtime, so an
   * edit to one island rebuilds it and an untouched page answers from memory.
   * @private
   */
  async function pageBundle(slug: any): Promise<string | null> {
    const url = `/islands/bundles/${slug}.mjs`
    const page = (manifest.pages || []).find((candidate: any) => bundleUrlFor(candidate.route) === url)
    if (!page) return null
    const htmlFile = join(rootDir, page.root, page.htmlFile)
    if (!existsSync(htmlFile)) return null
    const html = applyLayouts(await readFile(htmlFile, 'utf8'), {
      rootDir,
      appRoot: page.root,
      layoutDirs: layoutDirsFor(page),
      render: false,
    })
    const names: string[] = []
    for (const marker of pageMarkers(html)) if (!names.includes(marker.name)) names.push(marker.name)

    const modules: { name: string, code: string }[] = []
    const stamps: string[] = []
    for (const name of names) {
      const island = islandEntry(name)
      if (!island?.file) continue
      const asset = await islandModule(island.feature, name)
      if (!asset) continue
      modules.push({ name, code: asset.code })
      stamps.push(`${name}@${mtimeMs(join(rootDir, island.file))}`)
    }
    if (modules.length === 0) return null

    const signature = stamps.join('|')
    const cached = bundleCache.get(slug)
    if (cached && cached.signature === signature) return cached.code
    const { code } = bundleIslandModules(modules)
    bundleCache.set(slug, { signature, code })
    return code
  }

  /** The runtime module a `/runtime/*` URL names, or null. Static, not compiled. @private */
  function runtimeFile(pathname: any) {
    if (!pathname.startsWith(`${RUNTIME_URL}/`)) return null
    const wanted = pathname.slice(RUNTIME_URL.length + 1)
    if (POSIX_TRAVERSAL.test(wanted)) return null
    const file = join(RUNTIME_DIR, wanted)
    return existsSync(file) && statSync(file).isFile() ? file : null
  }

  /**
   * The module source a framework URL names — an island (compiled here), a project
   * source, or the generated entry standing in for one nobody wrote — with its
   * specifiers already rewritten into URLs a browser can follow.
   *
   * The dev server replies with this text, and rewriting here (rather than in the
   * HTTP path) is what keeps a module's imports identical to the text a source map
   * describes.
   *
   * `null` means "not a framework URL I can answer", which the caller turns into
   * its own 404.
   * @private
   * @returns {Promise<{ code: string, map?: object|null, generated?: boolean }|null>}
   */
  async function moduleFor(pathname: any) {
    const rewrite = (code: any, relDir: any) => rewriteSpecifiers(code, relDir, runtimeFiles)

    // `/islands/bundles/<page>.mjs` — the page's islands as one module, which is what
    // `loomor build` writes (compiler/pageBundle.js). Dev serves the same URL from the
    // same bundler so a page loaded in dev and a page loaded from `dist` ask for the same
    // thing; without it the entry's first bundle import would 404 on every page.
    const bundle = BUNDLE_URL.exec(pathname)
    if (bundle) {
      // When source maps are on, the entry uses the per-island URLs: each carries its own
      // map, and the bundle has none.
      if (skipBundles) return null
      const asset = await pageBundle(bundle[1])
      return asset ? { code: asset } : null
    }

    // `/vendor/<pkg>/<path>` — a package's own module. Its files are real files in
    // `node_modules`, but a bridge or a helper reached from an island imports its
    // siblings relatively and the runtime by bare specifier, so JS is COMPILED here
    // exactly like a project source: copied verbatim, it would reach the browser with
    // imports no origin can resolve. Non-code (fonts, images) never gets
    // here — `handle` sends those as files before asking for a module.
    if (pathname.startsWith(`${VENDOR_URL}/`) && /\.(?:m?js)$/.test(pathname)) {
      const file = vendorFile(pathname)
      if (!file) return null
      return { code: rewrite(await readFile(file, 'utf8'), posix.dirname(pathname.slice(1))) }
    }

    const island = ISLAND_URL.exec(pathname)
    if (island) {
      const asset = await islandModule(island[1], island[2])
      if (asset === null) return null
      // islandModule already rewrote its own specifiers against the island dir.
      return asset
    }
    if (pathname.startsWith(`${UTILS_URL}/`)) {
      const relInUtils = pathname.slice(UTILS_URL.length + 1)
      if (POSIX_TRAVERSAL.test(relInUtils)) return null
      const file = join(UTILS_DIR, relInUtils)
      if (!existsSync(file) || !statSync(file).isFile()) return null
      // Rewriting is relative to the utils directory so a helper importing a sibling
      // (`./rules.js`) lands on `/utils/rules.js`, never in the project's packages tree.
      // Compacted AFTER the rewrite, never before: this is the same packaging `serve`
      // applies to `/runtime/*` (F28), and the rewritten specifiers are what the browser
      // follows — compacting first would feed the rewriter a printer's output.
      const code = rewrite(await readFile(file, 'utf8'), posix.dirname(join(UTILS_URL.slice(1), relInUtils)))
      return { code: compactRuntime ? compactRuntimeModule(file, code) : code }
    }
    if (!SOURCE_URL.test(pathname)) return null
    const relInPackages = pathname.replace(/^\//, '')
    if (POSIX_TRAVERSAL.test(relInPackages)) return null
    const relDir = posix.dirname(relInPackages)
    // A tree's sources are root-relative (`apps/admin/…`), so they are read from the
    // project root.
    //
    // `/features/…` AND `/shared/…` are ONE URL space per front, so both
    // are read from the trees this front serves — the app first and the core as the gap
    // filler, the same order as `sharedAsset` and island-name resolution. Without this an
    // app's `features/cart/logic/suggestions.js` or `shared/logic/admin-format.js` module
    // is a 404 and every island importing it fails to hydrate, even though the file
    // exists and wiring said the marker resolves.
    // `/shared/…` addresses a tree's shared ROOT (`<tree>/shared` for every tree);
    // `/features/…` addresses `<tree>/features`.
    const insideShared = relInPackages.startsWith('shared/')
    const served = treeRoots()
      .map((tree) => (insideShared
        ? join(tree.sharedDir, relInPackages.slice('shared/'.length))
        : join(tree.dir, relInPackages)))
      .find((candidate: any) => existsSync(candidate) && statSync(candidate).isFile() && !isPrivate(candidate))
    const file = served ?? (relInPackages.startsWith('apps/')
      ? join(rootDir, relInPackages)
      : join(rootDir, relInPackages))
    // A record is read by the model, never fetched by a URL — including when the tree
    // the URL names happens to contain it (see `closedRoots`).
    if (isPrivate(file)) return null
    if (existsSync(file) && statSync(file).isFile()) {
      return { code: rewrite(await readFile(file, 'utf8'), relDir) }
    }
    const entry = ENTRY_URL.exec(relInPackages)
    const generated = entry && (entryCache.get(relInPackages)
      ?? generateEntrySource({ manifest, rootDir, feature: entry[1], bundles: !skipBundles }))
    if (generated === null || generated === undefined || generated === false) return null
    entryCache.set(relInPackages, generated)
    log.log(`[loomor] entry generated from the manifest (no hand-written override): ${pathname}`)
    const entryCode = rewrite(generated, relDir)
    return {
      code: entryCode,
      map: sourcemap ? identitySourceMap(pathname, entryCode) : null,
      generated: true,
    }
  }

  async function handle(req: any, res: any, pathname: any) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false

    // BEFORE the source handler: `/features/<f>/assets/**` is also under `/features/`,
    // and a PNG served as a rewritten module is worse than a 404.
    const asset = featureAsset(pathname)
    if (asset) {
      await sendFile(res, asset, 200, req)
      return true
    }

    const shared = sharedAsset(pathname)
    if (shared) {
      await sendFile(res, shared, 200, req)
      return true
    }

    const project = projectAsset(pathname)
    if (project) {
      await sendFile(res, project, 200, req)
      return true
    }

    if (pathname === '/runtime/boot-guard.js' || pathname === '/runtime/nav-claim.js') {
      const script = pathname === '/runtime/boot-guard.js' ? BOOT_GUARD_JS : NAV_CLAIM_JS
      const body = sourcemap
        ? `${script}\n${inlineSourceMapComment(identitySourceMap(pathname, script))}`
        : script
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'content-length': String(Buffer.byteLength(body)), 'cache-control': 'no-cache' })
      res.end(req.method === 'HEAD' ? undefined : body)
      return true
    }

    const runtime = runtimeFile(pathname)
    if (runtime) {
      // `serve` ships the framework's own graph COMPACTED (F28): 487.4 KB raw / 153.6 KB
      // gzip of `/runtime/*` as `tsc` writes it is 173.8 KB / 55.5 KB compacted, and every
      // route pays it on its first load. `dev` keeps the authored bytes — these modules are
      // read in a debugger, and only a production process ships them.
      await sendFile(res, runtime, 200, req, 'no-cache', compactRuntime)
      return true
    }

    // A package's JS is a MODULE (compiled above, so its imports are URLs); its other
    // files are bytes and go out as they sit on disk.
    if (!/\.(?:m?js)$/.test(pathname)) {
      const vendor = vendorFile(pathname)
      if (vendor) {
        await sendFile(res, vendor, 200, req)
        return true
      }
    }

    const module = await moduleFor(pathname)
    if (module === null) return false
    // An inline map keeps the module a single fetch (the server owns these URLs
    // already); it is appended AFTER the last code line, so no mapping shifts.
    let code = module.code
    // The reporter rides on the island modules (dev only). Appending it AFTER the
    // last code line keeps every mapping and every byte above it untouched, and the
    // page's own HTML stays what `loomor build` writes — parity is not negotiable
    // for a dev convenience (row 61). It goes BEFORE the inline map comment, which
    // is only honoured at the end of the module.
    if (errorReporter && ISLAND_URL.test(pathname)) code += `\nimport ${JSON.stringify(ERROR_REPORTER_URL)}`
    const body = module.map ? `${code}\n${inlineSourceMapComment(module.map)}` : code
    // A compiled module is the PAGE's situation, not a file's: the bytes are the
    // compiler's output, so there is no `<mtimeMs>-<size>` to stat — the tag is the hash
    // of exactly what is about to be sent, and it changes whenever the source does, so a
    // stale module cannot be reused under it. `no-cache` (not `no-store`) is the same
    // bargain every other dev response makes: the browser keeps the module and lets the
    // reload ask "changed?", instead of downloading the graph again on every navigation.
    // Without a header at all this route was the one hole in that policy — the browser was
    // free to heuristically reuse a module the recompile had already replaced.
    const etag = `W/"${createHash('md5').update(body).digest('base64url')}"`
    if (req.headers?.['if-none-match'] === etag) {
      res.writeHead(304, { 'content-type': MIME['.js'], 'cache-control': 'no-cache', etag })
      return res.end()
    }
    res.writeHead(200, { 'content-type': MIME['.js'], 'cache-control': 'no-cache', etag })
    res.end(body)
    return true
  }

  return { handle, islandModule, moduleFor, runtimeFile, featureAsset, sharedAsset, vendorFile }
}

/**
 * Boot a Loomor dev server for one project.
 *
 * @param {object} [options]
 * @param {string} [options.rootDir=process.cwd()] - Project root (holds `loomor.config.js`)
 * @param {object} [options.config] - Pre-loaded config (otherwise read from rootDir)
 * @param {number} [options.port] - Port (otherwise LOOMOR_PORT, config.dev.port, 3000)
 * @param {string} [options.host='127.0.0.1']
 * @param {{log: Function, error: Function}} [options.log] - Console replacement (tests)
 * @returns {Promise<{ server, port, url, manifest, wiring, routes, listen, close }>}
 */
export async function createDevServer(options: any = {}) {
  const rootDir = options.rootDir || process.cwd()
  // An edit is the next request's truth — including the modules a page loader imports,
  // which the loader's own file key never reached. The hook must be in
  // place BEFORE the first loader runs, so it is installed here at boot rather than on
  // the render path, and `startDevServer` prints what it bought on this runtime.
  const fresh = installFreshImports(rootDir)
  // The framework serves its OWN modules over /runtime and /utils. If one of them
  // imports a file those roots do not cover, every island on every page 404s at
  // hydration while SSR looks healthy — so the boot refuses to start.
  assertFrameworkModuleGraph()
  // The project's `.env` BEFORE its config: `loomor.config.js` is ordinary JS and reads
  // the environment (`backend.origin` is the one deployment address that cannot be a
  // placeholder), so a key written in `.env` has to be visible when the config module
  // evaluates. Node's `loadEnvFile` never overwrites a value the shell already set, so
  // the deployment's environment still wins.
  loadProjectEnv(rootDir)
  const config = options.config || await loadProjectConfig(rootDir)
  const extensions = createExtensionHost(config.compiler?.extensions)
  // Watch mode is the default in dev (a data edit takes effect on the next
  // request); `dev.reload: false` turns it off, and the watcher is always shut
  // down with the server so a harness's temp tree cannot be pinned by a handle.
  const dev = config.dev || {}
  // F39: the credential a `read: 'owner'` record demands. Resolved ONCE at boot, like the
  // project's other server-side secret (`session.secret`), and never re-read per request.
  const readToken = config.bridges?.ownerToken
  const log = { log: console.log, error: console.error, ...(options.log || {}) }
  // The overlay REFINED the config before this line ran, so the only way to see it is to say it.
  // A machine-local file that changes a port or a backend origin and prints nothing is a run nobody
  // can explain from its output (`localOverlayOf`; refused shapes throw instead, in the loader).
  const overlay = localOverlayOf(config)
  if (overlay) {
    log.log(`[loomor config] ${overlay.overlay} applied over ${overlay.base ?? 'the defaults'} — ` +
      'a local overlay: it was not committed, so this run is not what a clean checkout boots')
  }
  // The project's own env, before anything reads a key from it: the
  // framework starts the process, so the framework honours the project's `.env`.
  loadProjectEnv(rootDir)

  // Keyed without the extension: the compiler emits `loomor/runtime/Bridge`, not
  // `…/Bridge.js`, and the lookup must not care how the file is spelled on disk.
  // Scanning happens ONCE, at boot — the manifest this server serves
  // is also the manifest every verdict below is measured against.
  // ONE tree, one selection per process: when the project declares
  // `fronts`, everything below (routes, sitemap, 404, wiring, dead-page verdict)
  // measures ONLY this front's pages, and only the islands and bridges those pages
  // can reach. Cabins stay whole — they are compile-time includes,
  // not separately addressable units.
  const tree = scanProject({ rootDir, config, extensions, hostedOnly: options.hostedOnly ? options.front : null })
  const selection = selectFront({ manifest: tree, config, front: options.front, hostedOnly: options.hostedOnly })
  let manifest = selection.manifest
  const selectedFront = selection.front
  // The stylesheet THIS front compiles: the front's own entry unless the project
  // declared one. Resolved once, because `reload` recompiles it and a second resolution
  // could name a different file than the boot compile served.
  const tailwind = tailwindOptionsFor(selectedFront, config, manifest)
  // The record folder THIS process boots: the front's own when declared, else the
  // project's. Fixed for the life of the server — a reload re-scans the tree, not the
  // config, so the folder cannot change under an open session.
  const dataDir = options.dataDir || dataDirFor(selectedFront, tree)
  // An embedder (a parity harness, a fixture runner) may point the dev-only layer at a
  // folder that does not exist to say "no fixtures this run". Production never reads it,
  // and the default is still the app's own `__mocks`.
  const mocksDir = options.mocksDir || mocksDirFor(selectedFront, tree)
  /**
   * The folders NO URL may answer from: the derived record folders (`privateDirsFor`) PLUS
   * the two this process actually boots from.
   *
   * A declared record folder is a legal place for records (`apps/<app>/__data` is the
   * default, not the rule), and the docblock on `closedRoots` promises a declared folder
   * "beats the tree, wherever the project put it" — but only the DERIVED paths were closed,
   * so an embedder that moved its records inside a served tree (`dataDir:
   * 'apps/app/shared/data'`) had them answered at `/shared/data/session.json` with a 200.
   * Both options are resolved against the project root by the same `createFrameworkUrls`
   * this list is passed to.
   * @private
   */
  const privateDirs = [...new Set([...privateDirsFor(tree, config), dataDir, mocksDir])]
  // The front this process renders for: every request snapshot is scoped by it, so a
  // write addressed to a SIBLING front's namespace cannot paint a page here — the
  // client reads its own namespace, and the first paint must agree with it
  // (`paintsRequest` in cli/projectModel.ts).
  const frontName = selectedFront?.name ?? null
  const apiBase = apiBaseOf(config)
  // Where a SIBLING front lives, for a cross-front link: published on the page manifest so the
  // front's own pages can be absolute on any origin, in dev and in the artifact alike. Read from
  // the selection this process already made, never the config a second time.
  const fronts = frontMapOf(selection.fronts)
  // The session cookie THIS front writes, resolved and validated at boot:
  // a project that names a session cookie without a secret, or scopes it to a domain its
  // fronts are not inside, refuses here rather than at the first request that mints one.
  const session = resolveSessionOptions(config, frontName)
  /**
   * Routes already told that a loader declares `set-cookie` the LEGACY way.
   *
   * Once per route, not once per render: the line is a nudge toward `cookies.set`, and a
   * dev log that repeats it on every request is noise an author learns to ignore.
   * @private
   */
  const legacyCookieNoted = new Set<string>()
  /** Say ONCE, per route, that a loader builds its own `set-cookie` line. @private */
  function noteLegacyCookieHeader(route: string) {
    if (legacyCookieNoted.has(route)) return
    legacyCookieNoted.add(route)
    log.log?.(`[loomor dev] '${route}' declares 'set-cookie' with setHeader(...): the same line ` +
      "is one call on the loader's jar now — cookies.session.set(value) for the signed session, " +
      'cookies.set(name, value, options) for any other cookie')
  }
  // A zero-page scan is never the tree the developer meant to serve — it is a
  // wrong --dir, an empty checkout, or a naming convention the scan no longer
  // matches (the .page→.html migration made stale long-running servers produce
  // exactly this). Serving "fine" with every URL a 404 hides the cause, so the
  // boot says it as loudly as it can.
  if (manifest.pages.length === 0) {
    log.error(`[loomor] ✖ THE SCAN FOUND NO PAGES in ${rootDir} — every URL will 404. ` +
      `Is this the right project dir? Pages are every .html file under apps/<app>/features/*/pages/.`)
  }
  const context = { rootDir, config, manifest, log }

  // Declarations are generated at boot and on the watcher's re-scan (row 57), so
  // the editor sees the same tree the dev server serves. A typegen failure is a
  // project error worth seeing, but it must not stop a working dev server: the
  // build is the gate that fails loudly, dev reports and continues.
  const refreshTypes = () => {
    // Opt-in in dev: a build always generates unless explicitly disabled, but a
    // dev boot should not contend with a concurrent build over `.loomor/types`.
    if (config.types?.enabled !== true) return
    try {
      generateProjectTypes({
        rootDir,
        manifest,
        outDir: config.types?.outDir || '.loomor/types',
        dataDir,
      })
    } catch (error: any) {
      log.error(`[loomor] type generation failed: ${error.message}`)
    }
  }
  refreshTypes()

  // ── The project's data side ────────────────────────────────
  // Read from the tree at boot: `data/<bridgeId>.json`, the bridge registry and
  // each feature's `services/*.service.js`. Nothing global, nothing per request —
  // the same manifest every verdict below is measured against.
  // The record-events stream: a page that is already open hears about
  // a record somebody ELSE changed — another user, another device, a feature service
  // — and re-reads it. The hub is published on every accepted write below.
  //
  // `dev.bridgeEvents` is the SAME declaration `serve` mounts (`serve.bridgeEvents`,
  // read by the same `bridgeEventOptions`), so a development deployment that runs
  // more than one `loomor dev` process — a second front, a teammate's instance
  // pointed at the same data — fans out instead of leaving half the open tabs stale.
  const bridgeOptions = bridgeEventOptions(config, 'dev')
  const bridgeEvents = createBridgeEventHub(bridgeOptions)
  if (bridgeOptions.relay) {
    log.log(`[loomor] record stream: fanning out across instances (instance ${bridgeEvents.instanceId})`)
  }
  // `dev.mocks: false` is the switch from "a fixture stands in for the backend" to
  // "the backend is live": the model then boots exactly what `serve` boots, so a page
  // paints the record that ships and a stale fixture cannot hide a drifted one. The
  // folder is still resolved above (a reload and `doctor` keep naming it) — only the
  // layer that READS it is off.
  const devMocks = devMocksOf(config)
  if (!devMocks) {
    log.log(`[loomor] dev mocks: OFF (dev.mocks: false) — records boot from ${dataDir}, not ${mocksDir}`)
  }
  const model = await loadProjectModel({ rootDir, config, manifest, treeManifest: tree, dataDir, mocksDir, log,
    mode: devMocks ? 'dev' : 'production', onRecordWritten: bridgeEvents.publish })
  /**
   * What a template can READ and the server can never FIND: every home the tree declares
   * `record: 'none'`, paired with the `state` it declares.
   *
   * The pair is the one fact the compiler cannot derive on its own — the record is the
   * CALLER's (a visitor's session), so there is no file and no snapshot, while the
   * browser hydrates from the declared default. A template read of such a home paints one
   * arm on the server and another in the browser unless that default IS the empty paint
   * (loomor-space F5: `{ blockId: 'b3' }` painted "no block selected" vs the block).
   *
   * The defaults come from the LIVE bridge's own `defaults()` — the schema, never the live
   * values — so the warning is the home's own declaration and not a second reader of its
   * file. A provider, because a reload re-scans the tree and re-seeds the bridges.
   * @private
   */
  const recordlessHomes = () => {
    const homes: Record<string, any> = {}
    for (const bridge of manifest.bridges || []) {
      if (bridge.record !== 'none') continue
      const api: any = (model as any).bridges.get(bridge.id)
      const declared = typeof api?.defaults === 'function' ? api.defaults() : null
      if (declared && typeof declared === 'object') homes[bridge.id] = declared
    }
    return homes
  }
  // The app's own backend sees the project's data side: a feature service claims an
  // endpoint entirely, and an app that owns a record contract ("the
  // backend validates") validates in its service and then persists
  // through `ctx.model.write`, which still applies the Bridge's own rules. Reachable
  // from `boot(ctx)` too, so app-side work once at boot has the same surface.
  ;(context as any).model = model
  // A service that writes a record through `ctx.model.write` is announced by that
  // write; one that keeps its own store announces with `ctx.bridgeEvents.publish`.
  ;(context as any).bridgeEvents = bridgeEvents
  // The front, not only its narrowed manifest: a feature without a page here may still
  // own a service, and booting a sibling's service mounts a route that cannot serve
  // this front.
  const services = await loadFeatureServices({ rootDir, manifest, log, front: selectedFront, project: tree })
  for (const boot of services.boot) await boot(context)

  // ── Dead-page verdict (dev only) ────────────────────────────
  // `generateEntries: true` is the other half of the Remix model: an entry nobody
  // wrote is served from the manifest, so the sweep validates what a request runs.
  let wiring = await checkProjectWiring({ manifest, rootDir, generateEntries: true })
  let wiringByRoute = new Map(wiring.pages.map((page) => [page.route, page]))
  const reported = new Set<any>()
  // ── A page the manifest lists but the tree no longer has ──────────────────
  //
  // Moving or deleting a page does not always reload cleanly: a re-scan can fail
  // while the tree is briefly invalid, and the server then keeps the LAST good
  // manifest — which points at files that no longer exist. Every request for those
  // routes used to die inside the renderer with a bare ENOENT stack, so one move
  // looked like "the whole server is broken". The missing file IS the explanation,
  // so it is reported as itself, once per file.
  const reportedMissing = new Set<string>()
  const missingPageFile = (page: any) => {
    if (!page?.htmlFile) return null
    const file = join(rootDir, page.root, String(page.htmlFile))
    return existsSync(file) ? null : file
  }
  const reportMissingPage = (page: any) => {
    const file = missingPageFile(page)
    if (!file) return null
    if (!reportedMissing.has(file)) {
      reportedMissing.add(file)
      log.error(
        `[loomor] PAGE FILE MISSING: route '${page.route}' is backed by '${page.htmlFile}', ` +
        `which no longer exists. The manifest is stale (the page was moved or deleted while the ` +
        `last reload failed). Restore the file, or restart \`loomor dev\` once the tree is valid.`,
      )
    }
    return file
  }
  const reportDeadWiring = (page: any) => {
    const checked = wiringByRoute.get(page.route)
    if (!checked || checked.problems.length === 0 || reported.has(page.route)) return
    reported.add(page.route)
    logWiringProblems(checked, `GET ${page.route}`)
  }

  // ── Tailwind ───────────────────────────────────────────────────
  if (tailwind) {
    try {
      await compileTailwind(rootDir, tailwind, log, declaredPackages(manifest, config))
      log.log(`[loomor] tailwind: compiled ${tailwind.url}`)
    } catch (error: any) {
      log.error(`[loomor] tailwind compile FAILED: ${error.message}`)
    }
  }

  // ── Manifest routes, most specific first ────────────────────────────────
  /** Longest-static-first ordering (see routeScore). @private */
  const sortRoutes = (from: any) => [...from.pages].sort((a, b) => {
    const sa = routeScore(a.route)
    const sb = routeScore(b.route)
    // A catch-all pattern is asked LAST (see routeScore), then the most specific one.
    return sa.catchAll - sb.catchAll || sb.static - sa.static || sb.length - sa.length || a.route.localeCompare(b.route)
  })
  let routes = sortRoutes(manifest)

  // URL → module for the URLs the compiler writes, answered in ONE place.
  // Source maps (row 61): `sourcemaps` is resolved per consumer by
  // `resolveSourcemap` — `auto` is ON here (a dev stack is read by a human) and OFF
  // in `serve`. `loomor build` writes static HTML, so it never asks.
  const sourcemap = resolveSourcemap(config.sourcemaps, 'dev')
  // `errorReporter` is dev-only: the reporter posts to `/__loomor/error`, which only
  // this server answers, so the modules it serves carry the import and a build's
  // modules do not.
  let frameworkUrls = createFrameworkUrls({ rootDir, manifest, log, extensions, sourcemap, errorReporter: true, privateDirs, recordlessHomes })

  // ── Watch mode: an edit is the next request's truth ──────────
  //
  // The model is read from the tree at boot, which in dev means an edit to a data
  // file or a bridge sits invisible until a restart. So the project's DATA and its
  // DECLARATIONS are watched, and a change rebuilds both halves of what the server
  // serves: the manifest (pages/islands/`urlProps` — the islands' own URL-query
  // seeds) and the model's snapshots. Nothing else is re-derived by hand: re-running
  // the same scan the boot ran is what keeps a reload and a fresh process equal.
  //
  // Writes are NOT touched: a session's cart survives an edit to the catalog, which
  // is what the write store already means (a write outranks the file).
  // ── Live reload (dev only): open pages subscribe, the server publishes ──────
  // One outcome per reload attempt: `reload` (the tree is valid again — refresh) or
  // `reload-error` (the edit did not take; the page says WHY, because the server
  // log is not where the developer is looking). Writes and bridge APIs never touch
  // this channel — it carries build truth, not data.
  //
  // It rides the record stream (`bridgeEvents.emit`) rather than a stream of its own:
  // the page is already connected there for its bridges, and a browser's six
  // connections per origin are per PAGE, so a second one per purpose left a developer
  // with two tabs before every further request to this origin queued behind the open
  // streams (see `reloadClientModule`).
  const broadcast = (event: any, payload: any) => { bridgeEvents.emit(event, payload) }

  const reload = async () => {
    manifest = selectFront({ manifest: scanProject({ rootDir, config, extensions, hostedOnly: options.hostedOnly ? options.front : null }), config, front: options.front, hostedOnly: options.hostedOnly }).manifest
    context.manifest = manifest
    refreshTypes()
    wiring = await checkProjectWiring({ manifest, rootDir, generateEntries: true })
    wiringByRoute = new Map(wiring.pages.map((page) => [page.route, page]))
    reported.clear()
    // A file that went missing once may be moved again after being restored.
    reportedMissing.clear()
    routes = sortRoutes(manifest)
    // The trees may have changed with the tree itself: a new app folder is a new
    // source root, and a retired one must stop producing reloads.
    syncWatchers()
    frameworkUrls = createFrameworkUrls({ rootDir, manifest, log, extensions, sourcemap, errorReporter: true, privateDirs, recordlessHomes })
    // The stylesheet is compiled FROM the sources, so it goes stale the moment an
    // island introduces a utility the last compile never saw: a freshly added
    // `lg:grid-cols-5` has no rule, the element falls back to its old
    // `sm:grid-cols-2`, and the footer quietly renders two columns. Boot compiles
    // once, so a reload must recompile for the same reason it re-scans
    // the manifest. A Tailwind failure is the stylesheet's own problem and must
    // NOT take the manifest/model rebuild down with it (the reload it would abort
    // is the half that is working).
    // The DECLARATION is read here (`dev.tailwind`), the resolved object is what compiles:
    // they answer null together, and this is the module's own use of the key the
    // configuration page documents (`dev.tailwind`).
    if (dev.tailwind) {
      try {
        await compileTailwind(rootDir, tailwindOptionsFor(selectedFront, config, manifest), log, declaredPackages(manifest, config))
      } catch (error: any) {
        log.error(`[loomor] tailwind recompile FAILED: ${error.message}`)
      }
    }
    return { routes: routes.length, ...(await model.reload()) }
  }

  /**
   * Watch dirs → one debounced rebuild. `fs.watch` fires per file event, and one
   * editor save is routinely several (write + rename + attributes), so the burst is
   * collapsed into a single rebuild; a rebuild is debounced, not dropped.
   * @private
   */
  /**
   * The directories watch mode listens to, derived from the TREES the manifest serves.
   *
   * The list used to be spelled with hard-coded folder names, and any tree that spelled
   * them differently made that a silent lie: `existsSync` dropped every missing entry,
   * and the one directory left could be the data folder — so an edit to an island, a
   * bridge, a layout or a cabin produced no reload at all and the run kept serving the
   * tree it booted with. The source of truth is therefore the same one every other path
   * reader uses: `page.app` names the tree, and `servedTrees()` turns those names into
   * the folders this front reads.
   *
   * Within a tree there are exactly TWO roots, and they are the two the tree is made
   * of: `features/` (pages, islands, logic, services) and the whole `shared/` root.
   * `shared/` is watched WHOLE on purpose — `bridges/` (a snapshot), `layout/` (every
   * page that names it), `islands/` (a region no route family owns), `logic/` and
   * `utils/` (inlined into SSR and served as modules), `styles/` (Tailwind's own
   * input) and `cabins/` are all read by a render, and a list that named four of them
   * was already missing two. A subfolder the tree grows is a sourced folder by
   * default, not one somebody has to remember to add here.
   *
   * A trees' own `cabins/` folder is added beside `features/` and `shared/`; one inside
   * `shared/` is already covered, and a root contained by another watched root is
   * dropped so one save does not fire two events.
   * @private
   */
  /**
   * The folder a watch can be installed on for `dir`: `dir` itself when it exists, else its
   * nearest existing ancestor.
   *
   * A record folder need not exist yet. `loomor snapshot` is what CREATES
   * `apps/<app>/__data` — a project's first pull happens while a dev server is already
   * running — and a watch can only be installed on a path that exists, so filtering the
   * list by `existsSync` silently dropped the one folder a pull is about to write. Measured
   * on a field project: the pull wrote three files, the running server kept serving the tree
   * it booted with, and only a restart believed them (loomor-space F9). The app folder one
   * level in always exists when pages come from it, so the watch is installed there and the
   * folder is covered from the moment it appears.
   *
   * Three places are refused as anchors, whoever declares the folder (`dataDir` or
   * `mocksDir`), because a watch is only worth installing where an edit is the project's
   * business:
   * - the project root — a watch there covers `node_modules` and every app's tree;
   * - anything outside the project — a declared folder that points elsewhere is not this
   *   server's to follow, and the walk must never climb out of the tree;
   * - anything inside `.loomor` — that folder holds the manifest and the compile cache, which
   *   THIS server writes while it watches, so an anchor there makes every rescan its own
   *   cause. Measured on the parity harness, whose dev server points `mocksDir` at a missing
   *   `./.loomor/__no_dev_mocks__`: the walk stopped on `.loomor`, `manifest.json` was
   *   rewritten on every reload, the page was never served, and the fetch died with
   *   ECONNRESET (that file went from 645 s to 74 s once the loop was gone).
   *
   * `null` says "no anchor" to the caller, which filters it out before the list is built.
   * @private
   */
  const stateRoot = resolve(rootDir, '.loomor')
  const insideProject = (path: string) => path.startsWith(`${rootDir}${sep}`)
  const watchRootFor = (dir: string): string | null => {
    let probe = resolve(dir)
    while (!existsSync(probe)) {
      const parent = dirname(probe)
      if (parent === probe) break
      probe = parent
    }
    if (!insideProject(probe)) return null
    if (probe === stateRoot || probe.startsWith(`${stateRoot}${sep}`)) return null
    return probe
  }
  const sourceDirs = () => {
    const candidates = [
      resolve(rootDir, dataDir),
      // The dev-only mocks (ladder) are SOURCES like a data file is: an
      // edited fixture must reach the open page without a restart.
      resolve(rootDir, mocksDir),
      ...servedTrees({ rootDir, manifest }).flatMap((tree) => [
        join(tree.dir, 'features'),
        tree.sharedDir,
        // The tree's cabins root; one inside a tree is already covered above, and the
        // containment filter below drops the duplicate.
        join(tree.dir, 'cabins'),
      ]),
    ]
    // What exists is watched EXACTLY: the list a caller reads names the folders the server
    // really watches, and a root inside another watched root would report one save twice.
    const present = [...new Set(candidates.filter((dir) => existsSync(dir)))]
    // A declared folder that does not exist yet is watched through its nearest existing
    // ancestor instead of being dropped. A watch can only be installed on a path that
    // exists, and the folder a project's FIRST `loomor snapshot` creates —
    // `apps/<app>/__data` — is one of these: without the anchor the pull wrote its records
    // into a folder nobody was watching, and the running server kept serving the tree it
    // booted with until a restart (loomor-space F9, measured). The anchor is an ANCHOR, not
    // a replacement: the precise roots stay, so the list still says what it always said.
    const anchors = [...new Set([resolve(rootDir, dataDir), resolve(rootDir, mocksDir)]
      .filter((dir) => !existsSync(dir))
      .map((dir) => watchRootFor(dir)))]
      .filter((dir): dir is string => typeof dir === 'string' && existsSync(dir))
    const dirs = [...new Set([...present, ...anchors])]
    return dirs.filter((dir) => !present.some((other) => other !== dir && dir.startsWith(`${other}${sep}`)))
  }
  // Empty when watching is disabled: this list is what the server actually watches,
  // and a caller (or a test) reads it to know which of the two modes it got.
  let watchedDirs: string[] = []
  const watchers: any[] = []
  let watchedSignature = ''
  let rebuildTimer: any = null
  let schedule = (_filename: any) => { /* installed below when watching is on */ }
  if (dev.reload !== false) {
    let pending: any[] = []
    // Collapsible via config (`dev.reloadDebounce`, default 60ms): a rebuild is
    // debounced, not dropped, so a save storm collapses into one reload.
    const reloadDebounce = Math.max(0, Number(dev.reloadDebounce ?? 60) || 0)
    schedule = (filename: any) => {
      pending.push(String(filename || ''))
      clearTimeout(rebuildTimer)
      rebuildTimer = setTimeout(async () => {
        const touched = [...new Set(pending)]
        pending = []
        try {
          const result = await reload()
          log.log(`[loomor] reload: ${touched.slice(0, 3).join(', ')}${touched.length > 3 ? ` (+${touched.length - 3})` : ''}` +
            ` — ${result.bridges} bridges${result.changed.length > 0 ? `, changed: ${result.changed.join(', ')}` : ''}`)
          // The frame names the files the watcher saw as well as the route count: the page
          // logs them before it refreshes, so a full load nobody asked for has an owner.
          broadcast('reload', { routes: result.routes, files: touched })
        } catch (error: any) {
          // A broken edit keeps the previous truth serving and says why: the point
          // of the message is the file and the error, not an empty 500.
          log.error(`[loomor] reload FAILED (still serving the previous data): ${error.message}`)
          broadcast('reload-error', { message: error.message })
        }
      }, reloadDebounce)
      if (typeof rebuildTimer.unref === 'function') rebuildTimer.unref()
    }
  }
  const closeWatchers = () => {
    for (const watcher of watchers) { try { watcher.close() } catch { /* already closed */ } }
    watchers.length = 0
  }
  /**
   * Keep the watch list equal to the trees the CURRENT manifest serves.
   *
   * A reload can add or retire a tree (a new app folder, a page removed), and a
   * watcher on a folder the tree no longer has is worse than none: it costs handles
   * and reloads for files nothing reads. Re-installing only when the set changed
   * keeps the common case (the same list) free of churn.
   * @private
   */
  const syncWatchers = () => {
    if (dev.reload === false) return watchedDirs
    const next = sourceDirs()
    const signature = next.slice().sort().join('\n')
    if (signature === watchedSignature) return watchedDirs
    closeWatchers()
    for (const dir of next) {
      try { watchers.push(watch(dir, { recursive: true }, (_event, filename) => schedule(filename))) }
      catch (error: any) { log.error(`[loomor] watch ${dir} failed: ${error.message}`) }
    }
    watchedSignature = signature
    watchedDirs = next
    return watchedDirs
  }
  syncWatchers()
  const stopWatchers = () => {
    clearTimeout(rebuildTimer)
    closeWatchers()
  }

  /**
   * The page a crashed render answers with (the SSR error boundary).
   *
   * It answers an HONEST 500 as a real page, and — in `dev` only — it puts the
   * failure ON the URL: the message, the route and the stack the developer needs,
   * where they are already looking, instead of sending them to a terminal that may
   * be scrolled away (or a second window). This is a dev server: the message is the
   * product. `loomor serve` keeps the opposite rule (serve.ts), because a production
   * origin must never hand its internals to a visitor.
   * @private
   */
  function errorPage(req: any, route?: any, error?: any) {
    const escape = (value: any) => String(value ?? '')
      .replace(/&/g, '&' + 'amp;').replace(/</g, '&' + 'lt;').replace(/>/g, '&' + 'gt;').replace(/"/g, '&' + 'quot;')
    const where = escape(route || req?.url || '/')
    // The first line is the message; everything after it is the stack. Named
    // separately so a browser page and a query both read the cause first.
    const raw = error ? String(error.stack || error.message || error) : ''
    const [firstLine, ...rest] = raw.split('\n')
    const stack = rest.join('\n').trim()
    return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>500 — server error</title>
<style>
  body { margin: 0; padding: 28px 32px; font: 14px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace; background: #1b1b1f; color: #e7e7ea; }
  h1 { margin: 0 0 4px; font-size: 18px; color: #ff8f8f; }
  p { margin: 0 0 12px; color: #a8a8b3; }
  code, pre { font: inherit; }
  pre { margin: 0; padding: 14px 16px; background: #26262c; border-left: 3px solid #ff8f8f; border-radius: 6px; white-space: pre-wrap; word-break: break-word; }
  details { margin-top: 12px; }
  summary { cursor: pointer; color: #a8a8b3; }
  .route { color: #ffd479; }
  .hint { margin-top: 14px; color: #7f7f8a; }
</style>
</head>
<body data-loomor-error="500">
  <h1>500 — Server error</h1>
  <p>Route <code class="route">${where}</code> failed while rendering on the server.</p>
  ${raw ? `<pre data-loomor-error-message>${escape(firstLine)}</pre>` : '<p>The server did not attach a message; read the server log.</p>'}
  ${stack ? `<details><summary>Stack trace</summary><pre>${escape(stack)}</pre></details>` : ''}
  <p class="hint">This detail is shown by <code>loomor dev</code> only — the same crash on <code>loomor serve</code> answers a generic 500.</p>
</body>
</html>
`
  }

  /**
   * The page whose FILE is gone, as opposed to a render that threw.
   *
   * Still an honest 500 — the manifest says this route is served and it cannot be —
   * but it carries the one fact the generic boundary cannot: WHICH page file
   * disappeared. No stack; the path is the project's own.
   * @private
   */
  function missingPageBody(page: any) {
    const escape = (value: any) => String(value ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>500 — page file missing</title></head>
<body data-loomor-error="500" data-loomor-missing-page="${escape(page.htmlFile)}">
  <h1>Page file missing</h1>
  <p>Route <code>${escape(page.route)}</code> is backed by <code>${escape(page.htmlFile)}</code>, which no longer exists.</p>
  <p>The dev server is still serving a manifest from before that file moved. Restore it, or restart <code>loomor dev</code> once the tree is valid.</p>
</body>
</html>
`
  }

  async function renderPage(page: any, res: any, { ctx, params = {}, status = 200, snapshots, headers: inherited }: any = {}) {
    const hookCtx = ctx || context
    const startedAt = Date.now()
    // The stale manifest case first: the renderer would throw ENOENT on the file,
    // and a stack trace does not say which page moved.
    if (reportMissingPage(page)) {
      res.writeHead(500, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(missingPageBody(page))
    }
    // URL query → island props/state, declared by the islands themselves
    // the server seeds them so first paint needs no client JS,
    // and the page props script carries the same map into hydration.
    let html
    // The loader's ONE writable response header: it never writes the
    // response, so a header it declares is collected here and merged into the answer
    // below — one place, so `dev` and `serve` cannot disagree about how it lands.
    //
    // A LIST per name, not a value: `set-cookie` is a header a correct answer may carry
    // more than once (a session plus a flag), and `name = value` kept only the last one —
    // the first cookie vanished before any library could help. `writeHead` writes a
    // `string[]` as repeated lines, which is what the header is for.
    //
    // `inherited` is what a loader that already answered DECLARED before it refused: this
    // render is the refusal's BODY (a front's own 404 or 500 page), so the two sets of
    // lines are one answer. Copied, never aliased: this render appends.
    const pageHeaders: Record<string, string[]> = inherited
      ? Object.fromEntries(Object.entries(inherited as Record<string, string[]>).map(([name, lines]) => [name, [...lines]]))
      : {}
    try {
      // Page Data Loader: runs server-side, BEFORE the render, and its
      // output becomes page-level props — so a soft navigation (which fetches this
      // same HTML) and a cold load see identical content with JS off.
      const request = pageRequestFor(hookCtx)
      const pageData = await runPageLoader({
        rootDir, page, params, url: hookCtx.url, request, session,
        onHeader: (name: string, value: string) => { (pageHeaders[name] ??= []).push(value) },
        onLegacyCookieHeader: () => noteLegacyCookieHeader(page.route),
      })
      // The ONE renderer (projectModel.renderRouteHTML): `loomor build` writes the
      // same ladder's output, so a served page and a built file cannot drift.
      html = renderRouteHTML({
        rootDir,
        manifest,
        page,
        params,
        pageData,
        url: hookCtx.url,
        bridges: snapshots || model.snapshotsForRequest({ front: frontName }),
        extensions,
        apiBase,
        fronts,
      })
    } catch (error: any) {
      // `redirect()` and `error()` are the loader's ANSWER, not a crash: dev
      // answers them exactly as production does — a status, and a `location` for a redirect —
      // so a page behaves here the way it will on the origin that serves it. Nothing is
      // rendered, nothing is cached, and no stack is printed: the loader decided.
      if (await sendPageDataAnswer(page, res, hookCtx.request, hookCtx, error, pageHeaders)) return
      // The boundary: the route, the report — all server-side. The client gets the honest
      // 500 above and none of this.
      //
      // A COMPILER failure is printed with its formatted block (code, file, line, caret)
      // instead of its stack: the stack of a validation failure is one line naming no
      // rule and no line number, which is exactly what the author needs and does not get.
      // Any other error keeps the stack it always had (project 09 F3).
      log.error(`[loomor] SSR FAILED for ${page.route}: ${failureReport(error, { stack: true })}`)
      res.writeHead(500, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(errorPage(hookCtx, page.route, error))
    }
    reportDeadWiring(page)
    // A rendered page REVALIDATES instead of re-downloading: the ETag is the hash
    // of the very bytes being sent, so a 304 can only mean "identical output".
    // Mutable data (`/api/*`, bridge writes) keeps `no-store`; only pages relax.
    // The page is the SAME bytes `loomor build` writes, plus exactly two
    // dev-only bytes the marker below names: the live-reload tag, and the
    // `<html data-loomor-dev="1">` attribute that lets the runtime boot the
    // DevTools overlay HERE and nowhere else (no third global).
    const finalHtml = `${html.replace(/<html\b/, `<html ${DEV_PAGE_MARKER}`)}${RELOAD_TAG}`
    const etag = `W/"${createHash('md5').update(finalHtml).digest('base64url')}"`
    // A 304 says "the bytes you hold are still these" — but a loader-declared header is
    // part of the ANSWER, and a replayed 304 would not carry it. So a render that declared
    // one always sends the body.
    if (Object.keys(pageHeaders).length === 0 && hookCtx.request?.headers?.['if-none-match'] === etag) {
      res.writeHead(304, { etag, 'cache-control': 'no-cache' })
      return res.end()
    }
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', etag, ...pageHeaders })
    // The page is the SAME bytes `loomor build` writes, plus exactly one dev-only
    // tag: the live-reload client. It rides AFTER the last line the build emits, so
    // parity stays a promise about the RENDER (the test strips this one tag).
    res.end(finalHtml)
    // A slow render in dev is a finding, not a mystery: the page names itself before
    // anyone opens a profiler. Threshold is high enough that only real outliers speak.
    if (Date.now() - startedAt > 500) {
      log.log(`[loomor] slow render: GET ${page.route} took ${Date.now() - startedAt}ms`)
    }
  }

  /**
   * Answer one client-side island error report: resolve the GENERATED position the
   * browser reported through the island's own map, log the authored line, and hand the
   * same answer back so the injected overlay can show it on the page. Failure to map is
   * reported as `mapped: false` with a reason — never as a fabricated line.
   * @private
   */
  async function reportIslandError(req: any, res: any) {
    const body = await readJsonBody(req)
    const answer = await resolveIslandErrorReport(body || {}, (pathname) => frameworkUrls.moduleFor(pathname))
    log.error(formatIslandError(answer))
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(answer))
  }

  const server = createServer((req, res) => {
    serve(req, res).catch((error) => {
      // Dev is where the message belongs: the page carries it (errorPage), and the
      // log keeps the full stack for a terminal or a CI transcript.
      log.error(`[loomor] ${req.method} ${req.url} failed: ${error.stack || error.message}`)
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(errorPage(req, undefined, error))
    })
  })

  async function serve(req: any, res: any) {
    const url = requestUrl(req)
    const pathname = decodeURIComponent(url.pathname)
    // 0. The dev-only error reporter (row 61). Reserved before the project's own
    //    endpoints: an app cannot shadow the one URL the injected script posts to.
    if (pathname === ERROR_ENDPOINT && req.method === 'POST') {
      await reportIslandError(req, res)
      return
    }
    if (pathname === ERROR_REPORTER_URL) {
      res.writeHead(200, { 'content-type': MIME['.js'], 'cache-control': 'no-store' })
      return res.end(errorReporterModule())
    }
    // The live-reload channel (dev only, like the reporter above): a page
    // subscribes once and the server pushes one frame per reload attempt.
    if (pathname === RELOAD_CLIENT_URL) {
      res.writeHead(200, { 'content-type': MIME['.js'], 'cache-control': 'no-store' })
      return res.end(reloadClientModule(bridgeEvents.path))
    }
    // One hook context per request: `url`/`pathname` are what an app's props and
    // endpoints need, and nothing an app receives is framework-private state.
    // `readWrite` is part of the ctx a feature service receives: the guard lives in
    // the framework, so an app's write path cannot forget it (see `readWriteBody`).
    const ctx = { ...context, url, pathname, request: req, readWrite: (writeReq: any) => readWriteBody(writeReq, config, BRIDGE_WRITE_LIMIT, frontName) }
    // ONE snapshot per request, computed before any branch: the page, `/api/<bridgeId>`
    // and the bridge endpoints all serve these exact values, so "the page the client is
    // on" and "the value it re-reads" cannot be two different truths.
    const snapshots = model.snapshotsForRequest({ front: frontName })

    // 1. The project's own endpoints: a feature service owns its API surface
    //    entirely, so it answers before every framework URL.
    const service = services.routes.get(pathname)
    if (service && await service(req, res, ctx)) return

    // 1b. The record-events stream. After the app's endpoints and before
    //     every framework URL, so a service can still claim this path deliberately; the
    //     browser subscribes once and the server pushes one frame per changed record.
    if (pathname === bridgeEvents.path && bridgeEvents.handle(req, res)) return

    // 2. Compiled stylesheet — THIS front's file: `out` and `url` are both resolved per
    //    front (`tailwindOptionsFor`), so a sibling server's compile is not what answers
    //    here. The declared pair was one file for the whole project.
    if (tailwind?.url && pathname === tailwind.url) {
      const out = resolve(rootDir, tailwind.out)
      if (!existsSync(out)) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        return res.end('tailwind build missing — server boot compile failed')
      }
      return sendFile(res, out, 200, req)
    }

    // 3. Framework URLs — islands (compiled on demand), the runtime the compiler's
    //    imports point at, and the project's own sources with the generated entry
    // standing in for a `<feature>.entry.js` nobody wrote.
    if (await frameworkUrls.handle(req, res, pathname)) return

    // 4. Machine-readable sitemap (a route list from the manifest, not business data)
    if (pathname === '/sitemap.xml') {
      // A front with a declared public origin must not mint sitemap URLs from the
      // request's Host header: behind a proxy that is the wrong host.
      const origin = selectedFront?.origin || `http://${req.headers.host || 'localhost'}`
      res.writeHead(200, { 'content-type': MIME['.xml'] })
      return res.end(sitemapXML({ manifest, origin, exclude: config.sitemap?.exclude }))
    }

    // 6a. A TRANSACTION: several homes in ONE request (`BRIDGES_BATCH`).
    //     Checked before the per-record route so the collection URL is never read as a
    //     namespace. `model.writeMany` validates EVERY write before applying ANY — the
    //     all-or-nothing half — and answers a refusal with the current record of every
    //     namespace the request named, so the page rolls back onto the owner.
    if (pathname === BRIDGES_BATCH && req.method === 'POST') {
      const write = await readWriteBody(req, config, BRIDGE_WRITE_LIMIT, frontName)
      if (!write.ok) {
        log.error(`[loomor] bridge-sync POST ${BRIDGES_BATCH} REFUSED ${write.code} (${write.status}): ${write.error}`)
        res.writeHead(write.status, { 'content-type': MIME['.json'] })
        return res.end(JSON.stringify({ ok: false, code: write.code, error: write.error }))
      }
      const writes = (write.value as any)?.writes
      if (!Array.isArray(writes) || writes.length === 0) {
        res.writeHead(400, { 'content-type': MIME['.json'] })
        return res.end(JSON.stringify({
          ok: false,
          code: 'E_BRIDGE_WRITE_SCHEMA',
          error: 'a transaction needs a non-empty `writes` array of { namespace, data, timestamp, version }',
        }))
      }
      const result: any = model.writeMany(writes)
      if (!result.ok) {
        log.error(`[loomor] bridge-sync POST ${BRIDGES_BATCH} REJECTED ${result.code}: ${result.error}`)
        res.writeHead(400, { 'content-type': MIME['.json'] })
        return res.end(JSON.stringify({
          ok: false,
          code: result.code,
          error: result.error,
          records: (result as any).records,
        }))
      }
      log.log(`[loomor] bridge-sync POST ${BRIDGES_BATCH} (${writes.length} home(s), one transaction)`)
      res.writeHead(200, { 'content-type': MIME['.json'] })
      return res.end(JSON.stringify({ ok: true }))
    }

    // 6. Bridge persistence (the client's `sync.read`/`sync.write` land here):
    //    the bridge's own record, with this session's writes on top.
    const bridge = BRIDGES_API.exec(pathname)
    if (bridge) {
      const namespace = bridge[1]
      // GET and HEAD answer the record (F39 §5.2: HEAD follows GET, in both servers).
      if (req.method === 'GET' || req.method === 'HEAD') {
        // The record's declared read contract (F39). A tree that declares nothing gets
        // `{ status: 0 }` and no header, so its bytes do not move.
        const decision = bridgeReadDecision({ req, read: model.readForNamespace(namespace), config, front: frontName, token: readToken })
        if (decision.status) {
          log.error(`[loomor] bridge-read ${req.method} ${namespace} REFUSED ${decision.code} (${decision.status}): ${decision.error}`)
          res.writeHead(decision.status, { 'content-type': MIME['.json'], ...decision.headers })
          return res.end(JSON.stringify({ ok: false, code: decision.code, error: decision.error }))
        }
        const record = model.recordFor(namespace)
        if (!record) { res.writeHead(404, { 'content-type': MIME['.json'], ...decision.headers }); return res.end(req.method === 'HEAD' ? undefined : 'null') }
        res.writeHead(200, { 'content-type': MIME['.json'], ...decision.headers })
        return res.end(req.method === 'HEAD' ? undefined : JSON.stringify(record))
      }
      if (req.method === 'POST') {
        const write = await readWriteBody(req, config, BRIDGE_WRITE_LIMIT, frontName)
        if (!write.ok) {
          log.error(`[loomor] bridge-sync POST ${namespace} REFUSED ${write.code} (${write.status}): ${write.error}`)
          res.writeHead(write.status, { 'content-type': MIME['.json'] })
          return res.end(JSON.stringify({ ok: false, code: write.code, error: write.error }))
        }
        const result = model.write(namespace, write.value)
        if (!result.ok) {
          // The record is rejected against its own home's declarations
          // — 400, NOT persisted, and the reason travels back. Accepting it would
          // persist a record no page can render (the P14.3 finding). The CODE travels
          // beside the prose: a page that must say *why* branches on the code, and the
          // server log names the same one, so the three readers agree (project 09 F14).
          log.error(`[loomor] bridge-sync POST ${namespace} REJECTED ${result.code}: ${result.error}`)
          res.writeHead(400, { 'content-type': MIME['.json'] })
          return res.end(JSON.stringify({ ok: false, code: result.code, error: result.error }))
        }
        log.log(`[loomor] bridge-sync POST ${namespace}`)
        res.writeHead(200, { 'content-type': MIME['.json'] })
        return res.end(JSON.stringify({ ok: true }))
      }
    }

    // 7. One truth per bridge: `/api/<bridgeId>` IS that bridge's snapshot — the
    //    value SSR painted and hydration adopts, so a client re-reading it cannot
    //    drift from the page it is on. Guarded by the registry, so /api/<anything
    //    else> stays the 404 it is instead of a route the framework invented.
    const dataId = DATA_API.exec(pathname)
    if (dataId && (req.method === 'GET' || req.method === 'HEAD')) {
      const value = snapshots[dataId[1]]
      if (value !== undefined) {
        // The snapshot URL answers the SAME record, so it carries the same contract
        // (F39 §5): enforcing one and not the other leaves the other as a bypass.
        const decision = bridgeReadDecision({ req, read: model.readForId(dataId[1]), config, front: frontName, token: readToken })
        if (decision.status) {
          log.error(`[loomor] bridge-read ${req.method} ${pathname} REFUSED ${decision.code} (${decision.status}): ${decision.error}`)
          res.writeHead(decision.status, { 'content-type': MIME['.json'], ...decision.headers })
          return res.end(JSON.stringify({ ok: false, code: decision.code, error: decision.error }))
        }
        res.writeHead(200, { 'content-type': MIME['.json'], ...decision.headers })
        return res.end(req.method === 'HEAD' ? undefined : JSON.stringify(value))
      }
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res, req)

    // 4b. The offline shell, from its DECLARATION (compiler/serviceWorker.ts): dev answers
    //     the URL `build` writes, from the same emitter, so a worker tested here is the
    //     worker deployed — and an edit to the entry is the next reload's worker, because
    //     the version is derived from its bytes on every request. It sits BEFORE the static
    //     folder: a `public/sw.js` left over from before the declaration must not answer.
    if (serviceWorkerDeclaration.worker && pathname === serviceWorkerDeclaration.worker.url) {
      const asset = serviceWorkerAsset()
      if (asset) {
        res.writeHead(200, {
          'content-type': MIME['.js'],
          'cache-control': 'no-cache',
          'service-worker-allowed': serviceWorkerDeclaration.worker.scope,
        })
        return res.end(req.method === 'HEAD' ? undefined : asset)
      }
    }

    // 5. The front's own static files (`publicDirFor`: `./public` or `fronts.<name>.public`): a favicon,
    //    an og image, a font. Served from the tree, so an asset is a file the app
    //    owns rather than a route the framework invents. Resolved paths must stay
    //    inside the assets dir — a decoded `..` is a traversal, not a file name.
    if (assetsDir) {
      const rel = pathname.replace(/^\/+/, '')
      const file = resolve(assetsDir, rel)
      const inside = relative(assetsDir, file)
      if (rel && !inside.startsWith('..') && !isAbsolute(inside) && existsSync(file) && statSync(file).isFile()) {
        return sendFile(res, file, 200, req)
      }
    }

    // 6. Pages
    for (const page of routes) {
      const params = matchRoute(page.route, pathname)
      if (!params) continue
      return renderPage(page, res, { ctx, params, snapshots })
    }

    return notFound(res, req, ctx)
  }

  /**
   * Answer a loader's `redirect()` / `error()`.
   *
   * A redirect is a response the framework writes for the loader — status plus `location`,
   * no body — and `error(status)` is the same decision with a page-shaped body:
   *
   *   - `404` is the front's OWN not-found page, because "this page is not there" is the
   *     answer the tree already authors for a URL it does not have — the visitor sees the
   *     page the project ships, in dev exactly as in production. The loader's reason goes
   *     to the log, which is where a developer reads it;
   *   - any other code is the front's own page NAMED for that status when the tree has one
   *     (`statusRouteFor`: `pages/500.html`, or a feature's `/orders/500`), so a refusal is
   *     answered in the site's own language here too — and with the same `status` the loader
   *     chose. A tree that authors none gets this origin's diagnostic, carrying the status
   *     AND the reason, so a developer sees why the page refused instead of a browser's
   *     blank ones;
   *   - the page refusing with the status it IS must not render itself again
   *     (`page.route !== statusRoute`). The diagnostic answer below ends the request (and
   *     shows the reason in dev); without this guard a 404 page whose loader 404s would
   *     recurse, and the same holds for a 500 page whose loader 500s.
   *
   * `headers` is what the loaders already declared before the refusal (`set-cookie`). It
   * rides this answer, because a loader that clears a dead session and then says `error(401)`
   * is telling the browser what to drop: without the line the visitor keeps the cookie that
   * makes the page refuse forever.
   * @returns true when it wrote the response, so the crash boundary never runs
   * @private
   */
  async function sendPageDataAnswer(page: any, res: any, req: any, ctx: any, error: any, headers: Record<string, string[]> = {}): Promise<boolean> {
    if (isPageDataRedirect(error)) {
      log.log(`[loomor] ${page.route} → ${error.status} ${error.location} (thrown by its page data loader)`)
      res.writeHead(error.status, { 'cache-control': 'no-store', ...headers, location: error.location })
      res.end()
      return true
    }
    if (isPageDataError(error)) {
      log.log(`[loomor] ${page.route} → ${error.status} answered by its page data loader: ${error.reason}`)
      const fallback = notFoundRouteFor(config, manifest)
      if (error.status === 404 && fallback && page.route !== fallback) {
        await notFound(res, req, ctx, headers)
        return true
      }
      // The same authored surface, generalised from 404: a front that ships a page named
      // for the status answers its own refusals with it, at the status the loader chose.
      const statusRoute = statusRouteFor(config, manifest, error.status)
      const statusPage = statusRoute && statusRoute !== page.route
        ? manifest.pages.find((candidate: any) => candidate.route === statusRoute)
        : null
      if (statusPage) {
        try {
          await renderPage(statusPage, res, { ctx, status: error.status, headers, snapshots: model.snapshotsForRequest({ front: frontName }) })
          return true
        } catch (failure: any) {
          log.error(`[loomor] ${error.status} page failed: ${failure?.message || String(failure)}`)
        }
      }
      const escape = (value: any) => String(value ?? '')
        .replace(/&/g, '&' + 'amp;').replace(/</g, '&' + 'lt;').replace(/>/g, '&' + 'gt;').replace(/"/g, '&' + 'quot;')
      res.writeHead(error.status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers })
      res.end(`<!DOCTYPE html>\n<html lang="en"><head><meta charset="UTF-8"><title>${error.status}</title></head>\n` +
        `<body data-loomor-error="${error.status}">\n` +
        `  <h1>${error.status}</h1>\n  <p>Route <code>${escape(page.route)}</code> was refused by its page data loader.</p>\n` +
        `  <p><code>${escape(error.reason)}</code></p>\n</body></html>\n`)
      return true
    }
    return false
  }

  /**
   * Unknown URL → the tree's own not-found page when it has one (
   * a fallback that no manifest page backs would be a route the tree never
   * documented).
   * @private
   */
  async function notFound(res: any, req: any, ctx?: any, headers: Record<string, string[]> = {}) {
    // ONE resolver with `serve` and the scan (`notFoundRouteFor`): a declared key wins,
    // else the tree's own page decides. The two commands used to default differently, so
    // the same project answered an unknown URL with its page here and plain text there.
    const route = notFoundRouteFor(config, manifest)
    const page = route ? manifest.pages.find((candidate) => candidate.route === route) : null
    // A stale manifest can point the fallback at a file that moved too. An unknown
    // URL is a 404 — never a 500 that blames the server for the route's absence.
    if (!page || reportMissingPage(page)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      return res.end(`404 Not Found: ${req.url}`)
    }
    // `headers` is what a loader that already ran declared before it refused (a logout's
    // own `set-cookie`), merged into this answer: one refusal, one place that writes it.
    return renderPage(page, res, { ctx, status: 404, headers, snapshots: model.snapshotsForRequest({ front: frontName }) })
  }

  // `??`, not `||`: `port: 0` means "any free port" (see listen() below) and the
  // `||` chain silently turned it into the configured port, so a caller asking for
  // an ephemeral port instead collided with whatever held 4310.
  // `./public` by convention; a project without one simply serves no static files.
  // Resolved once, at boot, so a request never re-derives it.
  const assetsDir = resolve(rootDir, publicDirFor(selectedFront, config, manifest))

  // The offline shell's declaration, resolved once (its SHAPE is settled at boot: a worker
  // that names no build id is refused here, with the same message `build` gives — a
  // declaration `dev` accepts and a build refuses would be two contracts).
  const serviceWorkerDeclaration = resolveServiceWorker({ config, front: selectedFront })
  if (serviceWorkerDeclaration.problems.length > 0) {
    throw new Error(`[loomor dev] ${serviceWorkerDeclaration.problems.join('\n  - ')}`)
  }
  /** The stamped worker bytes for THIS request (dev re-reads the entry every time). @private */
  function serviceWorkerAsset(): string | null {
    if (!serviceWorkerDeclaration.worker) return null
    const built = buildServiceWorker({
      rootDir,
      worker: serviceWorkerDeclaration.worker,
      publicDir: publicDirFor(selectedFront, config, manifest),
    })
    if (built.problems.length > 0 || built.code === null) {
      throw new Error(`[loomor dev] ${built.problems.join('\n  - ')}`)
    }
    return built.code
  }

  // Port ladder: explicit flag → environment → this front's own port
  // → the project's dev port → 3000. A front declaring a port is how two fronts of
  // one tree can run side by side without a flag each time.
  const frontPort = selectedFront?.port ?? null
  const port = options.port
    ?? Number(process.env.LOOMOR_PORT || process.env.STORE_PORT || frontPort || dev.port || 3000)
  const host = options.host || dev.host || '127.0.0.1'

  const api = {
    server,
    // Getters, because a reload REPLACES these (a captured copy would keep serving
    // the tree the process booted with).
    get manifest() { return manifest },
    get wiring() { return wiring },
    get routes() { return routes },
    config,
    model,
    services,
    /** Rebuild the manifest and the snapshots from the tree's current bytes. */
    reload,
    /** The directories watch mode listens to (empty when disabled). */
    get watchedDirs() { return watchedDirs },
    /** Did this process get the mtime-keyed module hook (Node >= 22.15)? */
    freshness: fresh,
    port,
    host,
    url: `http://${host}:${port}`,
    /** Start listening; resolves once the socket is open (`port: 0` picks a free one). */
    listen: () => new Promise((ok) => server.listen(port, host, () => {
      const address = server.address()
      if (address && typeof address === 'object') {
        api.port = address.port
        api.url = `http://${host}:${address.port}`
      }
      ok(context)
    })),
    close: () => new Promise<void>((ok) => {
      stopWatchers()
      // A stream subscription is a connection that never ends on its own: end them
      // first, or `server.close()` waits for a page that is already gone.
      bridgeEvents.close()
      server.close(() => ok())
    }),
  }
  return api
}

const POSIX_TRAVERSAL = /(^|\/)\.\.(\/|$)/

/**
 * Is this URL one the framework owns (and therefore must answer itself)?
 * @param {string} pathname - URL path, no query string
 * @returns {boolean}
 */
export function isFrameworkUrl(pathname: any) {
  return ISLAND_URL.test(pathname) || pathname.startsWith(`${RUNTIME_URL}/`) ||
    pathname.startsWith(`${VENDOR_URL}/`) || SOURCE_URL.test(pathname)
}

/** @private */
/**
 * What a guarded write read: the parsed body, or the status, code and reason it was refused.
 *
 * The `code` is the machine-readable half of a refusal (`E_BRIDGE_WRITE_*`): an app's own
 * endpoint forwards it to its page, and a test asserts it, so the reason stays prose for a
 * human and the code stays the one thing code branches on.
 */
type WriteBody = { ok: true, value: any } | { ok: false, status: number, code: string, error: string }

/**
 * The largest body a synced-bridge write accepts, in bytes.
 *
 * A write is one record, not an upload: a body bigger than this is not a record the
 * server will keep, and reading it first would let one request decide how much memory
 * the process spends. @public
 */
export const BRIDGE_WRITE_LIMIT = 1_000_000

/**
 * The sitemap a front publishes: its static routes, absolute, under its own origin.
 *
 * ONE definition for every reader: `loomor dev` answers `/sitemap.xml`, `loomor build`
 * writes it into the artifact and `loomor serve` answers it too — a served page, a
 * generated origin and a static deploy that disagree about the site's own URL list are
 * two sitemaps with one name.
 *
 * A route with a parameter is not a page (it has no single URL), and `sitemap.exclude`
 * removes the session-shaped ones the tree names.
 *
 * @param {object} options
 * @param {object} options.manifest - The front's manifest
 * @param {string} options.origin - The front's public origin
 * @param {string[]} [options.exclude] - Routes to leave out (`sitemap.exclude`)
 * @returns {string} The complete XML document
 * @public
 */
export function sitemapXML({ manifest, origin, exclude = [] }: any) {
  const skipped = new Set(exclude)
  const urls = (manifest.pages || [])
    .filter((page: any) => !routeIsDynamic(page.route) && !skipped.has(page.route))
    .map((page: any) => `  <url><loc>${origin}${page.route}</loc></url>`)
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`
}

/**
 * The origins a synced-bridge write may come from.
 *
 * A front's bridge is ITS record, so its endpoint answers its own origin and nothing
 * else: the request's own Host (a same-origin write, which is every write a page makes)
 * plus the origin that front publishes from and its dev port on loopback.
 * A sibling front's origin was accepted too, and that made the tree's rule — one record,
 * one front — true of every path EXCEPT the write that crosses it: a store page could
 * write the admin's bridge from `:4310` and the guard called it same-site.
 *
 * A caller that names no front (`null` — a project with no `fronts`, or an embedder that
 * did not scope itself) cannot be narrowed by a name that does not exist, so it keeps the
 * pre-scope answer: every declared front's origin and dev port, plus `backend.origin` and
 * `serve.origin`.
 *
 * @param {object} config - The project config (`fronts`, `backend`)
 * @param {string} [host] - The request's `Host` header
 * @param {string|null} [front] - The front this process serves (its name in `fronts`)
 * @returns {Set<string>} Origin strings (`scheme://host[:port]`) that may write
 * @public
 */
export function writeOrigins(config: any = {}, host?: string, front: string | null = null) {
  const allowed = new Set<string>()
  const add = (value: any) => {
    if (!value) return
    try { allowed.add(new URL(String(value)).origin) } catch { /* a malformed origin allows nobody */ }
  }
  const addFront = (declared: any) => {
    if (!declared || typeof declared !== 'object') return
    add(declared.origin)
    if (declared.port) for (const name of ['127.0.0.1', 'localhost', '[::1]']) add(`http://${name}:${declared.port}`)
  }
  if (front) {
    addFront((config.fronts || {})[front])
  } else {
    for (const declared of Object.values<any>(config.fronts || {})) addFront(declared)
    add(config.backend?.origin)
    add(config.serve?.origin)
  }
  if (host) { add(`http://${host}`); add(`https://${host}`) }
  return allowed
}

/** The answer a bridge READ owes its declared contract (F39). */
export interface BridgeReadDecision {
  /** `0` = the read may proceed; anything else IS the response's status. */
  status: number
  /** Headers the read adds (nothing at all for the default contract's bytes). */
  headers?: Record<string, string>
  code?: string
  error?: string
}

/**
 * The DECISION a record read makes from its declared `read` contract (F39).
 *
 * The framework decides what a record is and mounts the URL that serves it, so the policy
 * has to be enforced HERE — an app-level auth library in front of the app's own backend
 * cannot retro-fit a rule onto `/api/bridges/<ns>`. One function, both servers, both URLs
 * (the record and the snapshot), because fixing one and not the other is a bypass.
 *
 * * `same-origin` (the default, and every tree that declares nothing) adds NO header:
 *   the bytes a project serves today are the bytes it keeps serving.
 * * `public` says `*`, which is what a multi-front project writes by hand today.
 * * `owner` demands `authorization: Bearer <bridges.ownerToken>` and answers `401`
 *   otherwise. A browser on an allowed origin gets that origin echoed back — never `*`,
 *   because `*` and a credential do not travel together (F39 §5.3).
 *
 * @param {object} spec
 * @param {object} spec.req - The request (its `origin`/`authorization`/`host` headers)
 * @param {string} spec.read - `same-origin` | `public` | `owner`
 * @param {object} spec.config - The project config (its `fronts`, for the origin allowlist)
 * @param {string|null} [spec.front] - The front this process serves
 * @param {string|null} [spec.token] - `bridges.ownerToken`, resolved once at boot by whichever
 *   server is answering
 * @returns {BridgeReadDecision} Status `0` and no headers when the read may proceed
 * @public
 */
export function bridgeReadDecision({ req, read, config = {}, front = null, token = null }: any): BridgeReadDecision {
  if (read !== 'public' && read !== 'owner') return { status: 0 }
  if (read === 'public') return { status: 0, headers: { 'access-control-allow-origin': '*' } }
  const expected = typeof token === 'string' ? token : ''
  if (!expected) {
    // A declaration with no credential cannot be honoured, and answering `200` would make
    // `owner` a decoration. The code names the missing key so the fix is one line.
    return {
      status: 401,
      code: 'E_BRIDGE_READ_UNCONFIGURED',
      error: `this record declares read: 'owner', but no bridges.ownerToken is configured — ` +
        `set it from the environment in loomor.config.* so the read can be authorized (F39).`,
    }
  }
  const header = String(req?.headers?.authorization || '')
  const given = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim() || ''
  const matches = given.length === expected.length &&
    given.length > 0 && timingSafeEqual(Buffer.from(given), Buffer.from(expected))
  if (!matches) {
    return {
      status: 401,
      code: 'E_BRIDGE_READ_CREDENTIAL',
      error: `this record declares read: 'owner' — send 'authorization: Bearer <bridges.ownerToken>' (F39).`,
    }
  }
  // The credential is the token, never the cookie: a bridge write is anonymous by design,
  // so a read must not pretend a session authorized it. The origin is echoed only when the
  // project's own allowlist already accepts it — the same list the write guard reads.
  const origin = req?.headers?.origin
  if (!origin) return { status: 0 }
  const allowed = writeOrigins(config, req.headers?.host, front)
  let declared = ''
  try { declared = new URL(String(origin)).origin } catch { declared = String(origin) }
  if (!allowed.has(declared)) return { status: 0 }
  return { status: 0, headers: { 'access-control-allow-origin': declared, vary: 'Origin' } }
}

/**
 * Why a write is refused BEFORE its body is read — or `null` when it may proceed.
 *
 * Three guards, and each closes a different way in:
 *
 * - **`content-type` must be JSON.** `readBody` used to parse whatever arrived, so a
 *   `text/plain` body holding JSON was accepted — and `text/plain` is a SIMPLE content
 *   type, i.e. the one a cross-site HTML form can send without a preflight. Refusing it
 *   is what makes "a form cannot reach the write path" true rather than accidental.
 * - **`Origin` must be ours.** A browser sends it on every write; a non-browser client
 *   (curl, a test, a server) sends none, and "no origin" is not "from elsewhere".
 *   "Ours" is THIS front's origin when the caller named it: a sibling front is another
 *   server's pages, and its bridge is not this one's record.
 * - **the body must fit `limit`.** A declared `content-length` over the limit is refused
 *   before a byte is buffered.
 *
 * @param {object} req - The request
 * @param {object} config - The project config
 * @param {number} [limit] - Byte ceiling ({@link BRIDGE_WRITE_LIMIT} by default)
 * @param {string|null} [front] - The front this process serves (its name in `fronts`)
 * @returns {{status: number, code: string, error: string}|null} The refusal, or null
 * @public
 */
export function writeRefusal(req: any, config: any = {}, limit = BRIDGE_WRITE_LIMIT, front: string | null = null) {
  const type = String(req.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase()
  if (type !== 'application/json') {
    return {
      status: 415,
      code: 'E_BRIDGE_WRITE_CONTENT_TYPE',
      error: `bridge writes carry application/json (this request sent '${type || 'no content-type'}')`,
    }
  }
  const origin = req.headers?.origin
  if (origin) {
    const allowed = writeOrigins(config, req.headers?.host, front)
    let declared = ''
    try { declared = new URL(String(origin)).origin } catch { declared = String(origin) }
    if (!allowed.has(declared)) {
      return {
        status: 403,
        code: 'E_BRIDGE_WRITE_CROSS_ORIGIN',
        error: `cross-origin bridge write refused (origin ${declared})` +
          (front ? ` — this server is front '${front}', and its bridges belong to it` : ''),
      }
    }
  }
  const length = Number(req.headers?.['content-length'])
  if (Number.isFinite(length) && length > limit) {
    return { status: 413, code: 'E_BRIDGE_WRITE_TOO_LARGE', error: `bridge write body is ${length} bytes; the limit is ${limit}` }
  }
  return null
}

/**
 * Read a write body behind the three guards — the one answer a service needs.
 *
 * A feature service owns its endpoint, so the guard must be something
 * the service CALLS rather than something only the framework's own route applies:
 * `ctx.readWrite(req)` in `cli/dev-server.ts` and `cli/serve.ts` is this function, so
 * an app's write path is guarded by construction on both servers.
 *
 * @param {object} req - The request
 * @param {object} config - The project config
 * @param {number} [limit] - Byte ceiling
 * @param {string|null} [front] - The front this process serves, so the origin guard is
 *   scoped to it (a sibling front's pages are another server's pages)
 * @returns {Promise<{ok: true, value: any}|{ok: false, status: number, code: string, error: string}>}
 * @public
 */
export async function readWriteBody(req: any, config: any = {}, limit = BRIDGE_WRITE_LIMIT, front: string | null = null): Promise<WriteBody> {
  const refusal = writeRefusal(req, config, limit, front)
  if (refusal) return { ok: false as const, ...refusal }

  return new Promise<WriteBody>((ok) => {
    let size = 0
    let settled = false
    const chunks: Buffer[] = []
    req.on('data', (chunk: any) => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        settled = true
        chunks.length = 0
        // DRAIN, never destroy (F-08, loomor-permit): `req.destroy()` closes the socket
        // while the caller is still about to write the refusal, so the client saw a
        // connection reset (`000`) instead of the real `413` the caller sends. A
        // chunked body has no declared length, so this branch — not `writeRefusal`'s
        // early answer — is the one an over-limit stream actually reaches.
        req.resume?.()
        ok({ ok: false as const, status: 413, code: 'E_BRIDGE_WRITE_TOO_LARGE', error: `bridge write body exceeds ${limit} bytes` })
        return
      }
      chunks.push(Buffer.from(chunk))
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (raw.trim() === '') return ok({ ok: true as const, value: {} })
      try { ok({ ok: true as const, value: JSON.parse(raw) }) }
      catch { ok({ ok: false as const, status: 400, code: 'E_BRIDGE_WRITE_BAD_BODY', error: 'invalid JSON body: the write must be one JSON object' }) }
    })
    req.on('error', () => ok({ ok: false as const, status: 400, code: 'E_BRIDGE_WRITE_BAD_BODY', error: 'the request body could not be read' }))
  })
}

/**
 * `loomor dev` — boot a dev server for a project and listen. Prints the same two
 * lines the sweep produces at boot: what the tree wired, and where it listens.
 *
 * @param {object} [options] - Same options as createDevServer()
 * @returns {Promise<object>} The dev server (see createDevServer)
 */
export async function startDevServer(options: any = {}) {
  const dev = await createDevServer(options)
  const markers = dev.wiring.pages.reduce((sum, page) => sum + page.markers.length, 0)
  const entries = new Set(dev.wiring.pages.flatMap((page) => page.entries)).size
  const { log, error } = { log: console.log, error: console.error, ...(options.log || {}) }
  const openBrowser = (url: string) => {
    // `--open` is a convenience, never a requirement: a platform that lacks the
    // opener (or a headless box) must not take the server down with it.
    const command = process.platform === 'win32' ? `start "" "${url}"`
      : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`
    exec(command, () => { /* opening failed: the server is the point */ })
  }

  if (dev.wiring.problems.length > 0) {
    error(`[loomor] ✖ ${dev.wiring.deadRoutes.length} DEAD PAGE(S): they render and never hydrate`)
    logWiringProblems(dev.wiring, 'boot')
  } else {
    log(`[loomor] wiring: ${dev.wiring.pages.length} pages / ${markers} markers — every island resolves ` +
      `(${entries - dev.wiring.generated.length} hand-written entries, ${dev.wiring.generated.length} generated)`)
  }

  await dev.listen()
  log(`[loomor] dev: ${dev.url} — ${dev.routes.length} routes from the manifest`)
  log(`[loomor] ${freshnessNote(dev.freshness)}`)
  if (options.open) openBrowser(dev.url)
  return dev
}
