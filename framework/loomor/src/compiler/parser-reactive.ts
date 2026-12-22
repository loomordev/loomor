/**
 * Reactive Expression Parser
 * Phase 1: Parse and analyze ALL reactive expressions at compile-time
 * 
 * Philosophy:
 * "Runtime is small, dumb, and predictable. Intelligence lives in the compiler."
 * 
 * This module:
 * 1. Extracts reactive dependencies from expressions
 * 2. Validates forbidden patterns (dynamic keys)
 * 3. Builds dependency graph for fine-grained updates
 * 
 * @module compiler/parser-reactive
 */

import { staticPiece } from './classStyle.js'
import { isForeignNamespace } from './dom-props.js'

/**
 * Extract reactive dependencies from any expression.
 * Supports: state.*, props.*, bridge.*
 * 
 * @param {string} expr - Expression to analyze
 * @param {object} options - Options
 * @param {boolean} options.validate - Throw on forbidden patterns
 * @returns {string[]} Array of dependencies (e.g., ['state.count', 'props.title'])
 */
export function extractDepsFromExpr(expr: any, options: any = {}) {
  if (!expr || typeof expr !== 'string') return []
  
  // Remove {{ }} wrappers if present
  const clean = expr.replace(/^\{\{|\}\}$/g, '').trim()
  
  // FORBID: Dynamic key access (state[key], props[dynamicKey])
  if (options.validate) {
    const dynamicKeyPattern = /(state|props|bridge)\[(?![0-9]+\])/
    if (dynamicKeyPattern.test(clean)) {
      throw new Error(
        `[Loomor] Dynamic key access is FORBIDDEN: "${expr}"\n` +
        `Reason: Compiler cannot analyze dependencies at compile-time.\n` +
        `Solution: Use computed properties or refactor data structure.\n` +
        `See: .kiro/specs/brief-rules/decisions/why-no-dynamic-keys.md`
      )
    }
  }
  
  // Extract all state.*, props.*, bridge.* references.
  // Bridge deps carry the state key too (declarative subscription):
  //   {{ bridge.cart.items }} → 'bridge.cart.items'  (subscribe key 'items')
  // A bare `bridge.cart` (no key) stays two-segment.
  // `bridge.cart.*` is the WHOLE-RECORD dep a keyless `get()` projects to
  // (parser-reactive's computed normalizer): the record itself is the source, so
  // the key segment may be the `*` wildcard (compiler/codegen-fine-grained
  // subscribes it with the bridge's own all-keys form).
  // REGEX NOTE: segments allow the hyphen too — bridge ids are kebab-case in file
  // 05 §1.1 (`gift-cards`), so `bridge.gift-cards.items` must report the FULL id
  // `bridge.gift-cards.items`, not stop at the first hyphen (the truncated
  // `bridge.gift` once subscribed the island to no bridge at all).
  const regex = /\b(state|props|bridge)\.([a-zA-Z_$][\w$-]*)(?:\.([a-zA-Z_$][\w$-]*|\*))?/g
  const matches: any[] = []
  let match
  
  while ((match = regex.exec(clean)) !== null) {
    const [full, kind, first, second] = match
    const isCall = clean[match.index + full.length] === '('
    // A third segment is a subscribable key only when it is not a method call
    // (`bridge.user.getName()` has no key, `bridge.cart.items` has key 'items').
    const fullPath = kind === 'bridge' && second && !isCall ? `${kind}.${first}.${second}` : `${kind}.${first}`
    matches.push(fullPath)
  }
  
  // `computed.x` is derived state: a template bound to it updates
  // when any of x's own dependencies change, so the reference expands to them.
  if (options.computed) {
    const computedRegex = /\bcomputed\.([A-Za-z_$][\w$]*)/g
    let computedMatch
    while ((computedMatch = computedRegex.exec(clean)) !== null) {
      matches.push(...expandComputedDeps(computedMatch[1], options.computed, new Set<any>()))
    }
  }
  
  // Deduplicate
  return [...new Set(matches)]
}

/**
 * Expand a computed name to the deps it transitively depends on.
 * A computed may read another computed; a cycle contributes nothing
 * beyond the deps already collected.
 *
 * @param {string} name - Computed property name
 * @param {object} computed - Map: computedName → deps
 * @param {Set<string>} seen - Names already expanded (cycle guard)
 * @returns {string[]} Underlying dependencies
 * @private
 */
function expandComputedDeps(name: any, computed: any, seen: any) {
  if (seen.has(name)) return []
  seen.add(name)
  const out: any[] = []
  for (const dep of computed[name] || []) {
    if (dep.startsWith('computed.')) out.push(...expandComputedDeps(dep.slice('computed.'.length), computed, seen))
    else out.push(dep)
  }
  return out
}

/**
 * Parse reactive expressions from entire AST.
 * Traverses AST and extracts all reactive bindings with their dependencies.
 * 
 * @param {object} ast - Template AST
 * @param {object} options - Options
 * @returns {object} { bindings: [], dependencies: {} }
 */
export function parseReactiveExpressions(ast: any, options: any = {}) {
  const result = {
    bindings: [] as any[],      // All bindings found
    dependencies: {}   // Map: dependency → bindings that use it
  }
  
  // IMPORTANT: Start traversal from root children, not root itself
  // This matches the path indexing used in codegen-mount
  if (ast.type === 'root' && ast.children) {
    for (let i = 0; i < ast.children.length; i++) {
      traverseAndExtract(ast.children[i], result, options, [i])
    }
  } else {
    traverseAndExtract(ast, result, options)
  }
  
  return result
}

/**
 * Traverse AST and extract reactive bindings.
 * @private
 */
function traverseAndExtract(node: any, result: any, options: any, path: any[] = []) {
  if (!node) return
  
  // Text interpolation: {{ state.count }}
  if (node.type === 'text' && node.value) {
    const hasInterpolation = /\{\{.*?\}\}/.test(node.value)
    if (hasInterpolation) {
      const deps = extractDepsFromExpr(node.value, options)
      if (deps.length > 0) {
        const binding = {
          type: 'text',
          deps,
          expr: node.value,
          path: [...path]
        }
        
        result.bindings.push(binding)
        
        // Add to dependency map
        for (const dep of deps) {
          if (!result.dependencies[dep]) {
            result.dependencies[dep] = []
          }
          result.dependencies[dep].push({ type: 'text', path: [...path] })
        }
      }
    }
  }
  
  // Element with reactive attributes
  if (node.type === 'element' && node.attrs) {
    const elementId = node.tag
    
    for (const [key, value] of Object.entries<any>(node.attrs)) {
      // Property binding: :value, :checked, :disabled, etc.
      if (key.startsWith(':') && key !== ':class' && key !== ':style') {
        const propName = key.slice(1)
        const expr = typeof value === 'object' ? (value as any).value : value
        const deps = extractDepsFromExpr(expr, options)
        
        if (deps.length > 0) {
          const binding = {
            type: 'property',
            element: elementId,
            prop: propName,
            deps,
            expr,
            path: [...path],
            // Carried into the update op: a FOREIGN element writes every binding as an
            // attribute (compiler/dom-props).
            foreign: isForeignNamespace(node.ns)
          }
          
          result.bindings.push(binding)
          
          for (const dep of deps) {
            if (!result.dependencies[dep]) {
              result.dependencies[dep] = []
            }
            result.dependencies[dep].push({
              type: 'property',
              element: elementId,
              prop: propName,
              path: [...path],
              foreign: isForeignNamespace(node.ns)
            })
          }
        }
      }
      
      // Class binding: :class
      if (key === ':class') {
        const expr = typeof value === 'object' ? (value as any).value : value
        const deps = extractDepsFromExpr(expr, options)
        
        if (deps.length > 0) {
          const binding = {
            type: 'class',
            element: elementId,
            deps,
            expr,
            // The static sibling is a PIECE of the value, not something the binding
            // replaces: an update that wrote only the bound names dropped
            // `class="card"` from the element on the first write.
            staticValue: staticPiece(node?.attrs, 'class'),
            path: [...path]
          }
          
          result.bindings.push(binding)
          
          for (const dep of deps) {
            if (!result.dependencies[dep]) {
              result.dependencies[dep] = []
            }
            result.dependencies[dep].push({
              type: 'class',
              element: elementId,
              path: [...path]
            })
          }
        }
      }
      
      // Style binding: :style
      if (key === ':style') {
        const expr = typeof value === 'object' ? (value as any).value : value
        const deps = extractDepsFromExpr(expr, options)
        
        if (deps.length > 0) {
          const binding = {
            type: 'style',
            element: elementId,
            deps,
            expr,
            staticValue: staticPiece(node?.attrs, 'style'),
            path: [...path]
          }
          
          result.bindings.push(binding)
          
          for (const dep of deps) {
            if (!result.dependencies[dep]) {
              result.dependencies[dep] = []
            }
            result.dependencies[dep].push({
              type: 'style',
              element: elementId,
              path: [...path]
            })
          }
        }
      }
      
      // Event binding: @click, @input, etc. (no dependencies, just track)
      if (key.startsWith('@')) {
        const eventName = key.slice(1)
        const handler = typeof value === 'object' ? (value as any).handler : value
        
        result.bindings.push({
          type: 'event',
          element: elementId,
          event: eventName,
          handler,
          deps: [] as any[], // Events don't have reactive deps
          path: [...path]
        })
      }
    }
  }
  
  // Conditional: <If cond="..."> (canonical) — the legacy spellings
  // `is` / `:is` are accepted too; both must agree with the SSR emitter
  // (codegen-ssr reads cond||is). Missing this symmetry was the P4 client gap.
  if (node.type === 'element' && node.tag === 'If' && node.attrs) {
    const condition = node.attrs.cond || node.attrs[':cond'] || node.attrs.is || node.attrs[':is']
    if (condition) {
      const expr = typeof condition === 'object' ? condition.value : condition
      const deps = extractDepsFromExpr(expr, options)
      
      if (deps.length > 0) {
        const binding = {
          type: 'conditional',
          deps,
          expr,
          path: [...path]
        }
        
        result.bindings.push(binding)
        
        for (const dep of deps) {
          if (!result.dependencies[dep]) {
            result.dependencies[dep] = []
          }
          result.dependencies[dep].push({
            type: 'conditional',
            path: [...path]
          })
        }
      }
    }
  }
  
  // Region: <Show when="…"> — the display toggle's condition.
  // The region is an anchor pair, not an element, so its dependency drives an
  // applyRegion op instead of an element assignment.
  if (node.type === 'element' && node.tag === 'Show' && node.attrs) {
    const when = node.attrs.when || node.attrs[':when']
    if (when) {
      const expr = typeof when === 'object' ? when.value : when
      const deps = extractDepsFromExpr(expr, options)
      if (deps.length > 0) {
        result.bindings.push({ type: 'show', deps, expr, path: [...path] })
        for (const dep of deps) {
          if (!result.dependencies[dep]) result.dependencies[dep] = []
          result.dependencies[dep].push({ type: 'show', path: [...path] })
        }
      }
    }
  }

  // Region: <Html value="…"> — raw insertion. The value is
  // re-materialized when it changes, so it registers like any other binding.
  if (node.type === 'element' && node.tag === 'Html' && node.attrs) {
    const raw = node.attrs.value || node.attrs[':value']
    if (raw) {
      const expr = typeof raw === 'object' ? raw.value : raw
      const deps = extractDepsFromExpr(expr, options)
      if (deps.length > 0) {
        result.bindings.push({ type: 'html', deps, expr, path: [...path] })
        for (const dep of deps) {
          if (!result.dependencies[dep]) result.dependencies[dep] = []
          result.dependencies[dep].push({ type: 'html', path: [...path] })
        }
      }
    }
  }

  // Loop: <For each="{{ state.items }}" as="item">
  if (node.type === 'element' && node.tag === 'For' && node.attrs) {
    const each = node.attrs.each || node.attrs[':each']
    if (each) {
      const expr = typeof each === 'object' ? each.value : each
      const deps = extractDepsFromExpr(expr, options)
      const key = node.attrs.key
      const as = node.attrs.as
      
      if (deps.length > 0) {
        const binding = {
          type: 'loop',
          deps,
          expr,
          itemName: as,
          keyExpr: key,
          path: [...path]
        }
        
        result.bindings.push(binding)
        
        for (const dep of deps) {
          if (!result.dependencies[dep]) {
            result.dependencies[dep] = []
          }
          result.dependencies[dep].push({
            type: 'loop',
            path: [...path]
          })
        }
      }
    }
  }
  
  // Recurse into children
  if (node.children && Array.isArray(node.children)) {
    for (let i = 0; i < node.children.length; i++) {
      traverseAndExtract(node.children[i], result, options, [...path, i])
    }
  }
}

/**
 * Every bridge id a body NAMES — `c.bridge('live')`, whatever it is done with afterwards.
 *
 * The one reader of that spelling, used as the fallback's index: a name found here with no
 * projected read beside it is a dependency the pattern-based normalizer missed (see
 * `extractComputedDeps`).
 *
 * @param {string} source - A computed body, comments already stripped
 * @returns {string[]} Ids in source order, deduplicated
 */
function bridgeNamesIn(source: string) {
  const ids: string[] = []
  for (const match of source.matchAll(/\bbridge\(\s*(['"`])([\w-]+)\1/g)) {
    if (match[2] && !ids.includes(match[2])) ids.push(match[2])
  }
  return ids
}

/**
 * Extract dependencies from computed properties in script.
 * Analyzes computed functions and extracts ctx.state.* references.
 * 
 * @param {string} script - Script content
 * @returns {object} Map: computedName → dependencies
 */
export function extractComputedDeps(script: any) {
  if (!script || typeof script !== 'string') return {}
  
  const computed: Record<string, any> = {}
  
  // Locate the computed block with a brace-balanced scan (regex breaks on
  // multi-line method bodies — the standard `computed: { name(ctx) { ... } }`
  // shape previously matched the method's closing brace as the block end).
  const computedIdx = script.search(/\bcomputed\s*:\s*\{/)
  if (computedIdx === -1) return {}
  const openIdx = script.indexOf('{', computedIdx)
  let depth = 0
  let end = -1
  for (let i = openIdx; i < script.length; i++) {
    if (script[i] === '{') depth++
    else if (script[i] === '}') {
      depth--
      if (depth === 0) { end = i; break }
    }
  }
  if (end === -1) return {}
  const computedBlock = script.slice(openIdx + 1, end)
  
  // Every documented authoring form, not just the method shorthand
  const bodies = splitComputedMembers(computedBlock)
  for (const name of Object.keys(bodies)) computed[name] = []
  
  // Resolve each body's deps. A computed may read another computed (§2.1), so the
  // map is rebuilt a few times: a forward reference settles on a later pass, and a
  // cycle contributes nothing (expandComputedDeps guards on `seen`).
  for (let pass = 0; pass < 3; pass++) {
    for (const [name, body] of Object.entries<any>(bodies)) {
      // Bodies read `c.state.x` / `ctx.state.x` — strip the ctx alias so the dep
      // extractor sees the plain `state.x` form it understands. The bridge reads are
      // then normalized to the sugar spelling: a computed that projects a bridge
      // (`c.bridge('catalog').get('items')`) must report `bridge.catalog.items`, or
      // the projection has no subscription at all and the UI freezes on the first
      // value it rendered (the functional form is the same dependency).
      // The TWO-STEP form is normalized too: a local alias the body binds once
      // (`const wallet = c.bridge('wallet'), then wallet.get('balance')`) projects
      // the same bridge — aliased `.get` calls report `bridge.<name>.<key>`.
      //
      // A KEYLESS `get()` — `c.bridge('taxonomy').get()`, or `record.get()` on the
      // alias — reads the WHOLE record, and projects to the whole-record dep
      // `bridge.<name>.*`. It used to project to NOTHING (the normalizer only knew
      // the keyed spellings), so the projection had no subscription at all and its
      // text froze on the value SSR painted while a neighbouring `<For>` stayed
      // live. The record IS the source of that read, so the dep names the record;
      // `*` is the key that means "every key", and the subscription emitter
      // subscribes it with the bridge's all-keys form.
      const source = stripComments(body)
      const aliases: Record<string, any> = {}
      for (const m of source.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(?:ctx|c)\.bridge\(\s*(['"`])([\w-]+)\2\s*\)/g)) {
        aliases[m[1]] = m[3]
      }
      let normalized = source
        .replace(/(?:ctx|c)\.(?=state\.|props\.|bridge\.|computed\.)/g, '')
        .replace(/\bbridge\(\s*(['"`])([\w-]+)\1\s*\)\.get\(\s*(['"`])([\w-]+)\3\s*\)/g,
          'bridge.$2.$4')
        .replace(/\bbridge\(\s*(['"`])([\w-]+)\1\s*\)\.get\(\s*\)/g,
          'bridge.$2.*')
      for (const [alias, bridgeName] of Object.entries<any>(aliases)) {
        // Escape $-regex dollars in the alias name before building the pattern.
        const aliasPattern = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        normalized = normalized.replace(
          new RegExp(`(?<![\\w.$])${aliasPattern}\\.get\\(\\s*(['"\`])([\\w-]+)\\1\\s*\\)`, 'g'),
          `bridge.${bridgeName}.$2`)
        // The alias's keyless form is the same whole-record read as the direct one.
        normalized = normalized.replace(
          new RegExp(`(?<![\\w.$])${aliasPattern}\\.get\\(\\s*\\)`, 'g'),
          `bridge.${bridgeName}.*`)
      }
      const read: any[] = extractDepsFromExpr(normalized, { computed })
      // A bridge the body NAMES but the normalized read did not project: every pattern
      // above needs the handle's read ATTACHED to the call (`c.bridge('x').get('y')`), and
      // a receiver can be any expression instead — `(c.state.live ? c.bridge('live') :
      // c.bridge('tape')).get('count')` is one a page really wrote. Its reads were lost
      // SILENTLY: the compiled `__computedDeps` named only the state key, so the region
      // painted the value SSR had rendered and then froze while the record moved under it
      // (report C17).
      //
      // The fallback is the WHOLE-RECORD dep for that id — the same `bridge.<id>.*` a
      // keyless `get()` projects — which is the conservative, correct subscription: it
      // over-subscribes at worst (the projection recomputes when any key of that record
      // moves, which is what "this body reads that bridge" means), and it can never leave
      // a named bridge with no subscription at all. The spelled-out keyed reads above are
      // untouched: a dep is only added for an id whose reads the normalizer MISSED.
      for (const named of bridgeNamesIn(source)) {
        const covered = read.some((dep: any) => typeof dep === 'string'
          && (dep === `bridge.${named}` || dep.startsWith(`bridge.${named}.`)))
        if (covered) continue
        read.push(`bridge.${named}.*`)
        console.warn(`[loomor] computed '${name}' reads bridge '${named}' in a form the keyed dependency `
          + `normalizer does not recognize (a conditional or parenthesized receiver, for example), so it `
          + `subscribes to the WHOLE record. Bind the handle once (\`const record = c.bridge('${named}')\`) `
          + `and read a key off it for a narrower subscription.`)
      }
      computed[name] = read
    }
  }
  
  return computed
}

/**
 * Expand an effect's authored `deps` into invalidation-registry keys.
 *
 * lets an effect depend on a computed NAME (`deps: ['total']`); the
 * registry keys on STATE keys (§5), so the name must resolve to the computed's
 * own source deps — the same expansion the binding graph performs. Review 06,
 * decision 3.
 *
 * Normalization to registry keys:
 *   'total'      → the computed's sources: `state.a` becomes 'a'; `bridge.x.y`
 *                  stays verbatim (bridge subscriptions dispatch by the full dep)
 *   'count'      → 'count' — a plain state key, authored unprefixed (§3.3)
 *   'state.x'    → 'x' — the state proxy dispatches by top-level key
 *   'bridge.x.y' → verbatim
 *   'props.*'    → dropped; props have no invalidation channel
 * A computed name that resolves to nothing (a constant, or a value read only
 * from undeclared sources) yields no keys — an effect on it can never fire,
 * exactly like the runtime path's own wiring.
 *
 * @param {string|string[]} deps - The authored dependency list
 * @param {object} [computedDeps] - The extractComputedDeps(script) map
 * @returns {string[]} Registry keys, in authored order, deduplicated
 */
export function expandEffectDeps(deps: any, computedDeps: any = {}) {
  const keys: any[] = []
  const seen = new Set<any>()
  const push = (key: any) => { if (!seen.has(key)) { seen.add(key); keys.push(key) } }
  const expandOne = (dep: any) => {
    if (typeof dep !== 'string' || dep === '') return
    if (dep.startsWith('state.')) { push(dep.slice(6).split('.')[0]); return }
    if (dep.startsWith('bridge.')) { push(dep); return }
    if (dep.startsWith('props.')) return
    if (dep in computedDeps) {
      for (const source of computedDeps[dep]) expandOne(source)
      return
    }
    push(dep)
  }
  for (const dep of Array.isArray(deps) ? deps : [deps]) expandOne(dep)
  return keys
}

/**
 * Blank out `//…` and `/*…*\/` comments, leaving string and template-literal
 * contents untouched.
 *
 * The dependency extractor is regex-based, so a commented-out read is not
 * "comment text" to it: a `// bridge.cart.items` note would subscribe the island
 * to a bridge it never declared and trip the membership guard in dev. Comments
 * are dropped BEFORE the deps are read, and a line break is kept in place of a
 * line comment so surrounding tokens never join.
 *
 * @param {string} source - A computed body (or any JS fragment)
 * @returns {string} The same fragment without comments
 * @private
 */
function stripComments(source: any) {
  if (!source || typeof source !== 'string') return source || ''
  let out = ''
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      const start = i
      i++
      while (i < source.length) {
        if (source[i] === '\\') { i += 2; continue }
        if (source[i] === ch) { i++; break }
        i++
      }
      out += source.slice(start, i)
      continue
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++
      out += '\n'
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      i = end === -1 ? source.length : end + 2
      out += ' '
      continue
    }
    out += ch
    i++
  }
  return out
}

/**
 * Split a computed block into `name → body source` pairs.
 * Supports every form documents:
 *   name(ctx) { … }            — method shorthand
 *   name: (ctx) => expr        — arrow, expression or block body
 *   name: ctx => expr          — arrow, single identifier
 *   name: function (ctx) { … } — function expression
 * Keys may be identifiers or string literals.
 *
 * @param {string} block - Text between the computed block's braces
 * @returns {Object<string,string>} computedName → body source
 * @private
 */
function splitComputedMembers(block: any) {
  const members: Record<string, any> = {}
  let i = 0
  
  /**
   * Advance past a `//…` or `/*…*\/` comment starting at `i`.
   *
   * Comments are trivia INSIDE the computed block, so the splitter must see
   * through them. Otherwise the hand-rolled name scanner read the comment text as
   * a member name (the word before its first `:` won), which silently registered a
   * computed under the wrong key and left the real one with NO dependencies — the
   * bound UI froze on its first value.
   * @returns {boolean} Whether a comment was skipped.
   * @private
   */
  const skipComment = () => {
    if (block[i] !== '/') return false
    if (block[i + 1] === '/') {
      while (i < block.length && block[i] !== '\n') i++
      return true
    }
    if (block[i + 1] === '*') {
      const end = block.indexOf('*/', i + 2)
      i = end === -1 ? block.length : end + 2
      return true
    }
    return false // a lone '/' (a regex literal, say) is not a comment
  }
  const skipTrivia = () => {
    for (;;) {
      while (i < block.length && /[\s,]/.test(block[i])) i++
      if (!skipComment()) return
    }
  }
  const skipString = (quote: any) => {
    i++
    while (i < block.length) {
      if (block[i] === '\\') { i += 2; continue }
      if (block[i] === quote) { i++; return }
      i++
    }
  }
  /** Consume a balanced group; returns its inner text. */
  const readBalanced = (open: any, close: any) => {
    const start = i
    let d = 0
    while (i < block.length) {
      const ch = block[i]
      if (ch === '/' && skipComment()) continue
      if (ch === '"' || ch === "'" || ch === '`') { skipString(ch); continue }
      if (ch === open) d++
      else if (ch === close) {
        d--
        if (d === 0) { const inner = block.slice(start + 1, i); i++; return inner }
      }
      i++
    }
    return block.slice(start + 1)
  }
  /** Read a name (identifier or quoted); returns it, or null when none is here. */
  const readName = () => {
    const quoted = /^(['"])([\s\S]*?)\1/.exec(block.slice(i))
    if (quoted) { i += quoted[0].length; return quoted[2] }
    const plain = /^[A-Za-z_$][\w$]*/.exec(block.slice(i))
    if (plain) { i += plain[0].length; return plain[0] }
    return null
  }
  /** Expression body: read to the next top-level `,` or the block's end. */
  const readExpression = () => {
    const start = i
    let d = 0
    while (i < block.length) {
      const ch = block[i]
      if (ch === '/' && skipComment()) continue
      if (ch === '"' || ch === "'" || ch === '`') { skipString(ch); continue }
      if (ch === '(' || ch === '[' || ch === '{') d++
      else if (ch === ')' || ch === ']' || ch === '}') { if (d === 0) break; d-- }
      else if (ch === ',' && d === 0) break
      i++
    }
    return block.slice(start, i)
  }
  
  /**
   * Skip a TypeScript return-type annotation so a typed member parses exactly like
   * an untyped one. Types are erased before the browser sees the code, but this
   * splitter reads the raw `<Script lang="ts">` text — without it,
   * `summary(c: Ctx): string { … }` matched no member shape, its dependencies came
   * back empty, and every template read of that computed froze at the value the
   * server had rendered.
   *
   * `{` is either the member body or an object type; an object type is balanced and
   * followed by the body, a body is not. Inside a function type
   * (`(c: Ctx) => void`) the arrow belongs to the TYPE, so `stopAtArrow` tells the
   * scanner which arrow ends the annotation.
   * @param {boolean} stopAtArrow - True for `name: (args): T => …`, where the next
   *   `=>` is the member's own arrow.
   * @returns {boolean} Whether an annotation was present and consumed.
   * @private
   */
  const skipTypeAnnotation = (stopAtArrow: any = false) => {
    if (block[i] !== ':') return false
    i++
    skipTrivia()
    let depth = 0
    while (i < block.length) {
      const ch = block[i]
      if (ch === '/' && skipComment()) continue
      if (ch === '"' || ch === "'" || ch === '`') { skipString(ch); continue }
      if (ch === '(' || ch === '[' || ch === '<') { depth++; i++; continue }
      if (ch === ')' || ch === ']' || ch === '>') { if (depth > 0) depth--; i++; continue }
      if (depth === 0 && ch === '=' && block[i + 1] === '>') {
        if (stopAtArrow) return true
        i += 2 // the arrow of a function TYPE — keep reading the return type
        skipTrivia()
        continue
      }
      if (depth === 0 && ch === '{') {
        const typeStart = i
        readBalanced('{', '}')
        const afterType = i
        skipTrivia()
        if (block[i] === '{') { i = afterType; return true } // it was an object type
        i = typeStart // it was the body after all
        return true
      }
      i++
    }
    return true
  }

  while (i < block.length) {
    skipTrivia()
    if (i >= block.length) break
    const name = readName()
    if (name === null) { i++; continue } // unknown token — resync
    skipTrivia()
    if (block[i] === '<') { readBalanced('<', '>') } // method generics: `name<T>(…)`
    skipTrivia()
    if (block[i] === '(') {
      readBalanced('(', ')') // method arguments
      skipTrivia()
      skipTypeAnnotation() // `): T {` — the annotation sits between args and body
      skipTrivia()
      if (block[i] === '{') { members[name] = readBalanced('{', '}'); continue }
      i++ // not a method shape — skip the token and resync
      continue
    }
    if (block[i] !== ':') { i++; continue }
    i++
    skipTrivia()
    if (block.slice(i, i + 6) === 'async ') { i += 6; skipTrivia() }
    if (block.slice(i, i + 8) === 'function') {
      i += 8
      skipTrivia()
      if (/^[A-Za-z_$][\w$]*/.test(block.slice(i))) readName() // optional fn name
      skipTrivia()
      if (block[i] === '(') readBalanced('(', ')')
      skipTrivia()
      skipTypeAnnotation() // `function (c: Ctx): T {`
      skipTrivia()
      members[name] = block[i] === '{' ? readBalanced('{', '}') : readExpression()
      continue
    }
    // Arrow forms: (args) => … | arg => …
    //
    // A bare identifier is a parameter ONLY when an arrow follows it. It used to be
    // consumed unconditionally, so a PLAIN value whose first token is a name
    // (`total: state.a + 1` — a documented form) lost that name and the
    // scanner recorded `.a + 1`: a member with no dependencies at all. Its getter then
    // never went dirty and the bound UI froze on the number the server had rendered.
    const valueStart = i
    if (block[i] === '(') {
      readBalanced('(', ')')
      skipTrivia()
    } else if (/^[A-Za-z_$][\w$]*/.test(block.slice(i))) {
      readName()
      skipTrivia()
    }
    skipTypeAnnotation(true) // `(c: Ctx): T => …`
    skipTrivia()
    if (block.slice(i, i + 2) === '=>') {
      i += 2
      skipTrivia()
      members[name] = block[i] === '{' ? readBalanced('{', '}') : readExpression()
      continue
    }
    // Not an arrow: whatever was consumed above belongs to the VALUE (`(a + b) / 2`
    // too), so read from its first token rather than from the middle of it.
    i = valueStart
    members[name] = readExpression()
  }
  
  return members
}

/**
 * Validate that computed properties are pure (no side effects).
 * Checks for forbidden patterns: await, fetch, localStorage, etc.
 * 
 * @param {string} script - Script content
 * @throws {Error} If impure computed detected
 */
export function validateComputedPurity(script: any) {
  if (!script) return
  
  const computedMatch = script.match(/computed\s*:\s*\{([^}]+(?:\{[^}]*\}[^}]*)*)\}/s)
  if (!computedMatch) return
  
  const computedBlock = computedMatch[1]
  
  // Forbidden patterns in computed properties
  const forbiddenPatterns = [
    { pattern: /\bawait\b/, name: 'async/await' },
    { pattern: /\bfetch\b/, name: 'fetch()' },
    { pattern: /\blocalStorage\b/, name: 'localStorage' },
    { pattern: /\bsessionStorage\b/, name: 'sessionStorage' },
    { pattern: /\bsetTimeout\b/, name: 'setTimeout()' },
    { pattern: /\bsetInterval\b/, name: 'setInterval()' },
    { pattern: /\.then\(/, name: 'Promise.then()' },
    { pattern: /\bconsole\.(log|warn|error)/, name: 'console.*' },
  ]
  
  for (const { pattern, name } of forbiddenPatterns) {
    if (pattern.test(computedBlock)) {
      throw new Error(
        `[Loomor] Computed properties must be PURE (no side effects)\n` +
        `Found: ${name} in computed block\n` +
        `Solution: Move side effects to effects block\n` +
        `See: .kiro/specs/brief-rules/runtime/reactivity.md (Rule 4)`
      )
    }
  }
}

/**
 * Check if loop requires key attribute.
 * Key is required if loop body contains:
 * - Input elements with :value binding
 * - Elements with local state (focus, scroll)
 * 
 * @param {object} node - For loop node
 * @returns {boolean} True if key required
 */
export function checkLoopKeyRequirement(node: any) {
  if (!node || node.tag !== 'For') return false
  
  // Check if key is present
  const hasKey = !!node.attrs?.key
  
  // Check if loop body has interactive elements
  const hasInteractive = hasInteractiveElements(node)
  
  if (hasInteractive && !hasKey) {
    return {
      required: true,
      reason: 'Loop contains interactive elements (inputs, state) - key is required to preserve element identity'
    }
  }
  
  return { required: false }
}

/**
 * Check if node tree contains interactive elements.
 * @private
 */
function hasInteractiveElements(node: any) {
  if (!node) return false
  
  // Input with :value
  if (node.tag === 'input' && node.attrs?.[':value']) {
    return true
  }
  
  // Textarea with :value
  if (node.tag === 'textarea' && node.attrs?.[':value']) {
    return true
  }
  
  // Elements with :checked (checkbox, radio)
  if (node.attrs?.[':checked']) {
    return true
  }
  
  // Nested <If> or <For> (stateful)
  if (node.tag === 'If' || node.tag === 'For') {
    return true
  }
  
  // Recurse
  if (node.children && Array.isArray(node.children)) {
    for (const child of node.children) {
      if (hasInteractiveElements(child)) return true
    }
  }
  
  return false
}

/**
 * Build complete dependency graph from AST and script.
 * Combines template bindings and computed dependencies.
 * 
 * @param {object} ast - Template AST
 * @param {string} script - Script content
 * @param {object} options - Options
 * @returns {object} Complete dependency graph
 */
export function buildDependencyGraph(ast: any, script = '', options: any = {}) {
  // Computed first: a template reference to `computed.x` depends on whatever x
  // itself depends on, so the map must exist before the template is parsed.
  const computedDeps = extractComputedDeps(script)
  
  // Parse template expressions (computed refs expand to their underlying deps)
  const templateResult = parseReactiveExpressions(ast, { ...options, computed: computedDeps })
  
  // Validate computed purity
  if (options.validate) {
    validateComputedPurity(script)
  }
  
  // Combine into complete graph
  const graph = {
    // All bindings from template
    bindings: templateResult.bindings,
    
    // Dependency map: state.key → [bindings]
    dependencies: templateResult.dependencies,
    
    // Computed properties: name → [dependencies]
    computed: computedDeps,
    
    // Metadata
    stats: {
      totalBindings: templateResult.bindings.length,
      stateKeys: Object.keys(templateResult.dependencies).filter(k => k.startsWith('state.')),
      propsKeys: Object.keys(templateResult.dependencies).filter(k => k.startsWith('props.')),
      bridgeKeys: Object.keys(templateResult.dependencies).filter(k => k.startsWith('bridge.')),
      computedCount: Object.keys(computedDeps).length
    }
  }
  
  return graph
}

/**
 * Pretty-print dependency graph for debugging.
 * @param {object} graph - Dependency graph
 * @returns {string} Formatted output
 */
export function printDependencyGraph(graph: any) {
  let output = '\n=== Dependency Graph ===\n\n'
  
  output += `Total Bindings: ${graph.stats.totalBindings}\n`
  output += `State Keys: ${graph.stats.stateKeys.length}\n`
  output += `Props Keys: ${graph.stats.propsKeys.length}\n`
  output += `Computed: ${graph.stats.computedCount}\n\n`
  
  output += '--- State Dependencies ---\n'
  for (const [key, bindings] of Object.entries<any>(graph.dependencies)) {
    if (key.startsWith('state.')) {
      output += `${key}:\n`
      for (const binding of bindings) {
        output += `  - ${binding.type}`
        if (binding.element) output += ` on <${binding.element}>`
        if (binding.prop) output += ` [${binding.prop}]`
        output += '\n'
      }
    }
  }
  
  if (Object.keys(graph.computed).length > 0) {
    output += '\n--- Computed Dependencies ---\n'
    for (const [name, deps] of Object.entries<any>(graph.computed)) {
      output += `${name}: [${deps.join(', ')}]\n`
    }
  }
  
  return output
}
