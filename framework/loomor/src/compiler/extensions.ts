// Loomor compiler extensions — a SMALL, versioned public hook surface.
//
// The compiler already has two kinds of extension point that are NOT this:
//   • bundler hooks (`load`, `transform`, `configureServer`, …) belong to a bundler;
//   • island lifecycle/effects belong to the runtime.
//
// This module adds the missing middle: read-only observation of the compiler's
// own events, so tooling can react to what Loomor actually did (a project scan,
// an island analysis/compile, a rendered page, a finished build) without
// reaching into private modules or monkey-patching the pipeline.
//
// Design rules:
//   • hooks are SYNCHRONOUS — they run inside a synchronous compiler/build step;
//   • hooks are OBSERVERS — their return value is ignored and the context is not
//     a mutation channel. A stable contract beats an AST free-for-all.
//   • the contract is VERSIONED — an extension must match EXTENSION_API_VERSION;
//     an incompatible one fails at registration, never silently half-runs.
//   • extensions are passed explicitly (`extensions` option / config array), not
//     registered in a process-global registry: two projects in one process must
//     not inherit each other's hooks.
import type { LoomorUserConfig } from '../config/config.js'

/** The only extension ABI this build understands. Bumped on a breaking change. */
export const EXTENSION_API_VERSION = 1

/** Payloads for each compiler event. Contexts are read-only observers. */
export interface ExtensionContexts {
  /** The project tree was scanned and the manifest exists (before it is written). */
  onProjectScan: {
    rootDir: string
    manifest: any
    config?: Partial<LoomorUserConfig>
  }
  /** One island/cabin passed parsing, validation, cabin expansion and analysis. */
  onIslandAnalyzed: {
    name: string
    source: string
    script: string
    config: any
    metadata: { components: any; dependencies: any }
    filePath?: string
  }
  /** One island/cabin finished code generation (before an optional emit step). */
  onIslandCompiled: {
    name: string
    source: string
    script: string
    ast: any
    code: any
    mode: string
    filePath?: string
  }
  /** A page was rendered (SSR bodies, props map and manifest injected). */
  onPageRendered: {
    page: any
    html: string
    manifest: any
  }
  /** A project build finished writing its pages. */
  onBuildComplete: {
    rootDir: string
    outDir: string
    manifest: any
    written: any[]
    skipped: string[]
    excluded: string[]
    /** Pages that declared `mode="ssr"` and were therefore not frozen. */
    optedOut?: string[]
  }
}

/** Every hook name the compiler emits. */
export type ExtensionHookName = keyof ExtensionContexts

/** One hook function. The return value is ignored by the compiler. */
export type ExtensionHook<K extends ExtensionHookName = ExtensionHookName> =
  (context: ExtensionContexts[K]) => void

/**
 * An extension module's default export.
 *
 * `enforce: 'pre'` runs before ordinary extensions, `'post'` after them; within a
 * group, registration order is preserved.
 */
export interface CompilerExtension {
  /** Stable, unique, human-readable id (`@scope/name` is fine). */
  name: string
  /** ABI version. `defineExtension` fills the current version when omitted. */
  apiVersion?: number
  enforce?: 'pre' | 'post'
  hooks?: Partial<{ [K in ExtensionHookName]: ExtensionHook<K> }>
}

const HOOK_NAMES: readonly ExtensionHookName[] = [
  'onProjectScan',
  'onIslandAnalyzed',
  'onIslandCompiled',
  'onPageRendered',
  'onBuildComplete',
]

/**
 * Declare an extension with the current ABI and validate its shape early.
 * Throws instead of letting a typo become a hook that silently never runs.
 */
export function defineExtension(extension: CompilerExtension): CompilerExtension {
  const normalized: CompilerExtension = {
    ...extension,
    apiVersion: extension.apiVersion ?? EXTENSION_API_VERSION,
  }
  validateExtension(normalized)
  return normalized
}

/** Validate one extension against the current ABI. @private */
function validateExtension(extension: CompilerExtension): void {
  if (!extension || typeof extension !== 'object') {
    throw new Error('[Loomor extensions] an extension must be an object')
  }
  if (typeof extension.name !== 'string' || extension.name.trim() === '') {
    throw new Error('[Loomor extensions] an extension needs a non-empty `name`')
  }
  const version = extension.apiVersion ?? EXTENSION_API_VERSION
  if (version !== EXTENSION_API_VERSION) {
    throw new Error(
      `[Loomor extensions] '${extension.name}' uses API version ${version}, ` +
      `but this compiler implements version ${EXTENSION_API_VERSION}`,
    )
  }
  if (extension.enforce !== undefined && extension.enforce !== 'pre' && extension.enforce !== 'post') {
    throw new Error(`[Loomor extensions] '${extension.name}': enforce must be 'pre' or 'post'`)
  }
  if (extension.hooks !== undefined && (typeof extension.hooks !== 'object' || extension.hooks === null)) {
    throw new Error(`[Loomor extensions] '${extension.name}': hooks must be an object`)
  }
  for (const [hook, fn] of Object.entries(extension.hooks || {})) {
    if (!HOOK_NAMES.includes(hook as ExtensionHookName)) {
      throw new Error(
        `[Loomor extensions] '${extension.name}': unknown hook '${hook}' ` +
        `(known: ${HOOK_NAMES.join(', ')})`,
      )
    }
    if (typeof fn !== 'function') {
      throw new Error(`[Loomor extensions] '${extension.name}': hook '${hook}' must be a function`)
    }
  }
}

/**
 * An ordered set of extensions for ONE project/compiler.
 *
 * Construct it once (build boot, dev boot, test) and pass it down; a host is
 * cheap and has no process-global state.
 */
export class ExtensionHost {
  private readonly ordered: CompilerExtension[]

  constructor(extensions: CompilerExtension[] = []) {
    const seen = new Set<string>()
    for (const extension of extensions) {
      validateExtension(extension)
      if (seen.has(extension.name)) {
        throw new Error(`[Loomor extensions] duplicate extension name '${extension.name}'`)
      }
      seen.add(extension.name)
    }
    const rank = (extension: CompilerExtension): number =>
      extension.enforce === 'pre' ? 0 : extension.enforce === 'post' ? 2 : 1
    this.ordered = extensions
      .map((extension, index) => ({ extension, index }))
      .sort((a, b) => rank(a.extension) - rank(b.extension) || a.index - b.index)
      .map(({ extension }) => extension)
  }

  /** Number of registered extensions. */
  get size(): number {
    return this.ordered.length
  }

  /** The extension names, in execution order. */
  get names(): string[] {
    return this.ordered.map((extension) => extension.name)
  }

  /** True when at least one extension handles `hook`. */
  has(hook: ExtensionHookName): boolean {
    return this.ordered.some((extension) => typeof extension.hooks?.[hook] === 'function')
  }

  /**
   * Run one hook across every extension, in order.
   *
   * A failing extension is reported with its name and hook; the original error is
   * kept as `cause` so a build log still points at the real failure. The compiler
   * does not continue past a failed hook: a half-observed build is worse than a
   * loud one.
   */
  run<K extends ExtensionHookName>(hook: K, context: ExtensionContexts[K]): void {
    for (const extension of this.ordered) {
      const fn = extension.hooks?.[hook]
      if (typeof fn !== 'function') continue
      try {
        ;(fn as ExtensionHook<K>)(context)
      } catch (error: any) {
        const wrapped = new Error(
          `[Loomor extensions] '${extension.name}' failed in ${hook}: ${error?.message || String(error)}`,
        ) as Error & { cause?: unknown }
        wrapped.cause = error
        throw wrapped
      }
    }
  }
}

/**
 * Normalize an `extensions` option: accept an array, an existing host, or
 * nothing. This keeps every call site from re-implementing the same check.
 */
export function createExtensionHost(
  extensions?: CompilerExtension[] | ExtensionHost | null,
): ExtensionHost {
  if (extensions instanceof ExtensionHost) return extensions
  if (extensions == null) return new ExtensionHost()
  if (!Array.isArray(extensions)) {
    throw new Error('[Loomor extensions] `extensions` must be an array of extensions')
  }
  return new ExtensionHost(extensions)
}
