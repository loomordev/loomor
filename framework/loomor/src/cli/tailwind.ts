// tailwind.js — the project's Tailwind stylesheet, compiled outside `dev`
// too.
//
// `dev` compiles it at boot and again on every reload; `serve` needs the same file
// for the same URL, because a page's `<link rel="stylesheet" href="/css/tailwind.css">`
// is not an app asset a host can be expected to copy — the framework generates it
// from the project's sources. Two compilers is how the two servers would drift, so
// both import the ONE here.
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, relative, resolve } from 'node:path'

/**
 * Compile the project's stylesheet into `spec.out`.
 *
 * The child process runs with its cwd at `spec.scanRoot` — the front's own tree —
 * because Tailwind v4 discovers content by walking the working directory. Compiling the
 * SAME entry from the project root, from the app tree and from a sibling's tree gave
 * three different sheets (112 086 / 109 323 / 110 679 bytes in the reference project),
 * so the directory is the scope: from the root, every front's sheet was the union of all
 * three apps' classes. `spec.sources` names the remaining trees this front serves, so
 * nothing it renders is dropped.
 *
 * @param {string} rootDir - Project root
 * @param {{input: string, out: string, url?: string, scanRoot?: string|null, sources?: string[]}} spec - `dev.tailwind` in loomor.config, resolved per front
 * @param {{log: Function, error: Function}} log - Console replacement
 * @param {string[]} [packages=[]] - Declared third-party packages; their `loomor`
 *   folder is added as a Tailwind source so a package's utility classes exist
 *   without the author writing `@source` by hand
 * @returns {Promise<boolean>} true when a stylesheet was written
 */
export async function compileTailwind(rootDir: any, spec: any, log: any, packages: string[] = []): Promise<boolean> {
  const out = resolve(rootDir, spec.out)
  const entry = findTailwindCli(rootDir)
  if (!entry) {
    log.error(`[loomor] tailwind: '@tailwindcss/cli' is not installed for ${rootDir} — ${spec.url || spec.out} will 500`)
    return false
  }
  mkdirSync(resolve(out, '..'), { recursive: true })
  // Automatic content detection ignores `node_modules` (it is gitignored), so a package's
  // classes are invisible to it unless the package is named as a source, and it can only
  // reach what lives under the working directory — so the trees a front serves but does
  // not own are named as sources too. Both lists are written into ONE generated entry
  // that imports the project's own stylesheet; a project with neither keeps the old path.
  const withStyles = packagesWithStyles(rootDir, packages)
  const input = withStyles.length > 0 || (spec.sources || []).length > 0
    ? writeGeneratedInput(rootDir, spec, withStyles)
    : resolve(rootDir, spec.input)
  const cwd = spec.scanRoot ? resolve(rootDir, spec.scanRoot) : rootDir
  await new Promise<void>((ok, fail) => {
    execFile(process.execPath, [entry, '-i', input, '-o', out],
      { cwd }, (err, _so, se) => err ? fail(new Error(String(se || err.message))) : ok())
  })
  return true
}

/** The declared packages that actually ship a `loomor` folder. @private */
function packagesWithStyles(rootDir: any, packages: string[]) {
  return (packages || []).filter((name) => {
    try { return existsSync(join(rootDir, 'node_modules', name, 'loomor')) } catch { return false }
  })
}

/**
 * The stylesheet lines that put a package's classes in front of Tailwind.
 *
 * Pure and exported so the rule is testable without running the CLI: an `@import`
 * of the project's own entry (relative, so the project can sit anywhere) followed
 * by one `@source` per package. `cwd` stays the project root, which is the directory
 * Tailwind's automatic detection walks.
 *
 * @param {string} rootDir - Project root
 * @param {string} spec - `dev.tailwind` (`input`)
 * @param {string} generatedFile - Where the stylesheet will be written
 * @param {string[]} packages - Package names WITH a `loomor` folder
 * @returns {string[]} CSS lines
 */
export function tailwindSourceLines(rootDir: any, spec: any, generatedFile: any, packages: string[]) {
  const generatedDir = dirname(resolve(generatedFile))
  /** A path expressed from the generated file — the only base CSS resolution uses. @private */
  const fromGenerated = (target: string) => {
    const rel = relative(generatedDir, resolve(target)).replace(/\\/g, '/')
    return rel.startsWith('.') ? rel : `./${rel}`
  }
  const lines = [`@import "${fromGenerated(join(rootDir, spec.input))}";`]
  for (const dir of spec.sources || []) {
    lines.push(`@source "${fromGenerated(join(rootDir, dir))}";`)
  }
  for (const name of packages) {
    lines.push(`@source "${fromGenerated(join(rootDir, 'node_modules', name, 'loomor'))}";`)
  }
  return lines
}

/**
 * Where the generated entry of THIS front's stylesheet lives.
 *
 * Beside the compiled file and named after it — `tailwind.store.css` gets
 * `tailwind.store.in.css` — because the entry is per-front too: its `@import` names one
 * front's authored sheet. One fixed path (`.loomor/cache/tailwind.in.css`) was a second
 * shared writer, so two servers compiling at the same time could each import the
 * other's tree. `spec.out` is already front-resolved (`tailwindOptionsFor`), so this
 * follows it without a second declaration.
 * @private
 */
export function generatedInputPath(rootDir: any, spec: any) {
  const out = resolve(rootDir, spec.out)
  return join(dirname(out), `${basename(out).replace(/\.css$/i, '')}.in.css`)
}

/**
 * Write the generated entry from `tailwindSourceLines`.
 *
 * The compiled half of the project lives INSIDE the generated folder:
 * `manifest.json`, `bridges.json`, `types/` and now the compiled stylesheet share one
 * home, so a project has a single artifact directory to ignore rather than two.
 * @private
 */
function writeGeneratedInput(rootDir: any, spec: any, packages: string[]) {
  const generated = generatedInputPath(rootDir, spec)
  mkdirSync(dirname(generated), { recursive: true })
  writeFileSync(generated, tailwindSourceLines(rootDir, spec, generated, packages).join('\n') + '\n')
  return generated
}

/** Find `@tailwindcss/cli` for this project — beside it, or up the tree (monorepos). @private */
function findTailwindCli(rootDir: any) {
  for (const base of [rootDir, process.cwd()]) {
    try {
      return createRequire(join(base, 'noop.js')).resolve('@tailwindcss/cli/dist/index.mjs')
    } catch { /* keep looking */ }
  }
  const rel = join('node_modules', '@tailwindcss', 'cli', 'dist', 'index.mjs')
  for (let dir = resolve(rootDir); dir !== resolve(dir, '..'); dir = resolve(dir, '..')) {
    const candidate = join(dir, rel)
    if (existsSync(candidate)) return candidate
  }
  return null
}
