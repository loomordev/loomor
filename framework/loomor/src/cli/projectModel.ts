// projectModel.js — the project's DATA side, read from the tree.
//
// This file exists to keep a promise the tree already made. Until 2026-10-15 the
// dev server asked the app for its data through ONE global hooks module
// (`config.dev.server` → `apps/store/dev/app.js`): snapshots, page props, the
// REST surface, bridge persistence. That module is the banned `app.js`
// and it was unnecessary as well as off-structure:
// every one of those five duties is ALREADY declared by the tree, one declaration
// per owner. So the framework reads the declarations instead of asking for code:
//
//   bridge snapshot     data/<bridgeId>.json, merged over the bridge's own
// declared `state` (the schema). An array file
//                       is that home's `items` — the layout `state` already has.
//   dev mock            mocks/<bridgeId>.mock.js, read ONLY by `dev` and placed
//                       ABOVE the data file in the same ladder. A frontend without
//                       a backend needs fake records; a data file is the record the
//                       product ships, so the two cannot be one folder. `build` and
//                       `serve` never open it (mode is a parameter, not a flag).
//   projection          a bridge may declare `projection(record)` in its own
//                       createBridge config: how THIS home's raw record becomes
//                       its state. One declaration, every boundary: at boot, at
//                       the serve boundary (the boot record and every session
//                       write are re-projected before they become a snapshot or a
//                       `/api/bridges/:ns` read) and in the live runtime, after
//                       every write and every adoption — so a key that is the
//                       MEANING of the rest of the record is always the
//                       projection's answer, on the server and in the browser
//                       alike. A record the home's own projection cannot handle
//                       is refused at the write boundary, with the file named.
//   derived snapshot    the derived bridge's own `select`, run by the runtime: the
//                       framework seeds the sources (ladder step 2,
//                       the same path SSR uses) and reads the projection back.
//   REST                `GET /api/<bridgeId>` returns THAT bridge's snapshot value.
//                       One truth: an island fetching /api/catalog and the page it
//                       hydrates from cannot drift apart, because it is one function.
//   bridge persistence  `/api/bridges/:ns` reads the same record and keeps writes
//                       in memory. `ns:name` is the bridge `name` (file 05 §1.1).
//   URL query → props   the ISLAND declares it, in its own file: `urlProps` /
//                       `urlState` (see `urlSeeds`). A page-level mapping was the
//                       last thing making a global module necessary.
//
// What is left for an app to write is app code with a home in the standard tree:
// data files (`config.data`) and feature `services/*.service.js`
// for calls to the outside world. Nothing global, nothing named `app.js`.
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerRuntimeResolver } from './runtimeResolver.js'
import { cachedText } from '../compiler/renderCache.js'
import { pageMarkers, renderPageHTML } from '../compiler/ssrPage.js'
import { applyLayouts, layoutDirsFor } from '../compiler/layouts.js'
import { reapplyBridgeSnapshot } from '../runtime/Bridge.js'
// The same "what does this projection READ" answer the browser's write frame uses
// (`runtime/projectionKeys.ts`), asked from the boundary's end: a frame that omits one of those
// keys is refused here, instead of landing as a record the owner re-derives into something else.
import { projectionReadKeys } from '../runtime/projectionKeys.js'

/**
 * Load the project's own env files, once, at boot.
 *
 * The framework starts the process, so the framework is what must honour the
 * project's `.env`: a key already set in the shell wins (Node's loader never
 * overrides it) and a missing file is simply "no local env" (a
 * third-party key is a server secret the app owns).
 *
 * @param {string} rootDir - Project root
 */
export function loadProjectEnv(rootDir: any) {
  if (typeof process.loadEnvFile !== 'function') return
  for (const file of ['.env.local', '.env']) {
    try { process.loadEnvFile(join(rootDir, file)) } catch { /* no local env file */ }
  }
}

/**
 * Every snapshot-shaped record under the project's data directory, keyed by the
 * file's stem — which IS the bridge id it belongs to (file 05 §1.1: the id is the
 * entity's name, and the data file is named after it).
 *
 * @param {string} rootDir - Project root
 * @param {string} [dataDir='./data'] - The folder to read; every caller resolves it
 *   with `dataDirFor` (`apps/<app>/__data`), never from a project-wide key
 * @returns {Record<string, unknown>} Data file stem → parsed JSON
 */
export function readProjectData(rootDir: any, dataDir = './data') {
  const dir = resolve(rootDir, dataDir)
  if (!existsSync(dir)) return {}
  const out: Record<string, any> = {}
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json')) continue
    const parsed = JSON.parse(readFileSync(join(dir, file), 'utf8'))
    out[file.slice(0, -'.json'.length)] = parsed
  }
  return out
}

/**
 * What the declared data directory actually supplies, per server-owned bridge.
 *
 * `snapshot` is the one durability that says "a server owns this record and the page
 * only reads it". A bridge that declares it and has no `data/<id>.json` is NOT empty:
 * the render ladder falls through to the bridge's declared `state`, so the page paints
 * values no record — and, in `serve`, no backend — ever confirmed. That is exactly the
 * "believable and wrong" page refuses, and it is invisible today: a missing
 * folder or file reads as `{}` and every command keeps working.
 *
 * The framework cannot call it a broken tree: an intentionally empty record is a real
 * shape, and `ssr.snapshots.source: 'remote'` is the deployment that supplies the rest
 * So this is a REPORT, not a verdict — `serve` prints it at boot and
 * `doctor` carries it as a warning.
 *
 * Only file NAMES are read here. A malformed record is the model's loud failure; this
 * function answers one question and must not become a second JSON parser.
 *
 * @param {object} spec
 * @param {string} spec.rootDir - Project root
 * @param {object} spec.manifest - The manifest whose registry is being served (a front's,
 *   when one is selected — a sibling's record is not this server's business)
 * @param {string} [spec.dataDir] - The folder to read, when the caller already resolved
 *   it (`dataDirFor`); required, because the path is derived from the app tree
 * @param {string} [spec.mocksDir] - The fixture folder beside it
 * @returns {{dir: string, exists: boolean, records: string[],
 *   missing: {id: string, file: string, mock: string|null}[]}}
 */
export function recordCoverage({ rootDir, manifest, dataDir: declaredDir, mocksDir: declaredMocks }: any) {
  const dir = declaredDir
  let files: string[] = []
  let exists = false
  try {
    files = readdirSync(resolve(rootDir, dir))
    exists = true
  } catch {
    // Absent — or a file where a folder was declared. Both mean "no record here".
  }
  const present = new Set(files
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.slice(0, -'.json'.length)))
  // A mock is a DEVELOPMENT record (see `readProjectMocks`): it is named here only to
  // tell "dev is fine, production is not" apart from "nothing supplies this".
  const mocks = new Map(readProjectMocks(rootDir, declaredMocks)
    .map((mock: any) => [mock.id, mock.rel]))
  const missing = (manifest?.bridges || [])
    // `record: 'none'` is a DECLARATION that no record exists — and the one spelling of a
    // record this framework FORBIDS (a file for such a bridge is `record-forbidden` in
    // `doctor`). Warning about its absence names a remedy that is itself a problem, which
    // is what a session bridge reported from the field: `durability: 'snapshot'` with
    // `record: 'none'` (the value arrives from the owner after hydration, and the declared
    // `state` is the intended server paint) warned forever with no way to clear it.
    .filter((bridge: any) => bridge?.durability === 'snapshot' && !bridge.derived && bridge.record !== 'none')
    .map((bridge: any) => bridge.id)
    .filter((id: string) => !present.has(id))
    .sort()
    .map((id: string) => ({
      id,
      // Spelled the way `dataDirFor` spells it (`apps/<app>/__data`), not resolved: an
      // absolute machine path in a CI log names a folder the reader does not have.
      file: `${String(dir).replace(/\/+$/, '')}/${id}.json`,
      mock: mocks.get(id) ?? null,
    }))
  return { dir, exists, records: [...present].sort(), missing }
}

/**
 * The app a record folder belongs to.
 *
 * A record is per FRONT, and a front is an app tree, so the folder is derived from the
 * tree — there is no project-wide `data`/`mocks` key any more. A project with
 * no `fronts` is a single implicit front: it may hold one app, and that app is the one
 * answer. Two apps without declarations is refused by the scan before this is reached;
 * the throw here keeps a hand-built manifest from guessing.
 *
 * @param {object|null} front - A `ResolvedFront` (from `selectFront`), or null
 * @param {object} manifest - A manifest from scanProject()
 * @returns {string} The app name
 */
export function recordAppFor(front: any, manifest: any) {
  if (typeof front?.app === 'string' && front.app !== '') return front.app
  const apps = [...new Set<string>((manifest?.pages || []).map((page: any) => page.app).filter(Boolean))]
  if (apps.length === 1) return apps[0]
  throw new Error(
    `[loomor] record folders are per app (apps/<app>/__data, apps/<app>/__mocks), but this ` +
    `selection names ${apps.length === 0 ? 'no app' : `${apps.length} apps: ${apps.join(', ')}`}. ` +
    `Declare \`fronts\` so each record folder has exactly one owner.`,
  )
}

/** `apps/<app>/__data` or `apps/<app>/__mocks` — the only record folders. @private */
function recordsDirFor(front: any, manifest: any, kind: 'data' | 'mocks') {
  return `apps/${recordAppFor(front, manifest)}/__${kind}`
}

/**
 * The record folder a process boots: `apps/<app>/__data`.
 *
 * The folder is derived, never declared: a project-wide `data` key and a per-front
 * `fronts.<name>.data` were both removed, because a record belongs to the front that
 * reads it and one folder for several fronts made the reader guess whose record it was
 * `__data` is reserved: the scan never treats it as a feature or a tree.
 *
 * @param {object|null} front - A `ResolvedFront` (from `selectFront`), or null
 * @param {object} manifest - A manifest from scanProject()
 * @returns {string} A path relative to the project root
 */
export function dataDirFor(front: any, manifest: any) {
  return recordsDirFor(front, manifest, 'data')
}

/**
 * The fixture folder a dev process reads: `apps/<app>/__mocks`.
 *
 * Same folder rule as `dataDirFor`, because a fixture is the same value with a shorter
 * life. The difference is only who may read it: `dev` is the one caller, so the folder
 * never ships and a front's fixture cannot leak into a sibling's build — and that is
 * also why this one key may be moved (`fronts.<name>.mocks`, an embedder/test escape)
 * while a record folder may not.
 *
 * @param {object|null} front - A `ResolvedFront`, or null
 * @param {object} manifest - A manifest from scanProject()
 * @returns {string} A path relative to the project root
 */
export function mocksDirFor(front: any, manifest: any) {
  const declared = front?.mocks
  if (typeof declared === 'string' && declared !== '') return declared
  return recordsDirFor(front, manifest, 'mocks')
}

/**
 * Whether a dev boot reads `apps/<app>/__mocks` over `apps/<app>/__data`.
 *
 * `dev.mocks` is `true` unless the project says otherwise, because a fixture is what
 * a front develops against before a backend exists. Turning it off is the switch from
 * "the fixture stands in for the backend" to "the backend is live": the dev server
 * then boots the same model `serve` boots, so what a page paints is what ships, and a
 * stale fixture cannot hide a drifted record.
 *
 * A declared value that is not a boolean is refused rather than coerced: `'off'` is a
 * string that reads as `true`, and a switch that silently keeps the fixtures on is the
 * one failure this key exists to prevent.
 *
 * @param {object} [config] - The project config (`dev.mocks`)
 * @returns {boolean} Whether the fixture layer is on
 */
export function devMocksOf(config: any = {}) {
  const declared = config?.dev?.mocks
  if (declared === undefined) return true
  if (typeof declared !== 'boolean') {
    throw new Error(
      `[loomor] dev.mocks must be true or false (got '${declared}'): it decides whether ` +
      `\`dev\` boots apps/<app>/__mocks over apps/<app>/__data.`)
  }
  return declared
}

/**
 * The static folder a front serves at `/`: the front's own declaration, else the
 * front's own `apps/<app>/public`.
 *
 * One function for dev, serve and build: a favicon that answers in dev and 404s in the
 * artifact is the parity failure this resolver exists to prevent. `dev.assets` is gone,
 * and so is the project-wide `./public` as the DEFAULT: a static folder is
 * payload, and one folder three servers each copy is exactly what separate deployment
 * cannot keep in agreement (one level over). A front with no app tree (a
 * `routes`-only selection, or a project with no `fronts`) still gets `./public`, because
 * there is no tree to derive from.
 *
 * @param {object|null} front - A `ResolvedFront`, or null
 * @param {object} [config] - The project config
 * @returns {string} A path relative to the project root, spelled as declared
 */
/**
 * The one app a selection names, or null when it names none or several.
 *
 * Used by the folder resolvers that must work for a one-front project with no `fronts` key:
 * the selection then carries no `app`, and the tree it scanned is the only statement of it.
 * @private
 */
function singleAppOf(manifest: any) {
  const apps = [...new Set<string>((manifest?.pages || []).map((page: any) => page.app).filter(Boolean))]
  return apps.length === 1 ? apps[0] : null
}

/**
 * The static folder a front serves at `/` — and the only folder `build` copies.
 *
 * It belongs to the APP TREE: `fronts.<name>.public` when declared, else
 * `apps/<app>/public` — including a one-front project that declares no `fronts` at all,
 * whose single app is derived from the manifest. A project-wide `./public` is NOT a
 * front's folder: no front serves or copies it, so an asset kept there ships nowhere while
 * looking like the place assets belong (the scan refuses a root `public/` for that reason).
 * The `./public` return is the no-app case only, which the scan has already refused by the
 * time a command resolves it.
 *
 * @param {object|null} front - A `ResolvedFront`, or null for a frontless tree
 * @param {object} [config] - The project config (kept for callers' symmetry)
 * @param {object} [manifest] - The scanned tree, read only when the front names no app
 * @returns {string} A tree-relative POSIX path
 */
export function publicDirFor(front: any, _config: any = {}, manifest: any = null) {
  const declared = front?.public
  if (typeof declared === 'string' && declared !== '') return declared
  const app = typeof front?.app === 'string' && front.app !== '' ? front.app : singleAppOf(manifest)
  return app ? `apps/${app}/public` : './public'
}

/**
 * The per-front spelling of a declared stylesheet path.
 *
 * A DECLARATION is project-wide; an artifact is not. Three fronts run as three
 * processes (`dev:store`, `dev:admin`, `dev:seller`), and each one compiles at boot and
 * recompiles on every reload — into the file this function names. One path for all of
 * them is three writers and one reader: whichever front compiled last decides the CSS
 * every server answers with, so a store page can paint with the admin's sheet, and the
 * three `dist/` copies all carry the same bytes because each build read the neighbour's
 * compile.
 *
 * `{front}` in the declaration is replaced; otherwise the front's name is inserted
 * before the extension (`.loomor/cache/tailwind.css` →
 * `.loomor/cache/tailwind.store.css`). A project with no front keeps the declared path
 * verbatim, which is what an authored `<link href>` already names.
 *
 * `suffix: false` is for the URL. The compiled FILE must never be shared, but a URL is
 * authored markup (`<link href="/css/tailwind.css">` in the app's head), so it may only
 * change where the project asked for it with `{front}` — suffixing it silently would
 * 404 the stylesheet of every existing multi-front project.
 *
 * @param {string} path - The declared `out` or `url`
 * @param {string|null} front - The selected front's name, or null
 * @param {boolean} [suffix=true] - Add the front's name when there is no placeholder
 * @returns {string} The path this front owns
 */
export function perFrontArtifact(path: string, front: string | null, suffix = true): string {
  if (!path) return path
  if (path.includes('{front}')) {
    return front ? path.replace(/\{front\}/g, front) : path.replace(/\.\{front\}/g, '').replace(/\{front\}/g, '')
  }
  if (!front || !suffix) return path
  const ext = /\.[a-z0-9]+$/i.exec(path)
  return ext ? `${path.slice(0, ext.index)}.${front}${ext[0]}` : `${path}.${front}`
}

/**
 * `dev.tailwind` with its entry and its artifacts resolved for THIS front.
 *
 * The stylesheet is authored per tree — `apps/<app>/shared/styles/tailwind.css` — for
 * the same reason `public` is: a design system a front never references is weight a
 * sibling's server should not carry, and one project-wide sheet is one folder every
 * server copies. `dev.tailwind.input` stays as the declared override (a single-app
 * project, a sheet outside the tree), and it is what a project with no `fronts` must
 * use, since there is no tree to derive from.
 *
 * `out` and `url` are resolved per front through `perFrontArtifact`, because the
 * servers run concurrently: the compiled file is a per-front artifact even when the
 * declaration is one line. Declare `url: '/css/tailwind.{front}.css'` to make the URL
 * itself distinct too (the `<link>` in each app's head then names its own front, which
 * is what a front compiled for another one cannot satisfy).
 *
 * `scanRoot` and `sources` are the front's SCAN scope, and they are the difference
 * between three sheets that happen to have different names and three sheets that carry
 * different classes. Tailwind v4 discovers content by walking the process's working
 * directory, and the compiler used to run it from the project root: measured on the
 * reference project, ONE authored entry compiled to 112 086 bytes from the root, 109 323
 * from the app tree and 110 679 from a SIBLING's tree — the working directory decides,
 * and `@source` is only ever additive. So the compile runs with its cwd inside the
 * front's own tree (`scanRoot`) and the trees the front actually SERVES are named
 * explicitly (`sources`): a class the front renders is in, including a fallback page
 * whose tree is not its own, and a class only a sibling renders is out. A project whose
 * sheet must reach something else says so itself, with `@source`.
 *
 * A project that declares `dev.tailwind` and has neither an app nor an `input` is a
 * configuration error, not a silent skip: the pages link the URL, so a sheet that was
 * never authored would 404 on every page of the front.
 *
 * @param {object|null} front - A `ResolvedFront`, or null
 * @param {object} [config] - The project config (`dev.tailwind`)
 * @param {object|null} [manifest] - The selected front's manifest (its `pages[].root`
 *   are the trees the front serves)
 * @returns {{input: string, out: string, url?: string, scanRoot: string|null, sources: string[]}|null} The options to compile with
 */
export function tailwindOptionsFor(front: any, config: any = {}, manifest: any = null) {
  const declared = config?.dev?.tailwind
  if (!declared) return null
  const own = typeof declared.input === 'string' && declared.input !== '' ? declared.input : null
  const app = front?.app
  const derived = typeof app === 'string' && app !== '' ? `apps/${app}/shared/styles/tailwind.css` : null
  const input = own || derived
  if (!input) {
    throw new Error(
      `[loomor] dev.tailwind declares no \`input\` and this selection names no app tree, so there is no ` +
      `stylesheet to compile. Write \`input\` explicitly, or select a front with a \`root\` ` +
      `(the derived entry is apps/<app>/shared/styles/tailwind.css).`)
  }
  const frontName = typeof front?.name === 'string' && front.name !== '' ? front.name : null
  const sources = tailwindSourcesFor(front, manifest)
  return {
    ...declared,
    input,
    out: perFrontArtifact(declared.out, frontName),
    url: declared.url ? perFrontArtifact(declared.url, frontName, false) : declared.url,
    // The cwd the compiler runs in, and the trees it names as sources. `app` first
    // because it is the front's own tree by definition; `sources[0]` covers a front
    // selected without one.
    scanRoot: app ? `apps/${app}` : (sources[0] || null),
    sources,
  }
}

/**
 * The trees a front's stylesheet must scan: its own app tree, plus every tree its
 * manifest reads a page from.
 *
 * Derived rather than declared, for the reason `public` and `input` are: the front's
 * pages already name their tree (`page.root`, recorded by the scan on EVERY page), so a
 * class the front renders is a class the sheet carries — including a fallback page whose
 * tree is not the front's own (`/system/not-found` in the reference project). Classes
 * that only a SIBLING renders stay out, which is the half that automatic content
 * detection got wrong: it walks one working directory and every front compiled from the
 * project root, so each sheet was the union of all three apps' classes.
 *
 * @param {object|null} front - A `ResolvedFront`, or null
 * @param {object|null} [manifest] - The selected front's manifest
 * @returns {string[]} Root-relative tree paths, deduped, in scan order
 */
export function tailwindSourcesFor(front: any, manifest: any = null) {
  const roots = new Set<string>()
  const app = front?.app
  if (typeof app === 'string' && app !== '') roots.add(`apps/${app}`)
  for (const page of manifest?.pages || []) {
    const root = page?.root
    if (typeof root === 'string' && root !== '') roots.add(root)
  }
  return [...roots]
}

/**
 * Every record folder the project has: one per app/front.
 *
 * The unit is the FOLDER, and a folder now has exactly one owner (`apps/<app>/…`).
 * The front name is carried only so `snapshot --all` and `doctor` can name which front
 * a folder belongs to; two fronts never share a path.
 *
 * @param {object} manifest - A manifest from scanProject()
 * @param {object} [config] - The project config (`fronts`)
 * @returns {{front: string, app: string, dir: string}[]} One entry per front/app
 */
export function dataDirsFor(manifest: any, config: any = {}) {
  const declared = config?.fronts
  if (declared && typeof declared === 'object') {
    const dirs: { front: string, app: string, dir: string }[] = []
    for (const [name, front] of Object.entries<any>(declared)) {
      if (name === 'default' || !front || typeof front !== 'object') continue
      const app = typeof front.root === 'string' ? /^apps\/([\w.-]+)$/.exec(front.root.replace(/\\/g, '/').replace(/^\.\//, ''))?.[1] : null
      if (!app) continue
      dirs.push({ front: name, app, dir: `apps/${app}/__data` })
    }
    return dirs
  }
  const apps = [...new Set<string>((manifest?.pages || []).map((page: any) => page.app).filter(Boolean))]
  if (apps.length > 1) {
    throw new Error(
      `[loomor] record folders are per app, but this project has ${apps.length} apps without a ` +
      `\`fronts\` declaration (${apps.join(', ')}). Declare one front per app so each ` +
      `apps/<app>/__data has an owner.`,
    )
  }
  return apps.map((app) => ({ front: app, app, dir: `apps/${app}/__data` }))
}

/**
 * The folders NO URL may answer from: every `__data` and `__mocks` folder.
 *
 * `__data` sits inside an app tree, and `/shared/**` answers every file under a tree —
 * so the guard must name every folder, not just the project's. `__mocks` is included
 * for the same reason: a fixture named after a bridge is not a module.
 *
 * @param {object} manifest - A manifest from scanProject()
 * @param {object} [config] - The project config
 * @returns {string[]} Paths relative to the project root, deduped
 */
export function privateDirsFor(manifest: any, config: any = {}) {
  const dirs: string[] = []
  for (const entry of dataDirsFor(manifest, config)) {
    dirs.push(entry.dir, `apps/${entry.app}/__mocks`)
  }
  return [...new Set(dirs)]
}

/**
 * One id, two folders, two contents — the drift a per-front copy can grow.
 *
 * A record is generated, so copies are meant to agree: the same `snapshot` run writes
 * every folder that boots the bridge. When they disagree, one front paints a record
 * the backend no longer returns, and nothing in the build says so. This is the report
 * that says so — bytes, not JSON: a hand-edited copy IS the drift, and a formatting
 * difference is a second writer, which is the thing to find.
 *
 * Only ids present in TWO OR MORE folders are compared, so a single folder is never
 * "drift" and an intentionally different `state` default is not a finding.
 *
 * @param {object} spec
 * @param {string} spec.rootDir - Project root
 * @param {object} spec.manifest - A manifest from scanProject()
 * @param {object} [spec.config] - The project config (`fronts`)
 * @returns {{dirs: {front: string, app: string, dir: string}[],
 *   duplicates: {id: string, files: string[]}[]}}
 */
export function recordDrift({ rootDir, manifest, config = {} }: any) {
  const dirs = dataDirsFor(manifest, config)
  if (dirs.length < 2) return { dirs, duplicates: [] }
  const byId = new Map<string, { file: string, body: string }[]>()
  for (const entry of dirs) {
    let files: string[] = []
    try {
      files = readdirSync(resolve(rootDir, entry.dir))
    } catch {
      continue
    }
    for (const file of files) {
      if (!file.endsWith('.json')) continue
      const id = file.slice(0, -'.json'.length)
      let body = ''
      try {
        body = readFileSync(resolve(rootDir, entry.dir, file), 'utf8')
      } catch {
        body = ''
      }
      const list = byId.get(id) || []
      list.push({ file: `${entry.dir}/${file}`, body })
      byId.set(id, list)
    }
  }
  const duplicates = [...byId.entries()]
    .filter(([, files]) => files.length > 1 && files.some((copy) => copy.body !== files[0].body))
    .map(([id, files]) => ({ id, files: files.map((copy) => copy.file) }))
    .sort((left, right) => left.id.localeCompare(right.id))
  return { dirs, duplicates }
}

/**
 * Every DEVELOPMENT-ONLY mock under the project's mock directory.
 *
 * A mock is app data, not app code with a home of its own like a service: the record
 * a bridge would have read from its backend. So it is named after the bridge id it
 * stands in for (`catalog.mock.js` → `catalog`) and lives beside the snapshots it
 * overrides — same folder shape (`apps/<app>/__data`), different lifetime, because a
 * fixture that ships is a bug and a snapshot that looks like a fixture gets deleted by
 * mistake.
 *
 * The folder is read by `dev` only (see `loadProjectModel`'s `mode`), never by
 * `build`/`serve`.
 *
 * @param {string} rootDir - Project root
 * @param {string} [mocksDir='./mocks'] - The folder to read; callers resolve it with
 *   `mocksDirFor` (`apps/<app>/__mocks`)
 * @returns {{ id: string, file: string, rel: string }[]} Mock id → its file
 */
export function readProjectMocks(rootDir: any, mocksDir = './mocks') {
  const dir = resolve(rootDir, mocksDir)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((file) => file.endsWith('.mock.js'))
    .sort()
    .map((file) => ({
      id: file.slice(0, -'.mock.js'.length),
      file,
      rel: relative(rootDir, join(dir, file)).replace(/\\/g, '/'),
    }))
}

/**
 * A mock module's record, as the bridge's next snapshot.
 *
 * The export shape is deliberately the VALUE the transport would have returned: a
 * record, or a function that returns one (sync or async), so a scenario that depends
 * on the query (`({ url }) => ...`) stays possible without giving the mock a second
 * grammar. `default` is the documented spelling; `mock` is accepted because a file
 * called `*.mock.js` should not force a default export to be legal.
 *
 * Evaluated through `moduleUrl` so an edited mock is a NEW module on the next reload:
 * Node caches by URL, and a mock that keeps its first value would look like "my edit
 * did nothing" (`dev` reloads the model, not the process).
 *
 * @param {string} rootDir - Project root
 * @param {{ file: string, rel: string, id: string }} mock - From `readProjectMocks`
 * @returns {Promise<object|any[]>} The record to publish as this bridge's snapshot
 */
async function mockRecordOf(rootDir: any, mock: any) {
  const mod = await import(moduleUrl(rootDir, mock.rel))
  const declared = mod.default ?? mod.mock ?? mod.record
  if (declared === undefined) {
    throw new Error(
      `[loomor] ${mock.rel} exports no record: a mock is the value its bridge would have read, ` +
      `so it must export one (\`export default { … }\`, or a function that returns it).`)
  }
  const record = typeof declared === 'function' ? await declared() : declared
  if (record === null || typeof record !== 'object') {
    throw new Error(
      `[loomor] ${mock.rel} produced ${record === null ? 'null' : `a ${typeof record}`}: a mock's ` +
      `value is the bridge's record — an object (or an array for its \`items\`).`)
  }
  return record
}

/**
 * A data file's record as a bridge's `state`: an array file is that home's
 * `items`, anything else is already a record.
 *
 * @param {unknown} value - Parsed data file
 * @returns {object} The record
 */
export function wrapRecord(value: any) {
  if (Array.isArray(value)) return { items: value }
  if (value && typeof value === 'object') return value
  return { value }
}

/**
 * A cache-busting URL for a project module, keyed by its CURRENT bytes.
 *
 * Node's ESM cache is keyed by URL alone, so a second `import()` of a module that
 * was edited in between hands back the FIRST evaluation — an edit to a
 * `.bridge.js` (its `state`, its `projection`) would be invisible to the reload, a
 * failure mode whose only symptom is "the change did nothing". Hashing the bytes
 * makes an edited module a new URL (re-evaluated) and an untouched one the same URL
 * (not re-evaluated); the bridge it declares is still the singleton, which is what
 * `reapplyBridgeSnapshot` then updates.
 *
 * @param {string} rootDir - Project root
 * @param {string} relFile - Path relative to it
 * @returns {string} A file URL that changes exactly when the file does
 * @private
 */
function moduleUrl(rootDir: any, relFile: any) {
  const source = readFileSync(join(rootDir, relFile), 'utf8')
  let hash = 2166136261
  for (let i = 0; i < source.length; i++) {
    hash ^= source.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `${pathToFileURL(join(rootDir, relFile)).href}?loomor=${(hash >>> 0).toString(36)}`
}

/** `store:cart` → `cart` — the bridge a namespace belongs to (file 05 §1.1). @private */
export function bridgeIdOfNamespace(namespace: any) {
  const text = String(namespace)
  const colon = text.indexOf(':')
  return colon === -1 ? text : text.slice(colon + 1)
}

/**
 * Import the project's bridge modules and hand back their live APIs.
 *
 * The modules are imported rather than parsed because a bridge already declares
 * everything the server needs and Node can execute the declaration: its `state`
 * (the schema AND the defaults), its derived `select`, its `projection`. Before
 * importing, `bridgeSnapshots` is published on the manifest global the runtime
 * already reads (ladder step 2) — so every bridge adopts the server
 * truth through the SAME code path SSR and hydration use, instead of a second
 * merge implemented here.
 *
 * Throws when the registry names a bridge whose module does not export it: a
 * silently missing bridge would serve an empty snapshot forever.
 *
 * @param {object} spec
 * @param {string} spec.rootDir - Project root
 * @param {object} spec.manifest - Manifest from scanProject() (bridge registry)
 * @param {object} spec.snapshots - Snapshot values to publish before importing
 * @returns {Promise<Map<string, object>>} Bridge id → its live API
 */
export async function loadProjectBridges({ rootDir, manifest, snapshots }: any) {
  registerRuntimeResolver()
  // This process is a SERVER, and the runtime must know it: `sync.read()` reconciles
  // a page with the app's server over a page-relative URL ('/api/catalog'), which a
  // module imported here has no page for (runtime/Bridge.js). Set before the first
  // import, because creating a bridge is when the ladder runs.
  globalThis.__LOOMOR_SERVER__ = true
  globalThis.__LOOMOR_PAGE_MANIFEST__ = { ...(globalThis.__LOOMOR_PAGE_MANIFEST__ || {}), bridgeSnapshots: snapshots }

  const loaded = new Map<any, any>()
  // One module can host one bridge: the registry pairs each id with its file.
  for (const { id, file } of manifest.bridges || []) {
    const mod = await import(moduleUrl(rootDir, file))
    const api = Object.values<any>(mod).find((value) => value && typeof value === 'object' && (value as any).name === id && typeof (value as any).get === 'function')
    if (!api) {
      throw new Error(`[loomor] bridge '${id}' is registered from ${file}, but that module exports no bridge with that id ` +
        `(the registry and the file must agree)`)
    }
    loaded.set(id, api)
  }
  return loaded
}

/**
 * The `projection` a bridge declares in its own createBridge config, or null
 * Declared where the home is declared, so the model reads it from
 * the live bridge and the RUNTIME runs the very same function after every write
 * and every adoption — one declaration, both environments, no second
 * implementation of the same rule.
 * @private
 */
function projectionOf(api: any) {
  const projection = typeof api?.projection === 'function' ? api.projection() : null
  return typeof projection === 'function' ? projection : null
}

/**
 * Reject or accept a record against the two things a BRIDGE declares.
 *
 *   1. the RUNTIME's: a derived bridge is a projection — its value is computed, so
 *      nothing may persist one (runtime/DerivedBridge forbids the same write).
 *   2. the SCHEMA's: every key must be declared and every top-level type must match
 *      the declared default's type — a record the island family cannot adopt is a
 *      record the server must not keep (an undeclared key is DROPPED at adoption,
 * is exactly how a page renders one thing and the client
 *      believes another).
 *
 * Nothing more: an entity's own rules (a cart line carries id/name/price/qty) are
 * DECISIONS, and a Bridge makes no decisions — "if a piece of code makes a decision,
 * it does not belong in a Bridge", "✅ CORRECT: Backend validates"
 * The app's backend is a feature service, which claims
 * its own endpoint before every framework URL (cli/dev-server.js) and
 * may write through `ctx.model.write` — that is where a record contract belongs.
 *
 * The returned string is the rejection reason; null means the record is accepted.
 *
 * @private
 * @param {object} api - The bridge's live api
 * @param {object} record - The record a client wants persisted
 * @returns {string|null} The rejection reason, or null when accepted
 */
function rejectionOf(api: any, record: any) {
  if (api?.derived === true) {
    return `bridge '${api.name}' is derived — its value is a projection, not a record; writes are forbidden`
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return 'the record must be a plain object'
  }
  const defaults = typeof api?.defaults === 'function' ? api.defaults() : null
  if (defaults) {
    for (const key of Object.keys(record)) {
      if (!(key in defaults)) {
        return `key '${key}' is not declared in bridge '${api.name}' — the declared state is the schema`
      }
      const declared = defaults[key]
      const value = record[key]
      if (declared === null || declared === undefined) continue // no type to check against
      const kind = Array.isArray(declared) ? 'array' : typeof declared
      const actual = Array.isArray(value) ? 'array' : typeof value
      if (kind !== actual) {
        return `key '${key}' must be ${kind === 'array' ? 'an array' : `a ${kind}`} (declared default: ${JSON.stringify(declared)}) — got ${actual}`
      }
    }
  }
  return null
}

/**
 * The project's data model for one process: the snapshot every request starts
 * from, the bridges behind it, and the write store on top.
 *
 * @param {object} spec
 * @param {string} spec.rootDir - Project root
 * @param {object} spec.config - Project config (`fronts`, `backend`, `ssr` …); the
 *   record folders are derived, so they have no key here
 * @param {object} spec.manifest - Manifest from scanProject()
 * @param {'dev'|'production'} [spec.mode='production'] - Who is booting. `dev` adds
 *   the mocks layer; every other caller gets the records that SHIP. The default is
 *   `production` on purpose: a caller that forgets the flag must lose the fixture,
 *   never ship it.
 * @param {{log: Function, error: Function}} [spec.log] - Console replacement
 * @returns {Promise<object>} The model (see the returned object's own docs)
 */
export async function loadProjectModel({ rootDir, config = {}, manifest, dataDir: declaredDir, mocksDir: declaredMocks, log = console, onRecordWritten, mode = 'production' }: any) {
  // The folders THIS process boots: derived from the app tree, never merged with a
  // second folder — see `dataDirFor`/`mocksDirFor`.
  const dataDir = declaredDir || dataDirFor(null, manifest)
  const mocksDir = declaredMocks || mocksDirFor(null, manifest)
  /** Mocks are a DEVELOPMENT layer — see the ladder in `buildSnapshots`. @private */
  const development = mode === 'dev'
  /** Where each served record CAME FROM (`mock`, `data`), by bridge id. @private */
  let sources: Record<string, string> = {}
  /** Writes are the session's, in memory, for the life of the process (dev only). @private */
  const writeStore = new Map<any, any>()

  /** The front names this project declares — every prefix a namespace may carry. @private */
  const frontNames = new Set<string>(Object.keys(config?.fronts || {}))

  /**
   * The BRIDGE a namespace belongs to, resolved through the declarations this process
   * booted rather than by slicing the text.
   *
   * `bridgeIdOfNamespace` assumes the tail of `<owner>:<id>` IS the id, which holds for a
   * bridge named after its record (`store:cart` → `cart`) and fails for every other id: a
   * bridge `docTree` declaring `scribe:doc-tree` resolved to `doc-tree`, so
   * `/api/bridges/scribe:doc-tree` answered `null`, a write to the record's OWN namespace
   * was refused `E_BRIDGE_WRITE_UNKNOWN_HOME`, and a session write painted under a key no
   * page reads. The declaration is the truth here; the slice stays as the fallback for a
   * namespace this process does not boot (a sibling front's), where no declaration exists.
   * @private
   */
  function idOfNamespace(namespace: any) {
    const text = String(namespace)
    for (const [id, declared] of Object.entries(namespaces)) {
      if (declared === text) return id
    }
    return bridgeIdOfNamespace(text)
  }

  /**
   * Does this session's write under `namespace` belong to the request being rendered?
   *
   * A write is keyed by its FULL namespace (`store:cart`) while a page reads its record
   * by bridge id (`cart`), so collapsing the two needs a rule for the prefix — and "the
   * last writer wins" is the wrong one: with two fronts on one backend, a write to
   * `admin:catalog` would paint the store's own `/catalog` page, while the client —
   * which reads its OWN namespace through `sync.read` — repaints the right record a tick
   * later. That divergence is what forbids (the server's first paint is the
   * truth the client has to agree with).
   *
   * The rule, in order:
   *   1. no prefix at all (`cart`) — the bridge's own id, the spelling every home and
   *      every route already agrees on;
   *   2. the home declares where its record LIVES (`sync.namespace`) — that declaration
   *      decides, and it decides for every front: two fronts that share a bridge share
   *      one namespace (`store:session` is read by the store, the admin and the seller),
   *      so their pages keep painting it. A namespace the home did not declare is a
   *      DIFFERENT record: the client reads its own, so the server paints nothing here;
   *   3. a home that declares no namespace owns no prefix of its own: accept any
   *      namespace except one naming a SIBLING front (`admin:catalog` is the admin's
   *      record and the admin's own page must paint it — the store's `/catalog` must
   *      not).
   *
   * Nothing is ever lost: `recordFor` keys by the full namespace, so a record that does
   * not paint here is still served at `/api/bridges/<namespace>`, where it belongs.
   *
   * @private
   * @param {string} namespace - The write's namespace (`store:cart`)
   * @param {string|null} front - The front this request is rendered for
   * @returns {boolean} Whether this request's snapshot includes the write
   */
  function paintsRequest(namespace: any, front: any) {
    const text = String(namespace)
    const colon = text.indexOf(':')
    if (colon === -1) return true
    // A project with no `fronts` has no two fronts' records to tell apart, and a caller
    // that named no front (`build`) scopes nothing — today's behaviour, kept.
    if (frontNames.size === 0 || !front) return true
    const declared = namespaces[idOfNamespace(text)]
    if (declared) return declared === text
    const prefix = text.slice(0, colon)
    return prefix === String(front) || !frontNames.has(prefix)
  }

  /** The snapshot currently served — replaced IN PLACE by reload(). @private */
  let snapshots: Record<string, any> = {}
  /**
   * Each home's own `projection`, by bridge id — what the serve boundary runs over
   * session writes. Replaced together with `snapshots` on reload.
   * @private
   */
  let projections: Record<string, any> = {}
  /**
   * The namespace each home declares for its OWN record (`sync.namespace`), by bridge id
   * the identity a write has to match before it may paint a page. Two
   * fronts that share a bridge share this namespace too. Replaced with `snapshots` on
   * reload. @private
   */
  let namespaces: Record<string, string> = {}
  /**
   * Each bridge's declared READ contract (F39), by id.
   *
   * Built once from the manifest because it is a property of the DECLARATION, not of the
   * records: a reload re-reads data and never changes who may read it. Absent from the map
   * means the declaration stated none — which the two servers read as `same-origin`, so a
   * tree that declares nothing answers exactly the bytes it always did.
   * @private
   */
  const readContracts = new Map<string, string>()
  for (const bridge of manifest?.bridges || []) {
    if (bridge && typeof bridge.id === 'string') {
      readContracts.set(bridge.id, String((bridge as any).read || 'same-origin'))
    }
  }

  /**
   * (Re)build every bridge's snapshot from what the tree declares right NOW.
   *
   * Called once at boot and again on every reload, so it is a function of the
   * tree's current bytes and nothing else — a second call must produce what a
   * fresh process would, which is why the bridges are re-seeded rather than
   * merely re-read (their state still holds the PREVIOUS snapshot).
   * @private
   */
  async function buildSnapshots() {
    const data = readProjectData(rootDir, dataDir)
    // A home that declares `record: 'none'` has no file: its value is the CALLER's
    // (a visitor's session), so a shared file would publish one person's state to
    // everyone who gets the page. Read through one place, so `dev`, `serve` and
    // `build` cannot disagree about it.
    const recordless = new Set<string>((manifest.bridges || [])
      .filter((bridge: any) => bridge.record === 'none')
      .map((bridge: any) => String(bridge.id)))
    const withheld = Object.keys(data).filter((id) => recordless.has(id))
    for (const id of withheld) delete data[id]
    if (withheld.length > 0) {
      log.log?.(`[loomor] withheld record(s) ${withheld.join(', ')} — their bridge declares ` +
        `record: 'none', so no file stands in for it`)
    }
    // Step 1 — the raw records: a data file per bridge, arrays as that home's items.
    // `dev`/`serve` read the app's seed files; `build` is the caller that must withhold
    // session-scoped records, because a static page has no visitor (build.ts).
    const raw: Record<string, any> = {}
    const nextSources: Record<string, string> = {}
    for (const [stem, value] of Object.entries<any>(data)) {
      raw[stem] = wrapRecord(value)
      nextSources[stem] = 'data'
    }

    // Step 1a — a DEVELOPMENT mock outranks the data file, and a production boot never
    // looks at it. This is the one seam a fake record is allowed to enter through: the
    // bridge's own snapshot, so every consumer (SSR, hydration, `/api/<id>`) keeps one
    // source and the bridge stays a channel (`state` is its schema, not its content).
    const mocks = development ? readProjectMocks(rootDir, mocksDir) : []
    for (const mock of mocks) {
      const known = (manifest.bridges || []).some((bridge: any) => bridge.id === mock.id)
      if (!known) {
        // `__mocks` is this app's own folder, so a fixture naming a bridge the front
        // does not boot is an ownership error, not a sibling's fixture to skip.
        throw new Error(
          `[loomor] ${mock.rel} names bridge '${mock.id}', which no \`.bridge.js\` in this project declares — ` +
          `a mock is named after the bridge it stands in for, so a typo here is a fixture nobody reads.`)
      }
      raw[mock.id] = wrapRecord(await mockRecordOf(rootDir, mock))
      nextSources[mock.id] = 'mock'
    }
    if (mocks.length > 0) {
      log.log?.(`[loomor] dev mocks: ${mocks.map((mock: any) => `${mock.id} (${mock.rel})`).join(', ')} — build/serve never read them`)
    }

    // Step 2 — the bridges adopt those records (declared defaults under the data,
    // exactly as the runtime's SSR ladder does it), and each home may project its
    // own record into its own state (`projection`).
    const bridges = await loadProjectBridges({ rootDir, manifest, snapshots: raw })

    // Step 1b — re-seed the LIVE bridges from the records just read. This is what
    // makes a rebuild a rebuild instead of a no-op: `createBridge` is a singleton per
    // id, so on the second call the modules are cached and nothing re-applies the
    // record — `get()` below would hand back the PREVIOUS snapshot, and a reload would
    // report success while serving yesterday's data. On the first call this is
    // idempotent (it resets to the declared defaults and merges the same record the
    // runtime's own ladder already merged).
    for (const { id } of manifest.bridges || []) reapplyBridgeSnapshot(id, raw[id])

    const next: Record<string, any> = {}
    const projections: Record<string, any> = {}
    const projected: any[] = []
    for (const id of Object.keys(nextSources)) {
      const api = bridges.get(id)
      if (!api || api.get() === undefined) delete nextSources[id]
    }
    for (const { id, file } of manifest.bridges || []) {
      const api = bridges.get(id)
      const value = api.get()
      const projection = projectionOf(api)
      if (!projection) { if (value !== undefined) next[id] = value; continue }
      projections[id] = { fn: projection, file }
      projected.push([id, file, value, projection])
    }
    // A projection runs AFTER the rows above: it reads the record it projects.
    for (const [id, file, value, projection] of projected) {
      try {
        next[id] = projection(value)
      } catch (error: any) {
        throw new Error(`[loomor] the projection exported by ${file} failed for bridge '${id}': ${error.message}`)
      }
    }
    // Where each home's record LIVES, by bridge id: the namespace its own transport
    // declares (`createBridge` derives one from `persist.namespace` for a synced home).
    // Read from the live bridge, like `projection` above — the declaration is the
    // config's, and the server must not keep a second copy of it.
    const namespaces: Record<string, string> = {}
    for (const { id } of manifest.bridges || []) {
      const declared = bridges.get(id)?.namespace?.()
      if (typeof declared === 'string' && declared !== '') namespaces[id] = declared
    }
    return { data, bridges, snapshots: next, projections, namespaces, sources: nextSources }
  }

  const boot = await buildSnapshots()
  const bridges = boot.bridges
  snapshots = boot.snapshots
  projections = boot.projections
  namespaces = boot.namespaces
  sources = boot.sources

  /**
   * Re-read the project's data and hand the live bridges the new truth.
   *
   * Two things make a reload more than a re-import of the modules (which changes
   * nothing, because `createBridge` is a singleton per id and returns the existing
   * instance): every bridge of that snapshot is told the new value
   * (`reapplyBridgeSnapshot` ladder step 2 at live time), and the
   * snapshot map the server serves is REPLACED in place, so a request that already
   * captured the previous one is unaffected. Session writes are untouched: they
   * outrank the file, which is what the write store already means.
   *
   * Throws on a bad data file or projection — a typo must not silently serve the
   * previous values as though the edit never happened.
   *
   * @returns {Promise<{bridges: number, changed: string[]}>} What the reload moved
   */
  async function reload() {
    const next = await buildSnapshots()
    const changed: any[] = []
    for (const [id, value] of Object.entries<any>(next.snapshots)) {
      const before = JSON.stringify(snapshots[id])
      if (JSON.stringify(value) !== before) changed.push(id)
    }
    for (const id of Object.keys(snapshots)) if (!(id in next.snapshots)) changed.push(id)
    // The live bridges already carry the new truth: `buildSnapshots` re-seeded them
    // while it read it (step 1b), which is also what makes a derived bridge's `select`
    // see its updated source. Only the served map is swapped here.
    snapshots = next.snapshots
    projections = next.projections
    namespaces = next.namespaces
    sources = next.sources
    return { bridges: Object.keys(snapshots).length, changed }
  }

  /**
   * A written record, re-derived by its own home's `projection`.
   *
   * The serve boundary is the second place a projection runs — after boot — so the
   * value a derived key carries is always the projection's answer, never a client's
   * arithmetic that arrived in the write. `write` below already refuses a record
   * the projection cannot handle, so a failure here can only mean a reload changed
   * the projection under a record written earlier; like every other dev-mode
   * degradation the written record keeps serving and the reason is logged — not a
   * 500 on a page the write never touched.
   *
   * @private
   * @param {string} id - Bridge id
   * @param {unknown} record - The raw written record
   * @returns {unknown} The projected record, or the raw one when this home has no
   *   projection (or its projection failed — logged, never silent)
   */
  function projectWritten(id: any, record: any) {
    const projection = projections[id]
    if (!projection || record === null || record === undefined) return record
    try {
      return projection.fn(record)
    } catch (error: any) {
      log.error(`[loomor] the projection exported by ${projection.file} failed for a session write on bridge '${id}': ${error.message} — serving the raw record`)
      return record
    }
  }

  /**
   * Validate ONE write without applying it — the half `write()` and `writeMany()` share.
   *
   * A transaction has to be able to refuse after checking every home and before storing
   * any of them, so the three checks live here once: the home is registered, the record
   * fits the bridge's declared state, and the home's own projection can adopt it.
   * @private
   */
  const validateWrite = (namespace: any, body: any) => {
    const name = String(namespace)
    const id = idOfNamespace(name)
    // A record has ONE home, and this process boots only its front's.
    // A write for an id this registry does not hold used to land in the session store
    // and answer `{ ok: true }`: a cross-front write that looked accepted and painted
    // nowhere. The read path already answers 404 for it; the write must not be kinder.
    if (!bridges.has(id)) {
      return {
        ok: false as const,
        code: 'E_BRIDGE_WRITE_UNKNOWN_HOME',
        error: `no bridge '${id}' on this front — a record's home is the front that registers it ` +
          `(the namespace '${name}' is not in this registry)`,
      }
    }
    const record = body?.data ?? body
    const reason = rejectionOf(bridges.get(id), record)
    if (reason !== null) return { ok: false as const, code: 'E_BRIDGE_WRITE_SCHEMA', error: reason }
    // The third thing the boundary asks this home: can the home's
    // own projection handle the record? A schema-clean record the projection
    // cannot adopt would poison every later serve, so it is refused HERE, with the
    // file named — the write-side twin of boot's loud projection failure.
    const projection = projections[id]
    if (projection) {
      try {
        projection.fn(record)
      } catch (error: any) {
        return { ok: false as const, code: 'E_BRIDGE_WRITE_PROJECTION', error: `the projection exported by ${projection.file} failed for bridge '${id}': ${error.message}` }
      }
      // The boundary's half of the keep-rule (09 row 203/204): a frame CARRIES the record, so
      // every key this home's projection READS has to be in it. An omission is not a clear — a
      // writer that means "empty" sends the empty value (`items: []`), which is also what a page
      // adopting the record needs to see. Leaving the key out is the difference that had the
      // cart's frames arrive as `{ count, total }`: the write landed, the feature's own service
      // was the only thing that noticed, and the record the server re-derived was an empty
      // basket. The derived keys are NOT demanded here — they are the projection's answer and
      // sending one is what an owner refuses (01 §6).
      const defaults = typeof bridges.get(id)?.defaults === 'function' ? bridges.get(id).defaults() : {}
      const read = projectionReadKeys(projection.fn, record, defaults)
      for (const key of read) {
        if (key in record || !(key in defaults)) continue
        return {
          ok: false as const,
          code: 'E_BRIDGE_WRITE_READ_KEY',
          error: `the write for bridge '${id}' omits '${key}', which the projection exported by ${projection.file} READS — a frame carries the RECORD, so a key is cleared by sending its empty value, never by leaving it out`,
        }
      }
    }
    return { ok: true as const, plan: { name, body } }
  }

  /** Apply ONE validated write and announce it. @private */
  const applyWrite = (plan: any) => {
    writeStore.set(plan.name, plan.body)
    // The record changed for EVERY page, not only the one that wrote it: open tabs
    // hear it on the record-events stream (`cli/bridgeEvents.ts`) and re-read this
    // record. Identity only — the stream never carries the record, and a listener
    // that throws must not turn an accepted write into a failed one.
    if (typeof onRecordWritten === 'function') {
      try {
        onRecordWritten({ namespace: plan.name, timestamp: plan.body?.timestamp, version: plan.body?.version })
      } catch {
        // an announcement is a hint; the write already landed
      }
    }
    return { ok: true as const }
  }

  /** Every namespace's CURRENT record, for a transaction refusal's rollback. @private */
  const currentRecordsOf = (writes: any[]) => {
    const held: Record<string, any> = {}
    for (const write of writes) {
      const name = String(write?.namespace)
      if (name in held) continue
      const written = writeStore.get(name)
      if (written !== undefined) { held[name] = projectWritten(idOfNamespace(name), written?.data ?? written); continue }
      const id = idOfNamespace(name)
      held[name] = id in snapshots ? snapshots[id] : null
    }
    return held
  }

  return {
    /** Data file stem → parsed JSON, read freshly on every reload. */
    get data() { return boot.data },
    /** Every bridge of the registry, by id. */
    bridges,
    /** The snapshot currently served: bridge id → value. */
    get snapshots() { return snapshots },
    /**
     * Where each served record came from: `mock` (dev only) or `data`. The dev
     * server prints it, `doctor` reads it, and a test can assert that a production
     * boot never says `mock` — the one claim a fixture must be unable to make.
     */
    get sources() { return sources },
    /** Re-read the tree and update the live bridges (watch mode). */
    reload,
    /** The in-memory session writes, by namespace (`store:cart`). */
    writeStore,

    /**
     * The bridge's own snapshot value — the one truth behind SSR, hydration and
     * `/api/<bridgeId>`.
     * @param {string} id - Bridge id
     * @returns {unknown} The value, or undefined when the registry has no such bridge
     */
    snapshotFor(id: any) {
      return snapshots[id]
    },

    /**
     * The record `/api/bridges/:namespace` serves: what this session wrote, else
     * the bridge's own snapshot — a written record is re-derived by its home's own
     * `projection` first, so a derived key is never the writer's
     * arithmetic. Both the server's first paint and the client's `sync.read` come
     * from here, so they cannot disagree.
     * @param {string} namespace - Bridge namespace (`store:cart`)
     * @returns {unknown} The record, or null when the bridge is unknown
     */
    recordFor(namespace: any) {
      const name = String(namespace)
      const written = writeStore.get(name)
      if (written !== undefined) return projectWritten(idOfNamespace(name), written?.data ?? written)
      const id = idOfNamespace(name)
      return id in snapshots ? snapshots[id] : null
    },

    /**
     * The read contract of the bridge a namespace names (F39).
     *
     * `same-origin` for a namespace this process does not boot, too: an unknown record is
     * `null` above, and it must not gain a `*` by being unknown.
     */
    readForNamespace(namespace: any) {
      return readContracts.get(idOfNamespace(String(namespace))) || 'same-origin'
    },

    /** The read contract of a bridge, by id (`GET /api/<bridgeId>`). */
    readForId(id: any) {
      return readContracts.get(String(id)) || 'same-origin'
    },

    /**
     * Keep a session write (the client's `sync.write`) — AFTER refusing the records a
     * Bridge's own declarations reject. Two records are refused here:
     * one addressed to a derived home (its value is computed) and one that does not
     * fit the declared state schema. Anything ELSE a record must satisfy is the app's
     * business: an entity contract belongs to the app's own backend (a feature
     * service), never to the Bridge that coordinates it.
     *
     * @param {string} namespace - Bridge namespace
     * @param {object} body - The POSTed body (`{ data, timestamp, version }`)
     * @returns {{ok: boolean, code?: string, error?: string}} ok=false carries the rejection REASON
     *   and a stable CODE beside it: the reason is prose for a reader, the code is the one fact a
     *   UI, a log and a test can branch on. Both travel to the client in the refusal body and to
     *   `writeStatus()` (project 09 M1 F14).
     */
    write(namespace: any, body: any) {
      const checked = validateWrite(namespace, body)
      if (!checked.ok) return { ok: false, code: (checked as any).code, error: (checked as any).error }
      return applyWrite((checked as any).plan)
    },

    /**
     * Several homes in ONE transaction — the owner's half of a multi-home `commit()`
     * (`runtime/Bridge.ts:: flushCommitWrites`).
     *
     * Every write is validated BEFORE any is applied, so a refusal leaves every record
     * untouched: the all-or-nothing guarantee is the owner's to give, and N separate
     * requests can never give it (measured on a field project: a three-home commit
     * answered `200`/`400`/`200` and two homes stayed changed).
     *
     * A refusal carries `records` — the CURRENT record of every namespace the request
     * named — because the page adopts them instead of keeping half a transaction. A
     * namespace the owner has no record for is `null`, which is a fact (the home was
     * never written), not a missing field.
     *
     * @param {Array<object>} writes - `{ namespace, data, timestamp, version }` entries
     * @returns {{ok: boolean, code?: string, error?: string, records?: Record<string, unknown>}}
     */
    writeMany(writes: any) {
      if (!Array.isArray(writes) || writes.length === 0) {
        return { ok: false, code: 'E_BRIDGE_WRITE_SCHEMA', error: 'a transaction needs a non-empty `writes` array' }
      }
      // Two records for ONE address in one transaction is an ambiguity, not a merge: the
      // second write would silently win and "all-or-nothing" would hide the choice.
      const named = new Set<string>()
      for (const write of writes) {
        const namespace = String(write?.namespace ?? '')
        // An absent namespace is `validateWrite`'s sentence, not a duplicate of the other
        // malformed entry beside it.
        if (namespace === '') continue
        if (named.has(namespace)) {
          return {
            ok: false,
            code: 'E_BRIDGE_WRITE_SCHEMA',
            error: `namespace '${namespace}' appears twice in one transaction`,
            records: currentRecordsOf(writes),
          }
        }
        named.add(namespace)
      }
      const plans: any[] = []
      for (const write of writes) {
        const checked = validateWrite(write?.namespace, write)
        if (!checked.ok) {
          return {
            ok: false,
            code: (checked as any).code,
            error: (checked as any).error,
            records: currentRecordsOf(writes),
          }
        }
        plans.push((checked as any).plan)
      }
      // Nothing below can refuse: every home was checked above, and the store is a map.
      for (const plan of plans) applyWrite(plan)
      return { ok: true }
    },

    /**
     * The bridge snapshots for one request: the boot-time truth plus this
     * session's writes. A write that persists nothing must not blank the page it
     * was made from, so an unreadable write is ignored rather than applied — and a
     * write addressed to ANOTHER front's namespace does not paint here either
     * (`paintsRequest`), because the client reads its own namespace and the first
     * paint must not disagree with it.
     *
     * @param {{front?: string|null}} [scope] - The front this request renders for
     * @returns {Record<string, unknown>} Bridge id → value
     */
    snapshotsForRequest({ front = null }: any = {}) {
      if (writeStore.size === 0) return snapshots
      const merged = { ...snapshots }
      for (const [namespace, body] of writeStore) {
        const record = body?.data ?? body
        if (record && typeof record === 'object' && !Array.isArray(record) && paintsRequest(namespace, front)) {
          const id = idOfNamespace(namespace)
          merged[id] = projectWritten(id, record)
        }
      }
      return merged
    },
  }
}

/**
 * URL query parameters that seed island props and initial state.
 *
 * The mapping is DECLARED BY THE ISLAND it belongs to, in that island's own
 * `<Script>` block:
 *
 *   defineIsland({
 *     state: { query: '' },
 *     urlProps: { q: 'q' },      // prop `q`   ← ?q=
 *     urlState: { query: 'q' },  // state.query ← ?q=
 *   })
 *
 * Per-island rather than per-page on purpose: the island is the only thing that
 * knows which of its props a URL can carry, and an island is reused by many pages
 * (`/search?q=…` also pre-fills the header's quick search). The scanner reads the
 * two declarations into the manifest (compiler/scan.js), so the server applies
 * them without opening island sources per request.
 *
 * Props are passed as props (the client's `init` reads them) AND as initial state,
 * because the SSR renderer has no init phase — declaring both is how the two sides
 * render the same first paint.
 *
 * @param {object} spec
 * @param {object} spec.manifest - Manifest from scanProject()
 * @param {string} spec.rootDir - Project root
 * @param {object} spec.page - Page entry
 * @param {URL} spec.url - The request URL (query is the source of every seed)
 * @returns {{propsByName: Record<string, object>, stateByName: Record<string, object>}}
 */
export function urlSeeds({ manifest, rootDir, page, url }: any) {
  const propsByName: Record<string, any> = {}
  const stateByName: Record<string, any> = {}
  if (!url || !page) return { propsByName, stateByName }

  // A shared layout's islands read the same URL seeds as the page's own: the
  // header's search box belongs to the request, not to the file it came from.
  const html = applyLayouts(
    cachedText(join(rootDir, page.root, page.htmlFile)),
    { rootDir, appRoot: page.root, layoutDirs: layoutDirsFor(page), render: false },
  )
  for (const { name } of pageMarkers(html)) {
    // A RAW scan keys an app's island `<app>/<Name>` (two trees may each ship a `Cart`),
    // and the runtime speaks the bare name — so the page's own tree wins, the bare key
    // is the fallback. Reading only the bare key silently dropped every URL seed in an
    // app project.
    const island = (page.app ? manifest.islands?.[`${page.app}/${name}`] : undefined)
      || manifest.islands?.[name]
    if (!island) continue
    for (const [prop, param] of Object.entries<any>(island.urlProps || {})) {
      const value = url.searchParams.get(param)
      if (value !== null) (propsByName[name] ||= {})[prop] = value
    }
    for (const [key, param] of Object.entries<any>(island.urlState || {})) {
      const value = url.searchParams.get(param)
      if (value !== null) (stateByName[name] ||= {})[key] = value
    }
  }
  return { propsByName, stateByName }
}

/**
 * Render ONE route the way every server-side path renders it.
 *
 * `loomor dev` and `loomor build` each used to spell this ladder out for themselves
 * — resolve the route's URL seeds, then call renderPageHTML with them — and two
 * copies of one ladder is how a build and a dev server drift into serving different
 * bytes for the same page. There is exactly one renderer now: the
 * file `loomor build` writes is the bytes `loomor dev` serves, by construction
 * rather than by a test that hopes they agree.
 *
 * @param {object} spec
 * @param {string} spec.rootDir - Project root
 * @param {object} spec.manifest - Manifest from scanProject()
 * @param {object} spec.page - Page entry from the manifest
 * @param {URL} spec.url - The URL being rendered (its query is the seeds' source)
 * @param {Record<string, string>} [spec.params={}] - Route params (dynamic segments)
 * @param {object} spec.bridges - The bridge snapshots for this render
 * @param {boolean} [spec.bridgeSnapshotsCached] - Those snapshots came from a boot-time read (`loomor serve`), not from this render
 * @param {string} [spec.mode] - Manifest render mode; defaults to the page's own declaration
 * @param {string} [spec.apiBase] - Backend origin published to the page manifest
 * @param {Object<string, {origin: string, port?: number}>} [spec.fronts] - The project's front map,
 *   forwarded to the renderer, which publishes it in both channels — the page manifest, and SSR's
 *   `__LOOMOR_PAGE_MANIFEST__` before the islands compile (`compiler/ssrPage.ts :: renderPageHTML`,
 *   the one door `cli/build.ts`, `cli/dev-server.ts`, `cli/serve.ts` and `cli/commands/doctor.ts`
 *   go through)
 * @returns {string} The page HTML
 */
export function renderRouteHTML({ rootDir, manifest, page, url, params = {}, bridges, bridgeSnapshotsCached, mode, pageData, extensions, apiBase, fronts }: any) {
  const seeds = urlSeeds({ manifest, rootDir, page, url })
  return renderPageHTML({
    rootDir,
    manifest,
    page,
    params,
    // Page Data Loader output; resolved by the caller because it is
    // async — this renderer stays synchronous and does no I/O beyond the tree.
    pageData,
    propsByName: seeds.propsByName,
    stateByName: seeds.stateByName,
    bridges,
    // Passed through verbatim: only the caller knows whether it just read the data or is
    // serving the copy it read at boot (`loomor serve`).
    bridgeSnapshotsCached,
    // The page's declared delivery reaches the emitted manifest verbatim: a caller
    // may override it (tests, a one-off render), but the default is the tree's own
    // answer — never a mode the page never declared.
    mode: mode || page?.mode,
    extensions,
    // The backend origin the page manifest publishes — the one
    // input that lets a bridge transport reach an API on another origin.
    apiBase,
    // The project's declared fronts: where a SIBLING front lives, so a cross-front link is
    // absolute on every origin, in dev and in the artifact alike. The renderer publishes it in
    // both channels — the page manifest and the SSR global (`compiler/ssrPage.ts`).
    fronts,
  })
}

/**
 * The project's feature services: `apps/<app>/features/<f>/services/*.service.js`.
 *
 * A service file is app code with a home in the tree, and it may export two things:
 *
 *   `api`  — `{ '/api/web-search': (req, res, ctx) => boolean }` server routes. The
 *            framework mounts them, so a third-party key stays on the server. The
 *            client reaches them with an ordinary `fetch` and never imports the
 *            file (which is what keeps a key out of the bundle).
 *   `boot(ctx)` — app-side work once, before listening.
 *   `bridges` — the bridge ids this service WRITES (`['orders', 'payments']`). It is
 *            a declaration, like a package's `requires.bridges`: the loader refuses a
 *            service whose write has no home on this front, before the server listens.
 *
 * The loader is FRONT-AWARE: a front boots the services of the features
 * it publishes, and nothing else. Without that, the admin's process booted the seller's
 * `orders` service, whose first write was refused at request time by a boundary the
 * operator could not see at boot — the failure landed on a user, not on a deploy.
 *
 * @param {object} spec
 * @param {string} spec.rootDir - Project root
 * @param {object} spec.manifest - Manifest from scanProject()
 * @param {object|null} [spec.front] - The ResolvedFront this process serves (null = no `fronts`)
 * @param {object} [spec.project] - The UNNARROWED manifest, for diagnosing whose a missing
 *   bridge is (a front's manifest drops the sibling's, which is the one worth naming)
 * @param {{log: Function}} [spec.log] - Console replacement
 * @returns {Promise<{routes: Map<string, Function>, boot: Function[]}>}
 */
export async function loadFeatureServices({ rootDir, manifest, log = console, front = null, project = null }: any) {
  const whole = project || manifest
  const routes = new Map<any, any>()
  const boot: any[] = []
  // What a service may write: this front's registry. Without `fronts` the project owns
  // every home, so the check still catches a typo'd id.
  const registered = registeredBridgeIds({ manifest, front })

  for (const entry of serviceFileRels({ rootDir, manifest, front })) {
    const mod = await import(pathToFileURL(join(rootDir, entry.rel)).href)
    // A declared write is checked HERE: at boot, with the service's own path in the
    // message, instead of at the first request that happens to reach the route.
    const findings = serviceBridgeFindings({ declared: mod.bridges, rel: entry.rel, tree: entry.tree, front, registered, project: whole })
    if (findings.length > 0) throw new Error(findings[0].message)
    for (const [pathname, handler] of Object.entries<any>(mod.api || {})) {
      if (typeof handler !== 'function') continue
      if (routes.has(pathname)) {
        throw new Error(`[loomor] two feature services claim ${pathname} (${entry.rel}) — one endpoint, one owner`)
      }
      routes.set(pathname, handler)
    }
    if (typeof mod.boot === 'function') boot.push(mod.boot)
    log.log?.(`[loomor] service: ${entry.rel}`)
  }
  return { routes, boot }
}

/**
 * The features a front PUBLISHES, per app tree — a front's selection is its pages.
 * `null` when there is no front: then the project owns every feature in every tree, and
 * a feature with no page (a backend-only feature) still boots.
 *
 * @private
 */
function publishedFeatures({ front = null }: any) {
  if (!front || !Array.isArray(front.pages)) return null
  return front.pages.reduce((byTree: Map<string, Set<string>>, page: any) => {
    // A page's `name` IS its feature (`features/home/pages/index.html` → `home`);
    // `htmlFile` is the fallback for a hand-built manifest in a test.
    const feature = page.name || /(?:^|\/)features\/([^/]+)\//.exec(page.htmlFile || '')?.[1]
    if (!page.root || !feature) return byTree
    const set = byTree.get(page.root) || new Set<string>()
    set.add(feature)
    byTree.set(page.root, set)
    return byTree
  }, new Map<string, Set<string>>())
}

/**
 * Every `*.service.js` this process would boot, discovered once.
 *
 * Discovery is shared by the boot loader and by `doctor`, deliberately: two discoverers
 * that disagree are how a service reads as booted but never loads, and here they would
 * also disagree about WHAT gets checked. The order is the tree's own (`readdirSync`), so
 * the log and a report agree line-for-line.
 *
 * @param {object} spec
 * @param {string} spec.rootDir - Project root
 * @param {object} spec.manifest - Manifest from scanProject() (a front's narrowed one)
 * @param {object|null} [spec.front] - The selection being served (null = no `fronts`)
 * @returns {{rel: string, tree: string, feature: string}[]}
 */
export function serviceFileRels({ rootDir, manifest, front = null }: any) {
  // Every tree the project publishes: the app(s) its pages come from. An app's feature
  // may own endpoints (`apps/admin/features/panel/services/…`), and a backend that only
  // ever booted one tree's services would answer 404 for the pages it serves.
  const trees = [...new Set<string>((manifest.pages || [])
    .map((page: any) => page.root)
    .filter(Boolean))]
  // A feature with a service but no page on this front is another front's backend.
  const published = publishedFeatures({ front })
  const files: { rel: string, tree: string, feature: string }[] = []
  for (const tree of trees) {
    const featuresDir = join(rootDir, tree, 'features')
    if (!existsSync(featuresDir)) continue
    for (const feature of readdirSync(featuresDir)) {
      if (published && !published.get(tree)?.has(feature)) continue
      const servicesDir = join(featuresDir, feature, 'services')
      if (!existsSync(servicesDir)) continue
      for (const file of readdirSync(servicesDir)) {
        if (!file.endsWith('.service.js')) continue
        files.push({ rel: `${tree}/features/${feature}/services/${file}`, tree, feature })
      }
    }
  }
  return files
}

/**
 * The ids this process may write: the front's registry, or the project's when there is
 * no selection.
 *
 * @param {object} spec
 * @param {object} spec.manifest - Manifest from scanProject()
 * @param {object|null} [spec.front] - The selection being served
 * @returns {Set<string>}
 */
export function registeredBridgeIds({ manifest, front = null }: any) {
  const reachable = front && Array.isArray(front.bridges)
    ? front.bridges
    : (manifest.bridges || [])
  return new Set<string>(reachable.map((entry: any) => entry.id))
}

/**
 * A service that declares a bridge its front does not register.
 *
 * Two different mistakes, two different messages, because the fix is different: an id
 * that names a SIBLING front's home means the write belongs to that front (or to the
 * backend), while an id no bridge declares at all is a typo that would have written
 * nothing.
 *
 * Findings rather than a throw, because the same grammar answers two callers: the loader
 * refuses at boot (before the route is mounted, so a refused project never listens) and
 * `loomor doctor` reports it from the file alone, without a server. `kind` is the
 * machine-readable half `--json` carries.
 *
 * @param {object} spec
 * @param {unknown} spec.declared - The service's `bridges` export
 * @param {string} spec.rel - The service's path, relative to the project root
 * @param {string} spec.tree - The app tree the service lives in (`apps/admin`)
 * @param {object|null} spec.front - The front being booted, when the project declares any
 * @param {Set<string>} spec.registered - Ids this process may write
 * @param {object} spec.project - The unnarrowed manifest, so the owner of a sibling's id can
 *   be named (a front's own manifest has already dropped it)
 * @returns {{kind: string, bridge: string|null, message: string}[]}
 */
export function serviceBridgeFindings({ declared, rel, tree, front, registered, project }: any) {
  if (declared === undefined || declared === null) return []
  if (!Array.isArray(declared)) {
    return [{
      kind: 'service-bridge-declaration',
      bridge: null,
      message: `[loomor] service '${rel}' exports \`bridges\`, which must be an array of bridge ids ` +
        `, not ${typeof declared}`,
    }]
  }
  const findings: { kind: string, bridge: string | null, message: string }[] = []
  for (const entry of declared) {
    const id = typeof entry === 'string' ? entry : entry?.id
    if (typeof id !== 'string' || id === '') {
      findings.push({
        kind: 'service-bridge-declaration',
        bridge: null,
        message: `[loomor] service '${rel}' declares a bridge without an id — one string per write`,
      })
      continue
    }
    if (registered.has(id)) continue
    const owner = (project.bridges || []).find((bridge: any) => bridge.id === id)
    if (!owner) {
      findings.push({
        kind: 'service-bridge-unknown',
        bridge: id,
        message: `[loomor] service '${rel}' declares bridge '${id}', but no bridge declares that id — ` +
          `a service writes a bridge that exists in the tree`,
      })
      continue
    }
    const where = owner.shared ? `${owner.root}/shared/bridges/` : `${owner.root}/features/…/bridges/`
    findings.push({
      kind: 'service-bridge-foreign',
      bridge: id,
      message: front
        ? `[loomor] service '${rel}' writes bridge '${id}', which front '${front.name}' does not register: ` +
          `it belongs to '${owner.owner}' (${where}). A service boots on ITS front's server, so a write ` +
          `that has no home here is dead on arrival — move it to the front that owns '${id}', declare ` +
          `the bridge in this app's \`${tree}/shared/bridges/\`, or keep the value in the backend.`
        : `[loomor] service '${rel}' writes bridge '${id}', which this project does not register ` +
          `(${where}) — one home per id, declared before it is written`,
    })
  }
  return findings
}
