// freshImports.ts — "an edit is the next request's truth", one hop away included.
//
// `runPageLoader` imports the loader FILE with `?v=<mtime>`, and for one
// release that was the whole key: the loader's own static imports resolve to their bare
// specifier, so Node caches them for the life of the process. The declaration made a
// loader THIN by design — the interesting code now sits one import away — which turned
// the gap into the failure class F23 calls the worst: an edit that looked applied, was
// not, and printed nothing.
//
// Node exposes exactly one place to fix this: resolution. So this module registers ONE
// resolve hook that appends `?v=<that file's mtime>` to every project specifier:
//
//   - one hop or ten is the same question, because each file is keyed by ITS mtime;
//   - a graph cannot tear: a file's URL changes only when that file's bytes change, so
//     an import chain always composes the versions that are on disk at that moment;
//   - identity stays shared per (file, version): two loaders importing one session
//     module reach ONE instance until that module changes, and editing loader A does not
//     reset loader B's module state;
//   - an untouched tree pays a `stat` per resolve and re-evaluates nothing.
//
// Who installs it: `dev` always (a save is the next request's truth), `serve` only under
// `--watch`, because a production origin whose answer changes because a file moved under
// it is the drift that flag exists to prevent. `build` and `doctor` install nothing: they
// are one-shot processes, and a fresh boot is their correct answer.
//
// Node < 22.15 has no `module.registerHooks`, and the hook is also the only honest way to
// deliver this. There the framework keeps the one-file key and `dev` says so once — a
// narrower promise, stated — instead of a claim it cannot keep.
import { readFileSync, statSync } from 'node:fs'
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as nodeModule from 'node:module'
import { parse } from '@babel/parser'

/**
 * The extensions a key may be appended to.
 *
 * A query is meaningless to some loaders (a `.json` module, a native addon) and a key
 * that breaks an import is worse than a stale one: those keep their bare specifier and
 * their documented behaviour. Project CODE is what changes under a developer's hands.
 * @private
 */
const KEYED_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx'])

/** The project roots this process serves. A specifier under none of them is not ours. @private */
const roots = new Set<string>()

/** `registerHooks` runs once per process; the set of roots may grow before or after. @private */
let registered = false

/** A runtime that cannot register a hook: remembered so the attempt is made once. @private */
let unavailable = false

/** Is `file` inside one of the project roots, and not a dependency the project installed? @private */
function insideProject(file: string): boolean {
  if (/[\\/]node_modules[\\/]/.test(file)) return false
  for (const root of roots) {
    const inside = relative(root, file)
    if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) continue
    return true
  }
  return false
}

/** One file's key: a stat, not a read (the same notion of "changed" the watcher uses). @private */
function mtimeOf(file: string): number {
  try {
    return statSync(file).mtimeMs
  } catch {
    return 0
  }
}

/**
 * The resolved module, keyed by its own mtime — or untouched when it is not a project
 * CODE file (or was already keyed by its caller).
 * @private
 */
function keyed(resolved: any, specifier: string): any {
  const url = resolved?.url
  if (typeof url !== 'string' || !url.startsWith('file:')) return resolved
  // A caller's own key wins: the loader's `?v=`, a model import's `?loomor=`. Appending a
  // second one would mint a new URL for a module the caller already tracked.
  if (url.includes('?')) return resolved
  if (specifier.startsWith('node:')) return resolved
  let file: string
  try {
    file = fileURLToPath(url)
  } catch {
    return resolved
  }
  if (!KEYED_EXTENSIONS.has(extname(file).toLowerCase())) return resolved
  if (!insideProject(file)) return resolved
  const mtime = mtimeOf(file)
  if (!mtime) return resolved
  return { ...resolved, url: `${url}?v=${mtime}` }
}

/**
 * Make every project module resolve to a URL keyed by its own mtime.
 *
 * Idempotent per process; each call adds a root, so a dev server serving two projects
 * (a test, a multi-root checkout) keys both. The hook never throws: a resolution it
 * cannot improve is returned exactly as Node produced it.
 *
 * @param rootDir - The project root whose code becomes "an edit is the next request"
 * @returns true when the hook is active (now or from an earlier call), false when this
 *          runtime has no `module.registerHooks`
 */
export function installFreshImports(rootDir: string): boolean {
  try {
    roots.add(resolve(String(rootDir || '.')))
  } catch {
    return false
  }
  if (registered) return true
  if (unavailable) return false
  const hooks = (nodeModule as any).registerHooks
  if (typeof hooks !== 'function') {
    unavailable = true
    return false
  }
  try {
    hooks({
      resolve(specifier: string, context: any, nextResolve: any) {
        return keyed(nextResolve(specifier, context), specifier)
      },
    })
  } catch {
    unavailable = true
    return false
  }
  registered = true
  return true
}

/**
 * The plugin sets a project module may need; the first one that parses it wins.
 * @private
 */
const PARSER_PLUGINS: any[][] = [['typescript', 'jsx'], ['typescript'], ['jsx'], []]

/**
 * The local specifiers a module's source names: static imports, re-exports, and a
 * literal `import('...')`.
 *
 * A specifier this misses is a file the KEY does not cover, so the walk errs wide (a
 * dynamic import counts too) and a source nothing can parse simply contributes no
 * children — the module's own mtime still keys it, and the page fails on its import with
 * the parse error rather than on this walk.
 * @private
 */
function localSpecifiers(source: string): string[] {
  let ast: any = null
  for (const plugins of PARSER_PLUGINS) {
    try {
      ast = parse(source, { sourceType: 'module', plugins: plugins as any })
      break
    } catch {
      ast = null
    }
  }
  if (!ast) return []
  const specifiers: string[] = []
  const visit = (node: any) => {
    if (!node || typeof node !== 'object') return
    const isSource =
      (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' ||
        node.type === 'ExportAllDeclaration') && node.source
    if (isSource) specifiers.push(String(node.source.value))
    if (node.type === 'CallExpression' && node.callee?.type === 'Import' &&
      node.arguments?.length === 1 && node.arguments[0].type === 'StringLiteral') {
      specifiers.push(String(node.arguments[0].value))
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue
      const child = node[key]
      if (Array.isArray(child)) for (const entry of child) visit(entry)
      else if (child && typeof child === 'object' && typeof child.type === 'string') visit(child)
    }
  }
  visit(ast.program)
  // Only a RELATIVE specifier is a project file. A bare one is a package (already
  // excluded by `insideProject`), and `node:` is not a file at all.
  return specifiers.filter((entry) => entry.startsWith('./') || entry.startsWith('../'))
}

/** A relative specifier as the file on disk, or null when nothing answers it. @private */
function resolveLocal(fromFile: string, specifier: string): string | null {
  const base = resolve(dirname(fromFile), specifier)
  for (const suffix of ['', '.ts', '.mts', '.cts', '.tsx', '.js', '.mjs', '.cjs', '.jsx']) {
    const candidate = base + suffix
    if (!KEYED_EXTENSIONS.has(extname(candidate).toLowerCase())) continue
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // A specifier that does not resolve on disk contributes nothing to the key; the
      // import itself will say so, in the loader's own error.
    }
  }
  return null
}

/**
 * One loader's KEY: the newest mtime in its static import graph, and how many files it
 * reached.
 *
 * The loader's own mtime was the whole key before 1.102, and it answers the wrong
 * question: a loader that imports `session.server.js` did not change when that module
 * did, so the loader was never re-imported and its import was never re-resolved. This
 * key changes when ANY file the loader reaches changes, which re-imports the loader and
 * hands the hook a fresh graph.
 *
 * The count travels with the newest mtime so a graph that gains a file changes the key
 * even when the clock says nothing moved.
 *
 * @param file - The loader's file, absolute
 * @returns A short string that is stable while the graph is, and new when it is not
 */
export function graphKey(file: string): string {
  const seen = new Set<string>()
  let newest = 0
  const walk = (current: string) => {
    const target = resolve(current)
    if (seen.has(target)) return
    seen.add(target)
    newest = Math.max(newest, mtimeOf(target))
    let source: string
    try {
      source = readFileSync(target, 'utf8')
    } catch {
      return
    }
    for (const specifier of localSpecifiers(source)) {
      const next = resolveLocal(target, specifier)
      if (next) walk(next)
    }
  }
  walk(file)
  return `${newest.toString(36)}.${seen.size.toString(36)}`
}

/**
 * What the framework can promise about freshness on this runtime, in one line.
 *
 * The servers print it once at startup: a narrower promise that is STATED beats a wide
 * one that is assumed — the whole point of the change this line describes.
 *
 * @param installed - What `installFreshImports` returned
 * @returns A sentence naming the behaviour and, when the hook is unavailable, the node floor
 */
export function freshnessNote(installed: boolean): string {
  return installed
    ? 'freshness: an edit (the loader or any module it imports) is the next request'
    : 'freshness: the loader FILE only — this Node has no module.registerHooks (needs >= 22.15); restart to pick up an imported module'
}