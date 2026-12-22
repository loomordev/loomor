/**
 * SSR Code Generator (Fine-Grained Compatible)
 * Phase 4: Generate HTML with the output contract.
 *
 * Philosophy:
 * - SSR emits the template's HTML (fast initial load) with the layout the
 *   golden fixes: one element per line, two spaces per nesting level,
 *   text-only elements inline. Control-flow blocks are transparent (they add no
 *   nesting level) and `<Template #slot>` templates never render inline.
 * - The same expressions the client binds are evaluated once against the render
 *   inputs: state, props and bridge snapshots (`{{ bridge.cart.items }}`)
 * - `<Cabin>` was already inlined into this tree by the `expandCabins` pre-pass,
 *   so the emitter walks ordinary nodes and its ref handles line up
 * with the client's
 * - Every tag of the catalogue renders. `<Switch>` arrives as an
 *   `<If>` chain (lowerSwitches), `<Await>` renders its `#pending` arm (SSR is
 *   synchronous), `<Show>` and `<Portal>` render their children in place, and
 *   `<ClientOnly>` emits nothing (its own definition). No catalogue tag is a
 *   compile-time refusal anymore.
 * - Hydration matches the emitted markup structurally; no synthetic markers are
 *   injected into the author's markup.
 *
 * @module compiler/codegen-ssr
 */

import { bindingIsBooleanAttribute, isForeignNamespace, isURLAttribute } from './dom-props.js'
import { safeURL, safeStyle } from '../utils/urlGuard.js'
import { computeItemPlan } from './codegen-updates.js'
import { MUSTACHE_PATTERN } from './mustache.js'
import { mapBridgeRefs } from './expressionRefs.js'
import { REGION_TAGS } from './reference-tracker.js'
import { propsRuntimeCode } from './propsCodegen.js'
import { collectStaticShells, ssrStaticMarkup, WHITESPACE_PRESERVING } from './staticShell.js'
import { classExpression, styleExpression } from './classStyle.js'
import { MOTION_TAGS } from './motion.js'

/**
 * Control-flow/wrapper tags that render their children at the same depth. The tag
 * itself emits no element: `<Fragment>` and `<Slot>` are groups, `<ErrorBoundary>`
 * cannot fail on the server, and `<Show>`/`<Portal>` render their content between an
 * anchor pair (the same boundary the client adopts and updates: a display toggle for
 * `<Show>` — hidden content ships with `display:none` so the first paint matches the
 * state — and a DOM move for `<Portal>`, whose target belongs to the page shell, not
 * to the island). `<ClientOnly>` ships the anchors and no content (its own
 * definition), and `<Html>` writes its value raw. `Case`/`Default` are transparent
 * only when a stray one reaches the emitter (the validator rejects them outside
 * `<Switch>`).
 */
const TRANSPARENT_TAGS = new Set([
  'For', 'If', 'ErrorBoundary', 'Fragment', 'Slot',
  'Case', 'Default',
])
/** Void elements — single line, no closing tag. */
const VOID_TAGS = new Set(['input', 'br', 'hr', 'img', 'link', 'meta', 'source', 'area', 'base', 'col', 'embed', 'track', 'wbr'])
/**
 * Generate the SSR renderer for a template.
 *
 * @param {object} ast - Template AST
 * @param {object} refMap - From reference-tracker (unused for markup; kept for API stability)
 * @param {object} bindingMetadata - From binding-analyzer
 * @param {object} config - Island config (state, handlers, ...)
 * @param {object} [options]
 * @returns {string} Generated SSR module code (default-exports renderToString)
 */
export function generateSSRFunction(ast: any, refMap: any, bindingMetadata: any, config: any, options: any = {}) {
  const ctx = {
    code: [] as any[],
    depth: 0,
    blockId: 0,

    config,
    refMap,
    bindingMetadata,
    bindings: (bindingMetadata && bindingMetadata.graph && bindingMetadata.graph.bindings) || [],
    // Loop bodies are re-rendered/adopted item-by-item on the client,
    // so they carry no per-node ref handles.
    inLoop: 0,
    // Runtime variable that is truthy while the DIRECT children being generated
    // belong to a hidden `<Show>`, and the flag carrying it one level down.
    hiddenVar: null,
    hiddenForChildren: null,
    // Static-shell table (compiler/staticShell): the same pass the client emitter
    // runs, so a repeated cabin's markup is one literal here too.
    shells: options.staticShell === false ? null : collectStaticShells(ast),
    // Layout bookkeeping (F-12): the chunks are joined with NOTHING — each one
    // carries its own leading break — so the whitespace between elements can stay
    // out of their text. `emitted` says a chunk is already in the array (the first
    // one must not start with a newline), and `inlineList` marks a child list that
    // contains a text run: such a list gets NO layout whitespace at all, because
    // any whitespace beside a text node becomes part of it.
    emitted: false,
    // Inside a whitespace-preserving element (see `WHITESPACE_PRESERVING`): layout
    // is switched off for the whole subtree, and text is emitted verbatim.
    preserve: false,
    inlineList: false,
    shellIds: new Map<any, any>(),
    shellLiterals: [] as any[],
  }

  ctx.code.push('/**')
  ctx.code.push(' * SSR renderer - HTML string with the output contract')
  ctx.code.push(' * Generated by Loomor Compiler (Fine-Grained SSR)')
  ctx.code.push(' */')
  ctx.code.push('const __esc = (v) => String(v === undefined || v === null ? \'\' : v)')
  ctx.code.push('  .replace(/&/g, \'&amp;\').replace(/</g, \'&lt;\').replace(/>/g, \'&gt;\')')
  ctx.code.push('  .replace(/"/g, \'&quot;\').replace(/\'/g, \'&#39;\')')
  // The guard is the ONE function the runtime uses (`utils/urlGuard.ts`); its source is
  // embedded here so SSR and the browser can never disagree about a dangerous value.
  ctx.code.push(`const __safeUrl = ${safeURL.toString()}`)
  ctx.code.push(`const __safeStyle = ${safeStyle.toString()}`)
  ctx.code.push('')
  // Shell literals are spliced in here once the walk has seen them.
  const shellAt = ctx.code.length
  // Props defaults/validation are schema-driven and compiled in: the
  // same helper the client emits, so server markup and hydration read one object.
  const propsCode = propsRuntimeCode(config.propsSchema, options.name || config.name || 'Island')
  for (const line of propsCode) ctx.code.push(line)
  if (propsCode.length > 0) ctx.code.push('')
  ctx.code.push('function renderToString(initialState = {}, props = {}, bridges = {}) {')
  if (propsCode.length > 0) {
    // A schema violation on the server is an authoring error: fail the island with
    // its name instead of rendering a page whose props disagree with the contract.
    ctx.code.push('  const __props = __applyIslandProps(props)')
    ctx.code.push(`  if (__props.errors.length > 0) throw new Error(__props.errors.join('; '))`)
    ctx.code.push('  props = __props.props')
  }
  // Island-declared state is the SSR default; a caller may override any key
  // (SSR renders the island's own state, not an empty object).
  ctx.code.push(`  const state = { ...${JSON.stringify(config.state || {})}, ...initialState }`)
  ctx.code.push('  // Bridge snapshot accessor — one read, no subscription on the server.')
  ctx.code.push('  const __b = (name, key) => (bridges && bridges[name] ? bridges[name][key] : undefined)')
  // The KEYLESS read is the whole record (the client's `get()` with no key —
  // runtime/Bridge `_get(undefined)` returns the state). It used to be
  // `bridges[name][undefined]`: a computed that read the whole record rendered
  // `undefined` on the server and `0` in the markup, and the island looked fine as
  // soon as a neighbouring binding happened to refresh it (BUG in the report's §8).
  // A copy, like the client's `{ ...this._state }`; an unknown or snapshot-less
  // bridge answers the empty record, so a computed iterating it still renders.
  ctx.code.push('  const __bAll = (name) => ({ ...((bridges && bridges[name]) || {}) })')
  // Computed — derived getters over the render inputs. The template
  // evaluates `computed.x` exactly as the client does, so server markup and the
  // first client update agree; nothing is cached (computed must stay pure).
  // Methods join ctx the same way: a NAMED <For> key
  // (`key="methods.cartKey"`) must derive the SAME identity on the server (the
  // `data-loomor-item` stamp) as the client reconciler does, so both dialects
  // run the author's one definition — ctx injected first.
  const hasComputed = config.computed && Object.keys(config.computed).length > 0
  const hasMethods = config.methods && Object.keys(config.methods).length > 0
  if (hasComputed) ctx.code.push('  const computed = {}')
  if (hasComputed || hasMethods) {
    ctx.code.push('  const __ctx = { state, props' + (hasComputed ? ', computed' : '')
      + (hasMethods ? ', methods: {}' : '')
      + ', bridge: (name) => ({ get: (key) => (key === undefined ? __bAll(name) : __b(name, key)) }) }')
  }
  if (hasComputed) {
    // `computed` is part of ctx: a computed may read another computed.
    for (const [name, fn] of Object.entries<any>(config.computed)) {
      ctx.code.push(`  Object.defineProperty(computed, ${JSON.stringify(name)}, { get: () => (${fn})(__ctx), enumerable: true })`)
    }
  }
  if (hasMethods) {
    // ONE table, two names for it: `methods` is the local the loop-key stamp compiles
    // against (`<For key="methods.cartKey">` reads it in THIS scope), and `__ctx.methods`
    // is the member an island's own code reads — on the client `ctx.methods` is a
    // declared part of the context. The table used to be built and never attached, so a
    // `computed` formatting through `c.methods.money(…)` worked in the browser and threw
    // `reading 'money' of undefined` in SSR — the half an author cannot see in dev.
    ctx.code.push('  const methods = __ctx.methods')
    for (const [name, fn] of Object.entries<any>(config.methods)) {
      ctx.code.push(`  methods[${JSON.stringify(name)}] = (...args) => (${fn})(__ctx, ...args)`)
    }
  }
  ctx.code.push('  const html = []')
  ctx.code.push('')

  generateChildren(ast.children || [], ctx, 0, [])

  if (ctx.shellLiterals.length > 0) {
    ctx.code.splice(shellAt, 0,
      ...ctx.shellLiterals.map((markup: any, id: number) => `const __LOOMOR_SHELL_${id} = ${JSON.stringify(markup)}`),
      '')
  }

  ctx.code.push('')
  ctx.code.push("  return html.join('')")
  ctx.code.push('}')
  ctx.code.push('')
  ctx.code.push('export default renderToString')

  return ctx.code.join('\n')
}

/** Render a list of sibling nodes at a given depth. @private */
function generateChildren(children: any, ctx: any, depth: any, path: any) {
  const entries = collectEntries(children, path)
  // The one level of `<Show>` hiding applies to THIS list's children (a `<Show>`
  // region has no wrapper to hide, so its direct child elements carry the rule);
  // the flag is consumed here so a descendant list never inherits it.
  const hidden = ctx.hiddenForChildren || null
  ctx.hiddenForChildren = null

  // A list that CONTAINS a text run is inline: no indentation and no line breaks
  // between its chunks (F-12). Any whitespace beside a text node becomes part of it,
  // so a list with text is the one place layout cannot be inserted at all.
  const previousInline = ctx.inlineList
  ctx.inlineList = entries.some((entry: any) => entry.kind === 'text')

  for (const entry of entries) {
    if (entry.kind === 'text') {
      generateTextRun(entry, ctx, depth)
      continue
    }
    const node = entry.node
    ctx.hiddenVar = hidden
    generateNode(node, ctx, depth, entry.path)
    ctx.hiddenVar = null
  }

  ctx.inlineList = previousInline
}

/**
 * The leading whitespace of one HTML chunk: a line break plus the indent, or nothing.
 *
 * The module concatenates its chunks (`html.join('')`), so each chunk owns its own
 * separation. Three cases have none: the first chunk of the module (no leading
 * newline before the markup), any chunk of an INLINE list (a list with a text run),
 * and any chunk inside a whitespace-preserving subtree. Whitespace anywhere near a
 * text node would end up inside it — `closePrefix` applies the same rule to a
 * control tag's close anchor.
 * @private
 */
function chunkPrefix(ctx: any, depth: any) {
  if (ctx.inlineList || ctx.preserve) return ''
  return (ctx.emitted ? '\n' : '') + '  '.repeat(depth)
}

/**
 * The layout prefix for one of a control tag's CLOSE anchors (`<!--loomor:/…-->`).
 *
 * The prefix is emitted right after the last chunk of the region's content, so a
 * break there merges into the last TEXT NODE when the content ends with one —
 * `-->A` became `"A\n  "`, which the client (which builds `"A"`) never produces
 * (F-12). Same rule as an element's close tag: layout only after an element.
 * @private
 */
function closePrefix(ctx: any, depth: any, children: any, path: any) {
  if (ctx.preserve) return ''
  const entries = collectEntries(children || [], path)
  const last = entries[entries.length - 1]
  return last && last.kind === 'text' ? '' : chunkPrefix(ctx, depth)
}

/**
 * Coalesce a child list into render entries. Consecutive text children form ONE
 * entry (the mount path builds one DOM text node per run, named after the run's
 * first child — the ref ids the update functions use), while whitespace-only and
 * slot-template children are dropped without consuming a run.
 * @private
 */
function collectEntries(children: any, path: any) {
  const entries: any[] = []
  for (let index = 0; index < children.length; index++) {
    const node = children[index]
    if (!node || isWhitespaceText(node) || isSlotTemplate(node)) continue
    const last = entries[entries.length - 1]
    if (node.type === 'text') {
      if (last && last.kind === 'text' && last.lastIndex === index - 1) {
        last.nodes.push(node)
        last.lastIndex = index
        continue
      }
      entries.push({ kind: 'text', nodes: [node], firstIndex: index, lastIndex: index, path: [...path, index] })
      continue
    }
    entries.push({ kind: 'node', node, path: [...path, index] })
  }
  return entries
}

/** Emit one coalesced text run (one DOM text node) at the current depth. @private */
function generateTextRun(run: any, ctx: any, depth: any) {
  const value = run.nodes.map((n: any) => n.value ?? n.content ?? '').join('')
  // A run inside `pre`/`textarea`/`script`/… keeps its own line breaks: collapsing
  // them would change what the page shows, and the client builds the text verbatim.
  const expr = exprOfText(value, ctx, { collapse: !ctx.preserve })
  if (expr === '""') return // nothing left after collapsing
  // NO layout indent, unlike an element chunk: a break before a run lands INSIDE the
  // text node (F-12, loomor-permit). That is not
  // only the hydration report's false positive — in a `white-space: pre` subtree it
  // is visible padding the author never wrote, and the client never builds it.
  // Layout belongs between elements, not in their text.
  push(ctx, expr, depth)
}

/**
 * Render one node.
 * @private
 */
function generateNode(node: any, ctx: any, depth: any, path: any) {
  if (!node || isWhitespaceText(node)) return

  if (node.type === 'text') {
    // Reachable only for a stray text node (children go through collectEntries).
    generateTextRun({ nodes: [node], firstIndex: 0, lastIndex: 0, path }, ctx, depth)
    return
  }

  if (node.type === 'cabin') {
    generateCabin(node, ctx, depth, path)
    return
  }

  if (node.type !== 'element') return

  const tag = node.tag
  if (isSlotTemplate(node)) return

  // `<Motion>` and its steps are compile-time declarations, not markup: the IR pass
  // (`compiler/motion.ts`) already removed them and stamped their targets. A stray
  // one (a caller that skipped the pre-pass) emits nothing — never `<motion>`.
  if (MOTION_TAGS.has(tag)) return

  // `<Switch>` never reaches an emitter: `lowerSwitches` rewrote it into an
  // `<If>` chain in compilePipeline. A stray one (a caller that
  // skipped the pre-pass) groups, exactly like the other control tags.

  // Regions: `<Show>` (display toggle), `<Portal>` (DOM move), `<ClientOnly>`
  // (built on the client) and `<Html>` (raw insertion) — all four own an anchor
  // pair, the boundary hydration adopts and a later update works inside.
  if (REGION_TAGS[tag]) {
    generateRegion(node, ctx, depth, path, REGION_TAGS[tag])
    return
  }

  // `<Await>` never reaches an emitter: `lowerTags` rewrote it into the arm
  // branches over its status key. A stray one groups.

  if (tag === 'For') {
    generateFor(node, ctx, depth, path)
    return
  }

  if (tag === 'If') {
    // Branch mount points: a PAIRED comment anchor around the conditional body
    // (`loomor:branch:X` … `loomor:/branch:X`), exactly like loops. The pair
    // lets hydration adopt exactly the SSR-rendered body — the P4 gap was that
    // the single anchor left the branch unmountable and unadoptable client-side.
    const branchId = `branch_${pathToString(path)}`
    const tracked = !ctx.inLoop && ctx.refMap && ctx.refMap.branches.has(branchId)
    if (tracked) {
      push(ctx, JSON.stringify(`${chunkPrefix(ctx, depth)}<!--loomor:branch:${branchId}-->`), depth)
    }
    const cond = compileExpression(attrValue(node, 'cond') || attrValue(node, 'is') || 'false', ctx)
    ctx.code.push(`${jsIndent(depth)}if (${cond}) {`)
    generateChildren(node.children || [], ctx, depth, path)
    ctx.code.push(`${jsIndent(depth)}}`)
    if (tracked) {
      push(ctx, JSON.stringify(`${closePrefix(ctx, depth, node.children, path)}<!--loomor:/branch:${branchId}-->`), depth)
    }
    return
  }

  if (tag === 'ErrorBoundary') {
    // The group's subtree, wrapped in the SAME anchor pair the client's runtime
    // boundary adopts between. Without the pair there is nothing for
    // hydration to hand the boundary, so an SSR page had no fallback at all: the
    // boundary object was built by `mount()` alone, the update step it should own ran
    // unguarded, and the failed subtree stayed on screen.
    //
    // The `#fallback` arm is the SERVER'S rescue too: a computed that throws while the
    // region renders used to take the whole page down (a 500), because the arm only
    // existed on the client and the client never runs for that request. The try is
    // scoped to THIS region, which is what `<ErrorBoundary>` means everywhere else: a
    // failure costs the region, not the page. The arm is rendered with the caught error
    // as `error` (the client's arm reads the same name from its own catch), and one
    // report names the boundary — a rescue that says nothing is the silent death
    // forbids.
    const boundaryId = `eb_${pathToString(path)}`
    const tracked = !ctx.inLoop && ctx.refMap && ctx.refMap.boundaries && ctx.refMap.boundaries.has(boundaryId)
    const name = attrValue(node, 'name') || 'boundary'
    const children: any[] = node.children || []
    const fallbackIndex = children.findIndex(isFallbackArm)
    const fallbackArm: any = fallbackIndex >= 0 ? children[fallbackIndex] : null
    if (tracked) {
      push(ctx, JSON.stringify(`${chunkPrefix(ctx, depth)}<!--loomor:boundary:${boundaryId}-->`), depth)
    }
    if (!fallbackArm) {
      // The validator refuses this shape, so the arm is always here in a compiled
      // island. A caller that skipped validation gets the old transparent group: no
      // arm, nothing to rescue into.
      generateChildren(children, ctx, depth, path)
    } else {
      const errorVar = `__eb_error_${ctx.blockId}`
      const markVar = `__eb_mark_${ctx.blockId}`
      ctx.blockId++
      ctx.code.push(`${jsIndent(depth)}{`)
      // The length is taken AFTER the opening anchor: on a failure the region is
      // emptied down to that anchor, so the arm lands inside the pair rather than
      // beside it — the same place the client's swap puts it.
      ctx.code.push(`${jsIndent(depth)}  const ${markVar} = html.length`)
      ctx.code.push(`${jsIndent(depth)}  try {`)
      // The `try` is a JS block, not a template level: the region's markup keeps the
      // depth it would have had without the guard (golden indentation).
      generateChildren(children, ctx, depth, path)
      ctx.code.push(`${jsIndent(depth)}  } catch (${errorVar}) {`)
      ctx.code.push(`${jsIndent(depth)}    html.length = ${markVar}`)
      // `error` is the name the arm reads on BOTH paths, so an arm written once works
      // on the server and on the client's later failure (codegen-mount passes the same
      // name into its arm builder).
      ctx.code.push(`${jsIndent(depth)}    const error = ${errorVar}`)
      ctx.code.push(`${jsIndent(depth)}    console.error('[Loomor SSR] <ErrorBoundary name="' + ${JSON.stringify(name)} + '"> failed while rendering: ' + (error && error.message ? error.message : String(error)))`)
      generateChildren(fallbackArm.children || [], ctx, depth, [...path, fallbackIndex])
      ctx.code.push(`${jsIndent(depth)}  }`)
      ctx.code.push(`${jsIndent(depth)}}`)
    }
    if (tracked) {
      push(ctx, JSON.stringify(`${closePrefix(ctx, depth, node.children, path)}<!--loomor:/boundary:${boundaryId}-->`), depth)
    }
    return
  }

  if (TRANSPARENT_TAGS.has(tag)) {
    // Fragment / Slot: render children; the SSR body cannot fail.
    generateChildren(node.children || [], ctx, depth, path)
    return
  }

  // Fully static subtree: one precomputed literal instead of a push per node, and
  // one literal per DISTINCT markup (a repeated cabin dedupes by content).
  if (ctx.shells && ctx.shells.idOf.has(node)) {
    // The shell literal carries the template's own lines, but the LAYOUT that
    // separates it from its siblings belongs to this chunk (F-12): `chunkPrefix`
    // is the only place that decides a newline and an indent, and `ssrStaticMarkup`
    // returns its first line bare for exactly this reason.
    const markup = chunkPrefix(ctx, depth) + ssrStaticMarkup(node, depth).join('\n')
    let id = ctx.shellIds.get(markup)
    if (id === undefined) {
      id = ctx.shellLiterals.length
      ctx.shellIds.set(markup, id)
      ctx.shellLiterals.push(markup)
    }
    push(ctx, `__LOOMOR_SHELL_${id}`, depth)
    return
  }

  generateElement(node, ctx, depth, path)
}

/**
 * One region — the anchored boundary of `<Show>`, `<Portal>`, `<ClientOnly>` and
 * `<Html>`. SSR writes the pair of anchors hydration adopts between and
 * renders what the server can know:
 *
 *  - `<Show when>` emits its content with `display:none` injected into the direct
 *    child ELEMENTS when the condition is false, so the first paint already matches
 *    the state (the client then toggles the same nodes — there is no wrapper to add).
 *  - `<Portal to>` emits its content where it stands: the target belongs to the page
 *    shell, not to the island, so the server keeps the island self-contained and the
 * client moves the adopted nodes.
 *  - `<ClientOnly>` emits the anchors and NOTHING else — that is the tag's definition
 *; the client builds the region between them.
 *  - `<Html value>` emits the value verbatim (its contract is raw insertion; escaped
 *    text is what `{{ … }}` is for).
 *
 * Inside a `<For>` item body no anchors are emitted: the client re-renders or
 * adopts items through their stamps, so a region there keeps the transparent group
 * behaviour.
 * @private
 */
function generateRegion(node: any, ctx: any, depth: any, path: any, kind: any) {
  const id = `${kind}_${pathToString(path)}`
  const tracked = ctx.inLoop === 0 && !!ctx.refMap?.regions?.has(id)
  if (tracked) push(ctx, JSON.stringify(`${chunkPrefix(ctx, depth)}<!--loomor:${kind}:${id}-->`), depth)

  if (kind === 'html') {
    const raw = attrValue(node, 'value') ?? attrValue(node, ':value') ?? "''"
    ctx.code.push(`${jsIndent(depth)}html.push(String(${compileExpression(String(raw).trim(), ctx)} ?? ''))`)
  } else if (kind === 'clientonly') {
    // By definition: the server emits nothing where the client will build.
  } else if (kind === 'show') {
    // The display rule ships wherever the region renders — top level AND inside a
    // `<For>` item body. The item path has no anchor pair, but the client item
    // builder gives every first-level element a display binding of its own
    // (genLoopItemShow), so a hidden region is content the client can show again,
    // not content it stranded: first paint matches the state on both paths.
    const raw = attrValue(node, 'when') ?? attrValue(node, ':when') ?? 'false'
    const flag = `__shown_${ctx.blockId}`
    ctx.blockId++
    ctx.code.push(`${jsIndent(depth)}{`)
    ctx.code.push(`${jsIndent(depth)}  const ${flag} = !!(${compileExpression(String(raw).trim(), ctx)})`)
    const previous = ctx.hiddenForChildren
    ctx.hiddenForChildren = `!${flag}`
    generateChildren(node.children || [], ctx, depth + 1, path)
    ctx.hiddenForChildren = previous
    ctx.code.push(`${jsIndent(depth)}}`)
  } else {
    generateChildren(node.children || [], ctx, depth, path)
  }

  if (tracked) push(ctx, JSON.stringify(`${closePrefix(ctx, depth, node.children, path)}<!--loomor:/${kind}:${id}-->`), depth)
}

/** `<For each as key>` — iterate the list and render the item template. @private */
function generateFor(node: any, ctx: any, depth: any, path: any) {
  const rawEach = attrValue(node, 'each') || attrValue(node, ':each')
  if (!rawEach) return
  const itemName = attrValue(node, 'as') || 'item'
  const listExpr = compileExpression(String(rawEach).trim(), ctx)
  const loopVar = `__list_${ctx.blockId}`
  const idxVar = `__i_${ctx.blockId}`
  ctx.blockId++

  // Loop mount point: the client keeps the anchor comment and re-renders the
  // items into it, so the SSR item markup sits between the two anchors
  // (item-level adoption is still open).
  const loopId = `loop_${pathToString(path)}`
  const anchored = !ctx.inLoop && ctx.refMap && ctx.refMap.loops.has(loopId)

  ctx.code.push(`${jsIndent(depth)}{`)
  if (anchored) push(ctx, JSON.stringify(`${chunkPrefix(ctx, depth)}<!--loomor:loop:${loopId}-->`), depth)
  ctx.code.push(`${jsIndent(depth)}  const ${loopVar} = ${listExpr} || []`)
  ctx.code.push(`${jsIndent(depth)}  for (let ${idxVar} = 0; ${idxVar} < ${loopVar}.length; ${idxVar}++) {`)
  ctx.code.push(`${jsIndent(depth)}    const ${itemName} = ${loopVar}[${idxVar}]`)
  ctx.inLoop++
  // Item-level adoption: with a plan, each item root carries its
  // key (`data-loomor-item`) and binding-bearing elements carry `data-loomor-iref`
  // handles — the client binds the SSR DOM instead of re-rendering it. Loops
  // without a plan (keyless / cabin / control-flow items) are re-rendered as
  // before and emit no stamps.
  const previousPlan = ctx.itemPlan
  const previousArms = ctx.itemArmsVar
  ctx.itemPlan = anchored ? computeItemPlan(ctx.refMap.loops.get(loopId)) : null
  // Branch adoption: a conditional row's DOM depends on which arms
  // the server took, so the row root carries that decision as one bit per `<If>` in
  // document order. The client evaluates the same conditions for the same item and
  // adopts only on a match; a mismatch is a row it must build itself.
  const branches = ctx.itemPlan && ctx.itemPlan.branches ? ctx.itemPlan.branches : []
  ctx.itemArmsVar = null
  if (branches.length > 0) {
    const armVar = `__arms_${loopId}`
    const bits = branches.map((branch: any) =>
      `(() => { try { return !!(${compileExpression(branch.raw, ctx)}) ? '1' : '0' } catch { return '0' } })()`)
    ctx.code.push(`${jsIndent(depth)}    const ${armVar} = [${bits.join(', ')}].join('')`)
    ctx.itemArmsVar = armVar
  }
  generateChildren(node.children || [], ctx, depth, path)
  ctx.itemArmsVar = previousArms
  ctx.itemPlan = previousPlan
  ctx.inLoop--
  ctx.code.push(`${jsIndent(depth)}  }`)
  if (anchored) push(ctx, JSON.stringify(`${closePrefix(ctx, depth, node.children, path)}<!--loomor:/loop:${loopId}-->`), depth)
  ctx.code.push(`${jsIndent(depth)}}`)
}

/**
 * `<Cabin name="X" :prop="expr" />` — expand the cabin's template with its props
 * bound. Cabin events resolve to the host island and are not part
 * of SSR markup.
 * @private
 */
function generateCabin(node: any, _ctx?: any, _depth?: any, _path?: any) {
  // Cabins are inlined by `expandCabins` BEFORE any generator runs,
  // so the emitters see ordinary nodes and both paths derive the same ref handles.
  // Reaching here means the pre-pass was skipped — a wiring bug, not author error.
  const name = attrValue(node, 'name') || '?'
  throw new Error(`[Loomor SSR] <Cabin name="${name}"> reached the generator unexpanded — expandCabins must run in compilePipeline`)
}

/** A regular element: inline when it holds text only, block when it nests elements. @private */
function generateElement(node: any, ctx: any, depth: any, path: any) {
  const start = chunkPrefix(ctx, depth)
  const all = node.children || []
  const entries = collectEntries(all, path)
  const isVoid = VOID_TAGS.has(node.tag)
  // A direct child of a hidden `<Show>` carries the hiding itself: the region has no
  // wrapper element to hide, so the display state is injected into the child's own
  // `style` — one level only (`generateChildren` scopes the flag, so a descendant is
  // hidden by its parent instead of repeating the rule).
  const hiddenVar = ctx.hiddenVar
  // An element is inline when it nests no elements at all AND its text sits on one
  // source line: it then keeps exact spacing (`Tasks ({{ count }})`). Anything
  // taller gets block layout, so the source's own indentation never leaks in.
  const inline = !isVoid && entries.length > 0 && entries.every((e) => e.kind === 'text')
    && all.every((c: any) => !String(c.value ?? '').includes('\n'))
  const tokens = refTokens(node, ctx, path, entries)
  // Runtime attributes sit INSIDE the tag: `<tag` + dynamic attrs + `>`.
  const { staticParts, dynamicParts } = buildOpenTag(node, ctx, tokens, path, hiddenVar)
  const open = openExpr(start, staticParts, dynamicParts)
  const emptyForm = () => openExpr(start, staticParts, dynamicParts, `></${node.tag}>`)

  if (isVoid) {
    push(ctx, open, depth)
    return
  }

  if (all.length === 0) {
    // Empty element: open and close on one line (`<div class="spacer"></div>`).
    push(ctx, emptyForm(), depth)
    return
  }

  if (inline) {
    // The whole element is one coalesced text run → one DOM text node, exactly
    // like the mount path (same ref id, same single node).
    const value = entries[0].nodes.map((c: any) => c.value ?? c.content ?? '').join('')
    push(ctx, `${open} + ${exprOfText(value, ctx)} + ${JSON.stringify(`</${node.tag}>`)}`, depth)
    return
  }

  if (entries.length === 0) {
    // Only whitespace inside: collapse to the empty-element form.
    push(ctx, emptyForm(), depth)
    return
  }

  push(ctx, open, depth)
  // Entering a whitespace-preserving element turns layout OFF for the subtree: the
  // prefix of `open` was still decided by the PARENT's context, but everything
  // inside — including this element's own close tag, which is the last thing before
  // its content ends — must be glued.
  const preserve = WHITESPACE_PRESERVING.has(node.tag)
  const previousPreserve = ctx.preserve
  if (preserve) ctx.preserve = true
  // A `<select>`'s value is the only way an `<option>` can know whether its own server
  // markup must carry `selected`: the browser ignores `select.value` in HTML, so without
  // this every option painted unselected while the record said otherwise (F4). The
  // expression lives for the children only — a nested `<select>` is not legal HTML.
  const previousSelect = ctx.selectValue
  if (node.tag === 'select') ctx.selectValue = selectValueExpression(node, ctx)
  generateChildren(all, ctx, depth + 1, path)
  ctx.selectValue = previousSelect
  // A close tag after an INLINE child list is glued: a line break before it would
  // land in the last text node of that list (F-12).
  const closePrefix = (preserve || entries.some((entry: any) => entry.kind === 'text'))
    ? ''
    : chunkPrefix(ctx, depth)
  push(ctx, JSON.stringify(`${closePrefix}</${node.tag}>`), depth)
  ctx.preserve = previousPreserve
}

/**
 * Ref handles for one element: its own `el_<path>` when a
 * binding targets the element itself, plus one `text_<path>#<ordinal>` token per
 * text run that holds a text binding. Loop bodies and cabins emit none — the
 * client re-renders those.
 * @private
 */
function refTokens(_node: any, ctx: any, path: any, entries: any) {
  if (ctx.inLoop > 0) return []
  const key = pathToString(path)
  const tokens: any[] = []
  if (ctx.bindings.some((b: any) => b.type !== 'text' && b.type !== 'loop' && pathToString(b.path) === key)) {
    tokens.push(`el_${key}`)
  }
  let ordinal = 0
  for (const entry of entries) {
    if (entry.kind !== 'text') continue
    const holds = ctx.bindings.some((b: any) => b.type === 'text'
      && pathToString(b.path.slice(0, -1)) === key
      && b.path[b.path.length - 1] >= entry.firstIndex
      && b.path[b.path.length - 1] <= entry.lastIndex)
    if (holds) tokens.push(`text_${pathToString(entry.path)}#${ordinal}`)
    ordinal++
  }
  return tokens
}

/** AST path → reference id segment (`[0,1,0]` → `0_1_0`). @private */
function pathToString(path: any) {
  return (path || []).join('_')
}

/**
 * The COMPILED expression for a `<select>`'s current value, or null when it has none.
 *
 * `:value` is the binding spelling; a plain `value` is an author's literal (and may still
 * interpolate, which `exprOfText` handles). The expression is evaluated where the options
 * are generated, so a `<For>` row compares against the same scope the client will use.
 * @private
 */
function selectValueExpression(node: any, ctx: any): string | null {
  const bound = attrValue(node, ':value')
  if (bound !== null) return compileExpression(bound, ctx)
  const literal = attrValue(node, 'value')
  if (literal === null) return null
  return String(literal).includes('{{')
    ? exprOfText(String(literal), ctx)
    : JSON.stringify(String(literal))
}

/**
 * Build a tag's attributes: a compile-time static prefix plus runtime parts.
 * @private
 */
function buildOpenTag(node: any, ctx: any, tokens: any[] = [], path: any[] = [], hiddenVar: any = null) {
  const tag = node.tag
  let staticParts = `<${tag}`
  if (tokens && tokens.length > 0) staticParts += ` data-loomor-ref="${tokens.join(' ')}"`
  // Item-adoption stamps: the handle lookup is compile-time; the
  // item key evaluates per item against the loop variable in scope.
  const dynamicParts: any[] = []
  // Item-adoption stamps: the handle lookup is compile-time; the
  // item key evaluates per item against the loop variable in scope.
  if (ctx.itemPlan) {
    const itemPath = pathToString(path)
    const handle = ctx.itemPlan.byPath.get(itemPath)
    if (handle) staticParts += ` data-loomor-iref="${handle}"`
    if (ctx.itemPlan.rootPath === itemPath) {
      ctx.itemPlan.keyCompiled = ctx.itemPlan.keyCompiled || compileExpression(ctx.itemPlan.keyRaw, ctx)
      dynamicParts.push(`' data-loomor-item="' + __esc(${ctx.itemPlan.keyCompiled}) + '"'`)
      // Which arms this row took, in `<If>` document order (see generateFor).
      if (ctx.itemArmsVar) dynamicParts.push(`' data-loomor-arm="' + ${ctx.itemArmsVar} + '"'`)
    }
  }
  // Motion markers: the compiler already resolved the timeline,
  // so the payload is a compile-time constant — SSR only carries the data. The
  // attribute is escaped like any other static value, or the JSON's quotes would
  // break the open tag. Motion does NOT run on the server.
  staticParts += motionAttributes(node)
  // `<select :value>` + `<option value>`: `selected` is PRESENCE, so the server writes it
  // on the option whose value equals the select's. The client's `:value` write lands on
  // the select afterwards and would otherwise be the first moment the right row showed.
  // An option with no `value` takes its TEXT as the value, which is not derivable here;
  // the docs ask for `value` on a controlled select (03 R12).
  if (tag === 'option' && ctx.selectValue) {
    const bound = attrValue(node, ':value')
    const literal = attrValue(node, 'value')
    const own = bound !== null
      ? compileExpression(bound, ctx)
      : literal !== null
        ? (String(literal).includes('{{') ? exprOfText(String(literal), ctx) : JSON.stringify(String(literal)))
        : null
    if (own) {
      dynamicParts.push(`(String(${ctx.selectValue}) === String(${own}) ? ' selected' : '')`)
    }
  }
  let classStatic: any = null
  let classDynamic: any[] = []
  let styleStatic: any = null
  let styleDynamic: any[] = []

  for (const [key, raw] of Object.entries<any>(node.attrs || {})) {
    // `as` is NOT reserved here: `<For as>` never reaches an element emitter (it is a
    // transparent tag), while `<link as="font">` is an ordinary HTML attribute whose
    // loss breaks preloads (the browser warns "must have a valid `as` value").
    if (key.startsWith('@') || key === 'each' || key === ':each' || key === 'key') continue
    const value = typeof raw === 'object' ? ((raw as any).value ?? '') : raw

    if (key === ':class') {
      const objectSyntax = String(value).trim().startsWith('{')
      classDynamic.push(objectSyntax
        ? classExpression(String(value), (expr: any) => compileExpression(expr, ctx))
        // A ':'-binding is one bare expression; `:class="{{ … }}"` is refused by the
        // validator, so there is no wrapper to strip (it used to be a second spelling).
        : `__esc(${compileExpression(String(value), ctx)})`)
      continue
    }
    if (key === 'class') {
      classStatic = String(value)
      continue
    }
    if (key === ':style') {
      const objectSyntax = String(value).trim().startsWith('{')
      styleDynamic.push(objectSyntax
        ? styleExpression(String(value), (expr: any) => compileExpression(expr, ctx))
        : `__esc(${compileExpression(String(value), ctx)})`)
      continue
    }
    if (key === 'style') {
      styleStatic = String(value)
      continue
    }

    if (key.startsWith(':')) {
      const propName = key.slice(1)
      const expr = compileExpression(String(value), ctx)
      // Two destinations, two conventions — and the server has to write the one the
      // CLIENT will write, or every render reports a hydration mismatch:
      //
      //   - an HTML boolean attribute (`:disabled`, `:checked`, `:readonly`) is PRESENCE.
      //     The client assigns the element's own property (`el.disabled = false`), so
      //     `true` is the empty value and `false`/`null`/`undefined` is no attribute.
      //   - EVERY other name is a STRING. A hyphenated name (`:aria-pressed`, `:data-*`)
      //     can only be an attribute, and the client's writer is `setAttribute(name,
      //     String(v))`; the boolean convention is not just different there, it is wrong —
      //     ARIA's enumerated attributes ARE the strings "true"/"false"/"mixed", and an
      //     empty `aria-pressed` is not a pressed state. Applying it to every bound name
      //     served `aria-pressed=""` (or nothing) for a bound boolean while the client
      //     wrote "true"/"false" — three hydration mismatches reached a shipped page that
      //     way. `dom-props.ts` owns both tables (which names are boolean, which are
      //     attributes) so the two sides read one rule.
      if (bindingIsBooleanAttribute(propName, isForeignNamespace(node.ns))) {
        dynamicParts.push(`(() => { const __v = ${expr}; return (__v === false || __v === undefined || __v === null) ? '' : ' ${propName}="' + __esc(__v === true ? '' : __v) + '"' })()`)
      } else if (isURLAttribute(propName)) {
        dynamicParts.push(`(() => { const __v = __safeUrl('${propName}', ${expr}); return (__v === null || __v === undefined) ? '' : ' ${propName}="' + __esc(String(__v)) + '"' })()`)
      } else {
        dynamicParts.push(`(() => { const __v = ${expr}; return (__v === null || __v === undefined) ? '' : ' ${propName}="' + __esc(String(__v)) + '"' })()`)
      }
      continue
    }

    if (String(value).includes('{{')) {
      dynamicParts.push(`' ${key}="' + ${exprOfText(String(value), ctx)} + '"'`)
    } else {
      staticParts += ` ${key}="${escapeHTML(String(value))}"`
    }
  }

  const classExpr = combineClass(classStatic, classDynamic, ctx)
  if (classExpr) dynamicParts.push(classExpr)
  const styleExpr = combineStyle(styleStatic, styleDynamic, ctx, hiddenVar)
  if (styleExpr) dynamicParts.push(styleExpr)

  return { staticParts, dynamicParts }
}

/** `class="base" :class="{ active: cond }"` → a runtime ` class="…"` part. @private */
function combineClass(classStatic: any, classDynamic: any, ctx: any) {
  if (!classDynamic.length && classStatic === null) return null
  const pieces: any[] = []
  if (classStatic !== null) {
    pieces.push(String(classStatic).includes('{{') ? exprOfText(String(classStatic), ctx) : JSON.stringify(classStatic))
  }
  pieces.push(...classDynamic)
  return `' class="' + __esc([${pieces.join(', ')}].filter(Boolean).join(' ')) + '"'`
}

/** `style="…" :style="{ color: c }"` → a runtime ` style="…"` part (plus the
 * injected `display:none` of a hidden `<Show>` child). @private */
function combineStyle(styleStatic: any, styleDynamic: any, _ctx: any, hiddenVar: any = null) {
  if (!styleDynamic.length && styleStatic === null && !hiddenVar) return null
  const pieces: any[] = []
  if (hiddenVar) pieces.push(`(${hiddenVar} ? 'display:none' : '')`)
  if (styleStatic !== null) pieces.push(JSON.stringify(styleStatic))
  pieces.push(...styleDynamic)
  // An empty style writes NO attribute: a `<Show>` child that is visible must not
  // ship `style=""` because the hiding rule was injected and did not fire. A style
  // with a DYNAMIC piece passes the whole value through the guard; a static authored
  // style is the author's own CSS and is never rewritten.
  const joined = `[${pieces.join(', ')}].filter(Boolean).join(';')`
  const safe = styleDynamic.length > 0 ? `__safeStyle(${joined})` : joined
  return `(() => { const __s = ${safe}; return __s ? ' style="' + __esc(__s) + '"' : '' })()`
}

/**
 * Build the JS expression for a text value, escaping interpolations.
 * @private
 */
function exprOfText(value: any, ctx: any, options: any = {}) {
  const text = String(value ?? '')
  if (!text.includes('{{')) {
    return JSON.stringify(options.collapse ? collapseWhitespace(text) : escapeHTMLText(text))
  }

  const parts: any[] = []
  // A fresh instance from the ONE pattern: a shared global RegExp would leak
  // `lastIndex` between calls, and retyping the body here is how SSR and the client
  // drifted apart in the first place (mustache.ts).
  const regex = new RegExp(MUSTACHE_PATTERN.source, 'g')
  const fragments: any[] = []
  let lastIndex = 0
  let match
  while ((match = regex.exec(text)) !== null) {
    fragments.push({ literal: text.slice(lastIndex, match.index) })
    fragments.push({ expr: match[1].trim() })
    lastIndex = match.index + match[0].length
  }
  fragments.push({ literal: text.slice(lastIndex) })

  for (let i = 0; i < fragments.length; i++) {
    const fragment = fragments[i]
    if (fragment.expr !== undefined) {
      parts.push(`__esc(${compileExpression(fragment.expr, ctx)})`)
      continue
    }
    if (fragment.literal === '') continue
    // Only the run's own edges are layout: a space NEXT TO an interpolation is a
    // separator, so `{{ total }} USD` keeps its space (it used to glue the unit
    // to the number). The same holds for a WHITESPACE-ONLY fragment next to an
    // interpolation (`{{ x }} <b>unit</b>`): the space is authored inline, so it
    // survives — but a fragment that contains a line break is layout indentation
    // of a multi-line template and still collapses away (parity with the client mount path, which builds `${x} `).
    const adjacent =
      (i > 0 && fragments[i - 1].expr !== undefined) ||
      (i < fragments.length - 1 && fragments[i + 1].expr !== undefined)
    if (options.collapse && adjacent && /^[ \t]+$/.test(fragment.literal)) {
      parts.push('" "')
      continue
    }
    parts.push(JSON.stringify(options.collapse
      ? collapseWhitespace(fragment.literal, { first: i === 0, last: i === fragments.length - 1 })
      : escapeHTMLText(fragment.literal)))
  }
  // Collapsing removes the layout-only fragments around an interpolation; padding
  // the expression with `""` for them would only add noise to the generated JS.
  const meaningful = parts.filter((p) => p !== '""')
  return meaningful.length > 0 ? meaningful.join(' + ') : '""'
}

/**
 * Collapse a block-context text fragment; empty fragments are dropped by the caller.
 * Whitespace runs become one space, and only the run's EDGES are trimmed — a space
 * that touches an interpolation is a separator (`{{ total }} USD` must not become
 * `{{ total }}USD`), while the layout whitespace of a multi-line template does
 * not survive into the output.
 */
function collapseWhitespace(text: any, { first = false, last = false } = {}) {
  let out = escapeHTMLText(text).replace(/\s+/g, ' ')
  // Only a LINE BREAK at an edge is layout. A space at the run's edge on the SAME line
  // was authored (`<b>x</b> — y`, `… total, <a>my account</a>`) and is what the reader sees
  // between two inline pieces; the client builds that text node verbatim, so trimming it
  // here paints one space fewer than hydration does — a real flicker the compare below
  // reports and the paint must not cause (measured on the reference project's
  // SignupForm and ProductDetail).
  if (first && /^\s*\n/.test(String(text))) out = out.replace(/^ /, '')
  if (last && /\n\s*$/.test(String(text))) out = out.replace(/ $/, '')
  return out
}

/**
 * Compile one LDT expression to SSR JS.
 * state.* → state.*, props.* → props.*, bridge.<name>.<key> → __b("<name>","<key>")
 * The bridge segments accept the kebab-case ids file 05 documents (§1.1 —
 * `gift-cards`), so `bridge.gift-cards.count` rewrites like any other home.
 * @private
 */
function compileExpression(expr: any, _ctx: any) {
  // The bridge rewrite is the ONE grammar in expressionRefs.js — the mount path
  // shares it, so the two evaluators cannot drift apart.
  return mapBridgeRefs(String(expr || ''), (id, key) => `__b("${id}","${key}")`)
    .replace(/\bctx\.state\./g, 'state.')
    .replace(/\bstate\./g, 'state.')
    .replace(/\bprops\./g, 'props.')
}

/** Emit an `html.push(...)` statement, indented one level inside the function body. */
function push(ctx: any, expression: any, depth: any) {
  ctx.code.push(`${jsIndent(depth)}html.push(${expression})`)
  ctx.emitted = true
}

/** Build the open-tag expression: static prefix, runtime attributes, then the tail. */
function openExpr(indent: any, staticParts: any, dynamicParts: any, tail = '>') {
  if (!dynamicParts || dynamicParts.length === 0) return JSON.stringify(`${indent}${staticParts}${tail}`)
  return [JSON.stringify(`${indent}${staticParts}`), ...dynamicParts, JSON.stringify(tail)].join(' + ')
}

/** JS indentation: two spaces per template level, offset by the function body. */
function jsIndent(depth: any) {
  return '  ' + '  '.repeat(depth)
}

/** Attribute value accessor (plain string or the parser's { value } object). */
function attrValue(node: any, key: any) {
  const raw = node.attrs?.[key]
  if (raw === undefined || raw === null) return null
  return String(typeof raw === 'object' ? (raw.value ?? '') : raw)
}

/** `<Template #fallback>` / `v-slot` templates render on the client, never inline. @private */
function isSlotTemplate(node: any) {
  if (node.type === 'element' && node.tag === 'Template') return true
  return Object.keys(node.attrs || {}).some((k) => k.startsWith('#') || k.startsWith('v-slot'))
}

/** The `#fallback` arm of one `<ErrorBoundary>` (an arm, never inline markup). @private */
function isFallbackArm(node: any) {
  if (!node || node.type !== 'element' || node.tag !== 'Template') return false
  return Object.keys(node.attrs || {}).some((key) => key.startsWith('#') && key !== '#default')
}

/** Whitespace-only text nodes are layout, not content — the emitter indents itself. @private */
function isWhitespaceText(node: any) {
  if (!node || node.type !== 'text') return false
  const value = node.value ?? node.content ?? ''
  return String(value).trim() === ''
}

/** Escape text content (attribute values are escaped at runtime too). */
function escapeHTMLText(str: any) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Escape an attribute value at compile time. */
function escapeHTML(str: any) {
  return escapeHTMLText(str).replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

/**
 * The `data-motion` / `data-motion-id` pair of an element that one or more
 * `<Motion>` blocks target. `data-motion` is a JSON ARRAY of IRs:
 * one attribute cannot hold two independent documents, and two motions may address
 * the same element (the review's H-09).
 * @private
 */
function motionAttributes(node: any) {
  const irs = node?._motions
  if (!Array.isArray(irs) || irs.length === 0) return ''
  const ids = irs.map((ir: any) => ir.id).join(' ')
  return ` data-motion-id="${escapeHTML(ids)}" data-motion="${escapeHTML(JSON.stringify(irs))}"`
}
