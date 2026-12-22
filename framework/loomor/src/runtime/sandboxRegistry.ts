/**
 * Sandbox resolver registry — the one edge `Island.ts` and `hydration.ts` hold into
 * `Sandbox.ts` (report R-07b, E3b).
 *
 * `ctx.sandbox(name)` answers inside the mount, so the edge cannot be a lazy import.
 * `Sandbox.ts` registers its resolver when its module is evaluated, and every page that can
 * have a capsule evaluates it: `data-loomor-sandbox` is compiler-owned
 * (`E_COMPILE_RESERVED_ATTR`), so the island that hosts one is the island whose module
 * imports `createSandbox`. Without it, no capsule was declared — `undefined` is the
 * contract's answer, not a miss.
 */

import type { Sandbox } from './Sandbox.js'

/** The island-facing handle: `ctx.sandbox(name)`. */
export type SandboxResolver = (name: string) => Sandbox | undefined

/** What `Sandbox.ts :: sandboxFromHosts` builds for one island element. */
type SandboxResolverFactory = (root: any, registry: any, onCleanup: any) => SandboxResolver

let factory: SandboxResolverFactory | null = null

/** Called by `Sandbox.ts` at module evaluation; never by app code. @internal */
export function registerSandboxResolver(fn: SandboxResolverFactory): void {
  factory = fn
}

/** The capsule handle for one island element (`ctx.sandbox`). */
export function sandboxFromHosts(root: any, registry: any, onCleanup: any): SandboxResolver {
  if (factory) return factory(root, registry, onCleanup)
  return () => undefined
}