// runtimeResolver.hook.js — the loader thread for cli/runtimeResolver.js.
//
// Runs in Node's own module-loader thread, so it can only import framework files
// and node builtins — it imports the mapping from runtimeResolver.js and nothing
// from the project.
import { resolveRuntimeSpecifier } from './runtimeResolver.js'

/** @type {import('node:module').ResolveHook} */
export async function resolve(specifier: any, context: any, next: any) {
  const url = resolveRuntimeSpecifier(specifier)
  if (url) return { url, shortCircuit: true }
  return next(specifier, context)
}
