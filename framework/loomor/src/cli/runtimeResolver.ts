// runtimeResolver.js — make `loomor/runtime/…` resolvable in NODE, not just in a
// browser.
//
// The compiler emits `import { createBridge } from 'loomor/runtime/Bridge'` into
// project sources (compiler/codegen*, cli/entryGenerator). In a browser the dev
// server rewrites that specifier into `/runtime/Bridge.js` (cli/dev-server.js —
// `rewriteSpecifiers`). In Node there is nothing to rewrite it: a project module
// that says `loomor/…` only resolves when `loomor` is INSTALLED next to it, which
// is exactly what a monorepo example is not. So the framework registers this
// resolve hook before it imports any project module (a bridge, a feature service)
// and the same specifier the browser follows lands on the framework's own
// `runtime/` directory here.
//
// A loader hook rather than a copy of the exports map in every project: the hook
// travels with the framework, so a project needs no package.json and no install
// to be read by its own dev server — the same reason `rewriteSpecifiers` lives
// beside the URLs it fixes.
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { register } from 'node:module'
import { existsSync } from 'node:fs'

/** The framework's runtime modules — the directory `/runtime/*` URLs also serve. @private */
const RUNTIME_DIR = fileURLToPath(new URL('../runtime/', import.meta.url))
/** `/^loomor\/runtime\/(.+)$/` — the ONLY specifier the compiler emits that Node cannot resolve. @private */
const SPECIFIER = /^loomor\/runtime\/(.+)$/

let registered: any = null

/**
 * Register the resolve hook once per process.
 *
 * Idempotent on purpose: a dev server and a test harness both ask for it, and Node
 * refuses a second `register()` from the same parent thread.
 *
 * @returns {null | Error} The failure, when the host's Node cannot register a
 *   loader (the caller decides whether that is fatal) — otherwise null.
 */
export function registerRuntimeResolver() {
  if (registered) return registered.error
  const error: unknown = register(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'runtimeResolver.hook.js')))
  registered = { error: error instanceof Error ? error : null }
  return registered.error
}

/**
 * Resolve one `loomor/…` specifier to the file it names, or null when it is not
 * one this framework owns.
 *
 * Exported for the resolve hook (a separate loader thread) and for tests: the
 * mapping is small enough that the interesting assertions do not need a loader.
 *
 * @param {string} specifier - e.g. `loomor/runtime/Bridge`
 * @returns {string|null} Absolute file URL, or null
 * @throws {Error} When the specifier names a runtime module that does not exist —
 *   a silent null there would surface far away as an unresolved import
 */
export function resolveRuntimeSpecifier(specifier: any) {
  const match = SPECIFIER.exec(specifier)
  if (!match) return null
  const wanted = match[1].replace(/\.js$/, '')
  const file = join(RUNTIME_DIR, `${wanted}.js`)
  if (!existsSync(file)) {
    throw new Error(`[loomor] '${specifier}' names no runtime module (${file} does not exist)`)
  }
  return pathToFileURL(file).href
}
