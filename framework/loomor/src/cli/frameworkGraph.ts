// frameworkGraph.js — the framework's own imports must be URLs it serves.
//
// `/utils/props.js` 404'd once after a props refactor: `runtime/Island.js` imported
// it relatively, the browser resolved that against `/runtime/`, and the dev server
// only served `/runtime/*`. SSR stayed green while every island silently failed to
// hydrate (found by the store E2E). A single assertion in one test would not have
// caught the NEXT such import, so this walks every relative specifier in the
// framework's served directories and resolves it through the same URL space the
// browser uses:
//
//   /runtime/Island.js + ../utils/props.js → /utils/props.js
//   /utils/props.js    + ./rules.js        → /utils/rules.js
//
// A target outside those roots, or a target that does not exist, is a build/dev
// ERROR — not a warning: the page would lose every island and still render.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The two directories the browser reaches as framework URLs. @private */
export interface FrameworkDirs {
  runtimeDir: string
  utilsDir: string
}

/** One broken import in the framework's served graph. */
export interface FrameworkGraphProblem {
  from: string
  specifier: string
  resolvedTo: string | null
  reason: string
}

/** Default roots, resolved next to this build-time module. @private */
function defaultFrameworkDirs(): FrameworkDirs {
  return {
    runtimeDir: fileURLToPath(new URL('../runtime/', import.meta.url)),
    utilsDir: fileURLToPath(new URL('../utils/', import.meta.url)),
  }
}

/**
 * Relative specifiers a module imports — static, re-export and dynamic forms.
 * Only `./` and `../` are considered: `loomor/runtime/…` is rewritten by the
 * compiler's URL layer and belongs to a different check.
 * @private
 */
function relativeSpecifiers(code: string): string[] {
  // Comments NAME imports too (revalidation.js documents the `export { x } from
  // './y'` trap). Strip block comments and reject matches whose line prefix is a
  // line comment, so prose is never mistaken for the graph.
  const source = String(code).replace(/\/\*[\s\S]*?\*\//g, '')
  const found = new Set<string>()
  const pattern = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.[^'"]+)['"]/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(source)) !== null) {
    const lineStart = source.lastIndexOf('\n', match.index) + 1
    const prefix = source.slice(lineStart, match.index)
    if (/^\s*(\/\/|\*)/.test(prefix)) continue
    found.add(match[1])
  }
  return [...found]
}

/**
 * Walk `runtime/` and `utils/` and resolve every relative import to the URL the
 * browser would request, then to the file that URL serves.
 *
 * @param dirs - Roots to check (tests pass fixtures)
 * @returns `files` (served URLs) and `problems` (empty when the graph is whole)
 */
export function frameworkModuleGraph(dirs: FrameworkDirs = defaultFrameworkDirs()): {
  files: string[]
  problems: FrameworkGraphProblem[]
} {
  const roots = [
    { url: '/runtime', dir: dirs.runtimeDir },
    { url: '/utils', dir: dirs.utilsDir },
  ]
  const files: string[] = []
  const problems: FrameworkGraphProblem[] = []

  for (const root of roots) {
    if (!existsSync(root.dir)) continue
    for (const name of servedModules(root.dir)) {
      const file = join(root.dir, name)
      if (!statSync(file).isFile()) continue
      const fromUrl = `${root.url}/${name.split(sep).join('/')}`
      files.push(fromUrl)

      for (const specifier of relativeSpecifiers(readFileSync(file, 'utf8'))) {
        const resolvedTo = posix.normalize(posix.join(posix.dirname(fromUrl), specifier))
        const served = roots.find((candidate) => resolvedTo.startsWith(`${candidate.url}/`))
        if (!served) {
          problems.push({
            from: fromUrl,
            specifier,
            resolvedTo,
            reason: 'leaves the served framework roots (/runtime and /utils)',
          })
          continue
        }
        const rel = resolvedTo.slice(served.url.length + 1)
        let target = join(served.dir, rel)
        if (!existsSync(target) && !rel.endsWith('.js')) target = join(served.dir, `${rel}.js`)
        if (!existsSync(target) || !statSync(target).isFile()) {
          problems.push({ from: fromUrl, specifier, resolvedTo, reason: 'target does not exist' })
        }
      }
    }
  }

  return { files, problems }
}

/**
 * Every `.js` module under a served root, as a path relative to it. The walk is
 * recursive because a subsystem may live in its own directory (`runtime/motion/`),
 * and a module the browser fetches must be checked like any other.
 * @private
 */
function servedModules(dir: string, prefix = ''): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      out.push(...servedModules(join(dir, entry.name), `${prefix}${entry.name}${sep}`))
      continue
    }
    if (entry.name.endsWith('.js')) out.push(`${prefix}${entry.name}`)
  }
  return out
}

/**
 * Fail loudly when the framework's browser graph has an import it cannot serve.
 * Called at dev-server boot — before a page can ship.
 *
 * @throws {Error} listing every broken import (file, specifier, URL, reason)
 */
export function assertFrameworkModuleGraph(dirs: FrameworkDirs = defaultFrameworkDirs()): void {
  const { files, problems } = frameworkModuleGraph(dirs)
  if (problems.length === 0) return
  const detail = problems
    .map((problem) => `  - ${problem.from} imports '${problem.specifier}' → ${problem.resolvedTo ?? '?'} (${problem.reason})`)
    .join('\n')
  throw new Error(
    `[loomor] framework module graph is broken — the browser would 404 these imports:\n${detail}\n` +
    `Scanned ${files.length} served modules under ${dirs.runtimeDir} and ${dirs.utilsDir}.`,
  )
}
