/**
 * TypeScript Stripper Utility
 * Centralized module for stripping TypeScript annotations using Babel
 *
 * This replaces all regex-based TypeScript stripping throughout the codebase
 * with a single, accurate Babel-based implementation.
 */

import { transformSync, type TransformOptions } from '@babel/core'
import pluginTransformTypeScript from '@babel/plugin-transform-typescript'

/** Caller knobs for {@link stripTypeScript}. */
export interface StripTypeScriptOptions {
  /** Parse as TSX (templates are not JSX, but a project file may be). */
  isTSX?: boolean
  /** Keep comments in the output (default true — Loomor emits readable code). */
  preserveComments?: boolean
  /** Name used in the warning when Babel fails. */
  context?: string
  /** Stay silent when Babel fails — for a caller that names the failure itself (see below). */
  quiet?: boolean
  /** Extra options for the TS transform plugin. */
  pluginOptions?: Record<string, unknown>
  /** Extra Babel options; a caller override wins over the defaults. */
  babelOptions?: TransformOptions
}

/**
 * Strip TypeScript type annotations using Babel.
 * This is accurate and preserves object literals, comments, and code structure.
 *
 * @param code - TypeScript code
 * @param options - Optional Babel configuration overrides
 * @returns Plain JavaScript code
 */
export function stripTypeScript(code: string, options: StripTypeScriptOptions = {}): string {
  if (!code || !code.trim()) return code

  try {
    const result = transformSync(code, {
      plugins: [
        [pluginTransformTypeScript, {
          isTSX: options.isTSX || false,
          allowDeclareFields: true,
          ...options.pluginOptions,
        }],
      ] as TransformOptions['plugins'],
      configFile: false,
      babelrc: false,
      comments: options.preserveComments !== false, // Preserve comments by default
      ...options.babelOptions,
    })

    return result?.code || code
  } catch (error: any) {
    // `quiet` is for the caller that has its OWN conversion for the failure and will name
    // it: the config extractor rethrows a stack overflow as `E_COMPILE_NESTING_DEPTH` and
    // warns for everything else, so `[typescript-stripper] Babel transform failed:
    // Maximum call stack size exceeded` was a second, wrong-voiced line about an engine
    // limit (project F35). The classification lives in `compiler/errorHandler.ts`, and a
    // `/utils` module may NOT import it: every relative import of a served module has to
    // stay inside `/runtime` and `/utils` or the browser would 404 it
    // (`cli/frameworkGraph.ts`) — so the caller asks for silence instead.
    if (!options.quiet) {
      const context = options.context || 'typescript-stripper'
      console.warn(`[${context}] Babel transform failed:`, (error as Error).message)
    }

    // In development, throw to catch issues early
    if (process.env.NODE_ENV === 'development') {
      throw error
    }

    return code
  }
}

/**
 * Strip TypeScript from function parameters only.
 * Useful for extracting clean parameter lists.
 *
 * @param params - Parameter list (without parentheses)
 * @returns Clean parameter list
 */
function stripTypeScriptFromParams(params: string): string {
  if (!params || !params.trim()) return params

  try {
    const cleaned = stripTypeScript(`function temp(${params}) {}`, {
      context: 'stripTypeScriptFromParams',
    })
    const match = cleaned.match(/function temp\((.*?)\)/)
    return match?.[1] ?? params
  } catch {
    return params
  }
}

/**
 * Check if code contains TypeScript syntax.
 * Useful for optimization - skip Babel if no TS found.
 *
 * @param code - Code to check
 * @returns True if TypeScript syntax detected
 */
function hasTypeScriptSyntax(code: string): boolean {
  if (!code) return false

  // Quick regex checks for common TypeScript patterns
  const tsPatterns: readonly RegExp[] = [
    /:\s*(?:string|number|boolean|any|void|never|unknown|[A-Z]\w+)/,  // Type annotations
    /\bas\s+(?:string|number|boolean|any|[A-Z]\w+)/,                  // Type assertions
    /interface\s+\w+/,                                                // Interfaces
    /type\s+\w+\s*=/,                                                 // Type aliases
    /<[A-Z]\w*>/,                                                     // Generics
    /import\s+type\s/,                                                // Type imports
  ]

  return tsPatterns.some((pattern) => pattern.test(code))
}

export default {
  stripTypeScript,
  stripTypeScriptFromParams,
  hasTypeScriptSyntax,
}
