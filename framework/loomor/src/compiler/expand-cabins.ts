/**
 * Cabin inlining — an AST pre-pass.
 *
 * A Cabin is a reusable UI unit with **no lifecycle and no registry**: it is
 * inlined into its host island at COMPILE TIME. Doing that as a pre-pass — before
 * bindings are analyzed, references tracked and code generated — is what keeps
 * the SSR and client emitters in lockstep: both then walk one ordinary tree, so
 * the ref handles (`data-loomor-ref`), the loop anchors and the item-adoption
 * stamps (`data-loomor-item` / `data-loomor-iref`) are computed from the same
 * node paths. Hydration therefore adopts cabin content exactly like hand-written
 * markup.
 *
 * Prop passing: the usage site passes values —
 *
 *   <Cabin name="PriceTag" :price="item.price" currency="USD" />
 *
 * and the cabin template reads them by name (`{{ price.toLocaleString() }}`).
 * The pass substitutes each prop reference with the caller's expression, so a
 * prop is evaluated at the call site in the caller's scope (a loop variable
 * included) at every read — exactly the value the SSR emitter binds. Static
 * attributes stay literal strings.
 *
 * Slot projection: a `<Slot name>` in the cabin template is filled
 * from the USAGE's own children, at compile time:
 *
 *   <Cabin name="Button" tone="primary">
 *     <Template #label><b>{{ state.word }}</b></Template>
 *   </Cabin>
 *
 * The provided nodes are spliced in AFTER the cabin's own prop substitution, so a
 * provided slot reads the CALLER's scope (the same island, loop variables
 * included) while the cabin's fallback children read the cabin's props. This is
 * still a compile-time include: no lifecycle, registry, runtime slot function or
 * ownership boundary is created — the flat tree the generators see is exactly the
 * same as if the author had written the slot markup by hand.
 *
 * Deliberate limits (compile-time, never silent):
 * - a missing cabin source is a compile error naming the cabin;
 * - a prop name is substituted as a whole identifier; a name that appears as a
 *   property of another object (`other.price`) or inside a string literal is
 *   left alone;
 * - a slot name must be a static literal; two templates with one name and a
 *   `<Slot>` nested inside provided slot content are compile errors;
 * - `<Cabin>` carries no event of its own (handlers live in the cabin template
 *   and resolve to the host island's handlers, — no implicit plumbing).
 *
 * @module compiler/expand-cabins
 */
import { parseFileBlocks, parseTemplate } from './parser.js'
import { NS_MATHML, NS_SVG } from './dom-props.js'
import { EXPRESSION_SLOTS } from './validator.js'

/** Attr value accessor — the parser stores `:x`/`@x` as wrapper objects. @private */
function attrValue(raw: any) {
  if (raw && typeof raw === 'object') {
    if (raw.handler !== undefined) return raw.handler
    return raw.value ?? ''
  }
  return raw
}

/** Last non-whitespace character of a partially built string. @private */
function lastSignificant(text: any) {
  for (let i = text.length - 1; i >= 0; i--) {
    if (!/\s/.test(text[i])) return text[i]
  }
  return ''
}

/**
 * Substitute prop references inside one expression/attribute string.
 *
 * String literals are copied verbatim (so `{{ item.done ? 'done' : '' }}` keeps
 * its literal), and an identifier that follows a `.` is a property name, not a
 * prop reference. Everything else that matches a prop name is replaced by the
 * caller's expression, parenthesized to keep the surrounding precedence.
 *
 * @param {string} source - Expression text as written in the cabin template
 * @param {Object<string,string>} propMap - Prop name → caller-side expression
 * @param {object} [options]
 * @param {boolean} [options.wrap=true] - Parenthesize each substituted expression.
 *   Expression positions need the parens for precedence; a HANDLER position must
 *   not have them — a handler is a name or a call, and `(openDetails)(id)` is
 *   neither (it would be evaluated once at bind time instead of on click). So a
 *   cabin can receive the host's handler NAME as a prop (`:press="openDetails"`)
 *   and use it as `@click="press(action)"`.
 * @returns {string} Rewritten expression text
 */
export function substituteProps(source: any, propMap: any, { wrap = true } = {}) {
  if (typeof source !== 'string' || source.length === 0) return source
  const names = Object.keys(propMap || {})
  if (names.length === 0) return source

  let out = ''
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      out += ch
      i++
      while (i < source.length) {
        if (source[i] === '\\') { out += source[i] + (source[i + 1] ?? ''); i += 2; continue }
        out += source[i]
        if (source[i] === quote) { i++; break }
        i++
      }
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i
      while (j < source.length && /[\w$]/.test(source[j])) j++
      const word = source.slice(i, j)
      out += (propMap[word] !== undefined && lastSignificant(out) !== '.')
        ? (wrap ? `(${propMap[word]})` : propMap[word])
        : word
      i = j
      continue
    }
    out += ch
    i++
  }
  return out
}

/**
 * Is this attribute's value a bare expression (no literal text around it)?
 *
 * The table is the VALIDATOR's (`EXPRESSION_SLOTS`), not a local
 * list of names: a cabin prop read through an expression slot must be substituted
 * wherever the compiler treats that slot as code. `each`/`cond`/`is`/`key` were the
 * only names here, so `<Show when="done">` inside a cabin kept the literal word
 * `done` and the page died on `done is not defined` — in the USING feature, not in
 * the cabin.
 *
 * It is TAG-SCOPED on purpose: `<Switch value="…">` is an expression while
 * `<option value="…">` is text, so a cabin prop named `value` must be substituted
 * in the first and left alone in the second. `is` is the legacy spelling `<If>`
 * still accepts (codegen reads `cond` then `is`), which is why it is not in the
 * validator table but is still an expression here.
 *
 * A plain attribute is markup — only its `{{ … }}` spans are expressions.
 * @private
 */
const isExpressionSlot = (tag: any, key: any) => key === 'is' || (EXPRESSION_SLOTS[tag] || []).includes(key)

/** Substitute inside the `{{ … }}` spans of a mixed text/markup string. @private */
function substituteInterpolations(text: any, propMap: any) {
  return String(text).replace(/\{\{([\s\S]*?)\}\}/g, (_, expr) => `{{${substituteProps(expr, propMap)}}}`)
}

/** Rewrite every expression-bearing string of one node in place. @private */
function substituteNode(node: any, propMap: any) {
  if (!node || typeof node !== 'object') return node

  if (node.type === 'text') {
    // Literal text is markup (a table row reading `product` is a word, not a prop).
    if (typeof node.value === 'string') node.value = substituteInterpolations(node.value, propMap)
    return node
  }

  if (node.attrs) {
    for (const key of Object.keys(node.attrs)) {
      // `as` names a loop variable, `name` names the cabin — never expressions.
      if (key === 'as' || key === 'name') continue
      const raw = node.attrs[key]
      if (raw && typeof raw === 'object') {
        // `:prop` / `@handler` — the value IS the expression. A handler keeps its
        // substituted name unwrapped so it still resolves as a handler (see
        // substituteProps).
        if (raw.handler !== undefined) raw.handler = substituteProps(String(raw.handler), propMap, { wrap: false })
        else if (raw.value !== undefined) raw.value = substituteProps(String(raw.value), propMap)
      } else if (key.startsWith('@')) {
        node.attrs[key] = substituteProps(String(raw), propMap, { wrap: false })
      } else if (key.startsWith(':') || isExpressionSlot(node.tag, key)) {
        node.attrs[key] = substituteProps(String(raw), propMap)
      } else {
        node.attrs[key] = substituteInterpolations(String(raw), propMap)
      }
    }
  }
  return node
}

/** Rewrite props through a whole subtree (used for the cabin's own template). @private */
function substituteTree(node: any, propMap: any) {
  substituteNode(node, propMap)
  for (const child of node.children || []) substituteTree(child, propMap)
  return node
}

/** Deep-copy an AST node (slot content can be projected into more than one Slot). @private */
function cloneNode(node: any): any {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(cloneNode)
  const out: any = {}
  for (const key of Object.keys(node)) out[key] = cloneNode(node[key])
  return out
}

/** The `#name` marker of a `<Template>` child, or null. @private */
function slotNameOf(node: any) {
  if (!node || node.type !== 'element' || node.tag !== 'Template' || !node.attrs) return null
  const marker = Object.keys(node.attrs).find((key) => key.startsWith('#'))
  return marker ? marker.slice(1) || 'default' : null
}

/**
 * The slot content a `<Cabin>` usage provides: `<Template #name>` children by name,
 * any other child into the default slot. Duplicates fail loudly instead of one
 * silently winning (a compile-time include has no reason to guess).
 * @private
 */
function usageSlots(node: any, cabinName: any): Record<string, any[]> {
  const slots: Record<string, any[]> = {}
  for (const child of node.children || []) {
    if (!child) continue
    const named = slotNameOf(child)
    const name = named || 'default'
    if (Object.prototype.hasOwnProperty.call(slots, name)) {
      throw new Error(`[Loomor] cabin '${cabinName}': slot '${name}' is provided more than once`)
    }
    // A named Template is a wrapper, an unnamed one is just a body: both are unwrapped.
    slots[name] = child.type === 'element' && child.tag === 'Template'
      ? cloneNode(child.children || [])
      : [cloneNode(child)]
  }
  return slots
}

/**
 * Replace `<Slot>` placeholders in a cabin template with the usage's provided nodes.
 * A provided slot wins even when empty; a missing one keeps the Slot's own fallback
 * children. Provided content may not contain another `<Slot>` (no nested projection).
 * @private
 */
function projectSlots(node: any, slots: Record<string, any[]>, cabinName: any): any {
  if (!node || !Array.isArray(node.children)) return node
  const out: any[] = []
  for (const child of node.children) {
    if (child && child.type === 'element' && child.tag === 'Slot') {
      const rawName = child.attrs?.name
      const name = rawName === undefined || rawName === '' ? 'default' : String(rawName).trim()
      if (rawName && typeof rawName === 'object') {
        throw new Error(`[Loomor] cabin '${cabinName}': <Slot name> must be a static name, not a binding`)
      }
      const provided = slots[name]
      if (provided !== undefined) {
        const nested = provided.some((slotNode: any) => containsSlot(slotNode))
        if (nested) {
          throw new Error(`[Loomor] cabin '${cabinName}': slot '${name}' must not contain <Slot> — a Slot cannot be nested`)
        }
        out.push(...cloneNode(provided))
        continue
      }
      out.push(child)
      continue
    }
    projectSlots(child, slots, cabinName)
    out.push(child)
  }
  node.children = out
  return node
}

/** Whether a subtree contains a `<Slot>` element. @private */
function containsSlot(node: any): boolean {
  if (!node || typeof node !== 'object') return false
  if (node.type === 'element' && node.tag === 'Slot') return true
  return (node.children || []).some((child: any) => containsSlot(child))
}

/** Resolve a cabin's source text: explicit map first, then the build-tool hook. @private */
function resolveSource(name: any, options: any) {
  const source = options.cabins?.[name]
  if (source) return source
  if (typeof options.cabinResolver === 'function') {
    const viaHook = options.cabinResolver(name)
    if (viaHook) return viaHook
  }
  return null
}

/**
 * Expand one `<Cabin>` usage into the cabin template's own nodes.
 * @private
 */
function expandUsage(node: any, options: any, stack: any) {
  const name = String(attrValue(node.attrs?.name) || '').trim()
  if (!name) {
    throw new Error('[Loomor] <Cabin> requires a name attribute')
  }
  if (stack.includes(name)) {
    throw new Error(`[Loomor] cabin '${name}' includes itself (${[...stack, name].join(' → ')}) — cabin nesting must be acyclic`)
  }
  const source = resolveSource(name, options)
  if (!source) {
    throw new Error(`[Loomor] cabin '${name}' source not provided — pass { cabins: { ${name}: source } } to compileIslandFile/renderIslandSSR`)
  }

  const blocks = parseFileBlocks(source, `${name}.cabin.loomor`)
  if (!blocks.isCabin) {
    throw new Error(`[Loomor] cabin '${name}' is not a <Cabin> definition (${name}.cabin.loomor must be rooted in <Cabin><Template>…)`)
  }

  // Caller-side values: bound props keep their expression, static ones are literals.
  const propMap: Record<string, any> = {}
  for (const [key, raw] of Object.entries<any>(node.attrs || {})) {
    if (key === 'name' || key.startsWith('@')) continue
    const value = String(attrValue(raw)).trim()
    if (key.startsWith(':')) propMap[key.slice(1)] = value
    else propMap[key] = JSON.stringify(value)
  }
  // An attribute NAME is written in kebab-case (`:room-id="room.id"`) while the cabin
  // reads a JavaScript IDENTIFIER (`{{ roomId }}`), and substitution is name-for-name:
  // the kebab key matched nothing a template could write, so the prop was silently
  // unread and the render died on a bare `roomId` (`ReferenceError`) with the compiler
  // green — measured on a field project, where a row component's `:room-id` was the
  // only way to pass the id. Every kebab key is therefore ALSO bound under its
  // camelCase spelling; an exact key wins over the alias it would generate.
  for (const key of Object.keys(propMap)) {
    const camel = key.replace(/-([a-z0-9])/g, (_match: any, ch: string) => ch.toUpperCase())
    if (camel !== key && propMap[camel] === undefined) propMap[camel] = propMap[key]
  }

  const templateAst = parseTemplate(blocks.template!.content, { file: `${name}.cabin.loomor` })
  // A position belongs to the file it was parsed from. These nodes came from the
  // CABIN file, so keeping their `line` would make a source map point at unrelated
  // lines of the host island (row 61). Dropping it leaves cabin markup unmapped —
  // the truth for a single-source map. Caller-provided slot nodes are spliced in
  // later and keep their island positions.
  dropForeignPositions(templateAst)
  // Order matters: the cabin's own expressions are rewritten with its props FIRST,
  // then the caller's slot nodes are spliced in untouched, so a provided slot reads
  // the caller's scope and never picks up a cabin prop of the same name.
  substituteTree(templateAst!, propMap)
  // The cabin's OWN nodes are marked before any caller slot is spliced in, so the
  // validator can tell a `<Field>` written in the cabin file apart from a field the
  // CALLER projected through a `<Slot>`: a cabin is stateless, so a field it owns would
  // write a state key of the host island nobody declared: E_COMPILE_CABIN_FIELD_ACCESS.
  // Slot nodes are the caller's and stay unmarked, which is the
  // supported shape — the island owns the field, the cabin only lays it out.
  markCabinOwned(templateAst!, name)
  projectSlots(templateAst!, usageSlots(node, name), name)
  expandTree(templateAst!, options, [...stack, name])
  return templateAst!.children || []
}

/**
 * Stamp a subtree with the cabin that owns it (`_cabinOwner`).
 *
 * The mark is metadata for the validator only: no code generator reads it, and an
 * element node carrying it still renders identically — which is the point, because
 * refusing the shape must not require a second rendering path.
 * @private
 */
function markCabinOwned(node: any, name: any) {
  if (!node || typeof node !== 'object') return node
  if (node.type === 'element' || node.type === 1) node._cabinOwner = name
  for (const child of node.children || []) markCabinOwned(child, name)
  return node
}

/**
 * Remove authored positions from a subtree that came from another file.
 * @private
 */
function dropForeignPositions(node: any) {
  if (!node || typeof node !== 'object') return node
  delete node.line
  delete node.column
  for (const child of node.children || []) dropForeignPositions(child)
  return node
}

/**
 * Give a cabin's nodes the namespace of the CALL SITE they were inlined into.
 *
 * A cabin file is parsed on its own, so its nodes know nothing about the `<svg>` or
 * `<math>` their caller put them inside — and the client CREATES every node with
 * `createElementNS(element.ns)` (`compiler/dom-props.ts`). Without this stamp an SVG
 * cabin produced `<g>` and `<rect>` in the HTML namespace: every attribute right, no
 * throw, nothing painted, `getBBox` missing (F5). An element that already carries its
 * own `ns` keeps it — a cabin's own nested `<svg>` supplies its subtree, and a
 * `<foreignObject>` hands HTML back to its children exactly as the parser does.
 * @private
 */
function stampNamespace(node: any, ns: any) {
  if (!node || typeof node !== 'object') return node
  if (ns !== NS_SVG && ns !== NS_MATHML) return node
  if (node.type === 'element' || node.type === 1) {
    if (!node.ns) node.ns = ns
    // The HTML re-entry boundary: children of <foreignObject> are HTML, so stamping them
    // would recreate the same defect one namespace over.
    if (node.tag === 'foreignObject') return node
  }
  for (const child of node.children || []) stampNamespace(child, ns)
  return node
}

/** Walk a subtree, replacing every `<Cabin>` usage with its expanded nodes. @private */
function expandTree(node: any, options: any, stack: any) {
  if (!node || !Array.isArray(node.children)) return node
  const out: any[] = []
  for (const child of node.children) {
    if (child && child.type === 'cabin') {
      const expanded = expandUsage(child, options, stack)
      for (const entry of expanded) stampNamespace(entry, node.ns)
      out.push(...expanded)
      continue
    }
    expandTree(child, options, stack)
    out.push(child)
  }
  node.children = out
  return node
}

/**
 * Inline every `<Cabin>` usage of a template AST.
 *
 * Runs inside `compilePipeline` after validation, so the validators still see
 * the author's own template (cabin usage rules are checked there) while every
 * code generator sees one flat tree.
 *
 * @param {object} ast - Template AST from parseTemplate
 * @param {object} [options]
 * @param {Object<string,string>} [options.cabins] - Cabin name → `.cabin.loomor` source
 * @param {(name: string) => string|null} [options.cabinResolver] - Build-tool hook
 * @returns {object} The same AST, with cabins inlined
 */
export function expandCabins(ast: any, options: any = {}) {
  return expandTree(ast, options, [])
}