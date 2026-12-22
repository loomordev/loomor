/**
 * Fine-Grained Binding Registry — runtime stand-in for compiler-generated updates.
 *
 * Contract: the compiler generates ctx.__updates
 * entries that bind DOM nodes to state keys. This registry is the runtime side
 * of that contract: registerBinding(key, binding) connects a reactive state
 * key to its DOM bindings, and the reactive proxy in state.ts dispatches
 * mutations through dispatchBinding BEFORE the explicit ctx.__updates entries
 * (bindings before effects).
 *
 * NOTE: the registry is global and keyed by the bare state key. The normative
 * per-island scoping comes from compiler-generated ctx.__updates entries; the
 * registry exists for hand-wired bindings and tests. Two islands using the
 * same bare key with hand-registered bindings would cross-dispatch — the
 * compiler avoids this by scoping.
 */

/** Anything a binding may read from: an island ctx, or the implicit `{ state }` wrapper. */
export type BindingContext = object

/** One fine-grained binding: re-applies a DOM write for the keys in `deps`. */
export interface Binding {
  deps?: readonly string[]
  update(ctx: BindingContext, value?: unknown, oldValue?: unknown): void
}

/** A minimal text node — the only surface a text binding writes. */
export interface TextTarget {
  textContent: string | null
}

type Unregister = () => void

/** key → Set<binding> */
const registry = new Map<string, Set<Binding>>()

/**
 * Register a fine-grained binding for a state key.
 * @param key state key the binding depends on
 * @param binding the DOM write to re-run on change
 * @returns unregister function
 */
export function registerBinding(key: string, binding: Binding): Unregister {
  let set = registry.get(key)
  if (!set) {
    set = new Set<Binding>()
    registry.set(key, set)
  }
  set.add(binding)
  return () => registry.get(key)?.delete(binding)
}

/** Remove a single binding. */
export function unregisterBinding(key: string, binding: Binding): void {
  registry.get(key)?.delete(binding)
}

/**
 * Create a text binding: re-evaluates `getter(ctx)` into `node.textContent`.
 * @param node text node / element the binding owns
 * @param deps state keys this binding depends on
 * @param getter reads the value to render from the current context
 */
export function createTextBinding(
  node: TextTarget,
  deps: readonly string[],
  getter: (ctx: BindingContext) => unknown,
): Binding {
  return {
    deps,
    update(ctx) {
      try { node.textContent = String(getter(ctx)) }
      catch { /* boundary handles */ }
    },
  }
}

/** Whether any binding is registered for a key. */
export function hasBindings(key: string): boolean {
  return (registry.get(key)?.size ?? 0) > 0
}

/**
 * Internal (state.ts): dispatch one mutation to every registered binding for
 * the key. Bindings run before effect subscriptions.
 */
export function dispatchBinding(
  key: string,
  ctx: BindingContext,
  value: unknown,
  oldValue: unknown,
): void {
  const bindings = registry.get(key)
  if (!bindings || bindings.size === 0) return
  for (const binding of bindings) {
    try { binding.update(ctx, value, oldValue) }
    catch (e: any) { console.error(`[Loomor Binding] update failed for key '${key}':`, e) }
  }
}

/** Clear every registered binding (tests / island teardown). */
export function clearAllBindings(): void {
  registry.clear()
}
