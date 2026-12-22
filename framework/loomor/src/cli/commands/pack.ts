// pack.ts — `loomor pack [dir] --front <name> [--out DIR] [--json]`.
//
// A front is the unit of DEPLOYMENT (compiler/fronts.ts; docs/internal/31): one app tree,
// one origin, one process. `build` produces the STATIC half of that unit — `dist/<front>/`,
// HTML plus the module graph, frozen for `ssr` pages and parameterised routes — and this
// command produces the other half: the tree a server boots with `--hosted-only --front
// <name>`, together with the ONE thing `dist` never needed, an install closure.
//
// Why a closure at all. The repository's dependency graph is project-wide on purpose (one
// config, one lockfile, one `node_modules`), so a server that carries the monorepo installs
// every front's packages — including the ones only a SIBLING's pages mount. `pack` answers
// "which packages does THIS front need" as something that can be installed: the packages its
// own code reaches, pinned, with the project lockfile filtered to them.
//
// What it deliberately does NOT do:
//   • it compiles nothing and installs nothing — no `dist`, no `npm install`;
//   • it never writes into the source tree — only into the artifact directory;
//   • it generates NO second config. `loomor.config.js` travels VERBATIM, because it is the
//     single truth for origins, the routing table and `compiler.extensions`, so the packed
//     tree still DECLARES its siblings. That is exactly why it boots with
//     `--hosted-only --front <name>` and refuses to boot without the flag
//     (docs/internal/31 §4): the artifact is a deployment scope, not a second truth.
//
// A specifier the closure cannot resolve is a REFUSAL, never a dropped dependency: an
// artifact that installs cleanly and then throws at boot is the failure this command exists
// to prevent.
//
// Two things the app trees do NOT hold, and the artifact's own boot reads both:
//
//   • the URL SPACES the front serves that live outside its tree — the project asset root
//     `media/` (`/media/**` is answered by the framework's URL router in `dev` and `serve`,
//     and copied by `build`) and a `fronts.<name>.public` the config declares outside the app.
//     They travel with the unit because a missing one is a SILENT 404 (an image, a favicon)
//     while every page still renders;
//   • the ENVIRONMENT. `.env`/`.env.local` belong to one machine and may hold a server key, so
//     they NEVER travel; what travels is the NAMES of the variables the carried code reads
//     (`pack.json :: env`), because the config is copied verbatim and the artifact therefore
//     re-evaluates it at boot against the deployment's own environment.
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { packageOf, resolveBareSpecifier } from '../../compiler/importMap.js'
import { selectFront } from '../../compiler/fronts.js'
import { scanProject } from '../../compiler/scan.js'
import { loadProjectConfig } from '../dev-server.js'
import { loadProjectEnv, publicDirFor, tailwindOptionsFor } from '../projectModel.js'

/** Source files a front's own code can sit in — what the bare-specifier walk reads. @private */
const SOURCE_EXTENSIONS = ['.js', '.mjs', '.cjs', '.ts', '.loomor']

/** Packages the build/serve toolchain needs when the front compiles a stylesheet. @private */
const TAILWIND_TOOLCHAIN = ['@tailwindcss/cli', 'tailwindcss']

/** Node's own modules are not packages: `fs` is a builtin, `<thing>:x` is a URL scheme. @private */
const BUILTINS = new Set(builtinModules)

/**
 * One package the packed tree must install.
 *
 * `specifier` is what the artifact's `package.json` says, and it is not always a version:
 * a package the project installed from a local path (`loomor` in the reference project) is a
 * LINK in `node_modules`, so the packed tree points at the same folder rather than at a
 * registry release that may never have shipped.
 */
export interface ClosureEntry {
  name: string
  /** The installed version, or null when the package's `package.json` does not state one. */
  version: string | null
  /** How the packed `package.json` declares it (`0.1.0` or `file:../../../framework/loomor`). */
  specifier: string
  /** Why the package is here: `framework`, `mounted`, `specifier`, `config`, `toolchain`. */
  reason: string
}

/**
 * One URL space the unit carries BESIDE the app trees.
 *
 * Both kinds live outside `apps/`, both are served by the framework itself rather than by a
 * page, and both fail SILENTLY when they are missing — an `<img>` 404s, a favicon 404s, and
 * every page still renders. `build` already treats them as part of the output (it copies
 * `media/` into `dist/`, and the front's `public` folder is its asset root); the unit is that
 * output's other half, so it carries them too.
 */
export interface PackedAsset {
  /** Project-relative POSIX path (`media`, `static/store`). */
  path: string
  /** `media` — the project asset root (`/media/**`); `public` — a front's declared static folder. */
  kind: 'media' | 'public'
}

/** The packed `pack.json` — the artifact describing itself. */
export interface PackManifest {
  front: string
  /** The command a server runs inside the artifact. */
  boot: string
  /** The app tree(s) the unit carries, as project-relative POSIX paths. */
  trees: string[]
  /** URL spaces carried beside the trees (`media/`, a declared front `public`). */
  assets: PackedAsset[]
  /**
   * NAMES of the environment variables the code this unit carries reads, sorted.
   *
   * Values never travel (see the header): this is what a deployment has to provide for the
   * copied config to evaluate and the front's services to run.
   */
  env: string[]
  closure: ClosureEntry[]
  /** The project-relative file the config travelled as. */
  config: string
  /** How many source files were copied. */
  files: number
}

export interface PackReport {
  rootDir: string
  front: string
  /** Absolute path of the artifact directory. */
  outDir: string
  /**
   * Every tree the unit carries, project-relative, the front's own app FIRST
   * (`['apps/store']` in the common shape) — so `trees[0]` is the app the front declares.
   */
  trees: string[]
  /** URL spaces carried beside the trees (`media/`, a declared front `public`). */
  assets: PackedAsset[]
  /** Names of the environment variables the carried code reads, sorted; values never travel. */
  env: string[]
  /** Source files copied into the artifact. */
  files: number
  closure: ClosureEntry[]
  /** `packages` entries written into the filtered lockfile (0 when the project has none). */
  locked: number
  /** Things the pack did without; they do not fail it. */
  warnings: string[]
  /** Refusals: an unresolved specifier, a front that carries no tree, a missing dependency. */
  problems: string[]
  healthy: boolean
}

/** Parsed `pack` arguments. `front` is `null` when the flag was not given, `''` when it was. */
export interface PackArgs {
  dir: string | null
  front: string | null
  outDir: string | null
  json: boolean
}

/** The token after `--flag`, or `''` when it is missing or is itself a flag. @private */
function takeValue(rest: string[], at: number): string {
  const next = rest[at + 1]
  return next === undefined || String(next).startsWith('-') ? '' : String(next)
}

/**
 * Parse `pack [dir] --front NAME [--out DIR] [--json]`.
 *
 * The same grammar as every other command, and the same rule: a flag's VALUE is never the
 * project directory (`pack --front store` must not pack `./store`). `--front` is REQUIRED —
 * unlike `dev`/`build` this command WRITES a directory, and packing the wrong front by
 * falling back to a repository default is not a mistake the reader can undo with a flag.
 *
 * @param {string[]} args - argv after `pack`
 * @returns {PackArgs}
 */
export function parsePackArgs(args: any): PackArgs {
  const out: PackArgs = { dir: null, front: null, outDir: null, json: false }
  const rest: string[] = args || []
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]
    const inlineFront = /^--front=(.*)$/.exec(token)
    if (inlineFront) { out.front = inlineFront[1]; continue }
    const inlineOut = /^--out=(.*)$/.exec(token)
    if (inlineOut) { out.outDir = inlineOut[1]; continue }
    if (token === '--front') { out.front = takeValue(rest, i); if (out.front !== '') i++; continue }
    if (token === '--out' || token === '-o') { out.outDir = takeValue(rest, i); if (out.outDir !== '') i++; continue }
    if (token === '--json') { out.json = true; continue }
    if (!token.startsWith('-') && out.dir === null) out.dir = token
  }
  // A bare `--out` is MISSING a directory, not "use the default": the flag was asked for, and
  // silently writing somewhere else is the no-op the value rule exists to remove.
  if (out.outDir === '') throw new Error('--out expects a directory')
  return out
}

/** Every file under `dir` with one of `extensions`, recursively. @private */
function sourceFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    // A build output or a dependency tree inside the app is not the front's authoring surface.
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue
      sourceFiles(join(dir, entry.name), out)
      continue
    }
    if (SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) out.push(join(dir, entry.name))
  }
  return out
}

/**
 * The BARE package specifiers one source file imports.
 *
 * Anchored at a line start and comment-blind, the way `cli/build.ts` reads a module's own
 * imports: a specifier quoted inside a doc comment is prose, and reading it as a dependency
 * would put a package the front never runs into its install closure. The three shapes are the
 * three `scan.ts :: externalImports` accepts for an island's `<Script>`, and this reader must
 * not be the weaker of the two: a side-effect import (`import 'chart.js'`) and a dynamic
 * `import('x')` both name a package that has to be installed.
 *
 * @param {string} source - A source file's text
 * @returns {string[]} Bare specifiers, as written
 * @private
 */
function bareSpecifiersOf(source: string): string[] {
  const body = String(source)
  const statements = [
    ...body.matchAll(/^\s*(?:import|export)\b[^\n]*?\bfrom\s*['"]([^'"]+)['"]/gm),
    ...body.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gm),
    ...body.matchAll(/^\s*import\s*\(\s*['"]([^'"]+)['"]/gm),
  ]
  const found: string[] = []
  for (const match of statements) {
    const specifier = match[1]
    if (!specifier) continue
    if (specifier.startsWith('.') || specifier.startsWith('/')) continue
    if (!found.includes(specifier)) found.push(specifier)
  }
  return found
}

/**
 * The environment variable NAMES one file reads (`process.env.X`), never a value.
 *
 * A name is the whole answer this command can give: the value is the deployment's (and, in a
 * project's own `.env`, often a server secret), while the NAME is what a deploy has to provide
 * once the config and the front's sources travel without it.
 * @private
 */
function envNamesIn(source: string): string[] {
  const body = String(source)
  const found: string[] = []
  for (const pattern of [
    /\bprocess\s*\.\s*env\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)/g,
    /\bprocess\s*\.\s*env\s*\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/g,
  ]) {
    for (const match of body.matchAll(pattern)) if (!found.includes(match[1])) found.push(match[1])
  }
  return found
}

/** Whether a project-relative path IS one of `dirs` or sits inside one. @private */
function isInside(path: string, dirs: string[]): boolean {
  const clean = path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  return dirs.some((dir) => clean === dir || clean.startsWith(`${dir}/`))
}

/** A bare specifier that names a package at all (not a Node builtin, not a URL scheme). @private */
function isPackageSpecifier(specifier: string): boolean {
  if (!specifier || BUILTINS.has(specifier)) return false
  if (/^[a-z][\w+.-]*:/i.test(specifier)) return false
  return true
}

/** The installed version of a package, or null. Resolved through a symlinked install. @private */
function installedVersion(rootDir: string, name: string): string | null {
  const file = join(rootDir, 'node_modules', name, 'package.json')
  if (!existsSync(file)) return null
  try {
    const version = JSON.parse(readFileSync(file, 'utf8')).version
    return typeof version === 'string' && version !== '' ? version : null
  } catch {
    return null
  }
}

/** Whether `node_modules/<name>` is a LINK to a folder rather than an installed copy. @private */
function isLinkedPackage(rootDir: string, name: string, lockfile: any): boolean {
  const entry = lockfile?.packages?.[`node_modules/${name}`]
  if (entry && entry.link === true) return true
  try {
    return lstatSync(join(rootDir, 'node_modules', name)).isSymbolicLink()
  } catch {
    return false
  }
}

/** A POSIX relative path, `./`-prefixed when it has to be for the specifier grammar. @private */
function posixRelative(from: string, to: string): string {
  const rel = relative(from, to).replace(/\\/g, '/')
  return rel.startsWith('.') ? rel : `./${rel}`
}

/**
 * The specifier that installs THIS working copy's package.
 *
 * A registry package pins to its exact installed version — a range would let a deploy pick a
 * newer release than the one this front was tested against. A package installed from a local
 * path stays a path, because the artifact lives in the same checkout: pointing at the same
 * folder is the one specifier that installs the code the project actually ran.
 * @private
 */
function specifierFor(rootDir: string, packedDir: string, name: string, version: string | null, lockfile: any): string {
  if (isLinkedPackage(rootDir, name, lockfile)) {
    let target: string
    try {
      target = realpathSync(join(rootDir, 'node_modules', name))
    } catch {
      return version ?? `file:${join(rootDir, 'node_modules', name).replace(/\\/g, '/')}`
    }
    const rel = relative(packedDir, target)
    // A relative `file:` needs both paths on one volume. An artifact written to another drive
    // is addressed absolutely instead of silently becoming a broken relative path.
    return isAbsolute(rel) ? `file:${target.replace(/\\/g, '/')}` : `file:${posixRelative(packedDir, target)}`
  }
  return version ?? '*'
}

/** The package name a lockfile `packages` key names, or null for a path key (a link target). @private */
function lockKeyName(key: string): string | null {
  const marker = 'node_modules/'
  const at = key.lastIndexOf(marker)
  if (at === -1) return null
  const rest = key.slice(at + marker.length)
  const parts = rest.split('/')
  if (parts[0]?.startsWith('@')) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null
  return parts[0] || null
}

/** The lockfile entry for a package name, hoisted first then any nested spelling. @private */
function lockEntryFor(packages: Record<string, any>, name: string): any {
  const direct = packages[`node_modules/${name}`]
  if (direct) return direct
  for (const [key, value] of Object.entries<any>(packages)) {
    if (lockKeyName(key) === name) return value
  }
  return null
}

/**
 * The package names the lockfile installs for `roots` — the direct set plus its transitive
 * closure, read from the lockfile's own `dependencies` maps.
 *
 * The lockfile is the authority here rather than `node_modules`: it is the graph `npm ci` will
 * read, so an entry kept by this walk is an entry the artifact's install will reuse.
 * @private
 */
function lockClosureOf(packages: Record<string, any>, roots: string[]): Set<string> {
  const names = new Set<string>(roots)
  const queue = [...roots]
  while (queue.length > 0) {
    const name = queue.shift() as string
    const entry = lockEntryFor(packages, name)
    if (!entry) continue
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const dep of Object.keys(entry[field] || {})) {
        if (names.has(dep)) continue
        names.add(dep)
        queue.push(dep)
      }
    }
  }
  return names
}

/**
 * The project lockfile, filtered to one front's closure.
 *
 * A `packages`-shaped (lockfileVersion 3) lockfile is copied entry by entry, so a package's
 * `resolved`/`integrity` stays exactly what the project installed: the artifact does not
 * resolve a single version of its own, it reuses the pins the project already tested. The root
 * entry is rebuilt from the artifact's own `package.json`, and a LINKED dependency keeps its
 * `link` entry (with the path recomputed for the artifact's location) plus the folder it points
 * at — that is how a `file:` install survives the move.
 *
 * @returns {{ lockfile: any, locked: number } | null} null when the project has no v3 lockfile
 * @private
 */
function filterLockfile(project: any, spec: {
  name: string
  version: string
  dependencies: Record<string, string>
  roots: string[]
  /** Linked direct dependencies: package name → the path its `file:` specifier names. */
  linked: Map<string, string>
}): { lockfile: any, locked: number } | null {
  const packages = project?.packages
  if (!packages || typeof packages !== 'object') return null
  const closure = lockClosureOf(packages, spec.roots)
  const out: Record<string, any> = {
    '': { name: spec.name, version: spec.version, dependencies: spec.dependencies },
  }
  for (const [key, value] of Object.entries<any>(packages)) {
    if (key === '') continue
    const name = lockKeyName(key)
    if (name === null || !closure.has(name)) continue
    out[key] = value
  }
  for (const [name, rel] of spec.linked) {
    out[`node_modules/${name}`] = { resolved: rel, link: true }
    const original = packages[`node_modules/${name}`]
    const target = original && typeof original.resolved === 'string'
      ? packages[original.resolved] ?? packages[original.resolved.replace(/^\.\//, '')]
      : null
    if (target) out[rel] = target
  }
  return {
    lockfile: {
      name: spec.name,
      version: spec.version,
      lockfileVersion: Number(project.lockfileVersion) || 3,
      requires: true,
      packages: out,
    },
    locked: Object.keys(out).length - 1,
  }
}

/**
 * Write one front's deployment unit.
 *
 * @param {object} spec
 * @param {string} spec.rootDir - The project root (a complete checkout: the `routing` table
 *   and the project lockfile are read here, so the sibling trees must be present)
 * @param {object} [spec.config] - Pre-loaded config (otherwise read from rootDir)
 * @param {string} spec.front - The front to pack
 * @param {string} [spec.outDir] - Artifact directory (default `<root>/pack/<front>`)
 * @param {boolean} [spec.quiet] - Suppress the printed report
 * @returns {Promise<PackReport>}
 * @throws {Error} when `--front` names no front of this project
 */
export async function runPack({ rootDir, config: givenConfig, front, outDir, quiet = false }: any = {}): Promise<PackReport> {
  const root = resolve(rootDir || process.cwd())
  const problems: string[] = []
  const warnings: string[] = []
  if (front === null || front === undefined || String(front).trim() === '') {
    throw new Error('--front <name> is required: pack writes the deployment unit of ONE front')
  }
  const name = String(front).trim()
  const packedDir = resolve(root, outDir || join('pack', name))

  loadProjectEnv(root)
  const config = givenConfig || await loadProjectConfig(root)
  const tree = scanProject({ rootDir: root, config })
  const selection = selectFront({ manifest: tree, config, front: name })
  const selected: any = selection.front
  const manifest = selection.manifest

  if (!selected.root) {
    problems.push(`front '${name}' declares no \`root\` — pack carries the app tree a front publishes, ` +
      `so declare \`fronts.${name}.root\``)
  }

  const configName = ['loomor.config.js', 'loomor.config.mjs', 'loomor.config.ts']
    .find((file) => existsSync(join(root, file))) ?? null
  if (!configName) problems.push('the project has no loomor.config.js — an artifact with no config has no fronts')

  // Every tree the front's pages come from. In a project whose pages live one app per front
  // this is the front's own app; a front that also publishes a page from another tree must
  // carry that tree or the page has no source in its own artifact. `selected.root` comes FIRST,
  // so `trees[0]` is always the app the front declares.
  const trees = selected.root
    ? [...new Set<string>([selected.root, ...manifest.pages.map((page: any) => page.root).filter(Boolean)])]
    : []

  // ── The plan: everything that can refuse the pack is answered BEFORE a byte is written, so
  // a tree this checkout does not hold, a missing config or a package that is not installed
  // cannot leave a partial artifact behind. The front's source files are walked once here and
  // read twice — the install closure and the carried-file count are the same list.
  const treeFiles = new Map<string, string[]>()
  for (const treeRel of trees) {
    const from = join(root, treeRel)
    if (!existsSync(from)) {
      problems.push(`'${treeRel}' is a tree this front publishes pages from, but it is not in this checkout`)
      continue
    }
    treeFiles.set(treeRel, sourceFiles(from))
  }
  const files = [...treeFiles.values()].reduce((total, list) => total + list.length, 0)

  // The URL spaces the unit carries BESIDE its trees: what the front serves that the app tree
  // does not hold. `media/` is the project asset root — `/media/**` is answered by the
  // framework's own URL router in `dev` and `serve` and copied by `build` — and a
  // `fronts.<name>.public` may point outside the app on purpose. A declared path that already
  // sits inside a carried tree needs nothing extra, and a path that does not exist is not a
  // problem: a front's static folder is optional in every command that reads it.
  const assets: PackedAsset[] = []
  const carry = (rel: any, kind: PackedAsset['kind']) => {
    const clean = String(rel ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
    if (!clean || clean.startsWith('..') || isAbsolute(clean)) return
    if (isInside(clean, trees) || assets.some((entry) => entry.path === clean)) return
    if (!existsSync(join(root, clean))) return
    assets.push({ path: clean, kind })
  }
  carry('media', 'media')
  carry(publicDirFor(selected, config, manifest), 'public')

  // ── The install closure
  // Reasons, in the order a reader would ask them: the framework itself, the packages the
  // front's pages mount, the packages its own code imports by name, the stylesheet toolchain,
  // and a package the CONFIG mounts explicitly (a declaration, so it is honoured even when no
  // page of this front happens to mount one of its islands).
  const reasons = new Map<string, string>()
  const add = (pkg: string, reason: string) => {
    if (!pkg) return
    if (!reasons.has(pkg)) reasons.set(pkg, reason)
  }
  add('loomor', 'framework')
  for (const island of Object.values<any>(selected.islands || {})) if (island?.package) add(island.package, 'mounted')
  for (const bridge of selected.bridges || []) if (bridge?.package) add(bridge.package, 'mounted')
  for (const pkg of config?.thirdParty || []) add(String(pkg), 'config')

  /**
   * A specifier that does not resolve is a REFUSAL, named with its file: the closure cannot
   * guess a package for it, and an artifact that installs cleanly and throws at boot is the
   * failure this command exists to prevent.
   */
  const addSpecifiers = (specifiers: string[], fileLabel: string) => {
    for (const specifier of specifiers) {
      if (!isPackageSpecifier(specifier)) continue
      const pkg = packageOf(specifier)
      if (!pkg) continue
      if (pkg === 'loomor') { add('loomor', 'framework'); continue }
      if (!resolveBareSpecifier(root, specifier)) {
        // The exact specifier, not just its package name: `pkg/sub` and `pkg` resolve to
        // different files, and a message that names only the package sends the reader to the
        // wrong line.
        problems.push(`'${specifier}' (${fileLabel}) does not resolve in this project, so the packed ` +
          `front could not install it. Run 'npm install' for it, or remove the import.`)
        continue
      }
      add(pkg, 'specifier')
    }
  }
  for (const island of Object.values<any>(selected.islands || {})) {
    addSpecifiers(island?.imports || [], `island ${island?.name || '?'}`)
  }
  for (const list of treeFiles.values()) {
    for (const file of list) {
      addSpecifiers(bareSpecifiersOf(readFileSync(file, 'utf8')), relative(root, file).replace(/\\/g, '/'))
    }
  }

  const tailwind = tailwindOptionsFor(selected, config, manifest)
  if (tailwind) for (const pkg of TAILWIND_TOOLCHAIN) add(pkg, 'toolchain')

  // The environment the CARRIED code reads: the config (evaluated at every boot, since the
  // artifact holds it verbatim) and the front's sources. Names only — see `envNamesIn`.
  const env = new Set<string>()
  if (configName) for (const name of envNamesIn(readFileSync(join(root, configName), 'utf8'))) env.add(name)
  for (const list of treeFiles.values()) {
    for (const file of list) for (const name of envNamesIn(readFileSync(file, 'utf8'))) env.add(name)
  }
  const localEnv = ['.env.local', '.env'].filter((file) => existsSync(join(root, file)))
  if (localEnv.length > 0) {
    warnings.push(`the project's ${localEnv.join(' and ')} do not travel (one machine's file, and a ` +
      `server key in it is a secret) — the deployment must provide ` +
      `${env.size > 0 ? [...env].sort().join(', ') : 'the environment the copied config reads'}`)
  }

  const projectLockfile = existsSync(join(root, 'package-lock.json'))
    ? JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
    : null
  if (!projectLockfile) {
    warnings.push('the project has no package-lock.json — the artifact declares its closure but pins no version')
  } else if (!projectLockfile.packages) {
    warnings.push(`the project lockfile is lockfileVersion ${projectLockfile.lockfileVersion ?? '?'}, which ` +
      'carries no `packages` map — the artifact declares its closure but pins no version')
  }

  const closure: ClosureEntry[] = []
  const linked = new Map<string, string>()
  for (const [pkg, reason] of [...reasons.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const installed = join(root, 'node_modules', pkg)
    if (!existsSync(installed)) {
      problems.push(`'${pkg}' (${reason}) is not installed in this project — run 'npm install ${pkg}' ` +
        'before packing')
      continue
    }
    const version = installedVersion(root, pkg)
    if (version === null) {
      warnings.push(`'${pkg}' (${reason}) declares no version in its package.json — the artifact cannot pin it`)
    }
    const specifier = specifierFor(root, packedDir, pkg, version, projectLockfile)
    // A link's target key in the lockfile is the PATH the specifier names, recomputed for the
    // artifact's own location — the project's key (`../framework/loomor`) is a path from ITS
    // directory and would point at nothing from here.
    if (specifier.startsWith('file:')) linked.set(pkg, specifier.slice('file:'.length))
    closure.push({ name: pkg, version, specifier, reason })
  }

  const report: PackReport = {
    rootDir: root,
    front: name,
    outDir: packedDir,
    trees,
    assets,
    env: [...env].sort(),
    files,
    closure,
    locked: 0,
    warnings,
    problems,
    healthy: false,
  }
  // Nothing is written until the plan is complete: a half-written artifact that installs and
  // then fails at boot is worse than no artifact.
  if (report.problems.length > 0) {
    if (!quiet) {
      console.log(`pack     ${name} — refused`)
      for (const problem of report.problems) console.log(`✖ [pack] ${problem}`)
    }
    return report
  }

  // ── Write the artifact
  // The command OWNS its directory, the way `build` owns `dist`: a tree the config no longer
  // names must not survive a re-pack.
  rmSync(packedDir, { recursive: true, force: true })
  mkdirSync(packedDir, { recursive: true })

  // Every path was checked in the plan, so this loop has nothing left to refuse.
  for (const treeRel of treeFiles.keys()) cpSync(join(root, treeRel), join(packedDir, treeRel), { recursive: true })
  for (const asset of assets) cpSync(join(root, asset.path), join(packedDir, asset.path), { recursive: true })
  cpSync(join(root, configName as string), join(packedDir, configName as string))

  const projectName = String(config?.name || 'loomor-front').trim() || 'loomor-front'
  const artifactName = `${projectName}-${name}`
  const dependencies: Record<string, string> = {}
  for (const entry of closure) dependencies[entry.name] = entry.specifier
  const packageJson = {
    name: artifactName,
    private: true,
    version: '0.0.0',
    description: `Deployment unit of the '${name}' front, written by \`loomor pack\`.`,
    type: 'module',
    dependencies,
    scripts: {
      serve: `loomor serve . --hosted-only --front ${name}`,
      dev: `loomor dev . --hosted-only --front ${name}`,
      build: `loomor build . --hosted-only --front ${name}`,
    },
  }
  writeFileSync(join(packedDir, 'package.json'), `${JSON.stringify(packageJson, null, 2)}\n`)

  const filtered = filterLockfile(projectLockfile, {
    name: artifactName,
    version: '0.0.0',
    dependencies,
    roots: closure.map((entry) => entry.name),
    linked,
  })
  if (filtered) {
    writeFileSync(join(packedDir, 'package-lock.json'), `${JSON.stringify(filtered.lockfile, null, 2)}\n`)
    report.locked = filtered.locked
  }

  const packManifest: PackManifest = {
    front: name,
    boot: `loomor serve . --hosted-only --front ${name}`,
    trees,
    assets,
    env: report.env,
    closure,
    config: configName as string,
    files,
  }
  writeFileSync(join(packedDir, 'pack.json'), `${JSON.stringify(packManifest, null, 2)}\n`)

  report.healthy = true
  if (!quiet) {
    console.log(`pack     ${name} → ${relative(root, packedDir).replace(/\\/g, '/') || '.'}`)
    console.log(`  trees    ${trees.join(', ')}  (${files} source file(s))`)
    if (assets.length > 0) {
      for (const asset of assets) console.log(`  ${asset.kind.padEnd(8)} ${asset.path}`)
    }
    console.log(`  closure  ${closure.length} package(s), ${report.locked} locked:`)
    for (const entry of closure) console.log(`    • ${entry.name}@${entry.version ?? '?'}  (${entry.reason})`)
    if (report.env.length > 0) console.log(`  env      ${report.env.join(', ')}  (names only; values never travel)`)
    for (const warning of warnings) console.log(`  note     ${warning}`)
    console.log(`  boot     ${packManifest.boot}`)
  }
  return report
}