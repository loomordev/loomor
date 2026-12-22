/**
 * Tag lowering — the compiler pre-pass that turns the catalogue's DECLARATIVE
 * tags into the platform's own primitives.
 *
 * The platform owns a small set of runtime primitives and the compiler owns the
 * intelligence, so a catalogue tag that means "a different shape of
 * the same thing" is lowered instead of teaching four generators a second
 * implementation of it:
 *
 *   <Switch value> + <Case match> + <Default>  →  a chain of <If>s
 *   <Await src> + arm templates                →  three <If>s over a status key
 *   <Text value>                               →  a text interpolation (or a literal)
 *   <Image …>                                  →  an <img> with the responsive plan
 *   <Sandbox name profile>                    →  a host <div data-loomor-sandbox …>
 *   <Form submit native …>                    →  a real <form>, prevented when it has a handler
 *   <Field name …>                            →  a real <input> (+ <label>) bound to state
 *
 * `<Sandbox>` lowers to one plain element with children, because that IS the capsule
 * host: both renderers already know how to build it, and the client entry
 * creates the capsule for every host it finds.
 *
 * What is NOT lowered: `<Show>`, `<Portal>`, `<ClientOnly>` and `<Html>`. Those are
 * not different spellings of an existing primitive — they are a display toggle, a
 * DOM move, a client-built region and a raw insertion — so they get their own
 * region machinery in the emitters (see reference-tracker's `regions`).
 *
 * The pre-pass runs AFTER validation (the validators must see the author's own tags) and AFTER `expandCabins`, so a lowered arm's content is
 * already a flat tree. Both generators then walk one lowered AST, which is why
 * their ref handles, anchors and loop stamps keep lining up.
 */

/** `<Case match="…">` words that are values, not identifiers. @private */
const LITERAL_WORDS = new Set(['true', 'false', 'null', 'undefined'])

/** `<Image>` attributes that are NOT forwarded to the `<img>`. */
const IMAGE_DROPPED = new Set(['priority', 'quality', 'format'])

/** `<Form>` attributes consumed by lowering; never forwarded to the `<form>`. */
const FORM_CONSUMED = new Set(['submit', 'native'])

/** `<Field>` attributes consumed by lowering; never forwarded to the `<input>`. */
const FIELD_CONSUMED = new Set(['name', 'label', 'state', 'write', ':write'])

/**
 * The width ladder a generated `srcset` covers. Without a build-time image
 * optimizer the recipe is a query hint on the authored source (`?w=<n>`) — the
 * declared widths describe the intended variants, the bytes come from `src`, and
 * swapping in a real optimizer means teaching `responsiveSource()` one URL shape.
 * @private
 */
const IMAGE_LADDER = [640, 960, 1280]

/** Rooted spellings that make an attribute value an EXPRESSION rather than text. @private */
const ROOTED = /^(state|props|computed|bridge|methods|handlers|item|row|_[a-zA-Z])[.\[]/

/** The raw attribute value of a node (`attrs` values are strings or `{ value }`). @private */
const attrOf = (node: any, key: any) => {
  const raw = node.attrs?.[key]
  if (raw === undefined || raw === null) return undefined
  return String(typeof raw === 'object' ? (raw.value ?? '') : raw)
}

/**
 * One `<Case match>` value, as an LDT expression.
 * @param {string|undefined} raw - The authored `match`/`when` value
 * @returns {string} An expression the generators can compile
 */
export function matchExpression(raw: any) {
  const value = String(raw ?? '').trim()
  if (!value) return 'undefined'
  if (LITERAL_WORDS.has(value)) return value
  if (/^-?\d+(\.\d+)?$/.test(value)) return value
  if (/^[\w-]+$/.test(value)) return JSON.stringify(value)
  return value
}

/**
 * Lower one template AST in place.
 *
 * @param {object} ast - Template AST (already cabin-expanded)
 * @param {{ name?: string }} [options] - The island's name; it salts `<Field>` ids
 * @returns {{ awaits: Array<{ key: string, src: string }>, fields: string[] }}
 *   Metadata the code generators need and the AST cannot carry: each `<Await>`'s
 *   source expression, and the state paths the `<Field>` tags bind (one entry per
 *   field; a non-empty list means the island needs the compiler-owned writer).
 */
export function lowerTags(ast: any, options: any = {}) {
  // The island's own name salts every control id. An `id` is unique per DOCUMENT,
  // and two islands on one page put two islands' fields in one DOM: without the salt
  // both emitted `id="f_email"`, so the second form's `<label for>` activated the
  // first form's control. The island name is the framework's unit of identity within
  // an origin, so it is the only salt both renderers can agree on
  // without coordination — the same island compiles the same id on both sides.
  const lowered = { awaits: [] as any[], fields: [] as string[], scope: fieldScope(options.name) }
  if (ast && typeof ast === 'object') {
    lowerList(ast.children, lowered)
  }
  return { awaits: lowered.awaits, fields: lowered.fields }
}

/* ── <For> multi-root items (hydration parity) ───────────── */

/**
 * Wrap every multi-root `<For>` item template in ONE synthetic root.
 *
 * The parity guard (the store-hydration-parity end-to-end run) caught the class:
 * SSR renders ALL of an item's root siblings ("<a>label</a><span>‹</span>" — the
 * Breadcrumb pattern), while the client's `renderLoopItem_*` could only return
 * ONE element and rendered just the first root — the separator silently vanished
 * on hydration and every breadcrumb on every route flickered.
 *
 * The reconciler's item identity is one ELEMENT (insert/remove/`data-loomor-item`
 * stamp), so the coherent lowering is one root: the wrapper carries
 * `display: contents`, which is layout-transparent — server markup and hydrated
 * DOM both keep the authored inline flow, and the item plan/iref handles keep
 * lining up because BOTH generators walk the same lowered tree.
 *
 * Runs after `lowerTags` and before analysis/codegen, so reference-tracker's
 * `itemTemplate`, the SSR stamps and the client item renderer all see the wrap.
 *
 * @param {object} ast - The template AST root
 * @returns {object} The same AST, with multi-root <For> items wrapped
 */
export function wrapLoopItemRoots(ast: any) {
  if (ast && typeof ast === 'object' && Array.isArray(ast.children)) {
    wrapList(ast.children)
  }
  return ast
}

/**
 * Tags whose body is a REGION or GROUP, not an element. As an item root they make the
 * client's `renderLoopItem_*` return a DocumentFragment (the region's comment anchors,
 * or the group's children), and the reconciler's item identity is one ELEMENT — so
 * `items.set(key, { element: fragment })` left a row that could not be removed:
 * `element.remove is not a function` on the first delete/toggle, after the server had
 * rendered the row perfectly (E-09, measured on `/cart`'s cross-sell rail, whose row
 * root is a `<Show>`). `<If>` is here for the same reason: only the chosen arm exists,
 * so the row is built from a fragment.
 *
 * Post-`lowerTags` only these survive: `Switch`/`Case`/`Default`/`Await` are already
 * `<If>` chains, and `Cabin` has been inlined into the row's own roots.
 * @private
 */

import { isForeignNamespace, NS_MATHML, NS_SVG } from './dom-props.js'

const FRAGMENT_ITEM_ROOTS = new Set([
  'If', 'Show', 'Fragment', 'Slot', 'Portal', 'ClientOnly', 'Html', 'ErrorBoundary', 'Template',
])

/** Wrap one child list's <For> items (post-order: nested loops first). @private */
function wrapList(children: any) {
  if (!Array.isArray(children)) return
  for (const child of children) {
    if (child && typeof child === 'object' && Array.isArray(child.children)) wrapList(child.children)
  }
  for (const child of children) {
    if (!child || child.type !== 'element' || child.tag !== 'For') continue
    const significant = (child.children || []).filter((c: any) =>
      c && (c.type === 'element' || (c.type === 'text' && String(c.value ?? c.content ?? '').trim() !== '')))
    // Several roots and a region/group root are the same problem: the client cannot
    // hand the reconciler ONE element for the row. The layout-transparent root gives
    // the row the identity it needs (insert / remove / `data-loomor-item`) and keeps
    // both renderers on one tree.
    const fragmentRoot = significant.length === 1 && FRAGMENT_ITEM_ROOTS.has(significant[0].tag)
    if (significant.length <= 1 && !fragmentRoot) continue
    // The wrapper is the row's root, so it lives in the row's PARENT namespace: a row of
    // SVG shapes (`<For>` inside `<svg>`, its roots `<circle>`/`<g>`) needs an SVG group
    // and a row of MathML needs an `<mrow>`, because a `div` is not an element of either
    // namespace — the client would build an HTMLUnknownElement, outside the layout, and
    // the row would never paint. The namespace is the parser's (`element.ns`), and every
    // root of the row is a sibling, so they agree; a mixed list (an HTML parent whose
    // roots include an `<svg>`) keeps the HTML wrapper, which is right for that parent.
    const rowNs = significant.length > 0
        && significant.every((c: any) => c.type === 'element' && isForeignNamespace(c.ns))
      ? significant[0].ns
      : undefined
    child.children = [{
      type: 'element',
      tag: rowNs === NS_MATHML ? 'mrow' : rowNs === NS_SVG ? 'g' : 'div',
      // `display: contents` is how the HTML wrapper (a `div`) stops existing for layout, and
      // it is harmless on an SVG `<g>`. It is NOT harmless on a MathML `<mrow>`: MathML lays its
      // children out THROUGH that box, so removing the box leaves every item of the row 0x0 —
      // measured in the browser gate (`test:foreign-namespace`), where the row's `<mi>` had no
      // width at all. `<mrow>` is MathML's own neutral grouping element, so it needs no style.
      attrs: rowNs === NS_MATHML ? {} : { style: 'display: contents' },
      ...(rowNs === undefined ? {} : { ns: rowNs }),
      children: child.children,
      _loomor: 'loop-item-wrapper',
    }]
  }
}

/** Lower one child list, flattening every tag that expands to siblings. @private */
function lowerList(children: any, lowered: any) {
  if (!Array.isArray(children)) return
  const out: any[] = []
  for (const child of children) out.push(...lowerNode(child, lowered))
  children.length = 0
  children.push(...out)
}

/** Lower one node; everything it does not rewrite stays itself. @private */
function lowerNode(node: any, lowered: any) {
  if (!node || typeof node !== 'object') return [node]
  if (node.type !== 'element' && node.type !== 1) return [node]
  if (Array.isArray(node.children)) lowerList(node.children, lowered)
  if (node.tag === 'Switch') return switchArms(node)
  if (node.tag === 'Await') return awaitArms(node, lowered.awaits)
  if (node.tag === 'Text') return [textNode(node)]
  if (node.tag === 'Image') return [imageNode(node)]
  if (node.tag === 'Sandbox') return [sandboxNode(node)]
  if (node.tag === 'Form') return [formNode(node)]
  if (node.tag === 'Field') return [fieldNode(node, lowered)]
  return [node]
}

/* ── <Form> / <Field> ─────────────────────────────────────── */

/**
 * `<Form submit="subscribe" name="newsletter" class="card">` → `<form>` with the
 * author's handler bound as a PREVENTED submit event.
 *
 * The whole point is that this is a pure lowering onto the attribute an author would
 * write by hand — `<form @submit.prevent="handlers.subscribe()">` — so the platform
 * keeps every property it had (Enter-to-submit, implicit submission, constraint
 * validation, autofill, `FormData`) and the runtimes keep the one event path they
 * already implement. Nothing here is a wrapper element, and nothing is re-earned.
 *
 * `native` is the escape hatch: `submit` is dropped by the validator and the tag lowers
 * to the platform form with its `method`/`action`/`enctype` untouched, which is how a
 * no-JS POST (a service endpoint) and a GET navigation keep working through the tag.
 * @private
 */
function formNode(node: any) {
  const attrs = node.attrs || {}
  const out: Record<string, any> = {}
  for (const [key, value] of Object.entries<any>(attrs)) {
    if (FORM_CONSUMED.has(key)) continue
    out[key] = value
  }
  const submit = attrOf(node, 'submit')
  if (submit) {
    // Same shape the parser produces for an authored `@submit.prevent`: the modifier
    // lives in the VALUE, because it belongs to the binding and never to the event name.
    out['@submit'] = { event: true, handler: `handlers.${submit}()`, modifiers: ['prevent'] }
  }
  return {
    type: 'element',
    tag: 'form',
    attrs: out,
    children: node.children || [],
    _loomor: 'form',
    ...(node.loc ? { loc: node.loc } : {}),
  }
}

/**
 * The id-safe salt a generated `<Field>` id carries: the island's name.
 *
 * Empty when the caller named no island — `compileIslandFile`/`renderIslandSSR`
 * always name one, so the empty branch exists for direct `lowerTags` callers only.
 * @private
 */
function fieldScope(name: any) {
  const text = String(name ?? '').trim()
  return text === '' ? '' : text.replace(/[^A-Za-z0-9_-]+/g, '_')
}

/**
 * `<Field name="email" type="email" label="Email" required autocomplete="email" />`
 * → a real `<input>` (wrapped in a `<label for>` when the author named one) bound to
 * `state.email`.
 *
 * What the tag removes is the per-field prose an author writes today — `name`, the id
 * the label points at, `:value` and a writer — and what it must NOT remove is the
 * platform: every other attribute passes through verbatim, so `required`, `pattern`,
 * `autocomplete`, `inputmode` and a future HTML attribute keep working.
 *
 * The writer is compiler-owned (`__field`), the same technique `<Await>` uses for its
 * status key: a synthetic handler in the island's own table, injected by
 * `withFormWriter` in the compile pipeline. `write="…"` replaces it with the author's
 * own expression when a project wants to own the write — a LITERAL, because the event is
 * bound at compile time (`:write` and an authored `@input` are refused as a second owner,
 * `E_COMPILE_FIELD_WRITE`).
 * @private
 */
function fieldNode(node: any, lowered: any) {
  const attrs = node.attrs || {}
  const name = String(attrOf(node, 'name') ?? '')
  const scope = String(attrOf(node, 'state') ?? '').trim()
  const path = scope ? `${scope}.${name}` : name
  const type = String(attrOf(node, 'type') ?? 'text').trim().toLowerCase()
  const radioValue = attrOf(node, 'value')
  const label = attrOf(node, 'label')
  const write = String(attrOf(node, 'write') ?? '').trim()
  // A stable id is what makes the generated `<label for>` work, and the island's name
  // keeps it unique across the page (`f_SignupForm_email`); a radio's id carries its
  // value too, because a group shares one `name`.
  const salt = lowered.scope ? `${lowered.scope}_` : ''
  const id = `f_${salt}${path.replace(/\./g, '_')}${type === 'radio' && radioValue !== undefined ? `_${String(radioValue).replace(/[^\w-]+/g, '_')}` : ''}`

  const input: Record<string, any> = { id, name }
  for (const [key, value] of Object.entries<any>(attrs)) {
    if (FIELD_CONSUMED.has(key)) continue
    if (key === 'value' || key === ':value') continue
    input[key] = value
  }
  if (write) {
    input['@input'] = { event: true, handler: write, modifiers: [] }
  } else {
    lowered.fields.push(path)
    input['@input'] = { event: true, handler: `handlers.__field('${path}', $event)`, modifiers: [] }
  }

  if (type === 'checkbox') {
    // `checked` is the state; `value` stays the PLATFORM's attribute, because that is
    // what the browser sends in `FormData` — the tag used to drop it and every
    // checkbox posted "on" regardless of the author's value.
    input[':checked'] = `state.${path}`
    if (attrs[':value'] !== undefined) input[':value'] = attrs[':value']
    else if (attrs.value !== undefined) input.value = String(attrOf(node, 'value'))
  } else if (type === 'radio') {
    input.value = radioValue === undefined ? '' : String(radioValue)
    input[':checked'] = `state.${path} === ${JSON.stringify(String(radioValue ?? ''))}`
  } else if (attrs[':value'] !== undefined) {
    // An expression binding always wins: it is the reactive spelling.
    input[':value'] = attrs[':value']
  } else if (attrs.value !== undefined) {
    // A literal initial value; the author opted out of the reactive binding (`:value`).
    input.value = String(attrOf(node, 'value'))
  } else {
    // `?? ''` keeps SSR and the mount path agreeing when the key is still undeclared:
    // the server drops a null attribute while the client would write the string
    // "undefined" into the control.
    input[':value'] = `state.${path} ?? ''`
  }

  const control = {
    type: 'element',
    tag: 'input',
    attrs: input,
    children: [] as any[],
    ...(node.loc ? { loc: node.loc } : {}),
  }
  if (label === undefined) return control
  return {
    type: 'element',
    tag: 'label',
    attrs: { for: id },
    children: [{ type: 'text', value: label }, control],
    _loomor: 'field-label',
    ...(node.loc ? { loc: node.loc } : {}),
  }
}

/* ── <Sandbox> ───────────────────────────────────────────────────────────── */

/**
 * `<Sandbox name profile lazy props>` → the capsule host.
 *
 * The host is a plain `<div>` carrying the capsule's identity as `data-loomor-sandbox*`
 * attributes, with the authored children inside as the placeholder the server ships
 * and the client adopts. Both renderers emit it as an ordinary element, so SSR and
 * the mount path produce the same markup by construction.
 *
 * The capsule's own data cannot live in the DOM: `props` is an INPUT to the capsule's
 * IO channel (a value, not an attribute) and `:props` is a live expression. Both are
 * carried on the node (`_loomor.sandbox`) for the client entry, which creates one
 * capsule per host and pushes the input.
 * @private
 */
function sandboxNode(node: any) {
  const attrs = node.attrs || {}
  const name = attrOf(node, 'name') || ''
  const profile = attrOf(node, 'profile') || 'generic'
  const lazy = 'lazy' in attrs && !/^false$/i.test(String(attrOf(node, 'lazy') ?? 'true'))
  const props = sandboxProps(attrs)

  return {
    type: 'element',
    tag: 'div',
    attrs: {
      'data-loomor-sandbox': name,
      'data-loomor-sandbox-profile': profile,
      ...(lazy ? { 'data-loomor-sandbox-lazy': 'true' } : {}),
    },
    children: node.children || [],
    _loomor: 'sandbox',
    sandbox: { name, profile, lazy, props },
    ...(node.loc ? { loc: node.loc } : {}),
  }
}

/**
 * The capsule's `props` input, as either a compile-time JSON literal or a live
 * expression (`:props`). The validator has already rejected anything else
 * (`E_COMPILE_SANDBOX_PROPS`); an unvalidated call drops what it cannot read rather
 * than emitting a broken module.
 * @private
 */
function sandboxProps(attrs: any): any {
  // `:props` (live) wins over `props` (a compile-time JSON literal).
  if (attrs[':props'] !== undefined) {
    const rawBound = typeof attrs[':props'] === 'object' ? attrs[':props'].value : attrs[':props']
    const expr = String(rawBound ?? '').trim()
    return expr ? { kind: 'binding', expr } : null
  }
  if (attrs.props === undefined) return null
  const raw = typeof attrs.props === 'object' ? attrs.props.value : attrs.props
  if (raw === undefined || raw === null) return null
  try {
    return { kind: 'literal', value: JSON.parse(String(raw)) }
  } catch (error) {
    return null
  }
}

/* ── <Switch> ───────────────────────────────────────────────────────────── */

/**
 * The `<If>` chain of one switch: the first matching arm wins, a `<Default>` takes
 * whatever is left, and anything after a `<Default>` can never match.
 *
 *   <Switch value="state.kind">
 *     <Case match="'a'">A</Case>
 *     <Case match="'b'">B</Case>
 *     <Default>D</Default>
 *   </Switch>
 *
 *   → <If cond="(state.kind) === ('a')">A</If>
 *     <If cond="!((state.kind) === ('a')) && (state.kind) === ('b')">B</If>
 *     <If cond="!((state.kind) === ('a')) && !((state.kind) === ('b'))">D</If>
 *
 * The negated prefix is what keeps the arms EXCLUSIVE: each `<If>` is an ordinary
 * branch that mounts, unmounts and reacts to its own dependencies on both paths,
 * so a switch to a new value swaps exactly one arm (a value that matches neither
 * case leaves the `<Default>` arm, and a switch with no default renders nothing).
 * @private
 */
function switchArms(node: any) {
  const value = String(attrOf(node, 'value') ?? attrOf(node, ':value') ?? 'undefined').trim()
  const arms = (node.children || []).filter((child: any) => child && child.type === 'element'
    && (child.tag === 'Case' || child.tag === 'Default'))
  const out: any[] = []
  const negated: any[] = []

  for (const arm of arms) {
    let condition
    if (arm.tag === 'Case') {
      const test = `(${value}) === (${matchExpression(attrOf(arm, 'match') ?? attrOf(arm, 'when'))})`
      condition = [...negated, test].join(' && ')
      negated.push(`!(${test})`)
    } else {
      condition = negated.length > 0 ? negated.join(' && ') : 'true'
      // A second Default (or any arm after one) is dead by definition.
      negated.push('!(true)')
    }
    out.push(branchNode(condition, arm.children || [], node))
  }

  return out
}

/* ── <Await> ──────────────────────────────────────────────────────────────── */

/**
 * The `<If>` set of one `<Await src>`: the arms are selected by
 * a compiler-owned status key, `state.__await_<path>`, which the generated client
 * sets when the source settles ('pending' → 'fulfilled' | 'rejected').
 *
 *   <Await src="methods.load()">
 *     <Template #pending>…</Template>
 *     <Template #fulfilled>…</Template>
 *     <Template #rejected>…</Template>
 *   </Await>
 *
 *   → <If cond="state.__await_0 !== 'fulfilled' && state.__await_0 !== 'rejected'">…
 *     <If cond="state.__await_0 === 'fulfilled'">…
 *     <If cond="state.__await_0 === 'rejected'">…
 *
 * `pending` is the NEGATED spelling (not `=== 'pending'`) on purpose: the server is
 * synchronous and never settles the source, so an unknown status must read as the
 * pending arm — which is also what SSR emits. The resolved VALUE is
 * not copied anywhere: an arm reads the same source the author rendered it from.
 * @private
 */
function awaitArms(node: any, awaits: any) {
  // The id is a DOCUMENT-ORDER counter, not an AST path: lowering flattens
  // siblings, so a path computed here would not survive the pass — while the
  // counter is the same in every generator and, being compiler-owned, never
  // collides with an author's state key.
  const key = `__await_${awaits.length}`
  const arms = (node.children || []).filter((child: any) => child && child.type === 'element'
    && child.tag === 'Template')
  const out: any[] = []
  for (const arm of arms) {
    const variant = Object.keys(arm.attrs || {}).find((name) => name.startsWith('#'))
    let condition
    if (variant === '#fulfilled') condition = `state.${key} === 'fulfilled'`
    else if (variant === '#rejected') condition = `state.${key} === 'rejected'`
    else if (variant === '#pending') condition = `state.${key} !== 'fulfilled' && state.${key} !== 'rejected'`
    else continue
    out.push(branchNode(condition, arm.children || [], node))
  }
  awaits.push({ key, src: String(attrOf(node, 'src') ?? '').trim() })
  return out
}

/* ── <Text> ───────────────────────────────────────────────────────────────── */

/**
 * `<Text value>` is a REACTIVE TEXT NODE: it lowers onto the
 * text run every other interpolation already uses — SSR escapes it, the client
 * binds it — so nothing new has to be taught about escaping, adoption or updates.
 * A plain word (`<Text value="Hi" />`) is a literal, not an identifier.
 * @private
 */
function textNode(node: any) {
  const value = String(attrOf(node, 'value') ?? attrOf(node, ':value') ?? '').trim()
  const isExpression = !!value && (ROOTED.test(value)
    || /^['"`\d(\[{]/.test(value)
    || /[.()[\]'"]/.test(value))
  return {
    type: 'text',
    value: isExpression ? `{{ ${value} }}` : value,
    ...(node.loc ? { loc: node.loc } : {}),
  }
}

/* ── <Image> ──────────────────────────────────────────────────────────────── */

/**
 * `<Image>` → `<img>` with the responsive plan: the authored
 * `src`/`alt`/`width`/`height` become real attributes (dimensions prevent layout
 * shift), `priority` maps to eager loading + `fetchpriority="high"`, everything else
 * lazy-loads and decodes async, and a `srcset` is generated from the declared width
 * unless the author supplied one.
 *
 * `quality`/`format` are dropped, not forwarded: they describe a build-time image
 * optimizer this version does not have (a browser cannot honor them), so they must
 * not leak into the markup as unknown attributes.
 * @private
 */
function imageNode(node: any) {
  const attrs = node.attrs || {}
  const out: Record<string, any> = {}
  const src = attrOf(node, 'src')
  const boundSrc = attrs[':src'] !== undefined
  const priority = 'priority' in attrs && !/^false$/i.test(String(attrOf(node, 'priority') ?? 'true'))
  const authoredSrcset = attrOf(node, 'srcset')
  const width = attrOf(node, 'width')

  // Author attributes first, so explicit spellings win over the plan: src, alt,
  // width/height, sizes, srcset and any passthrough (class, @load, :loading, …).
  for (const [key, value] of Object.entries<any>(attrs)) {
    if (IMAGE_DROPPED.has(key)) continue
    if (key === 'loading' || key === 'decoding' || key === 'fetchpriority') continue
    out[key] = value
  }
  if (!boundSrc && src !== undefined) out.src = src

  // The plan must not depend on HOW the source was written. It used to: a bound `:src`
  // skipped the ladder entirely, and every real usage in the reference project binds it
  // (54 images on the store home page, 0 of them with a `srcset`) — so the headline
  // feature of the tag never fired where the tag was actually used.
  //
  // A bound source lowers to a BOUND `:srcset` (one expression, evaluated wherever the
  // `:src` is): the candidates are the same ladder, each with the `?w=<n> <n>w` hint, and
  // the separator is chosen at runtime so a source that already carries a query keeps
  // its own parameters.
  if (authoredSrcset) {
    out.srcset = authoredSrcset
  } else if (boundSrc) {
    const bound = attrs[':src']
    const expression = String(bound && typeof bound === 'object' ? (bound.value ?? '') : bound ?? '').trim()
    const ladder = imageLadder(width)
    if (expression && ladder) out[':srcset'] = ladderExpression(expression, ladder)
  } else {
    const generated = responsiveSource(src, width)
    if (generated) out.srcset = generated
  }
  if ((out.srcset || out[':srcset']) && out.sizes === undefined) out.sizes = '100vw'
  out.loading = priority ? 'eager' : 'lazy'
  out.decoding = 'async'
  if (priority) out.fetchpriority = 'high'

  return {
    type: 'element',
    tag: 'img',
    attrs: out,
    children: [] as any[],
    ...(node.loc ? { loc: node.loc } : {}),
  }
}

/**
 * A generated `srcset` for one authored source: the standard ladder up to the
 * declared width, described as width candidates.
 * @private
 */
function responsiveSource(src: any, width: any) {
  const ladder = imageLadder(width)
  if (!src || !ladder) return null
  const separator = String(src).includes('?') ? '&' : '?'
  return ladder
    .map((candidate) => `${src}${separator}w=${candidate} ${candidate}w`)
    .join(', ')
}

/**
 * The width candidates one declared width covers: the standard ladder BELOW it, plus
 * the declared width itself.
 *
 * `null` when the width is not a number — a bound `:width`, a percentage, or nothing.
 * The rule is deliberately the same for a static and a bound source, so "why does this
 * one have a srcset and that one not" has one answer: the declared width.
 * @private
 */
function imageLadder(width: any): number[] | null {
  if (!/^\d+$/.test(String(width ?? ''))) return null
  const declared = Number(width)
  if (!Number.isFinite(declared) || declared <= 0) return null
  return [...IMAGE_LADDER.filter((candidate) => candidate < declared), declared]
}

/**
 * A BOUND `srcset` for one bound `src` expression.
 *
 * The expression is evaluated ONCE per compile of the attribute (`__u`), then repeated
 * as a string: `(src + '?w=640 640w, …')`. The separator is decided at runtime — `?`
 * for a bare URL, `&` when the source already carries a query — so a signed or already
 * parameterised URL is not broken by the plan.
 *
 * An EMPTY source is `null`, not the string `'undefined'`: a record still loading, or a
 * fixture with no image, must omit the attribute — the binding already drops `null`,
 * and `String(undefined) + '?w=640'` used to print `undefined?w=640 640w` into the page.
 * @private
 */
function ladderExpression(expression: any, ladder: number[]): string {
  const candidates = ladder
    .map((candidate) => `__u + (__u.indexOf('?') < 0 ? '?' : '&') + 'w=${candidate} ${candidate}w'`)
    .join(" + ', ' + ")
  return `((__s) => __s === null || __s === undefined || __s === '' ? null : ((__u) => ${candidates})(String(__s)))(${expression})`
}

/* ── shared ───────────────────────────────────────────────────────────────── */

/** One lowered arm: an `<If>` with the arm's children, carrying the source location. @private */
function branchNode(condition: any, children: any, origin: any) {
  return {
    type: 'element',
    tag: 'If',
    attrs: { cond: condition },
    children,
    ...(origin.loc ? { loc: origin.loc } : {}),
  }
}

/**
 * The synthetic state keys the `<Await>` tags of a lowered template own, as the
 * island's initial state: a region render reads them before anything sets them.
 * @param {Array<{ key: string }>} awaits - From `lowerTags().awaits`
 * @returns {object} e.g. `{ __await_0_1: 'pending' }`
 */
export function awaitStateDefaults(awaits: any[] = []) {
  const state: Record<string, any> = {}
  for (const entry of awaits) state[entry.key] = 'pending'
  return state
}

/**
 * The compiler-owned handler `<Field>` binds its `@input` to.
 *
 * It is a synthetic entry in the island's OWN handler table, the same technique
 * `<Await>` uses for its status key and starter (`awaitStateDefaults`): no new runtime
 * module, no second state mechanism, and the generated table already wraps every entry
 * to receive `ctx` as its first argument.
 *
 * `path` is a dotted state path (`email`, `contact.email`), so a `<Field state="form">`
 * writes `state.form.email`. What it writes is the platform's answer for that control:
 * a checkbox writes its CHECKED flag, a radio writes ITS OWN value when it becomes the
 * checked one (a group is one state key compared against each button's value), and
 * everything else writes `el.value`.
 *
 * Exported as SOURCE because the generators print handlers as authored text.
 * @public
 */
export const FORM_FIELD_WRITER = `function (ctx, path, event) {
  const el = event && event.target
  if (!el || typeof path !== 'string') return
  const segments = path.split('.')
  const key = segments.pop()
  let target = ctx.state
  for (const segment of segments) target = target == null ? null : target[segment]
  if (target == null) return
  const type = String(el.type || '').toLowerCase()
  if (type === 'checkbox') target[key] = !!el.checked
  else if (type === 'radio') { if (el.checked) target[key] = el.value }
  else target[key] = el.value
}`

/**
 * Give the island's config the synthetic handler a lowered `<Field>` calls.
 *
 * Injected here rather than in each generator: the three emitters all receive the same
 * `config`, and a writer that existed on only one of them would be a tag that works in
 * `dev` and not in `build`.
 *
 * @param {object} config - `extractIslandConfig(...).config`
 * @param {string[]} fields - The `<Field>` state paths lowering found
 * @returns {object} The same config, with `__field` present when a field exists
 */
export function withFormWriter(config: any, fields: string[] = []) {
  if (!fields || fields.length === 0) return config
  return { ...config, handlers: { ...(config.handlers || {}), __field: FORM_FIELD_WRITER } }
}

