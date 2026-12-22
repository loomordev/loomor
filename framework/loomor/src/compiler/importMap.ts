// importMap.js — bare npm specifiers in an island script, resolved for the browser.
//
// An island's `<Script>` is a real ES module, so `import { Chart } from 'chart.js'`
// is the natural thing to write. The browser cannot resolve `chart.js`: it has no
// `node_modules` and no resolver. Loomor does not want a bundler in the dev path
// (HTML-centric, no hidden graph), so the answer is the platform's own mechanism —
// an **import map** in the page, built from what the project actually installed.
//
// Two rules keep it honest:
//   • only specifiers an island ACTUALLY imports are mapped, so a page that imports
//     nothing new gets no extra bytes (and a project with none produces byte-identical
//     HTML to before this file existed);
//   • every mapped URL is `/vendor/<path inside node_modules>`, the same route a
//     third-party package's own files use, so one allow-list governs
//     both.
//
// A resolved path is used as-is — no rewriting of the package's own imports. A
// package that imports a subpath (`chart.js/helpers`) is covered by a trailing-slash
// prefix entry, which the browser expands itself.
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** The package a bare specifier names (`@scope/pkg`, `pkg`, `pkg/sub`). @private */
export function packageOf(specifier: any) {
  const parts = String(specifier).split('/')
  return parts[0]?.startsWith('@') ? `${parts[0]}/${parts[1] || ''}` : parts[0]
}

/**
 * The packages a project installed, by `package.json` name.
 *
 * Read from the project's own `dependencies` (+ `devDependencies`): a dependency an
 * island imports is normally a direct one, and the vendor route must not become a
 * reader of every `node_modules` tree.
 *
 * @param {string} rootDir - Project root
 * @returns {string[]} Package names
 */
export function dependencyNames(rootDir: any) {
  const file = join(rootDir, 'package.json')
  if (!existsSync(file)) return []
  try {
    const pkg = JSON.parse(readFileSync(file, 'utf8'))
    return [...new Set([
      ...Object.keys(pkg.dependencies || {}),
      ...Object.keys(pkg.devDependencies || {}),
      ...Object.keys(pkg.peerDependencies || {}),
    ])]
  } catch {
    return []
  }
}

/**
 * Resolve one bare specifier the way Node would, preferring the ESM conditions.
 *
 * `import.meta.resolve` honours `exports`/`import` (what a browser module gets);
 * `require.resolve` is the fallback for an older Node. `null` when neither resolves —
 * an unmapped specifier keeps its old, honest failure instead of a wrong URL.
 * @private
 */
function resolveSpecifier(rootDir: any, specifier: any) {
  const parent = pathToFileURL(join(rootDir, '__loomor_browser__.mjs')).href
  try {
    const resolved = (import.meta as any).resolve(specifier, parent)
    if (resolved) return fileURLToPath(resolved)
  } catch { /* fall through */ }
  try {
    return createRequire(join(rootDir, 'noop.js')).resolve(specifier)
  } catch {
    return null
  }
}

/**
 * Where a bare specifier resolves for this project, or null when nothing provides it.
 *
 * The import map asks this to find the file it serves, and `loomor pack`
 * (`cli/commands/pack.ts`) asks it whether a specifier the front's own code names is
 * installed at all. Two callers, ONE resolver, so "the browser can load it" and "the
 * artifact can install it" cannot answer differently — the drift that would produce an
 * artifact that installs cleanly and throws at boot.
 *
 * @param {string} rootDir - Project root
 * @param {string} specifier - A bare specifier (`chart.js`, `@scope/pkg/sub`)
 * @returns {string|null} The resolved file path, or null
 */
export function resolveBareSpecifier(rootDir: any, specifier: any) {
  return resolveSpecifier(rootDir, specifier)
}

/**
 * `/vendor/<path>` for a resolved file, or null when the file is not part of the
 * project's dependency tree.
 *
 * Two routes, because a package can be installed two ways. A normal install resolves
 * INSIDE `<root>/node_modules`, so the path is a prefix away. A `file:` install is a
 * SYMLINK — Node resolves through it to the package's real folder, which is outside
 * `node_modules` entirely — so the direct route answers null and the whole page went
 * without an import map: every bare specifier then failed in the browser while the
 * compiler and SSR stayed green (report R-02). The URL space is the LOGICAL one
 * (`node_modules/<pkg>/…`), which is also the path the `/vendor` route reads through
 * the same symlink, so walking from the package entry recovers the identical URL.
 * @private
 */
function vendorUrlFor(rootDir: any, file: any, specifier: any) {
  const modulesDir = join(rootDir, 'node_modules')
  const direct = relative(modulesDir, file).replace(/\\/g, '/')
  if (direct && !direct.startsWith('..') && !isAbsolute(direct)) return `/vendor/${direct}`
  const pkg = packageOf(specifier)
  if (!pkg) return null
  let packageDir: string
  try {
    packageDir = realpathSync(join(modulesDir, pkg))
  } catch {
    return null
  }
  const inside = relative(packageDir, file).replace(/\\/g, '/')
  if (!inside || inside.startsWith('..') || isAbsolute(inside)) return null
  return `/vendor/${pkg}/${inside}`
}

/**
 * The packages a project declared, from both ends: the config list and the manifest
 * (a package's islands are registered under its name), so nothing depends on
 * `thirdParty` being spelled out a second time.
 *
 * @param {object} manifest - Manifest from scanProject()
 * @param {object} [config] - Loaded loomor.config
 * @returns {string[]} Sorted package names
 */
export function declaredPackages(manifest: any, config: any) {
  const names = new Set<string>(config?.thirdParty || [])
  for (const entry of Object.values<any>(manifest?.islands || {})) if (entry?.package) names.add(entry.package)
  for (const entry of Object.values<any>(manifest?.cabins || {})) if (entry?.package) names.add(entry.package)
  for (const entry of manifest?.thirdParty || []) names.add(entry.name)
  return [...names].sort()
}

/**
 * Build the page's import map from the specifiers its islands import.
 *
 * @param {object} spec
 * @param {string} spec.rootDir - Project root
 * @param {string[]} spec.specifiers - Bare specifiers used by islands on this page
 * @returns {{ imports: Record<string, string> }|null} The map, or null when there is
 *   nothing to map (the common case: no island imports a package by name)
 */
export function buildImportMap({ rootDir, specifiers }: any) {
  const imports: Record<string, string> = {}
  const seen = new Set<string>()
  for (const specifier of specifiers || []) {
    if (seen.has(specifier)) continue
    seen.add(specifier)
    const resolved = resolveSpecifier(rootDir, specifier)
    if (!resolved) continue
    const url = vendorUrlFor(rootDir, resolved, specifier)
    if (!url) continue
    imports[specifier] = url
    // A subpath the package's own code imports (`chart.js/helpers`) resolves through
    // this prefix without being enumerated here.
    const pkg = packageOf(specifier)
    if (specifier === pkg) imports[`${pkg}/`] = `/vendor/${pkg}/`
  }
  return Object.keys(imports).length > 0 ? { imports } : null
}

/**
 * The script tag, or null when the map is empty.
 * @param {{imports: Record<string,string>}|null} map
 * @returns {string|null}
 */
export function importMapScript(map: any) {
  if (!map || !map.imports || Object.keys(map.imports).length === 0) return null
  return `<script type="importmap">${JSON.stringify(map)}</script>`
}
