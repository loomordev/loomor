// expressionRefs.ts — the ONE template-reference grammar both evaluators share.
//
// WHY THIS FILE EXISTS: the SSR generator and the mount/item path
// each hand-rolled the bridge-reference rewrite with its own copy of the same
// regex. The two evaluators therefore agreed by coincidence — one drifted
// spelling and a bridge read would silently break on ONE side of the wire while
// the other kept working. Both now pass their accessor spelling HERE, so what a
// reference IS can only be defined once:
//
//   - the id may be kebab-case (file 05 §1.1: `gift-cards` rewrites like any
//     other home — a raw spelling would leak to JS as `bridge.gift - cards.…`)
//   - the third segment is a KEY read, not a method call: `(?!\s*\()` keeps
//     `bridge.cart.sync()` a method call, so only plain reads are rewritten.
//
// This module is about TEMPLATE expressions. The dependency extractor keeps its
// own normalizer (parser-reactive.ts): it reads SCRIPT bodies, where bridges are
// spelled functionally (`c.bridge('x').get('y')`) — a different input grammar.

/**
 * The shared bridge-reference pattern: `bridge.<id>.<key>` as a plain read.
 * A fresh RegExp per call — `replace` with the /g flag mutates lastIndex.
 *
 * The key group is fenced on BOTH sides. `(?!\s*\()` alone did not keep a call out:
 * `[\w$-]*` is greedy but backtracks, so `bridge.cart.sync()` matched with the key
 * TRUNCATED to `syn` — the lookahead then saw `c`, not `(`, and the rewrite produced
 * `__b("cart","syn")c()`, which is not JavaScript at all (the compiler caught it as
 * E_COMPILE_GENERATED_MODULE and blamed the escaping). `(?![\w$-])` refuses to end a
 * key inside an identifier, so the only way the pattern can match a call is if the whole
 * key is an identifier that is not followed by `(` — which is exactly the rule the
 * comment above states. A kebab-case key is unaffected: `-` is not `\w` and is allowed
 * INSIDE the group by `[\w$-]`.
 */
const bridgeRefPattern = (): RegExp =>
  /\bbridge\.([A-Za-z_$][\w$-]*)\.([A-Za-z_$][\w$-]*)(?![\w$-])(?!\s*\()/g

/** Turns one `(bridgeId, key)` pair into the caller's accessor spelling. */
export type BridgeAccessor = (id: string, key: string) => string

/** One `bridge.<id>.<key>` read: the home, and the key the expression reads off it. */
export type BridgeRef = { id: string, key: string }

/**
 * The `bridge.<id>.<key>` READS a template makes, each with the key it reads.
 *
 * The same pattern the two evaluators REWRITE, read for its two facts — a read the
 * compiler will paint is a read this answers for. It is deliberately not the page
 * renderer's `ssrModules :: referencedBridges`: that reader scans a whole island FILE
 * (template + script) and only has to avoid seeding nothing, while this one answers a
 * question about the TEMPLATE — a script read is not a paint. A method call
 * (`bridge.<id>.sync()`) is excluded by the pattern itself, exactly as it is for the
 * rewrite.
 *
 * The KEY is part of the answer because a diagnostic about a read has to name the read:
 * a warning that names a key the template never wrote sends the reader to a key that is
 * not on the page (`validator.ts :: checkRecordlessBridgeReads` answers the home's
 * declared defaults from this).
 *
 * @param template - The authored template text
 * @returns Reads in source order, repetitions included (callers dedupe)
 */
export function templateBridgeRefs(template: string | null | undefined): BridgeRef[] {
  const refs: BridgeRef[] = []
  for (const match of String(template ?? '').matchAll(bridgeRefPattern())) {
    refs.push({ id: match[1], key: match[2] })
  }
  return refs
}

/**
 * The bridge ids a TEMPLATE reads, the projection of `templateBridgeRefs` a caller wants
 * when the key is not its business.
 *
 * @param template - The authored template text
 * @returns Ids in source order, each once
 */
export function templateBridgeReads(template: string | null | undefined): string[] {
  const ids: string[] = []
  for (const { id } of templateBridgeRefs(template)) {
    if (!ids.includes(id)) ids.push(id)
  }
  return ids
}

/**
 * Rewrite `bridge.<id>.<key>` reads with the caller's accessor spelling.
 *
 * @param expr - The LDT expression (or any template text) to rewrite
 * @param accessor -
 *   SSR: `(id, key) => '__b("id","key")'` · mount/item: `(id, key) => 'getBridge("id").get("key")'`
 * @returns The rewritten expression
 */
export function mapBridgeRefs(expr: string | null | undefined, accessor: BridgeAccessor): string {
  return String(expr ?? '').replace(bridgeRefPattern(), (_whole: string, id: string, key: string) =>
    accessor(id, key))
}

// ── Named <For> keys ─────────────────────────────────────
// The four-point key rule is byte-fragile because the key
// expression is written INLINE in `<For key="…">`, and the same composite must
// also appear in the stepper's `:id`, the `@click` payload and the script's
// `keyOf`. A NAMED method makes the rule a single definition:
// `key="methods.cartKey"` (bare) — the item is passed as the method's first
// author argument (`cartKey(c, line)` — ctx first). The explicit
// call form `key="methods.cartKey(line)"` needs no expansion and passes through.
// Both evaluators must therefore have `methods` in scope at the key site: the
// mount/item path maps `methods.` → `ctx.methods.`, the SSR module emits the
// wrapped methods as a local (see codegen-ssr.ts) — one grammar, two dialects.

/** `methods.<name>` as a bare (no-argument) reference. */
const bareMethodRef = /^methods\.([A-Za-z_$][\w$]*)$/

/**
 * Expand a `<For>` key expression for one loop: `methods.cartKey` (bare) becomes
 * `methods.cartKey(<itemName>)`; every other spelling — including the explicit
 * `methods.cartKey(line)` call and plain item expressions — passes through.
 *
 * @param keyRaw - The key attribute's expression (mustaches stripped)
 * @param itemName - The loop's item alias (`as="line"`)
 * @returns The key expression to compile in BOTH dialects
 */
export function expandItemKeyRef(keyRaw: string | null | undefined, itemName?: string): string {
  const raw = String(keyRaw ?? '').trim().replace(/^\{\{([\s\S]+)\}\}$/, '$1').trim()
  const bare = bareMethodRef.exec(raw)
  return bare ? `methods.${bare[1]}(${itemName || 'item'})` : raw
}
