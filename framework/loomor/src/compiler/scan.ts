// scan.js — project scan & build artifacts.
//
// The COMPILER owns discovery of a standard project tree, so examples and
// apps never hand-write per-project `ssr.mjs` glue:
//
// apps/<app>/features/<feature>/pages/**/*.html     → routes
//     (the `.page` infix is GONE: a page is any `.html` file under `pages/`. The
//      FEATURE is the URL prefix — `admin/pages/orders/index.html` is
//      `/admin/orders` — `index.html` collapses into its folder, and a leaf page
//      may be named after its route (`orders.html`). `routing.base` is the one
//      feature mounted at `/`; `routing.routes` declares a page-level exception.
//      The rule itself lives in `route-map.ts`, so the scan and the router answer
//      one URL one way.)
//   apps/<app>/features/<feature>/islands/*.island.loomor   (flat: the folder belongs
//   apps/<app>/features/<feature>/islands/*.cabin.loomor     to the feature and its
//                                                            pages share it)
//   apps/<app>/features/<feature>/cabins/**/*.cabin.loomor → the feature's OWN cabins
//   apps/<app>/shared/cabins/**/*.cabin.loomor          → that tree's shared cabins
//   apps/<app>/features/<feature>/assets/**             → the feature's static files
//                                                       (served, not scanned)
//   apps/<app>/shared/bridges/**/*.bridge.js             → that tree's shared bridges
//                                                       (owner: the app)
//   apps/<app>/features/<feature>/bridges/**/*.bridge.js → that feature's OWN bridges
//                                                       (owner: the feature)
//   apps/<app>/shared/islands/*.island.loomor            → that tree's shared islands
//                                                       (owner: the app); its hydrated
//                                                       shell UI, served at
//                                                       /islands/<app>/<Name>.mjs
//
// There is ONE structure: every tree lives under `apps/`. An audience app is
// `apps/<app>/`, and it owns its shell (`apps/<app>/shared/`) and its records
// (`apps/<app>/__data`, `apps/<app>/__mocks`). There is no project-wide shell:
// chrome several fronts share is a mounted package, never a folder every
// front must copy.
//
// A FEATURE OWNS A URL. `apps/<app>/features/<f>/` is a route family, and a
// folder there with no page is a scan error instead of a second way to spell "island
// owner": a tree's shared UI has one home (`apps/<app>/shared/islands/`) and a
// third-party package owns its own islands. An island's owner is therefore one of three things —
// a route family, a package name, or the app whose shell ships it — and nothing else.
//
// A bridge id names exactly ONE home, so a second file declaring it is a scan
// error rather than a silent overwrite at boot.
//
// `scanProject()` walks the tree once and writes the build artifacts:
//
// loomor/manifest.json — pages (route → html file) + islands (name → source)
// loomor/bridges.json  — bridge/cabins registry (id → file)
//
// Servers and static builders read the artifacts (see ssrPage.js); scanning
// happens at boot/build time, never per request.
import { readdirSync, readFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path'
import { islandDeclaration } from './codegen-script.js'
import { hostSlotNames, islandMarkersInTemplate, islandTagsInTemplate, lineOf, parseFileBlocks, repeatedHostSlots, scriptBlockOf } from './parser.js'
import { createExtensionHost } from './extensions.js'
import { applyLayouts, REMOVED_SHELL_ROOT, SHARED_APP, SHARED_DIR } from './layouts.js'
import { readIslandSettings, validatePageMarkers } from './markerAttrs.js'
import { foreignAppNames, resolveFronts } from './fronts.js'
import { matchRoute, notFoundRouteFor, pageRoute, pageParams, routeIsDynamic, routeRulesOf } from './route-map.js'
import { readPageRenderDeclaration } from './pageMode.js'
import { pageMarkers } from './ssrPage.js'
import { moduleImportSpecifiers, relativeImportSpecifiers, ssrModulePrelude } from './ssrModules.js'
import { LDT_TAGS } from './validator.js'

/**
 * A page's data loader sits NEXT TO the page with the same stem:
 * `orders.html` → `orders.page.data.ts`. `.ts` is the contract's spelling; the
 * JS forms are accepted so a project without a TS step still has the loader.
 */
const PAGE_DATA_EXTENSIONS = ['.page.data.ts', '.page.data.mjs', '.page.data.js'] as const

/**
 * The extensions a DECLARED page-data NAME resolves through.
 *
 * The sibling file spells the whole name (`.page.data.ts`); a declared name is just the
 * module — `shared/pageData/<name>.ts | .mjs | .js` — so the same list would never match.
 * @private
 */
const PAGE_DATA_MODULE_EXTENSIONS = ['.ts', '.mjs', '.js'] as const

/**
 * The version of the third-party PACKAGE contract.
 *
 * Separate from any package's own `version`: it describes the surface a package
 * may rely on (`islands`, `cabins`, `bridges`, `layout`, `assets`, `requires`), the
 * same way `EXTENSION_API_VERSION` describes the compiler hook surface. A package that
 * declares another api is refused at SCAN time — never half-run.
 *
 * api 2 added what turns a package into a SHELL: `bridges` (the state its own islands
 * read, owned by the package), `layout` (the chrome its pages fall through to) and
 * `assets` (the files that travel with that chrome). api 1 packages keep working
 * unchanged — they simply cannot replace a project's shared root.
 */
export const LOOMOR_PACKAGE_API = 2

/**
 * The packages this project mounts, from the project's OWN words.
 *
 * Two sources, one decision each:
 *
 *  - `loomor.config.thirdParty` — the explicit form, and the only way to mount a
 *    package that is not a direct dependency (a linked workspace, a hoisted
 *    transitive, a tarball installed outside `package.json`).
 *  - the project's `dependencies` / `devDependencies` — `npm install <pkg>` already
 *    IS the decision to run a package's code, and the package opts in by declaring
 *    its contents in `package.json#loomor`. Requiring the same name a second time
 *    was a step with no information in it.
 *
 * Discovery reads the project's own dependency list, never a walk of
 * `node_modules`: nothing arrives through the transitive graph unseen, and a
 * dependency without a `loomor` section is not a Loomor package at all.
 *
 * @param {object} config - Loaded loomor.config
 * @param {string} rootDir - Project root (where package.json and node_modules live)
 * @returns {{ name: string, source: 'config'|'dependency' }[]}
 * @private
 */
function thirdPartyPackages(config: any, rootDir: string) {
  const declared = config?.thirdParty
  if (declared !== undefined && !Array.isArray(declared)) {
    throw new Error('[Loomor scan] thirdParty must be an array of package names')
  }
  const names = (declared || []).map((entry: any) => String(entry).trim()).filter(Boolean)
  if (new Set(names).size !== names.length) {
    throw new Error('[Loomor scan] thirdParty lists the same package twice')
  }
  const out: { name: string, source: 'config' | 'dependency' }[] = names.map((name: string) => ({ name, source: 'config' as const }))

  const manifestFile = join(rootDir, 'package.json')
  if (!existsSync(manifestFile)) return out
  let descriptor: any
  try {
    descriptor = JSON.parse(readFileSync(manifestFile, 'utf8'))
  } catch {
    return out // a broken package.json is npm's error to report, not the scan's
  }
  const claimed = new Set(names)
  const dependencies = { ...descriptor.dependencies, ...descriptor.devDependencies }
  for (const name of Object.keys(dependencies).sort()) {
    if (claimed.has(name)) continue
    const pkgJson = join(rootDir, 'node_modules', name, 'package.json')
    if (!existsSync(pkgJson)) continue
    try {
      const pkg = JSON.parse(readFileSync(pkgJson, 'utf8'))
      if (!pkg.loomor || typeof pkg.loomor !== 'object') continue
    } catch {
      continue
    }
    out.push({ name, source: 'dependency' })
  }
  return out
}

/** The sibling loader that belongs to `htmlFile`, or null. @private */
function pageDataFileFor(htmlFile: string): string | null {
  const stem = htmlFile.replace(/\.html$/, '')
  for (const extension of PAGE_DATA_EXTENSIONS) {
    const candidate = stem + extension
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * The module a page's `data-loomor-pagedata` declaration names, or a throw that says
 * where it looked.
 *
 * A declared name is a FILE in the page's own app, the same "a name is a file in a
 * declared folder" rule layouts follow for `data-loomor-header`: an app's own shell
 * first (`apps/<app>/shared/pageData/`). The declaration exists so a project with ONE
 * server rule — an identity read from the request, a tenant, a locale — keeps one module
 * instead of a three-line re-export beside every page that needs it.
 *
 * @param tree - The app tree the page was read from
 * @param declared - The name and export the page wrote
 * @param route - The page's route, quoted in the failure
 * @returns The absolute path of the module
 */
function resolveDeclaredPageData(tree: { sharedDir: string; sharedRel: string }, declared: { name: string }, route: string): string {
  const dir = join(tree.sharedDir, 'pageData')
  const candidates = PAGE_DATA_MODULE_EXTENSIONS.map((extension) => join(dir, declared.name + extension))
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  const error: any = new Error(
    `[Loomor scan] page '${route}' declares data-loomor-pagedata="${declared.name}", but no module ` +
    `for it exists. A page-data name is a file in the page app's own folder, so this looked in ` +
    `'${tree.sharedRel}/pageData/' for ` +
    `${PAGE_DATA_MODULE_EXTENSIONS.map((extension) => `'${declared.name}${extension}'`).join(', ')}.`,
  )
  error.code = 'E_COMPILE_PAGE_DATA_TARGET'
  throw error
}

/**
 * The URL-query seeds an island declares for ITSELF.
 *
 * An island is the only thing that knows which of its props a URL can carry, and
 * an island is reused by many pages (`/search?q=…` also pre-fills the header's
 * quick search) — which is why the mapping lives here and not in a page-level map
 * or, before this, in a global data module every app had to write:
 *
 *   defineIsland({
 *     state: { query: '' },
 *     urlProps: { q: 'q' },      // prop `q`    ← ?q=
 *     urlState: { query: 'q' },  // state.query  ← ?q=
 *   })
 *
 * Both halves are needed and they are not the same thing: the prop is what the
 * client's `init` reads, the initial state is what the SSR renderer (which has no
 * init phase) starts from. Scanned once, so a request never opens island sources.
 *
 * @param {string} source - The `.island.loomor` file's text
 * @returns {{ urlProps?: Record<string,string>, urlState?: Record<string,string> }}
 * @private
 */
function urlQueryDeclarations(source: any) {
  // Only the script block can declare these — prose above it must not count.
  const script = scriptBlockOf(source)
  if (!script) return {}
  const out: Record<string, any> = {}
  for (const field of ['urlProps', 'urlState']) {
    const block = new RegExp(`\\b${field}\\s*:\\s*\\{([^}]*)\\}`).exec(script)
    if (!block) continue
    const map: Record<string, any> = {}
    for (const pair of block[1].split(',')) {
      const entry = /^\s*['"]?([\w-]+)['"]?\s*:\s*['"]([\w-]+)['"]\s*$/.exec(pair)
      if (entry) map[entry[1]] = entry[2]
    }
    if (Object.keys(map).length > 0) out[field] = map
  }
  return out
}

/**
 * The BARE package specifiers an island's `<Script>` imports.
 *
 * Read at scan time so a page's import map is built from what the page actually
 * uses: the browser has no resolver, and the framework will not inject a mapping
 * for a package the island never names (see compiler/importMap.ts). Relative and
 * absolute specifiers are not packages — they are rewritten against the island's
 * own folder at serve time.
 *
 * @param {string} source - The `.island.loomor` file's text
 * @returns {string[]} Sorted, deduplicated bare specifiers
 * @private
 */
function externalImports(source: any) {
  const script = scriptBlockOf(source)
  if (!script) return []
  const found = new Set<string>()
  for (const match of script.matchAll(/(?:^|\n)[ \t]*(?:import|export)\s+(?:[^'"\n]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
    const specifier = match[1]
    if (!specifier || specifier.startsWith('.') || specifier.startsWith('/')) continue
    if (/^[a-z][\w+.-]*:/i.test(specifier)) continue
    found.add(specifier)
  }
  return [...found].sort()
}

/**
 * A package declaration that names folders: one string or a list of them.
 *
 * A single folder is the common case (`layout: 'layout'`), so requiring an array for it
 * would be noise in every manifest; anything else is a declaration error, not a
 * silently ignored key.
 * @private
 */
function declarationList(value: any, key: string, spec: string): string[] {
  if (value === undefined || value === null) return []
  const list = Array.isArray(value) ? value : [value]
  for (const entry of list) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error(`[Loomor scan] '${key}' of '${spec}' must be a folder name or a list of them.`)
    }
  }
  return list.map((entry: string) => entry.trim())
}

/** Recursively collect files under dir matching predicate. @private */
function walkFiles(dir: any, match: any, out: any[] = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, match, out)
    else if (match(full)) out.push(full)
  }
  return out
}

/**
 * Route pattern from a page file's path under `pages/`.
 *
 * The rule lives in `route-map.ts` so the scan and the router answer the same
 * question the same way; this file only reads it. The feature name is the
 * URL prefix, `index.html` collapses into its folder, and a leaf page may be
 * named after its route (`orders.html` ≡ `orders/index.html`):
 *
 *   features/admin/pages/index.html            → /admin
 *   features/admin/pages/orders/index.html     → /admin/orders
 *   features/admin/pages/orders.html           → /admin/orders
 *   features/products/pages/[id].html          → /products/:id
 *   features/home/pages/index.html             → /        (routing.base)
 * @private
 */
function routeFor(feature: any, relUnderPages: any, rules: any) {
  return pageRoute(feature, relUnderPages, rules)
}

/**
 * What a PAGE may not carry: the closed LDT catalogue, plus the block that runs an island's
 * code. A page is HTML, so a capitalised `<Script>` IS a script element to the browser — the
 * one spelling in this set whose body EXECUTES instead of sitting there as text, and the
 * reason `<Script>` joins the catalogue while `<Style>` (CSS the browser honours anyway, see
 * `pageTagFindings`) does not.
 * @private
 */
const PAGE_FORBIDDEN = new Set<string>([...LDT_TAGS, 'Script'])

/**
 * The compiler's own markup written in a PAGE — the one surface with no grammar at all (F18).
 *
 * A page is plain HTML, and nothing parses it as a template: `data-loomor-*` is the whole
 * contact surface (a marker, a layout region, a page mode). So a catalogue tag written in
 * one ships to the browser as those LITERAL characters — `<Form native action=...>` keeps
 * its tag and its `native`, `<Field>` becomes an unknown element, `<If>`/`<For>` never
 * branch — while the scan, the build and `doctor` all stay green, because no layer ever
 * looked. A project measured exactly that on its first attempt at R6's no-JS recipe: the
 * form arrived verbatim and the tag it was written from was simply not in the document.
 *
 * Prose about LDT inside a page is common, so four regions are BLANKED — with their length
 * kept, so every line number stays true — before the tags are read: an HTML COMMENT, a
 * double-QUOTED attribute value (a sample written into an attribute is text), the author's
 * lowercase `<script>`/`<style>` BODIES, and the body of an island's `<Script>` (whose open
 * tag survives, because the block itself is the finding). What is left is the markup the
 * browser parses as ELEMENTS, which is the surface a page may not write this markup on.
 *
 * `PAGE_FORBIDDEN` is the catalogue plus `<Script>`: not a template tag, so not in
 * `LDT_TAGS`, yet a page that writes one gets a real classic script — HTML matches tag names
 * case-insensitively — evaluated with no `defineIsland` in scope, measured in a browser as
 * `ReferenceError: defineIsland is not defined` while every command stayed green. `<Style>`
 * is deliberately OUTSIDE the set: a page's `<Style>` is CSS the browser honours under its
 * own case-insensitive name (measured: its rule applied), so refusing it would break a page
 * that works.
 *
 * @param html - A page document as it sits in the tree
 * @returns One finding per tag or block, in document order
 * @public
 */
export function pageTagFindings(html: string): Array<{ tag: string; line: number; column: number }> {
  const blank = (text: string) => text.replace(/[^\n]/g, ' ')
  const markup = String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, blank)
    // The author's OWN blocks, in their lowercase spelling: JS and CSS are never markup, so
    // the whole element is prose. Case matters here — `gi` would also swallow the compiler's
    // `<Script>`, which is the block this function exists to report.
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/g, blank)
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, blank)
    // The compiler's `<Script>` KEEPS its open tag and loses its body: the tag is the finding,
    // and island code inside it is not page markup that could be read as more findings.
    .replace(/<Script\b[^>]*>[\s\S]*?<\/Script\s*>/g,
      (block: string) => block.replace(/(<Script\b[^>]*>)[\s\S]*$/, '$1'))
    .replace(/"[^"\n]*"/g, blank)

  const findings: Array<{ tag: string; line: number; column: number }> = []
  for (const match of markup.matchAll(/<\s*\/?\s*([A-Za-z][\w.-]*)/g)) {
    const tag = match[1]
    if (!PAGE_FORBIDDEN.has(tag)) continue
    // One finding per TAG: a page that repeats its mistake is one rule to learn, and the
    // first occurrence is the one to look at.
    if (findings.some((entry) => entry.tag === tag)) continue
    const before = markup.slice(0, match.index)
    const lastBreak = before.lastIndexOf('\n')
    findings.push({
      tag,
      line: before.split('\n').length,
      column: match.index - lastBreak,
    })
  }
  return findings
}

/**
 * A directory that carries its own PAGES — i.e. a feature, not a route. @private
 *
 * Only pages count. Pages are the SILENT failure: an island nobody scans is loud the
 * moment a page mounts it (`island … is not in the manifest`), while a page nobody
 * scans simply 404s forever. It is also what keeps authoring material alone:
 * `features/<f>/content-examples/<x>/islands/` is fixtures, not a feature.
 */
function looksLikeFeature(dir: any, walkFiles: any) {
  return walkFiles(join(dir, 'pages'), (f: any) => f.endsWith('.html')).length > 0
}

/**
 * A feature is ONE level deep.
 *
 * Nested ROUTES are folders under the parent's `pages/` (any depth); nested
 * FEATURES are not a thing. The scan only reads a feature's own folders, so a
 * second level of feature directories used to disappear without a word — a page
 * that exists on disk and 404s in the server is the worst failure this tree can
 * produce. Name it here instead.
 *
 * The feature's OWN folders are never descended into: below `pages/`, a directory
 * called `pages` is a route segment (`/pages`), not a misplaced feature — and an
 * HTML file under `assets/` is a file the feature owns.
 * @private
 */
function assertNoNestedFeatures(featuresDir: any, feature: any, walkFiles: any) {
  // The feature's OWN folders: none of them can be a feature, and an
  // `assets/pages/*.html` file is a file, not a misplaced route.
  const OWN_FOLDERS = new Set(['pages', 'islands', 'cabins', 'assets', 'services', 'logic', 'types', 'node_modules'])
  const visit = (dir: any) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (OWN_FOLDERS.has(entry.name) || entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (looksLikeFeature(full, walkFiles)) {
        const nested = relative(featuresDir, full).replace(/\\/g, '/')
        const parent = nested.split('/')[0]
        throw new Error(
          `[Loomor scan] '${nested}' looks like a nested feature (it has its own pages/). ` +
          `Features are one level deep: nested ROUTES are folders under the parent's pages/ — ` +
          `move this content into '${parent}' (pages → '${parent}/pages/<route>/index.html', islands → '${parent}/islands/').`,
        )
      }
      visit(full)
    }
  }
  visit(join(featuresDir, feature))
}

/**
 * The `apps/` folders a project says are NOT app trees — `config.apps.ignore`.
 *
 * The framework keeps NO list of its own: a project that serves `apps/public` names it
 * here, and one that puts a hand-off beside its audiences names that too. A name that
 * is not listed is read by its
 * SHAPE (it needs `features/` or `shared/`), so the default is not a rule but a
 * consequence — which is why the old hardcoded `shared`/`public`/`data` triple could
 * go away without losing the behaviour it provided.
 *
 * @param {object} [config] - Loaded project config (`apps.ignore`)
 * @returns {string[]} Folder names directly under `apps/` to skip
 */
export function appsIgnoreOf(config: any): string[] {
  const configured = config?.apps?.ignore
  if (!Array.isArray(configured)) return []
  return configured.filter((name: any) => typeof name === 'string' && name.trim() !== '').map((name: string) => name.trim())
}

/**
 * The hydration budget the project declares (`dev.hydrationBudget`).
 *
 * A RUNTIME unit (DOM-node weight per frame), not the static template estimate the
 * spec says the runtime must ignore — so it is validated here, at the one place that
 * writes the project manifest, and carried as its own field. A value that is not a
 * positive integer would either stop the scheduler from yielding or overflow it, and
 * a project that learns that from a stalled page learns it too late.
 *
 * `undefined` means "not declared": an undeclared project's artifacts stay
 * byte-identical, and the runtime keeps its 400-node default.
 */
export function hydrationBudgetOf(config: any): number | undefined {
  const declared = config?.dev?.hydrationBudget
  if (declared === undefined) return undefined
  if (typeof declared !== 'number' || !Number.isFinite(declared)
    || !Number.isInteger(declared) || declared < 1) {
    throw new Error(
      `[Loomor scan] \`dev.hydrationBudget\` must be a positive integer of DOM nodes per frame ` +
      `; got ${JSON.stringify(declared)}. Omit the key to keep the 400-node default.`,
    )
  }
  return declared
}

/**
 * The apps a project keeps under `apps/<name>/`.
 *
 * An app is a UI tree — it owns `features/` or `shared/` — and nothing else: a server,
 * a build output or a notes folder called `apps/<x>` is not a tree, and treating it as
 * one would make discovery depend on a name instead of a shape.
 *
 * `apps/__shared` is refused outright by `scanProject`, so it never reaches
 * this walk. `apps/public` and `apps/data` are folders a frontend serves, not trees, and
 * the project names them in `config.apps.ignore`.
 *
 * Sorted by name so two runs write byte-identical manifests.
 *
 * @param {string} rootDir - Project root
 * @param {object} [config] - Loaded project config (`apps.ignore`)
 * @returns {{ name: string, dir: string, rel: string }[]} Every audience app found
 */
/**
 * The app name behind a tree path (`apps/admin` → `admin`), or `null` for the core.
 *
 * The scan writes `root` as a project-relative path, and this is the one place that
 * turns it back into the name the manifest keys an island with.
 *
 * @param {string} root - A tree path as the manifest spells it
 * @returns {string | null} The app name, or `null` when the tree is the core
 */
export function appNameOf(root: string): string | null {
  const matched = /^apps\/([\w.-]+)$/.exec(String(root || '').replace(/\\/g, '/').replace(/\/+$/, ''))
  return matched ? matched[1] : null
}

export function appTrees(
  rootDir: string,
  config?: { apps?: { ignore?: string[] } },
): { name: string; dir: string; rel: string }[] {
  const appsDir = join(rootDir, 'apps')
  if (!existsSync(appsDir)) return []
  const ignored = appsIgnoreOf(config)
  const reserved = new Set<string>(ignored)
  const found: { name: string; dir: string; rel: string }[] = []
  for (const entry of readdirSync(appsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || reserved.has(entry.name)) continue
    const dir = join(appsDir, entry.name)
    if (!existsSync(join(dir, 'features')) && !existsSync(join(dir, 'shared'))) continue
    found.push({ name: entry.name, dir, rel: `apps/${entry.name}` })
  }
  // A page family inside one of the served folders would be skipped in silence: the
  // pages, their islands and their front would simply not exist. The name is reserved,
  // so say which one and where the tree belongs.
  for (const name of ignored) {
    if (name === SHARED_DIR) continue
    if (!existsSync(join(appsDir, name, 'features'))) continue
    throw new Error(
      `[Loomor scan] 'apps/${name}' is listed in \`apps.ignore\`, so it is not an app tree: ` +
      `a 'features/' folder there would never publish a page. Move the feature into an ` +
      `audience app ('apps/<app>/features/'), or drop the entry from \`apps.ignore\`.`,
    )
  }
  return found.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * The literal top-level keys of one `name: { … }` object inside a declaration.
 *
 * Reads a DECLARATION, not a program: a quoted or bare key at depth 0 is a key, a
 * spread contributes nothing (its keys are the program's), and a value is skipped as a
 * whole so a nested object cannot lend its keys to its parent. This is the same
 * discipline `durability`/`scope` follow — literals only — extended to key NAMES, which
 * is what F39 needs: a credential-shaped key is a fact about the record the tree ships,
 * and the scanner is the only reader that sees the declaration and the file together.
 *
 * @returns the keys, or `null` when the value is NOT a literal object (`state:
 *   makeState()` is "not stated", never a guess)
 * @private
 */
function literalObjectKeys(text: string, name: string): string[] | null | undefined {
  const at = new RegExp(`\\b${name}\\s*:\\s*`).exec(text)
  if (!at) return undefined
  const open = at.index + at[0].length
  if (text[open] !== '{') return null
  // Balanced scan so a nested object or a string containing a brace cannot close the
  // declaration early. Strings are skipped whole (`{` inside them is a character).
  let index = open
  let depth = 0
  let quote: string | null = null
  for (; index < text.length; index++) {
    const ch = text[index]
    if (quote) {
      if (ch === '\\') index++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '{') depth++
    else if (ch === '}' && --depth === 0) break
  }
  return topLevelKeys(text.slice(open + 1, index))
}

/**
 * The keys at depth 0 of an object literal's body.
 *
 * A key is a quoted string or a bare identifier in KEY POSITION (start of the body or
 * right after a comma at depth 0). Everything else — a value, a spread, a nested
 * object — is skipped, so `{ a: { b: 1 }, c: 2 }` answers `['a', 'c']`.
 * @private
 */
function topLevelKeys(body: string): string[] {
  const keys: string[] = []
  let depth = 0
  let expectKey = true
  for (let index = 0; index < body.length;) {
    const ch = body[index]
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      let end = index + 1
      while (end < body.length) {
        if (body[end] === '\\') { end += 2; continue }
        if (body[end] === quote) break
        end++
      }
      if (depth === 0 && expectKey) { keys.push(body.slice(index + 1, end)); expectKey = false }
      index = end + 1
      continue
    }
    if (ch === '{' || ch === '[' || ch === '(') { depth++; index++; continue }
    if (ch === '}' || ch === ']' || ch === ')') { depth--; index++; continue }
    if (ch === ',' && depth === 0) { expectKey = true; index++; continue }
    if (ch === '.' ) { expectKey = false; index++; continue } // a spread is not a key
    if (depth === 0 && expectKey && /[A-Za-z_$]/.test(ch)) {
      let end = index
      while (end < body.length && /[\w$]/.test(body[end])) end++
      keys.push(body.slice(index, end))
      expectKey = false
      index = end
      continue
    }
    if (depth === 0 && expectKey && !/\s/.test(ch)) expectKey = false
    index++
  }
  return keys
}

/**
 * A literal `name: ['a', 'b']` array of strings inside a declaration.
 *
 * `undefined` when the key is absent, `null` when the value is not a literal array of
 * strings (computed — "not stated"). Used by the `doctor.allowPublic` opt-out, which
 * must be a declaration a reader can see, never an expression evaluated at boot.
 * @private
 */
function literalStringArray(text: string, name: string): string[] | null | undefined {
  const at = new RegExp(`\\b${name}\\s*:\\s*`).exec(text)
  if (!at) return undefined
  const open = at.index + at[0].length
  if (text[open] !== '[') return null
  const close = text.indexOf(']', open)
  if (close === -1) return null
  const out: string[] = []
  for (const match of text.slice(open + 1, close).matchAll(/['"`]([^'"`]+)['"`]/g)) out.push(match[1])
  return out
}

/**
 * Every bridge a `.bridge.js` source declares, with its KIND.
 *
 * `createBridge` is a home — it owns a record an island may write. `createDerivedBridge`
 * is a read-only projection of other homes. The kind is recorded, not
 * inferred later: the entry publishes the projection ids so `scope: 'page'` can
 * classify them at a boundary (`Bridge.ts :: setDerivedBridgeIds`), and doing that by
 * re-parsing every bridge file in the browser is not an option.
 * @private
 */
export function bridgeDeclarationsInSource(source: any) {
  const declared: {
    id: string
    derived: boolean
    durability?: string
    scope?: string
    record?: string
    namespace?: string
    sync?: true
    /** The declared read contract (`same-origin` | `public` | `owner`, F39). */
    read?: string
    /**
     * The record's declared KEY NAMES — `state`'s literal top-level keys, plus a
     * derived bridge's literal `keys` array. `null` for a computed value, and absent
     * when the declaration does not state one at all: "not stated" is never a guess.
     */
    stateKeys?: string[] | null
    projectionKeys?: string[] | null
    /** `doctor: { allowPublic: [...] }` — the per-key opt-out from the credential lint. */
    allowPublic?: string[]
  }[] = []
  const text = String(source)
  const re = /create(Derived)?Bridge\(\s*['"`]([\w-]+)['"`]/g
  const matches = [...text.matchAll(re)]
  for (const [index, m] of matches.entries()) {
    // A declaration's config object runs from its own call to the next one, so a file
    // that declares two bridges does not lend its `durability` to its neighbour.
    const from = (m.index ?? 0) + m[0].length
    const to = index + 1 < matches.length ? (matches[index + 1].index ?? text.length) : text.length
    const config = text.slice(from, to)
    // Only a LITERAL is read. A durability computed from a constant is "not stated"
    // rather than guessed: `doctor` reports ownership, so a wrong reading would be a
    // wrong diagnosis, and the code path itself is the one that decides at runtime.
    const durability = /\bdurability\s*:\s*['"`]([\w-]+)['"`]/.exec(config)?.[1]
    // `scope` is the other half of lifetime (`session | page | ephemeral`), and
    // a projection's lifetime is its SOURCES' — so a reader that asks whether a declared
    // scope is even reachable needs both ends. Literal only, for the durability reason.
    const scope = /\bscope\s*:\s*['"`]([\w-]+)['"`]/.exec(config)?.[1]
    // `record: 'none'` says no shared file may stand in for this home — the
    // declaration the identity bridge makes so a build cannot publish a visitor.
    const record = /\brecord\s*:\s*['"`]([\w-]+)['"`]/.exec(config)?.[1]
    // WHERE the record lives (`sync.namespace`, or the `persist` spelling of the same
    // key). Read as text, like everything else here, so a scan can compare one id's
    // address across fronts without importing the project.
    const namespace = /\bnamespace\s*:\s*['"`]([\w:.-]+)['"`]/.exec(config)?.[1]
    // The READ contract (F39): what `GET /api/bridges/<ns>` and `GET /api/<id>` answer
    // to a caller on another origin. Literal only, for the durability reason — the value
    // is ENFORCED by the two servers from this declaration, so a computed one would be
    // an enforcement nobody can read.
    const read = /\bread\s*:\s*['"`]([\w-]+)['"`]/.exec(config)?.[1]
    // The record's key names, so `doctor` can say a credential is PUBLIC here (F39).
    // `state` is a home's declared schema; a derived bridge declares `keys` when it
    // wants its projection named. Computed values stay `null`.
    const stateKeys = literalObjectKeys(config, 'state')
    const projectionKeys = literalStringArray(config, 'keys')
    const allowPublic = literalStringArray(config, 'allowPublic')
    declared.push({
      id: m[2],
      derived: m[1] === 'Derived',
      ...(durability ? { durability } : {}),
      ...(scope ? { scope } : {}),
      ...(record ? { record } : {}),
      ...(namespace ? { namespace } : {}),
      // `sync:` says a transport exists — not WHERE it points: the endpoint is a value
      // the file computes, which is why `doctor` pairs this with the project's
      // `apiBase` instead of trying to resolve a URL from source.
      ...(/\bsync\s*:/.test(config) ? { sync: true as const } : {}),
      ...(read ? { read } : {}),
      ...(stateKeys !== undefined ? { stateKeys } : {}),
      ...(projectionKeys !== undefined ? { projectionKeys } : {}),
      ...(allowPublic !== undefined && allowPublic !== null ? { allowPublic } : {}),
    })
  }
  return declared
}

/** Extract bridge ids declared in a `.bridge.js` source. @private */
export function bridgeIdsInSource(source: any) {
  return bridgeDeclarationsInSource(source).map((declared) => declared.id)
}

/**
 * The KEY NAMES a bridge's shipped record exposes to every caller of its read URL.
 *
 * `apps/<app>/__data/<id>.json` is the file the model serves at `/api/bridges/<ns>` and
 * paints the page from, so its keys are what a reader actually receives — a credential
 * declared nowhere can still ship here (F39). Both shapes are read: a raw record (its
 * top-level keys) and the wrapped one `{ data, timestamp, version }` (one level under
 * `data`, plus the wrapper's own keys).
 *
 * @returns the keys; `null` when the file exists and cannot be parsed ("not stated",
 *   never a guess); `undefined` when this bridge has no app tree or no record file
 * @private
 */
function shippedRecordKeys(rootDir: any, tree: string | null | undefined, id: string): string[] | null | undefined {
  if (!tree) return undefined
  const file = join(rootDir, tree, '__data', `${id}.json`)
  if (!existsSync(file)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const keys = new Set<string>(Object.keys(parsed))
    const data = (parsed as any).data
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      for (const key of Object.keys(data)) keys.add(key)
    }
    return [...keys]
  } catch {
    return null
  }
}

/**
 * One `routing` entry this checkout cannot resolve, and what the scan says about it.
 *
 * Produced only under a deployment scope (`--hosted-only --front <name>` with at least one
 * sibling front that names an app tree): such an entry is not wrong, its page is simply served
 * by another process — see `checkRouteRules`.
 */
export interface DeferredRouteRule {
  /** Which of the three declared bends the entry belongs to. */
  kind: 'base' | 'routes' | 'samples'
  /** The entry as the config spells it: a feature name, a page key, or a route pattern. */
  entry: string
  /** The sentence the scan raises when the entry is a MISTAKE rather than a sibling's page. */
  message: string
}

/**
 * Validate `routing.base` / `routing.routes` / `routing.samples` against the scanned pages.
 *
 * The three declarations are PROJECT-level: one table serves every app, and its keys name pages
 * wherever they live. That is right in the repository and unresolvable in a checkout that carries
 * ONE front's tree, where a sibling app's pages are not here to be named. Under such a scope —
 * `hostedOnly` plus a sibling front that declares an app tree (`fronts.ts :: foreignAppNames`) —
 * an entry this tree cannot resolve is DEFERRED, the same answer the resolver already gives a
 * foreign app's pages ("every page has an owner" is moot for a tree this deployment does not
 * carry), and `deferredRouteRules` publishes the list so no command drops it in silence.
 *
 * Everything that does not depend on the tree stays a PROBLEM in every deployment: a `base` that
 * names a feature owning more than the root page, a `routes` target that is not an absolute route
 * (checked for a deferred key too — `/sitemap` versus `sitemap` is a grammar mistake HERE), and a
 * `samples` entry that is not a concrete path, names a static route, or fits no pattern.
 *
 * Nothing is relaxed without the scope: a one-app checkout still fails on a typo, which is the
 * check that catches a half-deployed tree.
 *
 * @param {object} spec
 * @param {object[]} spec.pages - The scanned pages (manifest spelling; `htmlFile` app-relative)
 * @param {object} [spec.config] - The project config (`routing`, `fronts`)
 * @param {string|null} [spec.hostedOnly] - The front THIS checkout hosts, or null
 * @returns {{ problems: string[], deferred: DeferredRouteRule[] }} `problems` in the order the
 *   scan raises them (the first is the message it throws), and the deferred entries in config order
 */
export function checkRouteRules({ pages, config = {}, hostedOnly = null }: any): { problems: string[], deferred: DeferredRouteRule[] } {
  const rules = routeRulesOf(config)
  // The scope relaxes the table only for a real deployment shape: a sibling front that names an
  // app tree of its own. `--hosted-only` on a one-front project is not a scope at all, and a typo
  // there has to stay the loud error it has always been.
  const deferTable = foreignAppNames({ config, only: hostedOnly ?? null }).size > 0
  const problems: string[] = []
  const deferred: DeferredRouteRule[] = []
  const scanned: any[] = pages || []
  /** An entry that names no page HERE: a sibling's under the scope, a typo without it. @private */
  const declare = (kind: DeferredRouteRule['kind'], entry: string, message: string) => {
    if (deferTable) deferred.push({ kind, entry, message })
    else problems.push(message)
  }

  // A declaration that names nothing is a configuration error, not a no-op: a
  // typo was otherwise invisible (`base: 'hom'` simply left `/` unserved).
  const pageFeatures = new Set(scanned.map((page) => page.name))
  if (rules.base && !pageFeatures.has(rules.base)) {
    declare('base', String(rules.base),
      `[Loomor scan] routing.base is '${rules.base}', which is not a page feature. ` +
      `Expected one of: ${[...pageFeatures].sort().join(', ')}.`)
  }
  // The base feature is ONE page. Every other HTML under its `pages/`
  // is a route family of its own — `home/pages/about.html` and `about/pages/index.html`
  // are the same URL, and letting both exist makes one folder own several families (the
  // hole the pageless-feature rule closed, one door over). Named here with the exact
  // destination, because the fix is a move that keeps the route.
  if (rules.base) {
    const baseRoot = `features/${rules.base}/pages/index.html`
    const stray = [...scanned]
      .sort((a: any, b: any) => a.htmlFile.localeCompare(b.htmlFile))
      .find((page: any) => page.name === rules.base && page.htmlFile !== baseRoot)
    if (stray) {
      const underPages = stray.htmlFile.replace(/^features\/[^/]+\/pages\//, '')
      const routeRel = underPages.endsWith('/index.html')
        ? underPages.slice(0, -'/index.html'.length)
        : underPages.slice(0, -'.html'.length)
      const [family, ...rest] = routeRel.split('/')
      const destination = `features/${family}/pages/${rest.length > 0 ? `${rest.join('/')}.html` : 'index.html'}`
      problems.push(
        `[Loomor scan] '${stray.htmlFile}' is a sub-page of the base feature '${rules.base}'. ` +
        `The base feature owns the root page and nothing else — every URL family is its own feature. ` +
        `Move it to '${destination}' and the route stays '${stray.route}'.`,
      )
    }
  }
  const knownPages = new Set(scanned.map((page) => page.htmlFile.replace(/^features\//, '')))
  for (const [declared, target] of Object.entries(rules.routes || {})) {
    const key = String(declared).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/?packages\//, '').replace(/^features\//, '').replace(/^\/+/, '')
    if (!knownPages.has(key)) {
      declare('routes', String(declared),
        `[Loomor scan] routing.routes names '${declared}', which is not a page. ` +
        `Keys are '<feature>/pages/<path>.html'.`)
    }
    // The target is a GRAMMAR, not a tree fact, so a deferred key must spell it right too.
    if (typeof target !== 'string' || !target.startsWith('/')) {
      problems.push(`[Loomor scan] routing.routes['${declared}'] must be an absolute route like '/sitemap'.`)
    }
  }
  // A SAMPLE stands in for a route PATTERN where a tool must make a request and the page
  // owns no URL (the render pass in `doctor`). Validated here, beside the route table it
  // describes, because a sample that fits nothing measures a page the app does not have:
  //
  //   - a route not in the manifest is a typo (`'/products/:slug'` for `':id'`), and the
  //     tool would silently render nothing under the pattern the author meant;
  //   - a STATIC route already owns its URL, so a second spelling of it is a copy that
  //     drifts from the page it claims to stand for;
  //   - a sample that does not fit its pattern hands the loader params the route never
  //     produced — `'/products/p1'` for `/cart/:id` renders a page with a random id.
  for (const [route, sample] of Object.entries(rules.samples || {})) {
    if (typeof sample !== 'string' || !sample.startsWith('/') || routeIsDynamic(sample)) {
      problems.push(
        `[Loomor scan] routing.samples['${route}'] must be a concrete absolute path like '/products/p1' — ` +
        `a sample is the URL a pattern stands for, so it carries no ':param' of its own.`,
      )
      continue
    }
    if (!scanned.some((page: any) => page.route === route)) {
      declare('samples', String(route),
        `[Loomor scan] routing.samples names '${route}', which is not a route in the manifest. ` +
        `Keys are the manifest's route spelling, '/products/:id'.`)
      continue
    }
    if (!routeIsDynamic(route)) {
      problems.push(
        `[Loomor scan] routing.samples['${route}'] names a static route, which already owns its URL. ` +
        `Drop the sample; only a pattern needs one.`,
      )
      continue
    }
    if (matchRoute(route, sample) === null) {
      problems.push(
        `[Loomor scan] routing.samples['${route}'] = '${sample}' does not fit that route. ` +
        `The sample must name every ':param' and the route's literal segments.`,
      )
    }
  }
  return { problems, deferred }
}

/**
 * The `routing` entries the DEPLOYMENT SCOPE left unresolved in this checkout.
 *
 * What a REPORTING command reads (`doctor`'s warnings, `fronts`' listing) so the relaxation
 * `--hosted-only` grants is visible rather than a silent drop: these entries are not mistakes,
 * they are another deployment's. Empty for every other checkout — a complete tree resolves them
 * all, and a one-app checkout refuses them instead of listing them.
 *
 * @param {object} spec - `{ pages, config, hostedOnly }`, as `checkRouteRules`
 * @returns {DeferredRouteRule[]} One entry per unresolved declaration, in config order
 */
export function deferredRouteRules(spec: any): DeferredRouteRule[] {
  return checkRouteRules(spec).deferred
}

/**
 * Scan a standard Loomor project tree and (optionally) write the `.loomor/`
 * build artifacts.
 *
 * @param {object} options
 * @param {string} options.rootDir - Project root (the directory holding `apps/`)
 * @param {string} [options.outDir='.loomor'] - Artifacts directory (relative to rootDir)
 * @param {boolean} [options.write=true] - Write manifest.json/bridges.json artifacts
 * @param {object} [options.config] - Loaded project config (passed to extensions)
 * @param {any[]} [options.extensions] - Compiler extensions (row 59)
 * @returns {{
 *   version: 1,
 *   pages: { name: string, route: string, htmlFile: string,
 *            mode: 'ssr'|'ssg'|'isr'|'csr', ttl: number, modeDeclared: boolean,
 *            islandNames?: string[], islandOwners?: string[] }[],
 *   islands: Record<string, { feature: string, file: string }>,   // owner may be 'shared'
 *   cabins: Record<string, { feature: string, file: string }>,   *   bridges: { id: string, file: string, owner: string, derived?: true,
   *             durability?: string, scope?: string, namespace?: string, sync?: true,
   *             read?: string, stateKeys?: string[]|null, projectionKeys?: string[]|null,
   *             recordKeys?: string[]|null, allowPublic?: string[] }[]  // only when DECLARED
 * }}
 */
export function scanProject(options: any = {}) {
  const { rootDir, write = true } = options
  if (!rootDir) throw new Error('[Loomor scan] scanProject requires rootDir')
  // ONE structure, named by the folder: every UI tree lives under `apps/`.
  // An audience app is `apps/<app>/features/…` with its shell at `apps/<app>/shared/`.
  // There is no project-wide shell: shared chrome is a mounted package.
  const removedShellDir = join(rootDir, 'apps', SHARED_DIR)
  const outDir = join(rootDir, options.outDir || '.loomor')
  const pages: any[] = []
  const islands: Record<string, any> = {}
  const cabins: Record<string, any> = {}
  // The host slots a render can produce more than once, by island key. Kept BESIDE the
  // manifest rather than in it: `hostSlots` is a published fact (a child's check reads
  // it), while "this region repeats" is the answer to a declaration that is refused —
  // writing it into the artifacts would add a key no consumer reads.
  const repeatedSlots = new Map<string, string[]>()
  // The islands each page mounts, by route, collected while the page's source is
  // already open (the marker gate reads it anyway). Turned into owners once the
  // island registry is complete — see the `islandOwners` pass below.
  const mountedIslands = new Map<any, any[]>()
  // `routing.base` / `routing.routes` are the only two declared bends of the
  // page rule; both are validated against the tree below.
  const routeRules = routeRulesOf(options.config)

  /** A path as the manifest spells it: relative to the project root, forward slashes. @private */
  const relFile = (file: any) => relative(rootDir, file).replace(/\\/g, '/')

  /**
   * The declaration line names the file: `<Island name="Cart">`.
   *
   * The stem is the name every marker, every URL and the manifest speak, so the tag
   * can only AGREE with it. A tag that disagrees is a rename half-done, and picking
   * either side silently is how a page mounts an island nobody built.
   *
   * The tag is the ONLY place the name is written. `defineIsland({ name })` used to be
   * a second spelling the compiler merely held equal to the tag, which meant every
   * island declared its name twice and a rename had two homes to miss; the script is
   * now refused a `name` outright (the compiler already knows which island it is
   * compiling, so the runtime never needed the author to say it).
   *
   * `kind` is the word the reader needs (`island`/`cabin`) and the tag it must write.
   * @private
   */
  const assertDeclaredName = (file: any, kind: 'island' | 'cabin') => {
    const stem = file.split(/[\\/]/).pop().replace(kind === 'cabin' ? /\.cabin\.loomor$/ : /\.island\.loomor$/, '')
    const tag = kind === 'cabin' ? 'Cabin' : 'Island'
    const rel = relFile(file)
    // `shared` is the reserved owner word of the REMOVED project-wide shell (FIN-126 D3), so
    // no island may take it as its NAME: the marker grammar, the manifest key and the URL
    // owner would all read one word for two different things. A tree's shell is a FOLDER
    // (`apps/<app>/shared/`), never an island.
    if (kind === 'island' && stem === SHARED_APP) {
      throw new Error(
        `[Loomor scan] island '${rel}' cannot be named '${SHARED_APP}': it is the reserved ` +
        `owner word an artifact written before the project-wide shell was removed may still ` +
        `carry, and a tree's shell is a folder (apps/<app>/shared/), never an island. ` +
        `Rename the island.`,
      )
    }
    const source = readFileSync(file, 'utf8')
    const blocks = parseFileBlocks(source, rel)
    const declared = blocks.islandName
    if (!declared) {
      throw new Error(
        `[Loomor scan] ${kind} file '${rel}' does not name itself: write <${tag} name="${stem}"> ` +
        `on its first line. The file stem is the name every marker uses, and a file ` +
        `whose first line does not say which ${kind} it is cannot be read without the folder. ` +
        `A tree that predates the rule: \`loomor migrate\` names every file that is missing it.`,
      )
    }
    if (declared !== stem) {
      throw new Error(
        `[Loomor scan] ${kind} '${rel}' declares name '${declared}', but its file stem is '${stem}'. ` +
        `One of the two is a rename half-done: markers and the manifest speak '${stem}', so either ` +
        `write <${tag} name="${stem}"> or rename the file to ${declared}.${kind}.loomor.`,
      )
    }
    const scriptName = islandDeclaration(source, rel).name
    if (scriptName) {
      throw new Error(
        `[Loomor scan] ${kind} '${rel}' declares name '${scriptName}' inside defineIsland, but the ` +
        `root tag already names it ('${stem}') — the name is written ONCE, on <${tag} name="${stem}"> ` +
        `. Do not repeat it in defineIsland: delete the \`name\` key. The compiler ` +
        `knows which ${kind} it is compiling, so the copy adds nothing but a second place a rename ` +
        `can miss. \`loomor migrate --write\` removes it for you.`,
      )
    }
    // Hydration settings are the island's own: the root tag is where they
    // are written and this is the one gate that reads them. A marker that repeats a
    // setting is refused later (validatePageMarkers), so the tree cannot hold two
    // answers for the same island.
    const declaration = readIslandSettings(blocks.island!.opening)
    if (declaration.errors.length > 0) {
      const error: any = new Error(`[Loomor scan] ${kind} '${rel}': ` +
        declaration.errors.map((entry) => entry.message).join(' '))
      error.code = declaration.errors[0].code
      error.validationErrors = declaration.errors
      throw error
    }
    if (kind === 'cabin' && declaration.declared.length > 0) {
      // A cabin is inlined into the island that uses it; nothing mounts it on a page,
      // so a priority written here would be a setting with no reader.
      throw new Error(
        `[Loomor scan] cabin '${rel}' declares ${declaration.declared.join(', ')} on its root tag, ` +
        `but a cabin is never hydrated on its own: settings belong to the island that ` +
        `mounts it. Move them to that island's <Island name="…"> tag.`,
      )
    }
    // The slots this island OFFERS to a nested island. Recorded here so
    // the host-slot check can read a host's template without re-opening its file, and
    // written only when there is one (a project without slots keeps byte-identical
    // artifacts).
    const hostSlots = hostSlotNames(blocks.template!.content)
    const repeats = repeatedHostSlots(blocks.template!.content)
    return {
      name: stem, source, settings: declaration.settings, declaredSettings: declaration.declared, hostSlots, repeats,
    }
  }

  /**
   * Register one `.cabin.loomor` (name = file stem; one home per NAME inside a tree).
   *
   * A cabin is INLINED into the island that uses it: it is not a runtime
   * unit and carries no identity, so two trees may each ship a `Button` and each front
   * compiles its own — the same rule islands already follow. Inside ONE
   * tree the old rule stands: the app's shell and a feature's own `cabins/` folder are
   * compiled into the same process, so a second file claiming the name would replace
   * the first at compile time with nothing said.
   *
   * A mounted package's cabins stay keyed by their bare name: a package is not an
   * audience, and it is mounted by whichever hosts declare it.
   * @private
   */
  const addCabin = (file: any, feature: any, root: any) => {
    const name = assertDeclaredName(file, 'cabin').name
    const app = appNameOf(root)
    const key = app === null ? name : `${app}/${name}`
    // Both sides of a collision speak the same way: a message that mixed a relative
    // path with an absolute one made a one-line fix look like two projects.
    if (cabins[key]) {
      throw new Error(
        `[Loomor scan] cabin '${name}' is declared twice in ${app === null ? 'one package' : `'apps/${app}'`} ` +
        `(${cabins[key].file}, ${relFile(file)}): a cabin is inlined into the island that uses it, so inside one ` +
        `tree the name has to name one file.`,
      )
    }
    // `root` is written only when it is NOT the project's packages directory, and
    // `name`/`app` only for an app's own cabin, so a single-tree project keeps a
    // byte-identical manifest (an artifact that gained a redundant field would make
    // every diff look like a change).
    cabins[key] = {
      ...(app === null ? {} : { name, app }),
      feature, file: relFile(file), root,
    }
  }

  /**
   * Register one `.island.loomor` discovered in the tree (name = file stem).
   *
   * One helper for both tree homes — a feature's `islands/` and the shared root —
   * because an island's manifest entry is identical wherever it came from: the URL is
   * `/islands/<owner>/<name>.mjs`, and the owner is the half that changes (`shared`, a feature name, or a package name). Names are GLOBAL, so a second file
   * claiming one is a scan error rather than a silent overwrite.
   *
   * @param {string} file - Absolute path of the island source
   * @param {string} owner - The URL owner: a feature name, `shared`, or a package name
   * @private
   */
  const addIslandFile = (file: any, owner: any, root: any) => {
    const { name, source, settings, declaredSettings, hostSlots, repeats } = assertDeclaredName(file, 'island')
    // Every tree keys its islands `<app>/<Name>`, so two apps may each ship a `Cart`
    // A mounted package keys its islands by THEIR bare name: a package
    // is not an audience, and its islands are mounted by name like a feature's.
    const shellHome = appNameOf(root) === null
    const existing = islands[shellHome ? name : `${appNameOf(root)}/${name}`]
    if (existing) {
      throw new Error(
        `[Loomor scan] island '${name}' is declared twice (${existing.file}, ${relFile(file)}). ` +
        `Island names are unique per tree — an app may reuse a name only by overriding a ` +
        `CORE island.`,
      )
    }
    // The manifest carries the validated props schema, so the page
    // renderer can apply defaults before SSR and before it writes the props map
    // without re-parsing the island on every request.
    const declaration = islandDeclaration(source, relFile(file))
    const props = { names: declaration.names, schema: declaration.schema, errors: declaration.errors }
    if (props.errors.length > 0) throw new Error(`[Loomor scan] island '${name}': ${props.errors.join('; ')}`)
    const imports = externalImports(source)
    // Two trees may each ship a `Cart`. The manifest can hold both only if the key says
    // WHICH tree, so an app island is keyed `<app>/<Name>` and carries its bare `name`.
    // A front then collapses the keys back to names (app wins, the core is the
    // fallback), which is why the runtime — markers, hydration registry, island URLs —
    // keeps speaking one name per origin.
    const key = shellHome ? name : `${appNameOf(root)}/${name}`
    if (repeats.length > 0) repeatedSlots.set(key, repeats)
    islands[key] = {
      ...(key === name ? {} : { name, app: appNameOf(root) }),
      feature: owner,
      file: relFile(file),
      // The tree the island lives in (`apps/<app>`) — written only when it is not the
      // project's packages directory, so a single-tree project keeps a byte-identical
      // manifest. Every consumer that resolves a path (SSR, the dev server's URL, the
      // entry generator's lazy bridge map) reads it instead of assuming one tree.
      root,
      ...urlQueryDeclarations(source),
      propsSchema: props,
      // What the root tag declared, written only when it declared
      // something: a project that writes no settings keeps a byte-identical manifest,
      // and the renderer falls back to the table's defaults for that island.
      ...(declaredSettings.length > 0 ? { settings } : {}),
      // The named regions this island offers a nested island.
      ...(hostSlots.length > 0 ? { hostSlots } : {}),
      // Only written when the island imports a package by name: a project that
      // imports none keeps byte-identical artifacts (and pages, see ssrPage).
      ...(imports.length > 0 ? { imports } : {}),
    }
  }

  /**
   * A project feature owns a URL, so a folder with no page is an error.
   *
   * `apps/<app>/features/<f>/` without `pages/*.html` is a feature in name only, and it
   * was the second, undocumented way to own an island — the ambiguity between "a
   * feature" and "a folder that holds one widget". A mounted package still owns
   * islands without pages: that is a package's own declaration, not a
   * project feature. The message carries the destination so the fix is one move.
   *
   * @param {string} feature - The folder name under `features/`
   * @param {string} featureDir - Its absolute path
   * @private
   */
  const assertFeatureOwnsPages = (feature: any, featureDir: any, treeRel: any) => {
    const pagesDir = join(featureDir, 'pages')
    if (walkFiles(pagesDir, (f: any) => f.endsWith('.html')).length > 0) return
    const islands = walkFiles(join(featureDir, 'islands'), (f: any) => f.endsWith('.island.loomor'))
    const shared = `${treeRel}/shared/islands`
    const move = islands
      .map((file: any) => {
        const name = file.split(/[\\/]/).pop()
        return `${name} → ${shared}/${name}`
      })
      .join(', ')
    throw new Error(
      `[Loomor scan] feature '${feature}' owns no page: a feature is a route family — ` +
      `${treeRel}/features/${feature}/ with at least one pages/*.html. ` +
      (islands.length > 0
        ? `UI the shell owns belongs in ${shared}/ (a shared island stays mountable by NAME, ` +
          `so no page or layout changes): move ${move}, or give '${feature}' a page.`
        : `Add a page under ${relative(rootDir, pagesDir).replace(/\\/g, '/')}/, or delete the folder.`),
    )
  }

  /**
   * The bridge registry: one entry per declared id, with its FILE
   * and its OWNER.
   *
   * Two homes exist and they mean different things. `apps/<app>/shared/bridges/**`
   * is that app's registry — every feature of the app may read it. A feature's own
   * `bridges/` folder is that feature's state: the islands that mount it are the
   * ones that were written for it. The owner is recorded rather than derived from
   * the path later, because the dev server, the entry generator and `doctor` all
   * need to attribute a bridge without re-reading the tree.
   *
   * An id names exactly ONE home. Two files declaring `cart` used to register
   * silently — `bridges.set(id, instance)` kept the last import, so which one won
   * depended on module order and one feature read another's state. That is a scan
   * error now, and it names both files.
   * @private
   */
  const bridges: any[] = []
  const bridgeHomes = new Map<any, any>()
  /** The `apps/<name>` tree a root-relative path sits in, or null. @private */
  const appTreeOf = (rel: any) => /^apps\/([^/]+)\//.exec(String(rel).replace(/\\/g, '/'))?.[1] ?? null
  /**
   * A module under a tree's SHARED root resolves inside the tree that owns it.
   *
   * A front's server carries ONE app tree, so a shared bridge or a `logic/` helper that
   * imports `../../store/features/orders/logic/x.js` exists on the store's machine and
   * throws on the admin's and the seller's — a boot failure whose cause is one line in a
   * file nobody touched. `apps/store/shared/…` may reach its own app's tree, never a
   * sibling's. Imports into `node_modules/` and bare specifiers are not trees and pass.
   *
   * `/features/<f>/…` is refused as well: in the URL space that prefix resolves against
   * WHICHEVER front is serving, so one module would mean two files on two servers.
   * @private
   */
  const assertSharedImportsStayHome = (file: any, source: any) => {
    const rel = relFile(file)
    const homeApp = appTreeOf(rel)
    // Commented-out lines are not imports. A full-line `//` comment is the shape used for
    // a disabled import, and failing a build on one would teach readers to distrust the
    // check, so they are dropped before the grammar runs.
    const code = String(source).split(/\r?\n/).filter((line) => !/^\s*\/\//.test(line)).join('\n')
    for (const specifier of moduleImportSpecifiers(code)) {
      if (specifier.startsWith('/features/')) {
        throw new Error(
          `[Loomor scan] ${rel} imports '${specifier}', an app-relative URL. A bridge is booted by every front ` +
          `that carries it, and '/features/…' resolves against whichever front is serving — so the same line ` +
          `would load two different modules on two servers. Import it relatively (same tree) or put the helper in ` +
          `the app's shared root (URL /shared/…).`,
        )
      }
      if (!specifier.startsWith('.')) continue
      const target = relative(rootDir, resolve(dirname(file), specifier)).replace(/\\/g, '/')
      const targetApp = appTreeOf(target)
      // Outside `apps/` (`node_modules/`, a root file): not a tree, and every server
      // resolves it the same way.
      if (targetApp === null || targetApp === homeApp) continue
      throw new Error(
        `[Loomor scan] ${rel} imports '${specifier}' from app '${targetApp}', but it belongs to app '${homeApp}'. ` +
        `An app's shared code may read its own tree, never a sibling's: the sibling's code is not on this ` +
        `server under '--hosted-only'.`,
      )
    }
  }
  const addBridgeFile = (file: any, owner: any, root: any, pkg: any = null) => {
    const rel = relFile(file)
    const source = readFileSync(file, 'utf8')
    // A package owns only itself, so the host-shell rule ("a shared
    // module imports what ships beside it") does not apply: the package's own
    // siblings travel with it wherever it is mounted.
    if (!pkg) assertSharedImportsStayHome(file, source)
    const seen = new Set<string>()
    for (const { id, derived, durability, scope, record, namespace, sync, read, stateKeys, projectionKeys, allowPublic } of bridgeDeclarationsInSource(source)) {
      if (seen.has(id)) continue // one record per id, even if the file repeats the call
      seen.add(id)
      // An id is unique inside ONE app, not across the project. Two app trees
      // may each declare `catalog`: they are two fronts on two servers, and each boots
      // only its own. Inside one app the old rule stands — a feature's `catalog` and the
      // app shell's `catalog` would collide in the same process.
      const tree = /^(apps\/[^/]+)\//.exec(rel)?.[1]
      const homeKey = `${tree ?? pkg ?? 'project'}\u0000${id}`
      const existing = bridgeHomes.get(homeKey)
      if (existing) {
        throw new Error(
          `[Loomor scan] bridge '${id}' is declared twice in ${tree ? `'${tree}'` : 'one package'} ` +
          `(${existing}, ${rel}). A bridge id names exactly one home inside an app: two files ` +
          `with one id mean one of them silently replaces the other at boot. Rename one, or ` +
          `let ONE owner declare it.`,
        )
      }
      bridgeHomes.set(homeKey, rel)
      // `derived` only when true, so a plain-home record keeps the shape it always had.
      // `durability`/`sync` are recorded for the same reason `owner` is: `doctor`
      // diagnoses where a write lands without re-reading (or importing) the file.
      // `shared` marks a bridge that lives in a TREE's shared root
      // (`apps/<app>/shared/bridges/…`): it belongs to the app, so every feature of
      // that app may read it. A feature's own `bridges/` folder stays private.
      const inSharedRoot = tree != null && rel.startsWith(`${tree}/shared/`)
      // The record the tree actually SHIPS, when it ships one: `apps/<app>/__data/<id>.json`
      // (derives the folder from the tree, so the scan can read it without a config key). A declared `state` is the schema; this is the FILE every caller of
      // `GET /api/bridges/<ns>` receives, so a credential here is public whether or not
      // the declaration mentions it (F39).
      const recordKeys = shippedRecordKeys(rootDir, tree, id)
      bridges.push({
        id, file: rel, owner, root,
        ...(pkg ? { package: pkg } : {}),
        ...(inSharedRoot ? { shared: true } : {}),
        ...(derived ? { derived: true } : {}),
        ...(durability ? { durability } : {}),
        ...(scope ? { scope } : {}),
        ...(record ? { record } : {}),
        ...(namespace ? { namespace } : {}),
        ...(sync ? { sync: true } : {}),
        ...(read ? { read } : {}),
        ...(stateKeys !== undefined ? { stateKeys } : {}),
        ...(projectionKeys !== undefined ? { projectionKeys } : {}),
        ...(allowPublic ? { allowPublic } : {}),
        ...(recordKeys !== undefined ? { recordKeys } : {}),
      })
    }
  }

  // ── One manifest, more than one UI tree ─────────────────────────────────────
  //
  // A project may split its UI into apps: `apps/<app>/features/`, `apps/<app>/shared/`,
  // `apps/<app>/__data`. Every tree carries its OWN shell and its OWN records: there is
  // no project-wide shell and no project-wide record folder, so a
  // deployment of one front never depends on a folder it does not carry.
  //
  // So an app is a ROOT the scanner walks, not a second scan: one manifest, one bridge
  // registry per app (an id names one home inside that app), one `__data` per app, and
  // each page records which tree it came from (`root`) and which app that tree is
  // (`app`). A front then selects by app
  // (`fronts.<name>.root`) without any command re-scanning the project.
  //
  // A folder is an app when it holds a UI root — `features/` or `shared/`. `apps/`
  // holding a server or a build output therefore stays out: the tree is found by its
  // shape, never by its name.
  // `apps/__shared` is GONE. The folder used to be a reserved shell that
  // every front silently depended on: a deployment that copied one app tree shipped
  // without it, and three servers each carried their own copy. Chrome is a PACKAGE
  // (`loomor.bridges`/`layout`/`assets`) and anything a single app owns is that app's
  // `shared/`. The error is raised BEFORE any write, so a refused scan cannot leave a
  // half-written `.loomor`; it names the destination of every folder, because a
  // migration that must guess a path is not a migration.
  if (existsSync(removedShellDir)) {
    throw new Error(
      `[Loomor scan] '${REMOVED_SHELL_ROOT}' was removed: a project-wide shared root that every ` +
      `front must copy is exactly what a separate deployment cannot keep in agreement. ` +
      `Move the folder, not the files' imports:\n` +
      `  bridges/, layout/, cabins/, islands/, logic/, styles/ → 'apps/<app>/shared/…' for the ` +
      `app that reads them, or a mounted package (package.json#loomor: { api: 2, layout, islands, ` +
      `cabins, assets } — a package NAMES the bridges its islands read, never ships one)\n` +
      `  data/  → 'apps/<app>/__data' (derived from the tree: there is no data key)\n` +
      `  mocks/ → 'apps/<app>/__mocks' (derived too; 'fronts.<name>.mocks' is the only override)\n` +
      `  public/ → 'public/' at the project root, or 'fronts.<name>.public'\n` +
      `  assets/ → 'apps/<app>/shared/assets' (URL: /assets/…)\n` +
      `  media/  → 'fronts.<name>.public'\n`,
    )
  }
  // Every tree carries WHERE its shared root is, because that is the one thing that
  // differs between them: an app keeps it at `<tree>/shared`. Every reader below asks
  // the descriptor instead of appending `'shared'` to a path, so no second spelling of
  // "where the shell is" can appear.
  const trees = appTrees(rootDir, options.config).map((app) => ({
    app: app.name, dir: app.dir, rel: app.rel,
    sharedDir: join(app.dir, 'shared'), sharedRel: `${app.rel}/shared`,
  }))
  // Record folders are per app (`apps/<app>/__data`, `apps/<app>/__mocks`), so a
  // project with several apps must say which app is which front. Without `fronts`
  // there is one implicit front, and it cannot own two record folders: the reader
  // would have to guess whose record it is booting.
  if ((!options.config?.fronts || typeof options.config.fronts !== 'object') && trees.length > 1) {
    throw new Error(
      `[Loomor scan] this project has ${trees.length} app trees (${trees.map((tree) => tree.app).join(', ')}) ` +
      `but no \`fronts\` declaration. Record folders are per app (apps/<app>/__data, ` +
      `apps/<app>/__mocks), so one implicit front cannot own all of them. Declare one front ` +
      `per app in loomor.config.js.`,
    )
  }

  // ── Shared code resolves inside its own tree ──────────────────
  //
  // The shell is COPIED to every front's server; an app's shared root is carried by
  // '--hosted-only' ALONE. Both mean one rule: a module under a shared root imports
  // only what ships beside it. `.js` only — `public/` is served verbatim (vendor files
  // legitimately name URLs), `data/` and `mocks/` hold records rather than code, and an
  // island's `<Script>` already has the same rule one section down.
  for (const tree of trees) {
    const under = (rel: string) => rel.slice(tree.sharedRel.length + 1)
    for (const file of walkFiles(tree.sharedDir, (f: any) => f.endsWith('.js')
      && !/^(?:public|data|mocks)\//.test(under(relFile(f))))) {
      assertSharedImportsStayHome(file, readFileSync(file, 'utf8'))
    }
  }

  /** Walk one UI tree into the shared manifest state. @private */
  const scanTree = (tree: { app: string | null; dir: string; rel: string; sharedDir: string; sharedRel: string; shell?: boolean }) => {
  const treeFeaturesDir = join(tree.dir, 'features')
  // A layout does not own data. The SvelteKit shape `+layout.server.js` has no
  // spelling here, and a file that LOOKS like it is not merely unsupported — it is INERT: the
  // pages walk reads `.html` only, so `<stem>.layout.data.ts` beside a page is never imported,
  // its loader never runs, and the page renders exactly as if it had no loader at all. A
  // refusal that names the shared-loader recipe is the difference between a one-line fix and
  // a silent no-op. `public/` is served verbatim, so a file there is an asset, not a loader.
  const layoutDataFiles = walkFiles(tree.dir, (file: string) => /\.layout\.data\.[^\\/]+$/.test(file))
    .filter((file: string) => !relative(tree.dir, file).replace(/\\/g, '/').startsWith('public/'))
  if (layoutDataFiles.length > 0) {
    const files = layoutDataFiles.map((file: string) => `'${relative(rootDir, file).replace(/\\/g, '/')}'`).join(', ')
    const error: any = new Error(
      `[Loomor scan] ${files} ${layoutDataFiles.length === 1 ? 'is' : 'are'} a LAYOUT data file, and that ` +
      'shape does not exist: a layout (data-loomor-head/header/footer) is MARKUP and owns no data, so this ' +
      'module would never be imported and the page would render as if it had no loader. Give the data to the ' +
      'pages that need it — one module in the app\u2019s `shared/pageData/` folder, declared on each page as ' +
      '`<body data-loomor-pagedata="site#loadSite">`.',
    )
    error.code = 'E_COMPILE_LAYOUT_DATA'
    throw error
  }
  // An app's own shell wins, then the mounted packages': a page in `apps/admin` that
  // names `siteHeader` gets the admin header when the app ships one, and a package's
  // chrome when one is mounted. There is no project-wide shell to fall back to. The
  // packages are scanned BEFORE the trees
  // precisely so this chain is complete here — a page's markers are read from the
  // layout-applied source below, and a chain missing a package would fail the scan on a
  // layout the package ships.
  const treeLayoutDirs = tree.app
    ? [...new Set([
        `${tree.sharedRel}/layout`,
        ...packageLayoutDirs,
      ])]
    : undefined

  // Shared cabins live OUTSIDE any single feature (`apps/<app>/shared/cabins/<Name>/…`):
  // they are inlined into whichever island uses them. One root,
  // `cabins/` at the tree's shared root — no config key, because a shell that moves
  // between projects is a copy, not a path.
  const cabinOwner = tree.app ?? 'cabins'
  const cabinRoot = join(tree.sharedDir, 'cabins')
  for (const file of walkFiles(cabinRoot, (f: any) => f.endsWith('.cabin.loomor'))) {
    addCabin(file, cabinOwner, tree.rel)
  }

  // Shared ISLANDS (`apps/<app>/shared/islands/**`) — the other half of the shell:
  // a header, a badge, a tray: hydrated UI that belongs to no route family. The owner
  // is the APP, the same word its shared bridges carry, and the URL follows with no new
  // scheme: `/islands/<app>/<Name>.mjs` (the dev server derives an island's base from
  // its manifest path and already serves `/shared/**`). Fixed root, no config key: a
  // design system moves between projects (`cabins`), a shell does not.
  for (const file of walkFiles(join(tree.sharedDir, 'islands'), (f: any) => f.endsWith('.island.loomor'))) {
    addIslandFile(file, tree.app ?? 'shared', tree.rel)
  }
  const ignoredUnderApps = appsIgnoreOf(options.config)
  if (existsSync(treeFeaturesDir)) {
    for (const entry of readdirSync(treeFeaturesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const feature = entry.name
      const featureDir = join(treeFeaturesDir, feature)
      // `shared` is the reserved owner word of an app's own shell
      // (`apps/<app>/shared/islands`, owner = the app's name in the manifest,
      // `/islands/<app>/…` in URLs): a project feature named `shared` would make
      // every owner check ambiguous — its islands would sit in the same bucket as
      // the shell's in `doctor` and in every front's selection. The fix is a
      // rename, so the message says so.
      if (feature === 'shared') {
        throw new Error(
          `[Loomor scan] feature 'shared' collides with the shell's reserved owner word ` +
          `('shared' names the shell of every app — apps/<app>/shared/islands, owned by that ` +
          `app and served at /islands/<app>/…). Rename the feature folder to its route's root.`,
        )
      }
      // Any folder the project listed in `apps.ignore` names something that is not a
      // tree, so a feature with that name would be described as `apps/<that>` while its
      // pages published from somewhere else. The list is the project's own, so the
      // message quotes it rather than a fixed set.
      if (ignoredUnderApps.includes(feature)) {
        throw new Error(
          `[Loomor scan] feature '${feature}' collides with a folder listed in \`apps.ignore\` ` +
          `('${ignoredUnderApps.map((name) => `apps/${name}`).join("', '")}' are folders the ` +
          `scan never reads as a tree). Rename the feature folder to its route's root.`,
        )
      }
      assertNoNestedFeatures(treeFeaturesDir, feature, walkFiles)
      assertFeatureOwnsPages(feature, featureDir, tree.rel)
      const pagesDir = join(featureDir, 'pages')
      // ANY `.html` under `pages/` is a page — the only rule.
      for (const file of walkFiles(pagesDir, (f: any) => f.endsWith('.html'))) {
        const relUnderPages = relative(pagesDir, file).replace(/\\/g, '/')
        const dataFile = pageDataFileFor(file)
        const route = routeFor(feature, relUnderPages, routeRules)
        // The page's render declaration is read HERE, once, and written into the
        // manifest: the runtime and the servers read that answer and
        // never re-inspect the document. A declaration that breaks a
        // rule fails the boot, because every command routes through this scan.
        const pageSource = readFileSync(file, 'utf8')
        const declaration = readPageRenderDeclaration(pageSource)
        if (declaration.errors.length > 0) {
          const error: any = new Error(`[Loomor scan] page '${route}': ` +
            declaration.errors.map((entry) => entry.message).join(' '))
          error.code = declaration.errors[0].code
          error.validationErrors = declaration.errors.map((entry) => ({ ...entry, route }))
          throw error
        }
        // A page's loader is EITHER the sibling file (the stem rule) OR the names it
        // declares in its own app's `shared/pageData/` (one or several). Both at
        // once is refused, not silently resolved: a declaration the sibling outranks is the
        // silent no-op this project keeps removing, and the author has to pick one.
        const declaredPageData = declaration.pageData
        if (dataFile && declaredPageData.length > 0) {
          const error: any = new Error(
            `[Loomor scan] page '${route}' has BOTH a page-data file ` +
            `('${relative(rootDir, dataFile).replace(/\\/g, '/')}') and a data-loomor-pagedata ` +
            `declaration (${declaredPageData.map((entry) => `'${entry.name}'`).join(', ')}). Keep one: ` +
            'delete the file to use the shared name(s), or drop the declaration.',
          )
          error.code = 'E_COMPILE_PAGE_DATA_DUPLICATE'
          throw error
        }
        // Every declared name is resolved HERE, once, for the same reason the sibling is: the
        // renderer never touches the filesystem to guess whether a page has a loader. The
        // ORDER is the page's own: the loaders run in it and merge in it.
        const dataLoaders = declaredPageData.map((entry) => ({
          file: relative(rootDir, resolveDeclaredPageData(tree, entry, route)).replace(/\\/g, '/'),
          export: entry.exportName,
        }))
        // Usage markers are validated by the same gate: a sugar
        // string is a closed grammar, and a typo inside it must fail the boot
        // instead of resolving to a default nobody asked for.
        const markerErrors = validatePageMarkers(pageSource)
        if (markerErrors.length > 0) {
          const messages = [...new Set(markerErrors.map((entry) => entry.message))]
          const error: any = new Error(`[Loomor scan] page '${route}': ${messages.join(' ')}`)
          error.code = markerErrors[0].code
          error.validationErrors = markerErrors.map((entry) => ({ ...entry, route }))
          throw error
        }
        // The compiler's OWN MARKUP is the third thing a page may not write (F18). The marker
        // gate above reads the one spelling a page shares with the compiler; this one refuses
        // the other direction — a catalogue tag, or the `<Script>` block that holds an
        // island's code, is not compiled here at all, so it would reach the browser as literal
        // characters (or, for `<Script>`, run) and be invisible to every command.
        const pageTags = pageTagFindings(pageSource)
        if (pageTags.length > 0) {
          const pageRel = relative(tree.dir, file).replace(/\\/g, '/')
          const tagErrors = pageTags.map((entry) => {
            // A tag binds nothing; a block RUNS. One sentence changes per kind, so the
            // reader is told what would actually happen rather than "it is inert".
            const block = entry.tag === 'Script'
            const what = block
              ? '<Script> is the compiler block that holds an island\u2019s code'
              : `<${entry.tag}> is a COMPILER tag`
            const consequence = block
              ? 'the browser runs its body as a plain script, where `defineIsland` does not exist'
              : 'the value it was written to bind is not in the document'
            return {
              code: 'E_COMPILE_MISPLACED_TAG',
              message: `${what}, written in the page itself. A page is plain HTML and is never parsed as a ` +
                `template, so ${consequence}. Nothing downstream inspects a page's markup, so no other ` +
                `command would have told you. Write the ` +
                `MARKER in the page (<div data-loomor-island="Name"></div>) and put this inside that island ` +
                `(its <Template> or <Script>, or a cabin's); escape it when it is SAMPLE TEXT ` +
                `(&lt;${entry.tag}&gt;) (03 R6).`,
              file: pageRel,
              line: entry.line,
              column: entry.column,
              route,
            }
          })
          // The summary names the page, the file, the tags and the fix — self-contained,
          // because `doctor` prints a SCAN failure as its message alone while `build` also
          // prints the formatted block that carries each tag's line and column.
          const error: any = new Error(
            `[Loomor scan] page '${route}' (${pageRel}) writes the compiler's own markup where plain HTML ` +
            `belongs: ${pageTags.map((entry) => `<${entry.tag}>`).join(', ')}. A page is not compiled as a ` +
            `template, so each one would reach the browser as written — put the MARKER in the page and the ` +
            `tag or block inside the island (its <Template> or <Script>, or a cabin's), and escape it when ` +
            `it is sample text (E_COMPILE_MISPLACED_TAG).`)
          error.code = tagErrors[0].code
          error.validationErrors = tagErrors
          throw error
        }
        // What this page mounts: the island NAMES, resolved to their
        // owners once the whole tree is scanned (a page may mount an island from
        // another feature, from the shared root, or from a third-party package, so the
        // answer is not "this feature"). `pageMarkers` is the same reading the entry
        // generator uses, so discovery and hydration agree on one grammar.
        //
        // The markers are read from the LAYOUT-APPLIED page: a shared layout's markers
        // are the page's markers for everything downstream (`wiringCheck` reads them the
        // same way), so the header's islands belong to the page that shows them. Reading
        // the raw file instead left every layout-mounted island out of the manifest's
        // per-page lists — invisible to a front's selection, which then dropped the
        // header's island from that front. `render: false` exposes the layout's own
        // markup, which needs no bridge snapshots and no cabins to answer.
        // Keyed by TREE + route: two apps may both serve `/cart`, and keying by route
        // alone made the second tree overwrite the first page's marker list (the
        // header of one app then decided the other app's islands).
        mountedIslands.set(`${tree.app ?? ''}\u0000${route}`, [...new Set(pageMarkers(applyLayouts(pageSource, {
          rootDir,
          appRoot: tree.rel,
          ...(treeLayoutDirs ? { layoutDirs: treeLayoutDirs } : {}),
          render: false,
        })).map((marker: any) => marker.name))])
        pages.push({
          name: feature,
          // The app this page belongs to and the tree it was read from — both, because
          // a front selects by app while every path reader resolves against the tree.
          // Written on EVERY page: a page with no tree would be a page nobody can find.
          app: tree.app,
          root: tree.rel,
          route,
          params: pageParams(feature, relUnderPages, routeRules),
          htmlFile: relative(tree.dir, file).replace(/\\/g, '/'),
          // The layout chain this page resolves names in, recorded ONCE: the app's own
          // shell, the mounted packages' folders, then the project's. Every renderer
          // reads it (`layoutDirsFor`) instead of rebuilding a chain that could miss the
          // packages — a page rendered by one chain and checked by another is the bug
          // this key exists to prevent.
          ...(treeLayoutDirs ? { layoutDirs: treeLayoutDirs } : {}),
          // Declared delivery: `ssr` when the page says nothing, and
          // `modeDeclared` records whether the author actually wrote a mode — the
          // build's opt-out and the docs both need the difference.
          mode: declaration.mode,
          ttl: declaration.ttl,
          modeDeclared: declaration.declared,
          // Discovery is at scan time: the renderer never touches the
          // filesystem to guess whether a page has a loader. A DECLARED name records the
          // export to call as well, because the module is shared and may export several; a
          // page that declared SEVERAL carries the list, and the first entry doubles as
          // `dataFile`/`dataExport` for the readers that predate it.
          ...(dataLoaders.length > 0
            ? { dataFile: dataLoaders[0].file, dataExport: dataLoaders[0].export, dataLoaders }
            : dataFile
              ? { dataFile: relative(rootDir, dataFile).replace(/\\/g, '/') }
              : {}),
        })
      }
      for (const file of walkFiles(join(featureDir, 'islands'), (f: any) => f.endsWith('.island.loomor'))) {
        addIslandFile(file, feature, tree.rel)
      }
      for (const file of walkFiles(join(featureDir, 'islands'), (f: any) => f.endsWith('.cabin.loomor'))) {
        addCabin(file, feature, tree.rel)
      }
      // A feature's cabins may also sit in their own folder: the include
      // set belongs to the feature, exactly like `apps/<app>/shared/cabins` belongs to the
      // app. Consumers resolve a cabin by NAME from the manifest, so both homes
      // compile identically; only ownership (`feature`) differs.
      for (const file of walkFiles(join(featureDir, 'cabins'), (f: any) => f.endsWith('.cabin.loomor'))) {
        addCabin(file, feature, tree.rel)
      }
    }
  }
  }

  // Third-party packages: a package is a FEATURE whose source root is
  // `node_modules/<spec>`. Every consumer of an island already answers to a
  // `feature` string — the URL `/islands/<feature>/<name>.mjs`, the generated
  // entry, the props map, cabins as compile-time includes — so a package needs no
  // new concept: it is one more owner. What it does NOT get is discovery by
  // convention: the project names its packages (`thirdParty`) and the package
  // names its own islands (`loomor` in package.json).
  const thirdParty: any[] = []
  // The layout folders every mounted package ships, in declaration order. Read here
  // because the TREES are scanned next and their pages record the chain.
  const packageLayoutDirs: string[] = []
  for (const { name: spec, source } of thirdPartyPackages(options.config, rootDir)) {
    const pkgDir = join(rootDir, 'node_modules', spec)
    const pkgJson = join(pkgDir, 'package.json')
    if (!existsSync(pkgJson)) {
      throw new Error(
        `[Loomor scan] third-party package '${spec}' is declared in loomor.config (thirdParty) but is not installed: ` +
        `${relative(rootDir, pkgDir).replace(/\\/g, '/')} does not exist. Run 'npm install ${spec}'.`,
      )
    }
    // A package reached through the project's dependency list is mounted because
    // `npm install` said so; one named in `thirdParty` is mounted because the
    // config said so. The manifest records which, so `loomor doctor` can explain
    // where a package on the page came from.
    const descriptor = JSON.parse(readFileSync(pkgJson, 'utf8'))
    const meta = descriptor.loomor
    if (!meta || typeof meta !== 'object') {
      throw new Error(
        `[Loomor scan] third-party package '${spec}' has no 'loomor' section in package.json, ` +
        `so it declares no islands or cabins.`,
      )
    }
    // A package declares the api it was written against, and this framework accepts
    // every api up to its own: each version ADDS surface, so an api-1 package runs
    // unchanged (it simply cannot own bridges or ship chrome). Only a package from the
    // future is refused — that one may rely on a key this scan would drop silently.
    if (!Number.isInteger(meta.api) || meta.api < 1 || meta.api > LOOMOR_PACKAGE_API) {
      throw new Error(
        `[Loomor scan] third-party package '${spec}' targets loomor package api ${meta.api}, but this Loomor ` +
        `implements api ${LOOMOR_PACKAGE_API}. Upgrade '${spec}' (or pin a release that targets an api ` +
        `up to ${LOOMOR_PACKAGE_API}).`,
      )
    }
    /** A declared path INSIDE the package; `..` is a declaration error, not a file read. @private */
    const packageFile = (rel: any) => {
      const file = resolve(pkgDir, String(rel))
      const inside = relative(pkgDir, file)
      if (!inside || inside.startsWith('..') || isAbsolute(inside)) return null
      return file
    }
    for (const [name, rel] of Object.entries<any>(meta.islands || {})) {
      const file = packageFile(rel)
      if (!file) {
        throw new Error(`[Loomor scan] island '${name}' of '${spec}' points at '${rel}', which leaves the package.`)
      }
      if (!existsSync(file)) {
        throw new Error(`[Loomor scan] island '${name}' of '${spec}' points at '${rel}', which does not exist.`)
      }
      if (islands[name]) {
        throw new Error(
          `[Loomor scan] island '${name}' is declared twice (${islands[name].file}, ${relFile(file)}). ` +
          `Island names are global — rename one of them.`,
        )
      }
      const source = readFileSync(file, 'utf8')
      // A package's island is named by its MANIFEST (`meta.islands`), not by a file
      // stem inside this project, so the declaration rule of does not
      // reach into node_modules: a published package keeps the names it shipped.
      const declaration = islandDeclaration(source, relFile(file))
      const props = { names: declaration.names, schema: declaration.schema, errors: declaration.errors }
      if (props.errors.length > 0) throw new Error(`[Loomor scan] island '${name}' of '${spec}': ${props.errors.join('; ')}`)
      const imports = externalImports(source)
      const packageHostSlots = hostSlotNames(parseFileBlocks(source).template!.content)
      const packageRepeats = repeatedHostSlots(parseFileBlocks(source).template!.content)
      if (packageRepeats.length > 0) repeatedSlots.set(name, packageRepeats)
      islands[name] = {
        feature: spec,
        file: relative(rootDir, file).replace(/\\/g, '/'),
        ...urlQueryDeclarations(source),
        propsSchema: props,
        package: spec,
        packageVersion: descriptor.version || null,
        ...(packageHostSlots.length > 0 ? { hostSlots: packageHostSlots } : {}),
        ...(imports.length > 0 ? { imports } : {}),
      }
    }
    for (const [name, rel] of Object.entries<any>(meta.cabins || {})) {
      const file = packageFile(rel)
      if (!file) {
        throw new Error(`[Loomor scan] cabin '${name}' of '${spec}' points at '${rel}', which leaves the package.`)
      }
      if (!existsSync(file)) {
        throw new Error(`[Loomor scan] cabin '${name}' of '${spec}' points at '${rel}', which does not exist.`)
      }
      if (cabins[name]) {
        throw new Error(
          `[Loomor scan] cabin '${name}' is declared twice (${cabins[name].file}, ${relFile(file)}). ` +
          `Cabin names are global — rename one of them.`,
        )
      }
      cabins[name] = { feature: spec, file: relative(rootDir, file).replace(/\\/g, '/'), package: spec }
    }
    // A package may NOT own a bridge. A mounted package reaches every front,
    // so a bridge in it is a bridge every front boots — the shared state the per-front
    // model forbids: the admin and the seller would carry the store's cart and session.
    // A package ships UI (islands, cabins, layout, assets) and names the bridges its
    // islands read under `requires.bridges`; the state itself belongs to the app tree.
    const ownedBridges = Object.keys(meta.bridges || {})
    if (ownedBridges.length > 0) {
      throw new Error(
        `[Loomor scan] package '${spec}' declares bridge(s) ${ownedBridges.map((id) => `'${id}'`).join(', ')}. ` +
        `A package is mounted by every front, so its bridges would be shared by every front — the one ` +
        `thing a bridge must not be. Move each bridge to \`apps/<app>/shared/bridges/\` (the app that ` +
        `boots it) and keep \`requires.bridges\` here to name what the package's islands read.`,
      )
    }
    // The package's own CHROME (`loomor.layout`): one or more folders holding
    // `<name>.island.loomor` files. A shell that ships a header, a footer and a head
    // has to ship the FILES too — the layout chain otherwise stays a path into the
    // host's tree, which is the coupling a package exists to remove.
    const packageLayout: string[] = []
    for (const rel of declarationList(meta.layout, 'layout', spec)) {
      const dir = packageFile(rel)
      if (!dir) {
        throw new Error(`[Loomor scan] layout of '${spec}' points at '${rel}', which leaves the package.`)
      }
      if (!existsSync(dir) || !statSync(dir).isDirectory()) {
        throw new Error(`[Loomor scan] layout of '${spec}' points at '${rel}', which is not a folder.`)
      }
      const relDir = relative(rootDir, dir).replace(/\\/g, '/')
      packageLayout.push(relDir)
      packageLayoutDirs.push(relDir)
    }
    // The package's own STATIC folders (`loomor.assets`). They are served from the
    // package namespace (`/vendor/<spec>/<path>`) in dev already — the URL is the path
    // inside the package — so the build's only job is to copy the folder to the same
    // URL instead of waiting for a module graph to name each file.
    const packageAssets: string[] = []
    for (const rel of declarationList(meta.assets, 'assets', spec)) {
      const dir = packageFile(rel)
      if (!dir) {
        throw new Error(`[Loomor scan] assets of '${spec}' point at '${rel}', which leaves the package.`)
      }
      if (!existsSync(dir) || !statSync(dir).isDirectory()) {
        throw new Error(`[Loomor scan] assets of '${spec}' point at '${rel}', which is not a folder.`)
      }
      packageAssets.push(relative(rootDir, dir).replace(/\\/g, '/'))
    }
    thirdParty.push({
      name: spec,
      version: descriptor.version || null,
      api: meta.api,
      source,
      requiresBridges: Array.isArray(meta.requires?.bridges) ? meta.requires.bridges : [],
      // Written only when declared, so a package that ships no chrome keeps the
      // artifact it had before this key existed.
      ...(packageLayout.length > 0 ? { layout: packageLayout } : {}),
      ...(packageAssets.length > 0 ? { assets: packageAssets } : {}),
    })
  }

  // The layout chain gains every mounted package's folders, in declaration order,
  // BEFORE the project's shell: an app's own header still wins, and a package's chrome
  // comes before the folder whose role it is taking over. Recorded on each page at
  // scan time because only the scan sees the packages — every renderer then reads the
  // one chain (`layoutDirsFor`), which is what keeps a deployment in agreement with
  // its own wiring check.
  for (const tree of trees) scanTree(tree)

  // The route table is validated against the tree before anything is written: a typo would
  // otherwise leave a tree that half-works. Under a deployment scope that cannot hold a
  // sibling's pages, the entries naming them are DEFERRED rather than refused — the rule, and
  // the reasoning for it, live in `checkRouteRules`, which the reporting commands read too.
  const routeTable = checkRouteRules({ pages, config: options.config, hostedOnly: options.hostedOnly ?? null })
  if (routeTable.problems.length > 0) throw new Error(routeTable.problems[0])

  // Route collisions are configuration errors, not first-come-wins. Both spellings
  // of one route (`orders.html` / `orders/index.html`) land HERE, not in a 500.
  const routes = new Map<any, any>()
  // Sorted so a duplicate reports the same pair, in the same order, on every OS.
  for (const page of [...pages].sort((a, b) => a.htmlFile.localeCompare(b.htmlFile))) {
    // Per TREE, because two apps are two origins: `apps/admin` may serve
    // `/orders` while the shop serves its own `/orders`. Inside one tree a route still
    // names exactly one page, which is what this check has always said.
    const key = `${page.app ?? ''}\u0000${page.route}`
    const owner = routes.get(key)
    if (owner) {
      throw new Error(
        `[Loomor scan] duplicate route '${page.route}': ${owner} and ${page.htmlFile}. ` +
        `Keep one page per route (index.html and a sibling <name>.html are the same URL).`,
      )
    }
    routes.set(key, page.htmlFile)
  }

  // ── A feature's assets are private to its own files ────────────────
  //
  // `features/<f>/assets/**` is material the feature owns. A page, island or cabin
  // of ANOTHER feature reaching into it is exactly the coupling the micro-feature
  // boundary exists to prevent — so it is a scan error, not a hint. Files every
  // feature may use live in its tree's shared asset root
  // (`apps/<app>/shared/assets/**`; served at `/assets/…`). Both spellings count: a relative
  // path that resolves into another feature's assets, and the absolute
  // `/features/<f>/assets/…` URL.
  const ASSET_REF = /\b(?:src|href|poster)\s*=\s*["']([^"']+)["']|\burl\(\s*["']?([^"')]+)["']?\s*\)/g
  /** The feature whose assets a reference names, or null when it names none. @private */
  const assetOwnerOf = (ref: any, fromFile: any) => {
    if (/^(?:[a-z][\w+.-]*:)?\/\//i.test(ref) || ref.startsWith('#') || ref.startsWith('data:')) return null
    const absolute = /^\/features\/([\w-]+)\/assets\//.exec(ref)
    if (absolute) return absolute[1]
    if (ref.startsWith('/')) return null // an app or shared URL, never a feature's
    // Manifest paths are spelled `apps/<app>/features/…` (islands, cabins) or
    // `features/…` (pages); resolve against the one spelling the regex reads.
    const base = String(fromFile).replace(/\\/g, '/').replace(/^apps\/[\w.-]+\//, '')
    const resolved = posix.normalize(posix.join(posix.dirname(base), ref))
    const hit = /^features\/([\w-]+)\/assets\//.exec(resolved)
    return hit ? hit[1] : null
  }
  const assertAssetRefsStayHome = (owner: any, file: any, source: any) => {
    for (const match of source.matchAll(ASSET_REF)) {
      const ref = match[1] || match[2]
      const assetOwner = assetOwnerOf(ref, file)
      if (!assetOwner || assetOwner === owner) continue
      // Whose home is it? An island in a tree's `shared/` is SHELL code (a file under a
      // feature's folder is that feature's), so the message says which rule it broke.
      const shellHome = /(?:^|\/)shared\//.test(String(file).replace(/\\/g, '/'))
      const home = shellHome || owner === 'shared' || owner === 'cabins' ? 'shared code' : `feature '${owner}'`
      throw new Error(
        `[Loomor scan] ${file} references '${ref}', an asset of feature '${assetOwner}', but belongs to ${home}. ` +
        `A feature's assets are private to its own files; put files every feature may use in ` +
        `the app's shared assets (apps/<app>/shared/assets, URL: /assets/…).`,
      )
    }
  }
  for (const page of pages) {
    assertAssetRefsStayHome(page.name, page.htmlFile, readFileSync(join(rootDir, page.root, page.htmlFile), 'utf8'))
  }
  for (const island of Object.values<any>(islands)) {
    assertAssetRefsStayHome(island.feature, island.file, readFileSync(join(rootDir, island.file), 'utf8'))
  }
  for (const cabin of Object.values<any>(cabins)) {
    assertAssetRefsStayHome(cabin.feature, cabin.file, readFileSync(join(rootDir, cabin.file), 'utf8'))
  }

  // ── A page marker is the PAGE's (or a layout's), never a declaration's (C23) ──
  //
  // `data-loomor-island` names a boundary of the SHELL: the page renderer reads the
  // markers of the page and its layouts, gives each an id, renders its SSR body and
  // writes its manifest entry. A marker written inside an island's or cabin's template
  // arrives after all three steps, so it got no id, no SSR, no manifest entry and no
  // error — and the client then scheduled an island the build never published (a
  // module 404 at hydration, or a client-only mount in `dev`). The documented rule is
  // that an island is declared flat; this is the form that used to slip past it.
  //
  // Only DECLARATIONS are checked, and that is exactly what exempts a layout: a layout
  // in `shared/layout` (or a package's `loomor.layout` folder) is a shell file, named
  // with `assertDeclaredName` but not registered as an island, so its markers stay
  // legal — which they must, since a header carrying `<Cart>` is the point of a layout.
  const assertNoPageMarkers = (kind: 'island' | 'cabin', label: any, file: any, source: any) => {
    const blocks = parseFileBlocks(source, file)
    const markers = islandMarkersInTemplate(blocks.template?.content ?? '')
    if (markers.length === 0) return
    const names = markers.map((marker: any) => `"${marker.name}"`).join(', ')
    // A node carries a POSITION (`{ line, column }`), not a range — reading `start.line`
    // reported 0 and the refusal named the file without the line (project 09 F3).
    const line = lineOf(markers[0].node?.loc)
    const error: any = new Error(
      `[Loomor scan] ${kind} '${label}' (${line ? `${file}:${line}` : file}) writes the page marker${markers.length > 1 ? 's' : ''} ` +
      `${names} inside its template. A marker belongs to the PAGE shell, not to a template: the renderer ` +
      `only reads the markers of the page and its layouts, so one written here gets no id, no server markup ` +
      `and no manifest entry (it fails as a missing module at hydration). Declare the island flat on the page ` +
      `and nest it with host-of="<Host>:<slot>" against a host that owns the region.`,
    )
    error.code = 'E_COMPILE_NESTED_ISLAND'
    throw error
  }
  for (const [key, island] of Object.entries<any>(islands)) {
    assertNoPageMarkers('island', island.name ?? key, island.file, readFileSync(join(rootDir, island.file), 'utf8'))
  }
  for (const [key, cabin] of Object.entries<any>(cabins)) {
    const cabinSource = readFileSync(join(rootDir, cabin.file), 'utf8')
    assertNoPageMarkers('cabin', key, cabin.file, cabinSource)
    // The TAG spelling of the same rule: a cabin body is inlined into the island that
    // uses it AFTER validation, so an `<Island>` written here was judged by no layer
    // at all — the island compiled, the child rendered nowhere, and no error named the
    // line (C23 §5.2). Refused at scan time, in the code the docs and doctor already
    // speak.
    const nested = islandTagsInTemplate(parseFileBlocks(cabinSource, cabin.file).template?.content ?? '')
    if (nested.length > 0) {
      const line = lineOf(nested[0].node?.loc)
      const error: any = new Error(
        `[Loomor scan] cabin '${key}' (${line ? `${cabin.file}:${line}` : cabin.file}) declares ` +
        `<Island name="${nested[0].name}"> inside its template. A cabin is inlined into the island that uses it, ` +
        `so a declaration there is a declaration nested in a declaration — the page renderer never sees it ` +
        `. Declare the island flat on the page and nest it with host-of="<Host>:<slot>".`,
      )
      error.code = 'E_COMPILE_NESTED_ISLAND'
      throw error
    }
  }
  for (const tree of trees) {
    for (const file of walkFiles(join(tree.sharedDir, 'layout'), (f: any) => f.endsWith('.loomor'))) {
      const layoutSource = readFileSync(file, 'utf8')
      assertAssetRefsStayHome(tree.app ?? 'shared', relative(rootDir, file).replace(/\\/g, '/'), layoutSource)
      // A layout has two legal shapes: a bare `<Fragment>` the shell pastes in,
      // or an `<Island>` with its own Script. The second one DECLARES an island, so it
      // names itself on line 1 like every other island; the first has no declaration to
      // check, and inventing one would mean requiring a root tag a layout never needed.
      if (/^\s*<(Island|Cabin)\b/.test(layoutSource)) assertDeclaredName(file, 'island')
    }
  }

  // ── An island's relative imports stay in its owner, or in `shared/` ─
  //
  // A relative import IS the island's own code: SSR inlines it and the
  // dev server serves it beside the island, so `../../other-feature/logic/x.js` would
  // run — and it would be exactly the import between two features the tree forbids.
  // The tree's own shell stays open, the same way its shared bridges and cabins do.
  // Where each tree keeps its shared root (`<tree>/shared`). One map, so no reader has
  // to guess it from a path shape.
  const sharedRootOf = new Map<any, any>(trees.map((tree) => [tree.rel, tree.sharedDir]))
  /** The directory an island may reach without leaving its home. @private */
  const islandHome = (island: any) => {
    if (island.package) {
      // A mounted package's island lives in node_modules/<name>/…, and a
      // package owns only itself: reaching into the host's tree would be coupling the
      // host never declared.
      if (island.file.startsWith('node_modules/')) {
        const parts = island.file.split('/')
        const take = parts[1]?.startsWith('@') ? 3 : 2
        return join(rootDir, ...parts.slice(0, take))
      }
      return dirname(join(rootDir, island.file))
    }
    // The island's own tree: an app's `shared/` is its shell. `root` is written by the
    // scan, so an app island is never mistaken for another tree's by path prefix luck.
    const islandRoot = island.root
    if (!islandRoot) throw new Error(`[Loomor scan] island '${island.name}' records no tree`)
    const treeShared = sharedRootOf.get(islandRoot)
    if (!treeShared) throw new Error(`[Loomor scan] island '${island.name}' names '${islandRoot}', which is not an app tree`)
    if (island.file.startsWith(`${islandRoot}/shared/`)) return treeShared
    return join(rootDir, islandRoot, 'features', island.feature)
  }
  /** How a resolved path reads in an error message: whose home it is. @private */
  const describeHome = (file: any) => {
    const rel = relative(rootDir, file).replace(/\\/g, '/')
    const feature = /^apps\/[\w.-]+\/features\/([^/]+)\//.exec(rel)
    if (feature) return `feature '${feature[1]}'`
    // `apps/<app>/shared/…` — an app's own shell.
    if (/^apps\/[\w.-]+\/shared(?:\/|$)/.test(rel)) return 'the shared shell'
    const pkg = /^node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(rel)
    return pkg ? `package '${pkg[1]}'` : 'a home outside the project tree'
  }
  /** Is `file` inside `dir`? (The same test the asset rule uses, one level up.) @private */
  const insideDir = (dir: any, file: any) => {
    const rel = relative(dir, file)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  }
  for (const island of Object.values<any>(islands)) {
    const home = islandHome(island)
    const treeShared = island.package ? home : sharedRootOf.get(island.root)
    const allowed = island.package ? [home] : [home, treeShared]
    const islandSource = readFileSync(join(rootDir, island.file), 'utf8')
    for (const specifier of relativeImportSpecifiers(islandSource)) {
      const target = resolve(dirname(join(rootDir, island.file)), specifier)
      if (allowed.some((dir: any) => insideDir(dir, target))) continue
      throw new Error(
        `[Loomor scan] ${island.file} imports '${specifier}', which belongs to ${describeHome(target)}. ` +
        `An island may import its own code and its tree's shared root — move the helper to ` +
        `'${island.root}/shared/', or let the owning feature publish it through a bridge.`,
      )
    }
    // The same imports, run through the SSR inliner — the ONE place the "a sibling module the
    // server runs must be plain ES module code" rule lives.
    //
    // A sibling that imports by package name used to be refused on the first REQUEST that
    // rendered the island: an HTTP 500 whose message named the sibling and never the island
    // that reached for it (report C18 — the sibling was a `.bridge.js`, whose own imports are
    // `loomor/runtime/*`, and the author had no reason to know an island may not pull a
    // helper out of a bridge file). Running the inliner here moves the same refusal to
    // build/dev/doctor time, where the author is still writing the island: one rule, one
    // reader, two moments.
    try {
      ssrModulePrelude({ source: islandSource, filePath: island.file, rootDir })
    } catch (error: any) {
      throw new Error(`[Loomor scan] ${island.file} cannot be server-rendered: ${(error as Error).message}`)
    }
  }

  // Shared bridges first: a project that shares a bridge registers it once, and a
  // feature that re-declares the same id is the collision the check below names.
  for (const tree of trees) {
    for (const file of walkFiles(tree.sharedDir, (f: any) => f.endsWith('.bridge.js'))) {
      addBridgeFile(file, tree.app ?? 'shared', tree.rel)
    }
    // A feature's own bridges: discovered, not declared, and owned by
    // the feature whose islands were written to read them.
    const treeFeatures = join(tree.dir, 'features')
    if (existsSync(treeFeatures)) {
      for (const feature of readdirSync(treeFeatures)) {
        for (const file of walkFiles(join(treeFeatures, feature, 'bridges'), (f: any) => f.endsWith('.bridge.js'))) {
          addBridgeFile(file, feature, tree.rel)
        }
      }
    }
  }

  // A package may only DECLARE the bridges its islands read — the registry itself
  // belongs to the host project. Checked after the registry exists, so
  // a missing home fails the boot with both names instead of throwing later inside
  // an island's `getBridge(...)`.
  for (const pkg of thirdParty) {
    for (const id of pkg.requiresBridges) {
      if (bridges.some((bridge) => bridge.id === id)) continue
      throw new Error(
        `[Loomor scan] third-party package '${pkg.name}' requires bridge '${id}', which this project does not ` +
        `declare. Bridges belong to the host project: declare '${id}' in ` +
        `'apps/<app>/shared/bridges/' or stop using the package.`,
      )
    }
  }

  // Which islands each page mounts, and which features own them, written into the
  // manifest.
  //
  // `islandNames` is the selection fact: a front carries the islands its pages
  // actually mount, so a SHARED island is included by mount and not by owner — owner
  // selection would pull every shared island into every front that mounts one. The
  // list is only ever the names the registry knows: a marker that names no island is
  // the wiring check's report, not an entry a selection should chase.
  //
  // `islandOwners` is the permission fact a front needs to narrow its bridge registry
  // a page in `docs` may mount an island of `docs-sidebar`, and an
  // island's bridges follow the island, not the page. Only NON-EMPTY lists are
  // written, and a front that finds none anywhere leaves its registries whole — a
  // guess here would drop the bridge a page needs, which fails at boot instead of at
  // review.
  /**
   * The manifest key a marker NAME resolves to for a page of `app`.
   *
   * A page's own app wins and the project's core is the fallback — the same chain a
   * layout follows, so `data-loomor-island="Cart"` means "my app's Cart, or the shared
   * one". The marker grammar never changes; only the key does.
   * @private
   */
  const islandKeyFor = (name: string, app?: string | null) => (app && islands[`${app}/${name}`] ? `${app}/${name}` : name)
  for (const page of pages) {
    const names = [...new Set<string>(mountedIslands.get(`${page.app ?? ''}\u0000${page.route}`) || [])]
      .filter((name) => islands[islandKeyFor(name, page.app)])
      .sort()
    if (names.length > 0) page.islandNames = names
    const owners = [...new Set(
      names.map((name) => islands[islandKeyFor(name, page.app)].feature).filter((owner) => typeof owner === 'string'),
    )].sort() as string[]
    if (owners.length > 0) page.islandOwners = owners
  }

  /**
   * The host-slot relation is checked HERE, where both files are known.
   *
   * `host-of="Host:slot"` names another island's template, so no per-file compiler pass
   * can verify it: the validator compiles one island at a time and the host is a
   * different file, often a different tree. The scan is the first moment both sides
   * exist, and the failure it prevents is silent by construction — a typo in the host
   * name or the slot name compiled, rendered, and produced an island outside the region
   * it was written for, with nothing said (`E_HOST_SLOT_MISSING`).
   *
   * Resolution follows the marker's own rule: a page's app wins and the project's core
   * is the fallback, so a child may point at its own app's host or at a shared one.
   * A package's island is keyed by its bare name, which is why both keys are tried.
   * @private
   */
  const assertHostSlots = () => {
    // child island key → host island key, kept for the cycle walk below.
    const hostOfKey = new Map<string, string>()
    const labelOf = (key: string) => islands[key]?.name || key.split('/').pop() || key
    for (const [key, island] of Object.entries<any>(islands)) {
      const relation = island?.settings?.hostOf
      if (typeof relation !== 'string' || relation === '') continue
      const [hostName, slotName] = relation.split(':')
      const name = island.name || key.split('/').pop()
      const candidates = [island.app ? `${island.app}/${hostName}` : null, hostName].filter(Boolean) as string[]
      const hostKey = candidates.find((candidate) => islands[candidate])
      const host: any = hostKey ? islands[hostKey] : undefined
      if (!host || !hostKey) {
        const error: any = new Error(`[Loomor scan] island '${name}' declares host-of="${relation}", but no ` +
          `island named '${hostName}' is declared in ${island.app ? `'apps/${island.app}' or the project core` : 'this project'} ` +
          `. The host is a real island that owns the region: write <Island name="${hostName}">, ` +
          `or point host-of at the island that has it.`)
        error.code = 'E_HOST_SLOT_MISSING'
        throw error
      }
      const slots: string[] = host.hostSlots || []
      if (!slots.includes(slotName)) {
        const error: any = new Error(`[Loomor scan] island '${name}' declares host-of="${relation}", but ` +
          `'${hostName}' (${host.file}) offers ${slots.length === 0 ? 'no host slot at all' : `only ${slots.map((slot) => `'${slot}'`).join(', ')}`} ` +
          `. A slot is an element in the host's template carrying data-loomor-host="${slotName}": ` +
          `add it where the nested island belongs, or fix the name in host-of.`)
        error.code = 'E_HOST_SLOT_MISSING'
        throw error
      }
      // One island is one instance at one address. A region a <For> repeats (or one
      // written twice) has several, so the move could only pick a row the author never
      // named — the injector filled the first and left the rest empty in silence.
      const repeats: string[] = repeatedSlots.get(hostKey) || []
      if (repeats.includes(slotName)) {
        const error: any = new Error(`[Loomor scan] island '${name}' declares host-of="${relation}", but ` +
          `'${hostName}' (${host.file}) renders the region '${slotName}' more than once — inside a <For>, or on ` +
          `two elements carrying the same data-loomor-host. A nested island is ONE instance at ` +
          `ONE address, so there is no row it could mean: branch inside the row with <If> and keep the row's ` +
          `markup in '${hostName}', move the slot outside the repeat, or share the row data through a bridge. ` +
          `Per-row islands are refused for the same reason (E_COMPILE_ISLAND_IN_CONTROL_FLOW).`)
        error.code = 'E_HOST_SLOT_REPEATED'
        throw error
      }
      hostOfKey.set(key, hostKey)
    }
    // The relation is one-way and ACYCLIC. A cycle renders nothing: every island in it
    // would have to arrive inside another one first, and the injector refuses to move an
    // island into itself — before this check the whole loop disappeared from the page,
    // with no marker left to hydrate (measured: A↔B rendered neither island).
    for (const start of hostOfKey.keys()) {
      const chain: string[] = [start]
      let cursor = hostOfKey.get(start)
      while (cursor) {
        const at = chain.indexOf(cursor)
        if (at !== -1) {
          const loop = [...chain.slice(at), cursor].map(labelOf)
          const error: any = new Error(`[Loomor scan] a host-of cycle: ${loop.join(' → ')}. ` +
            `Each island in the loop names the next one as its host, so no order puts any of them inside ` +
            `another. Pick the island that owns the region and declare the others against it, or share ` +
            `the data through a bridge.`)
          error.code = 'E_HOST_SLOT_CYCLE'
          throw error
        }
        chain.push(cursor)
        cursor = hostOfKey.get(cursor)
      }
    }
  }
  assertHostSlots()

  const declaredBudget = hydrationBudgetOf(options.config)

  const manifest = {
    version: 1,
    pages,
    islands,
    cabins,
    bridges,
    // Written only when declared, so an undeclared project's artifacts stay
    // byte-identical to before this key existed.
    ...(typeof declaredBudget === 'number' ? { hydrationBudget: declaredBudget } : {}),
    // Written only when the project actually names packages, so a project without
    // `thirdParty` produces byte-identical artifacts to before.
    ...(thirdParty.length > 0 ? { thirdParty } : {}),
  }
  // The scan is the first project-level event an extension can observe. It runs
  // BEFORE the artifacts are written, so a hook sees the same manifest the build
  // will use (and a failing hook stops the scan rather than leaving half a tree).
  createExtensionHost(options.extensions).run('onProjectScan', {
    rootDir,
    manifest,
    config: options.config,
  })
  // The not-found page is the ONE page an unknown pathname renders, so the scan marks it:
  // the generated entry reads the marker and maps `/anything` onto that page's bundle
  // instead of falling back to one fetch per island (a 404 that paid the bundle AND every
  // island inside it). One resolver (`notFoundRouteFor`) answers for dev, serve and here.
  const notFoundRoute = notFoundRouteFor(options.config || {}, { pages })
  if (notFoundRoute) {
    for (const page of pages) if (page.route === notFoundRoute) page.notFound = true
  }
  // Multi-front declarations are resolved HERE, before anything is written: a
  // route nobody serves, a page nobody owns or a page two fronts claim is a
  // declaration error, and a scan that wrote artifacts first would leave a tree
  // that half-works.
  const fronts = resolveFronts({ manifest, config: options.config, only: options.hostedOnly ?? null })
  if (fronts.problems.length > 0) {
    throw new Error(`[loomor scan] front declarations are invalid:\n  - ${fronts.problems.join('\n  - ')}`)
  }
  // A static folder belongs to the APP TREE: every front serves (and `build` copies)
  // `apps/<app>/public`, so a `public/` at the project root is a folder nothing publishes
  // while it looks exactly like the place assets belong — the same invisible failure as a
  // hand-written worker in `public/`. It is refused, not warned about, because the build
  // would succeed and the site would ship without its icons. A front that REALLY means the
  // root can say so (`fronts.<name>.public: './public'`); silence is not a declaration.
  const rootPublic = join(rootDir, 'public')
  if (existsSync(rootPublic) && appTrees(rootDir, options.config).length > 0) {
    const declaredRoot = Object.values<any>(options.config?.fronts || {}).some(
      (spec: any) => spec && typeof spec.public === 'string' && resolve(rootDir, spec.public) === resolve(rootPublic),
    )
    if (!declaredRoot) {
      const app = appTrees(rootDir, options.config)[0].name
      throw new Error(
        `[loomor scan] 'public/' is at the project root, but a static folder belongs to a FRONT: ` +
        `each front serves and copies its own tree's 'apps/<app>/public' (here 'apps/${app}/public'), ` +
        `and a root-level 'public/' is copied by nothing. Move the files there, or declare ` +
        `\`fronts.<name>.public: './public'\` if the root is really what you mean.`,
      )
    }
  }
  // One bridge DECLARATION may reach one front only. Two fronts booting the
  // same file is shared state: a write on the store's server never reaches the admin's,
  // and each paints a different value from one id. Shared data belongs to the backend;
  // each app that needs it declares its own bridge. The check runs before any write, so
  // a refused project leaves no half-written `.loomor`.
  if (fronts.declared) {
    const seen = new Map<string, string>()
    for (const front of fronts.fronts.values()) {
      if (!front.hosted) continue
      for (const bridge of front.bridges) {
        const previous = seen.get(bridge.file)
        if (previous && previous !== front.name) {
          throw new Error(
            `[loomor scan] bridge '${bridge.id}' (${bridge.file}) is reachable by two fronts: ` +
            `'${previous}' and '${front.name}'. A bridge is one front's state; a shared bridge is ` +
            `shared state across separate servers, and the backend owns that instead. Give each ` +
            `app its own \`apps/<app>/shared/bridges/${bridge.id}.bridge.js\`, or keep the shared ` +
            `value in the backend.`,
          )
        }
        seen.set(bridge.file, front.name)
      }
    }
  }
  // One id, ONE address. A front may name another front's namespace — that is how
  // the admin reads the backend's `store:orders`, and the backend is the record's owner — but
  // two fronts that boot one id must spell that address the same way. A second spelling is
  // the drift this catches: the front that writes `admin:orders` puts its record somewhere no
  // other front reads, while its own browser state is keyed by the same string, so the page
  // that wrote it and the page that reads it disagree — silently, since both are valid.
  if (fronts.declared) {
    const addressOf = new Map<string, { namespace: string, front: string, file: string }>()
    for (const front of fronts.fronts.values()) {
      if (!front.hosted) continue
      for (const bridge of front.bridges) {
        const namespace = typeof bridge.namespace === 'string' ? bridge.namespace : ''
        if (!namespace) continue
        const first = addressOf.get(bridge.id)
        if (!first) {
          addressOf.set(bridge.id, { namespace, front: front.name, file: bridge.file })
          continue
        }
        if (first.namespace === namespace) continue
        throw new Error(
          `[loomor scan] bridge '${bridge.id}' names two namespaces: '${first.namespace}' in ${first.file} ` +
          `(front '${first.front}') and '${namespace}' in ${bridge.file} (front '${front.name}'). ` +
          `One id is one record: every front that boots it must declare the same \`namespace\` ` +
          `(the backend's key), or each app gives its bridge its own id.`,
        )
      }
    }
  }
  // One id, ONE declaration, the sibling of the address above. Two fronts may
  // boot the same id — that is how one record reaches both — but the SHAPE has to agree:
  // `durability` decides whether a write reaches an owner at all, and `record` decides
  // whether a file may stand in for the home, and the tooling keeps ONE answer per id (the
  // record folder `doctor` checks, its `record-forbidden` verdict, the record size gate).
  // Measured on a field project whose reader declared `record: 'file'` and whose writer
  // declared the same id `record: 'none'`: nothing refused the pair, and the collision
  // surfaced LATER as a message about a FILE in the reader's own tree
  // (`<front>/__data/<id>.json exists, but bridge '<id>' declares record: 'none'`) that
  // named neither front and not the second declaration.
  //
  // What each half is compared to:
  //
  //   - `durability` only when BOTH fronts STATE it — this file's reader takes a literal or
  //     nothing (`bridgeDeclarationsInSource`), and "not stated" is not a value to guess at;
  //   - `record` as a BOOLEAN (`'none'` or not), because the absence has exactly one meaning
  //     (a file may stand in for the home), and the pair it catches is the field one
  //     — the same id recordless on the front that writes it and file-backed on the front
  //     that reads it, after which `doctor` refuses the reader's OWN record file
  //     (`<front>/__data/<id>.json exists, but bridge '<id>' declares record: 'none'`), a
  //     message about a file in a tree the second declaration does not belong to.
  if (fronts.declared) {
    const shapeOf = new Map<string, { durability?: string, recordless: boolean, front: string, file: string }>()
    const shapeText = (entry: { durability?: string, recordless: boolean }) => [
      entry.durability ? `durability: '${entry.durability}'` : null,
      entry.recordless ? "record: 'none'" : 'record: (unstated — a file may stand in)',
    ].filter(Boolean).join(' + ')
    for (const front of fronts.fronts.values()) {
      if (!front.hosted) continue
      for (const bridge of front.bridges) {
        const shape = {
          durability: bridge.durability, recordless: bridge.record === 'none', front: front.name, file: bridge.file,
        }
        const first = shapeOf.get(bridge.id)
        if (!first) {
          shapeOf.set(bridge.id, shape)
          continue
        }
        const durabilityDiffers = first.durability && shape.durability && first.durability !== shape.durability
        if (!durabilityDiffers && first.recordless === shape.recordless) continue
        throw new Error(
          `[loomor scan] bridge '${bridge.id}' is declared two ways: ${shapeText(first)} in ${first.file} ` +
          `(front '${first.front}') and ${shapeText(shape)} in ${shape.file} (front '${front.name}'). ` +
          `One id is one declaration, because the tooling keeps one answer per id: a record folder, a ` +
          `\`record-forbidden\` verdict and a size gate are the ID's, not a front's. Declare the same shape in ` +
          `every front that boots it, or give each front its own id and share the record by NAMESPACE.`,
        )
      }
    }
  }

  if (write) {
    mkdirSync(outDir, { recursive: true })
    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
    writeFileSync(join(outDir, 'bridges.json'), JSON.stringify(bridges, null, 2) + '\n')
    // One machine-readable manifest per front: the same manifest with
    // only that front's pages, plus the two things a deploy needs to know.
    if (fronts.declared) {
      const frontsDir = join(outDir, 'fronts')
      mkdirSync(frontsDir, { recursive: true })
      const apiBase = typeof options.config?.backend?.origin === 'string'
        ? options.config.backend.origin.replace(/\/$/, '')
        : ''
      for (const front of fronts.fronts.values()) {
        // A front this checkout does not host has no pages here, and writing its artifact
        // would replace the real one from the checkout that does host it with an empty
        // manifest — a deploy reading `.loomor/fronts/<name>.json` would believe the site
        // publishes nothing.
        if (!front.hosted) continue
        const artifact = {
          ...manifest,
          pages: front.pages,
          // Only what this front can reach: a deploy that reads the
          // artifact must not believe two fronts share one registry.
          islands: front.islands,
          bridges: front.bridges,
          front: { name: front.name, origin: front.origin, port: front.port, outDir: front.outDir, apiBase },
        }
        writeFileSync(join(frontsDir, `${front.name}.json`), JSON.stringify(artifact, null, 2) + '\n')
      }
    }
  }
  return manifest
}

/** Read a previously written `.loomor/manifest.json`. */
export function readManifest(rootDir: any, outDir = '.loomor') {
  return JSON.parse(readFileSync(join(rootDir, outDir, 'manifest.json'), 'utf8'))
}
