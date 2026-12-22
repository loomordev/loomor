/**
 * Update Function Generator
 * Phase 2: Generate specific DOM update functions per state key
 * 
 * This is the CORE of fine-grained reactivity!
 * Generates: ctx.__updates[key] = (newValue) => { ... specific DOM updates ... }
 * 
 * @module compiler/codegen-updates
 */

import { compileExpression, compileEventListener, motionMarkerValues } from './codegen-mount.js'
import { REGION_TAGS, boundaryForRef, stripRefKind } from './reference-tracker.js'
import { expandItemKeyRef } from './expressionRefs.js'
import { MUSTACHE_PATTERN, replaceMustache } from './mustache.js'
import { authoredEvidence } from './sourceMap.js'
import {
  classExpression, styleExpression, classValue, styleValue, isObjectLiteral, staticPiece,
} from './classStyle.js'
import {
  domPropertyName, bindingIsAttribute, elementCreationExpression, isForeignNamespace,
  NAMESPACE_ROOT_TAGS, NAMESPACE_URLS, NS_HTML, NS_MATHML, NS_SVG,
} from './dom-props.js'
import { isURLAttribute } from './dom-props.js'

/** One generated-line → authored-position pair (row 61). @private */
type ChunkLineMap = Array<{ line: number, sourceLine: number, sourceColumn: number, evidence?: string | null }>

/**
 * The authored position of the construct an update operation belongs to.
 *
 * Update ops carry a target ID (`text_0_1`, `branch_1`, `loop_0_2`, `show_0_3`), and
 * the reference map already stores the original AST node under exactly that ID — so
 * the line an update must report is the line of the node that authored it, never the
 * line of the state key or the order the op happened to be generated in.
 * @private
 */
function authoredPosition(target: string, refMap: any): { line: number, column: number } | null {
  const lookup = target.startsWith('text_') || target.startsWith('el_')
    ? refMap?.elements
    : target.startsWith('branch_')
      ? refMap?.branches
      : target.startsWith('loop_')
        ? refMap?.loops
        : refMap?.regions
  return authoredNodePosition(lookup?.get?.(target)?.originalNode)
}

/**
 * The position an AST node was written at, or null when it has none.
 *
 * A node without a position (cabin-expanded markup has its `line` deleted on purpose) stays unmapped instead of inheriting an unrelated host line.
 * @private
 */
function authoredNodePosition(node: any): { line: number, column: number, evidence?: string | null } | null {
  if (!node || !Number.isFinite(node.line) || node.line < 1) return null
  return {
    line: node.line,
    column: Number.isFinite(node.column) ? node.column : 0,
    // What the self-check can verify on that authored line (row 61).
    evidence: authoredEvidence(node),
  }
}

/**
 * Record the authored position for every line appended since `fromIndex`.
 *
 * Lines are counted the way the final chunk is joined (`\n`), so an emitted string
 * that contains more than one line maps EVERY one of them. Entries are chunk-relative;
 * the caller that splices the chunk into the module shifts them into module coordinates.
 * @private
 */
export function recordChunkLines(
  map: ChunkLineMap | null,
  code: any[],
  fromIndex: number,
  position: { line: number, column: number, evidence?: string | null } | null,
): void {
  if (!map || !position) return
  let line = 1
  for (let i = 0; i < fromIndex; i++) line += String(code[i]).split('\n').length
  for (let i = fromIndex; i < code.length; i++) {
    const chunk = String(code[i])
    const count = chunk.split('\n').length
    for (let offset = 0; offset < count; offset++) {
      map.push({
        line: line + offset,
        sourceLine: position.line,
        sourceColumn: position.column,
        evidence: position.evidence ?? null,
      })
    }
    line += count
  }
}

/**
 * Binding plan for one <For> item template (item-level adoption).
 *
 * The plan is the shared contract between the two emitters that must agree on
 * the same item DOM: the SSR generator stamps `data-loomor-item` (the item key)
 * on the item root and `data-loomor-iref` on every binding-bearing element;
 * the client `bindLoopItem_*` resolves those handles instead of re-creating
 * the DOM, so hydration keeps the server's item nodes.
 *
 * One asymmetry is DELIBERATE and measured: the client's own item creation emits
 * `data-loomor-iref` but not `data-loomor-item`, so a row the reconciler BUILT has no
 * key stamp. The only reader of that stamp is adoption (`hydrateSSR`, and
 * `codegen-fine-grained.ts`'s `stamped`), so the cost is bounded to one rebuild: a
 * second hydration over a DOM holding such a row treats it as unknown, removes it and
 * rebuilds it in its place — measured from the field on an 8-row list (`?tamper=`
 * structure case): 8 rows, 0 duplicates, 0 errors, 5 ms, the rebuilt row at its right
 * index with the right values, and its `data-loomor-iref` children back. Emitting the
 * stamp on the client path too would let that second adoption REUSE the row; nothing
 * else in the runtime depends on it, so the gap is not a defect until something does.
 *
 * Returns null when the template cannot be adopted (keyless loop, non-element
 * root, or control-flow/cabin content the item render path cannot build) —
 * those loops keep the re-render-into-the-anchor path.
 *
 * @param {object} loopMeta - Loop metadata from reference-tracker
 * @returns {object|null} { rootPath, byPath, entries, itemName }
 */
export function computeItemPlan(loopMeta: any) {
  // Named-key expansion: `key="methods.cartKey"` becomes a
  // first-argument call here, so BOTH dialects compile the same key expression.
  const keyRaw = expandItemKeyRef(loopMeta.keyExpr, loopMeta.itemName || 'item')
  const itemName = loopMeta.itemName || 'item'
  const templateNodes = loopMeta.itemTemplate || []
  if (!keyRaw) return null
  const root = templateNodes[0]
  if (!root || root.type !== 'element') return null

  // Item adoption needs the item DOM to be reproducible handle-for-handle. Control
  // regions (`<Show>`/`<Portal>`/`<ClientOnly>`/`<Html>`) and other control flow are
  // not stamped by the SSR item path — their boundaries belong to the island, not to
  // an item — so a loop that contains one keeps the re-render path.
  //
  // Two control tags are the exception, because neither emits a boundary of its own:
  //
  //  - `<If>` picks nodes: what varies per row is WHICH arm, recorded in `branches` and
  //    stamped by SSR as `data-loomor-arm`, so hydration adopts only on a match;
  //  - `<Show>` keeps its nodes and toggles `display`, so the DOM is row-independent —
  //    what the adopted row needs is the display rule itself, recorded per owned
  //    element (`{ kind: 'display' }`) exactly where `genLoopItemShow` puts it.
  // `<Cabin>` is deliberately NOT in this set: the cabin pre-pass inlines every
  // `<Cabin>` before this plan is computed, so an element with that tag never reaches
  // here — and if one ever did, it is a compiler bug, not a template limitation, which
  // `genLoopItemRender` reports with the loud "was not inlined" error instead of quietly
  // downgrading the loop (a guard here would claim cabins are unsupported, and they are
  // not: an inlined cabin's own elements are walked like any other).
  const UNSUPPORTED_TAGS = new Set([
    'For', 'ErrorBoundary', 'Template', 'Slot', 'Fragment',
    'Portal', 'ClientOnly', 'Html', 'Await',
  ])
  // Tags with no element of their own: a `<Show>` display rule passes through them to
  // the elements it owns, the same way the render path keeps its collector open.
  const DISPLAY_PASSTHROUGH = new Set(['Fragment', 'Slot', 'ErrorBoundary', 'ClientOnly', 'Case', 'Default', 'If'])
  const displayCondition = (node: any) => {
    const raw = node.attrs?.when ?? node.attrs?.[':when'] ?? 'false'
    return mapItemExpr(typeof raw === 'object' ? (raw as any).value : raw)
  }
  const entries: any[] = []
  const byPath = new Map<any, any>()
  const branches: any[] = []
  let counter = 0
  let supported = true

  // Text runs mirror codegen-ssr collectEntries: consecutive text children form
  // ONE DOM text node, whitespace-only children are dropped without consuming a
  // run — the bind path selects text nodes by run ordinal.
  const textRuns = (children: any) => {
    const runs: any[] = []
    let current: any = null
    for (const child of children || []) {
      if (!child) continue
      if (child.type === 'text') {
        const text = String(child.value ?? child.content ?? '')
        if (!text.trim()) continue
        if (current) { current.text += text; continue }
        // The run keeps the FIRST text node's position: the bind entry maps the
        // generated `__q` line back to the authored interpolation it resolves.
        current = { text, line: child.line, column: child.column }
        runs.push(current)
        continue
      }
      current = null
    }
    return runs
  }

  /**
   * @param displayExpr - the `<Show>` rule this node inherits, if any: set by an
   *   enclosing `<Show>`, cleared by the first element it owns (one level only) and
   *   replaced by a nested `<Show>`'s own rule.
   */
  const walk = (node: any, path: any, displayExpr: string | null = null) => {
    if (!supported) return
    if (!node) return
    if (node.type === 'text') return
    if (node.type !== 'element') {
      // Cabins and other parser-typed constructs expand on the server but have no
      // client item counterpart — this loop keeps the re-render path.
      supported = false
      return
    }
    if (UNSUPPORTED_TAGS.has(node.tag)) {
      supported = false
      return
    }
    const pathKey = path.join('_')
    // `<If>` owns no DOM: record its condition (document order is the bit order both
    // dialects agree on) and keep walking into the arm, whose elements carry handles.
    if (node.tag === 'If') {
      const rawCond = node.attrs?.cond ?? node.attrs?.[':cond'] ?? node.attrs?.is ?? node.attrs?.[':is'] ?? 'false'
      const condition = String(typeof rawCond === 'object' ? (rawCond as any).value : rawCond)
      // `raw` is compiled by each dialect its own way (SSR through `compileExpression`
      // with the island's props scope, the item path through `mapItemExpr`), so both
      // read the SAME authored condition and neither inherits the other's mapping.
      branches.push({ path: pathKey, raw: condition, expr: mapItemExpr(condition) })
    }
    const attrs = Object.entries<any>(node.attrs || {})
    const runs = textRuns(node.children)
    const hasTextBinding = runs.some((r) => r.text.includes('{{'))
    const hasAttrBinding = attrs.some(([k, v]) =>
      !k.startsWith('@') && !k.startsWith(':') && String(typeof v === 'object' ? (v as any).value : v).includes('{{'))
    // Property bindings (`:checked`, `:value`, …) belong to the plan too: without
    // an entry they are set once at render and an ADOPTED item would keep the
    // server's value while the item changes.
    const propAttrs = attrs.filter(([k]) => k.startsWith(':'))
    const hasEvent = attrs.some(([k]) => k.startsWith('@'))
    // A `<Show>` displays its first element level: this element IS that level when the
    // rule reached it, and everything below it is displayed by it instead.
    const ownedByShow = displayExpr !== null && node.tag !== 'Show' && !DISPLAY_PASSTHROUGH.has(node.tag)

    if (node.tag !== 'If' && (hasTextBinding || hasAttrBinding || propAttrs.length > 0 || hasEvent || ownedByShow)) {
      const handle = `it_el${counter++}`
      byPath.set(pathKey, handle)
      let ordinal = 0
      // Every entry carries its authored position (row 61): the adopted-item bind
      // function maps its handle lookups back to the tag the author wrote.
      const where: { line?: number; column?: number } = authoredNodePosition(node) || {}
      // The display rule a `<Show>` owns: re-applied on every item update, so an
      // adopted row hides/shows the very nodes the server shipped (genLoopItemShow).
      if (ownedByShow) entries.push({ kind: 'display', path: pathKey, handle, expr: displayExpr, ...where })
      for (const run of runs) {
        if (run.text.includes('{{')) {
          entries.push({ kind: 'text', path: pathKey, handle, ordinal, template: run.text, line: run.line ?? where.line, column: run.column ?? where.column })
        }
        ordinal++
      }
      for (const [k, v] of attrs) {
        const raw = typeof v === 'object' ? (v as any).value : v
        if (k.startsWith('@')) {
          // Keep the whole attribute value so `.stop`/`.prevent` reach the emit.
          entries.push({ kind: 'event', path: pathKey, handle, event: k.slice(1), value: v, ...where })
        } else if (!k.startsWith(':') && String(raw).includes('{{')) {
          entries.push({ kind: 'attr', path: pathKey, handle, attr: k, template: String(raw), ...where })
        } else if (k.startsWith(':')) {
          // The authored name is the ATTRIBUTE spelling (`:tabindex`); the adopted item
          // writes `b.el[b.prop]`, so the plan carries the PROPERTY name
          // (`tabIndex`) — otherwise adoption re-applied the binding to an expando the
          // render path had stopped using (compiler/dom-props).
          const prop = domPropertyName(k.slice(1))
          entries.push({
            kind: 'prop',
            path: pathKey,
            handle,
            // The adopted item re-applies the binding through `__apply`, which needs the
            // SAME namespace decision the render path made (compiler/dom-props).
            foreign: isForeignNamespace(node.ns),
            prop,
            expr: String(raw),
            // A static `class`/`style` sibling travels WITH the binding: the adopted
            // item re-applies the value, and the server's names must survive that.
            staticValue: prop === 'class' || prop === 'style' ? staticPiece(node.attrs, prop) : null,
            ...where,
          })
        }
      }
    }

    // The rule for this node's children: a `<Show>` replaces it with its own, a
    // transparent tag (or an `<If>`, whose arms sit at the same level) passes it on,
    // and an ordinary element consumes it for itself (one level only).
    const childDisplay = node.tag === 'Show'
      ? displayCondition(node)
      : DISPLAY_PASSTHROUGH.has(node.tag) ? displayExpr : null
    let index = 0
    for (const child of node.children || []) {
      walk(child, [...path, index], childDisplay)
      index++
    }
  }

  walk(root, [...(loopMeta.path || []), 0])
  if (!supported) return null

  return {
    rootPath: [...(loopMeta.path || []), 0].join('_'),
    keyRaw,
    itemName,
    byPath,
    entries,
    branches,
  }
}

/**
 * Generate update functions for all state keys.
 * Each state key gets its own update function with specific DOM operations.
 * 
 * @param {object} bindingMetadata - From binding-analyzer
 * @param {object} refMap - From reference-tracker
 * @param {object} [options]
 * @param {Array<{line: number, sourceLine: number, sourceColumn: number}>} [options.lineMap]
 *   Filled with chunk-relative `generated line → authored line` pairs (row 61).
 *   Each operation maps to the node named by its target ID, so an update that throws
 *   reports the authored element/text/If/For that owns it, not the state key.
 * @returns {string} Generated update functions code
 */
export function generateUpdateFunctions(bindingMetadata: any, refMap: any, options: any = {}) {
  const lineMap: ChunkLineMap | null = options.lineMap || null
  const ctx = {
    code: [] as any[],
    indent: '  ',
    bindingMetadata,
    refMap,
    lineMap,
    shells: options.shells || null,
    // A loop item's listener is authored code too: a throw must name the island that
    // owns it, exactly like the mount path's listeners (codegen-mount `islandRef`).
    islandRef: options.islandRef || null,
  }

  /**
   * The `<For>` that OWNS a ref id, or null for a top-level ref.
   *
   * A binding inside a `<For>` item template binds the LOOP VARIABLE, so its
   * update cannot be written by a top-level element assignment: emitting
   * `refs.el_0_0_0.className = item.id === …` produced a ReferenceError the
   * moment the dependency changed (the loop variable is not in scope in an
   * update function) and the new value never reached the DOM.
   * @private
   */
  const owningLoop = (refId: any) => {
    const path = stripRefKind(refId)
    let found: any = null
    for (const id of refMap.loops.keys()) {
      const loopPath = stripRefKind(id)
      if (!path.startsWith(`${loopPath}_`)) continue
      if (!found || loopPath.length > stripRefKind(found).length) found = id
    }
    // A ROW owns the lists inside it (08 §1): the row's own `__apply` builds and
    // re-applies them, and their ref lives in the row's closure, not on `refs`. So an
    // island-scope update for a key read only inside such a list must re-apply the
    // nearest loop that HAS a reconciler — climbing out of every row-owned list on the
    // way. Emitting the inner one produced a guard on a ref the island does not have
    // (`refs.loop_a_b` is undefined, so the handler did nothing) around a call passing
    // the row's alias (`column.cards`), a name that does not exist in this scope — the
    // C24 stale-text bug: the write reached no node and reported nothing.
    while (found) {
      const owner = loopOwnerOf(found, refMap)
      if (owner.kind !== 'loop') return found
      found = owner.id
    }
    return null
  }

  /** The boundary owning this op's target (or null). @private */
  const owningBoundary = (refId: any) => boundaryForRef(refId, refMap)

  /** A loop's `each` source, as a JS expression against the update scope. @private */
  const loopSource = (loopId: any) => {
    let raw = String(refMap.loops.get(loopId)?.expression || '').trim()
    const mustache = /^\{\{([\s\S]+)\}\}$/.exec(raw)
    if (mustache) raw = mustache[1].trim()
    return compileExpression(raw, 'ctx.state')
  }
  
  // One guarded step per update operation that lives under an `<ErrorBoundary>`
  // Without this, a computed that throws on a later frame killed every
  // sibling write of the same key and the region kept stale markup; the boundary now
  // reports the failure and its `#fallback` takes the subtree's place. The boundary
  // may be absent (an adopted page whose refs were rebuilt), in which case the step
  // runs unguarded exactly as before.
  if (refMap.boundaries && refMap.boundaries.size > 0) {
    ctx.code.push('/** Run one update step under its <ErrorBoundary> when it has one. */')
    // The phase is passed through: a DOM step is `render`, an effect's reaction is
    // `effect`, and the boundary names itself in the report either way.
    ctx.code.push("function __guard(boundary, run, phase) { return boundary ? boundary.attempt(run, phase) : run() }")
    ctx.code.push('')
  }

  ctx.code.push('/**')
  ctx.code.push(' * Create update functions - compiler-generated DOM updates')
  ctx.code.push(' * Each function updates specific DOM nodes when state changes')
  ctx.code.push(' */')
  ctx.code.push('function createUpdateFunctions(refs, state, ctx) {')
  ctx.code.push('  return {')
  
  const stateKeys = Array.from<any>(bindingMetadata.updateStrategy.keys())

  // A portal's content is built by its DESCENDANTS — an arm, a row, a client-only
  // region — so its move cannot be tied to one dependency. Every write re-applies each
  // portal in document order, AFTER the ops above have inserted their nodes, and the
  // apply is idempotent (only nodes outside the target move). That is what carries a
  // menu a click opened into the target, and what leaves it in the island when the
  // target is gone.
  const portalRegions = [...(refMap.regions || new Map<any, any>())]
    .filter(([, meta]: any) => meta.kind === 'portal')
    .sort((a: any, b: any) => comparePaths(a[1].path || [], b[1].path || []))

  for (let i = 0; i < stateKeys.length; i++) {
    const key = stateKeys[i]
    const ops = bindingMetadata.updateStrategy.get(key)
    const isLast = i === stateKeys.length - 1
    
    // state.email → email (state proxy calls by key); bridge.cart.items keeps its
    // full dependency as the key (bridge subscriptions call by dependency) so it cannot collide with the state key 'items'.
    // A state key is an identifier (E_COMPILE_STATE_KEY rejects anything else at the
    // declaration), so the property name needs no quoting; a bridge dependency keeps
    // its dotted form as a quoted string. Review temp06 §L05.
    const keyName = key.startsWith('bridge.') ? `'${key}'` : key.split('.').pop()
    
    ctx.code.push(`    ${keyName}: (newValue, oldValue) => {`)
    
    // Generate update operations (the dependency lets an operation decide whether
    // the bare newValue is enough or the full expression must be re-evaluated)
    ;(ctx as any).currentDep = key
    // Ops that write INSIDE a `<For>` item are item-relative: re-apply that loop's
    // items instead (reconcile with the same source re-runs every item's
    // __itemApply, adopted nodes included, so the change lands in each item).
    const loopsToReapply = new Set<any>()
    for (const op of ops) {
      const owner = owningLoop(op.target)
      if (owner) { loopsToReapply.add(owner); continue }
      const boundary = owningBoundary(op.target)
      const from = ctx.code.length
      if (boundary) ctx.code.push(`      __guard(refs.${boundary}, () => {`)
      generateUpdateOperation(op, ctx)
      if (boundary) ctx.code.push(`      })`)
      recordChunkLines(lineMap, ctx.code, from, authoredPosition(op.target, refMap))
    }
    for (const loopId of loopsToReapply) {
      const boundary = owningBoundary(loopId)
      const from = ctx.code.length
      ctx.code.push(`      // The dependency is read inside <For> items — the loop variable binds it`)
      ctx.code.push(`      // there, not here, so the items are re-applied with their own scope.`)
      if (boundary) ctx.code.push(`      __guard(refs.${boundary}, () => {`)
      ctx.code.push(`      if (refs.${loopId}) {`)
      // `true`: a non-item dependency changed, so every row must be re-read.
      ctx.code.push(`        reconcileLoop_${loopId}(refs.${loopId}, ${loopSource(loopId)}, state, ctx, true)`)
      ctx.code.push(`      }`)
      if (boundary) ctx.code.push(`      })`)
      recordChunkLines(lineMap, ctx.code, from, authoredPosition(loopId, refMap))
    }
    for (const [portalId, portalMeta] of portalRegions) {
      ctx.code.push(`      // <Portal> — carry what the steps above inserted into the target, if it is there.`)
      ctx.code.push(`      ${regionApplyCall({ id: portalId, meta: portalMeta })}`)
    }
    (ctx as any).currentDep = null
    
    ctx.code.push(`    }${isLast ? '' : ','}`)
  }
  
  ctx.code.push('  }')
  ctx.code.push('}')
  
  return ctx.code.join('\n')
}

/**
 * Generate single update operation.
 * @private
 */
function generateUpdateOperation(op: any, ctx: any) {
  switch (op.type) {
    case 'updateTextContent':
      generateTextUpdate(op, ctx)
      break
      
    case 'updateProperty':
      generatePropertyUpdate(op, ctx)
      break
      
    case 'updateClass':
      generateClassUpdate(op, ctx)
      break
      
    case 'updateStyle':
      generateStyleUpdate(op, ctx)
      break
      
    case 'updateConditional':
      generateConditionalUpdate(op, ctx)
      break
      
    case 'updateLoop':
      generateLoopUpdate(op, ctx)
      break

    case 'show':
      // <Show when> — the region's display toggle. The apply
      // function re-reads the condition itself, exactly like applyBranch_* does.
      ctx.code.push(`      // Update <Show> region visibility`)
      ctx.code.push(`      applyShow_${op.target}(state, ctx, refs)`)
      break

    case 'html':
      // <Html value> — re-materialize the region's raw content.
      ctx.code.push(`      // Update <Html> region content`)
      ctx.code.push(`      applyHtml_${op.target}(state, ctx, refs)`)
      break
  }
}

/**
 * Generate text content update.
 * Uses newValue parameter instead of state reference
 */
function generateTextUpdate(op: any, ctx: any) {
  ctx.code.push(`      // Update text content`)
  ctx.code.push(`      if (refs.${op.target}) {`)

  // A bare dependency interpolation ({{ state.count }} / {{ bridge.cart.count }})
  // is exactly the subscribed value. Anything richer (mixed deps, method calls,
  // template text) must be re-evaluated, otherwise the writer would write the raw
  // dependency value and lose formatting like toFixed().
  // The RAW expression keeps its edge whitespace: a run like `{{ x }} <b>…</b>`
  // ends in a single authored space, and trimming before compile would delete
  // it from every update — the parity guard caught exactly that (the price lost its separator before "USD" after hydration). trim() is
  // only the BARE-dependency test, never the compiled text.
  const rawExpr = String(op.expression || '')
  const isBare = rawExpr.trim().replace(/^\{\{\s*|\s*\}\}$/g, '').trim() === ctx.currentDep

  // Null/undefined render empty, matching SSR's `__esc` (parity). The
  // non-bare branch is already null-guarded per interpolation by compileExpression,
  // so only the whole-value case needs the guard here; the bare dependency value is
  // the raw source (`state.x`), so it needs it directly.
  // The write goes through the runtime's `writeBoundText`, not a bare `textContent`
  // assignment: inside a `contenteditable` the DOM is the person's while the caret is in
  // it, so a patch that arrives mid-typing (another tab's write, an ISR revalidation, this
  // tab's own earlier commit re-stamped) waits for `blur` instead of replacing what was
  // typed. See `runtime/RuntimeAPI.ts :: writeBoundText` for the rule and its reproduction.
  if (isBare) {
    ctx.code.push(`        writeBoundText(refs.${op.target}, newValue)`)
  } else {
    // Non-bare: `compiled` is a template literal whose every interpolation is
    // already null-guarded by compileExpression, so the whole value is a string and
    // needs no further check (evaluating it twice would also double-call methods).
    // `compileExpression` already maps `props.` → `ctx.props.` (idempotently), so a
    // second pass here only corrupted it into `ctx.ctx.props.` (F-01).
    const compiled = compileExpression(rawExpr, 'ctx.state')
    ctx.code.push(`        writeBoundText(refs.${op.target}, ${compiled})`)
  }

  ctx.code.push(`      }`)
}

/**
 * The value expression an update writer should assign.
 *
 * Only a BARE dependency binding receives the subscribed value as `newValue`.
 * A richer expression (`:disabled="computed.outOfStock"`,
 * `:href="'/brands/' + computed.product.brand"`) must be RE-EVALUATED: `newValue`
 * is only the changed dependency, so assigning it raw would put the dependency
 * into the DOM — an items ARRAY into `disabled` is truthy and silently disables
 * the control, and the very same write corrupts `href` (the rule generateTextUpdate already follows for text).
 * @private
 */
function bindingValueExpr(op: any, ctx: any) {
  // Same rule as generateTextUpdate: edge whitespace survives compile (task K).
  const rawExpr = String(op.expression || '')
  const isBare = rawExpr.trim().replace(/^\{\{\s*|\s*\}\}$/g, '').trim() === ctx.currentDep
  if (isBare) return 'newValue'
  return compileExpression(rawExpr, 'ctx.state')
}

/**
 * Generate property update with cursor preservation.
 * Uses newValue parameter instead of state reference
 */
function generatePropertyUpdate(op: any, ctx: any) {
  const ref = `refs.${op.target}`
  const value = bindingValueExpr(op, ctx)
  // The author writes the ATTRIBUTE name (`:tabindex`); the DOM property is
  // `tabIndex`. Assigning the authored spelling invented an expando that painted
  // nothing — see compiler/dom-props.
  const property = domPropertyName(op.property)
  // A FOREIGN element takes every name as an ATTRIBUTE: `cx`, `cy`, `d` and every other
  // geometry/data name is a read-only IDL accessor, so `refs.el.cx = v` throws and the
  // binding never paints (the caret op below is therefore unreachable there — `:value`
  // needs a control, and no control lives in an SVG or MathML subtree).
  const foreign = op.foreign === true

  ctx.code.push(`      // Update property: ${property}`)
  ctx.code.push(`      if (${ref}) {`)

  if (isURLAttribute(op.property)) {
    // A URL-bearing attribute never receives a script URL: `safeURL` answers null and
    // the attribute is removed instead (SSR and mount read the same rule).
    ctx.code.push(`        { const __u = safeURL('${op.property}', ${value}); if (__u == null) ${ref}.removeAttribute('${op.property}'); else ${ref}.setAttribute('${op.property}', String(__u)) }`)
    ctx.code.push(`      }`)
    return
  }
  
  if (op.preserveCursor && !foreign) {
    // Preserve the caret — but only for a write this control caused, and only on a
    // control that HAS a caret.
    //
    // The rule used to skip the assignment whenever the input had focus, which also
    // dropped writes that came from ANYWHERE ELSE: an island that clears its fields
    // after a submit left the text on screen, because the field it just cleared still
    // held the caret (a cleared password that stays visible). The caret only needs
    // protecting while the DOM already agrees with the value — typing keeps them
    // equal, so the write is a no-op anyway — while a value that DIFFERS came from
    // state (a handler, a bridge, a reset) and must land.
    //
    // `:value` is not only an `<input>`: `<select :value>` is a legal template and a
    // real `<select>` has no `setSelectionRange` (and no numeric `selectionStart`, the
    // read is `undefined` — which is not `null`, so the old test let it through). The
    // call therefore THREW inside the writer, and the exception took the rest of the
    // update with it: the handler that caused the write aborted halfway (`state.set`
    // → update fn), so a form reset stopped after the first field. The caret is now
    // an OPT-IN the element itself answers: no API, no caret step, the value still
    // lands.
    ctx.code.push(`        // Preserve cursor position (only a control that has one)`)
    ctx.code.push(`        const __next = ${value}`)
    ctx.code.push(`        if (${ref}.${property} !== String(__next ?? '')) {`)
    ctx.code.push(`          const __caret = typeof ${ref}.selectionStart === 'number' && typeof ${ref}.setSelectionRange === 'function'`)
    ctx.code.push(`          const start = __caret ? ${ref}.selectionStart : null`)
    ctx.code.push(`          const end = __caret ? ${ref}.selectionEnd : null`)
    ctx.code.push(`          ${ref}.${property} = __next`)
    ctx.code.push(`          if (start !== null && end !== null) {`)
    // A shorter value (a cleared field) leaves the old caret past the end, so it is
    // clamped instead of restored — otherwise the browser clips it mid-write and the
    // caret jumps to the start on the next keystroke.
    ctx.code.push(`            const __len = String(__next ?? '').length`)
    ctx.code.push(`            ${ref}.setSelectionRange(Math.min(start, __len), Math.min(end, __len))`)
    ctx.code.push(`          }`)
    ctx.code.push(`        }`)
  } else if (!bindingIsAttribute(property, foreign)) {
    // Regular property update
    ctx.code.push(`        ${ref}.${property} = ${value}`)
  } else {
    // Hyphenated names (`aria-expanded`, `data-*`) are attributes, never DOM
    // properties — `refs.el.aria-expanded = x` would not even parse.
    // The null test parenthesizes the value: without it a ternary value binds to
    // the `== null` comparison instead of the whole expression, and the writer
    // would REMOVE the attribute exactly when it should be set.
    ctx.code.push(`        if ((${value}) == null) ${ref}.removeAttribute('${op.property}')`)
    ctx.code.push(`        else ${ref}.setAttribute('${op.property}', String(${value}))`)
  }
  
  ctx.code.push(`      }`)
}

/**
 * Generate class binding update.
 *
 * The whole value is written, exactly like the mount path builds it: an object
 * literal is a set of conditional names, a static `class` is a piece, and anything
 * else is the class string itself. The old emitter matched entries with
 * `/(\w+)\s*:\s*([\w.]+)/` and toggled them one by one, which silently dropped every
 * entry it could not match (`'is-wide': !state.narrow`, a ternary, a quoted key) AND
 * toggled the WRONG name: an op is keyed by state key, not by class name, so a write
 * to `narrow` toggled `active`. Writing the whole attribute is also what keeps the
 * static class (the toggle path happened to preserve it, the string path did not).
 */
function generateClassUpdate(op: any, ctx: any) {
  const ref = `refs.${op.target}`
  const value = classStyleValue('class', op, (expr: any) => compileExpression(expr, 'state'))

  ctx.code.push(`      // Update class`)
  ctx.code.push(`      if (${ref}) {`)
  // `setAttribute` (not `.className`): on an SVG element `className` is a read-only
  // SVGAnimatedString, so the assignment threw and every later binding in the same
  // update function silently never ran.
  ctx.code.push(`        { const __cls = ${value}; ${ref}.setAttribute('class', __cls == null ? '' : String(__cls)) }`)
  ctx.code.push(`      }`)
}

/**
 * Generate style binding update (cssText, so declarations the value no longer names
 * are actually removed — the old emitter assigned only the properties it parsed).
 */
function generateStyleUpdate(op: any, ctx: any) {
  const ref = `refs.${op.target}`
  const value = classStyleValue('style', op, (expr: any) => compileExpression(expr, 'state'))

  ctx.code.push(`      // Update style`)
  ctx.code.push(`      if (${ref}) {`)
  ctx.code.push(`        { const __st = safeStyle(${value}); ${ref}.style.cssText = __st }`)
  ctx.code.push(`      }`)
}

/**
 * The full `:class`/`:style` value of an update op, as one JS expression.
 *
 * Shared by the three client write sites (initial mount, per-key update, loop item)
 * and built from the same grammar SSR uses (`compiler/classStyle`), so the value a
 * binding writes can never depend on which path wrote it.
 * @private
 */
function classStyleValue(prop: 'class' | 'style', op: any, compile: (expr: string) => string) {
  const isClass = prop === 'class'
  // A ':'-binding is one bare expression (no mustache wrapper — the validator refuses
  // `:class="{{ … }}"`), so there is nothing to strip here.
  const source = op.expression
  const dynamic = isObjectLiteral(source)
    ? (isClass ? classExpression(String(source), compile) : styleExpression(String(source), compile))
    : compile(source)
  return isClass ? classValue(op.staticValue, dynamic) : styleValue(op.staticValue, dynamic)
}

/**
 * Generate conditional rendering update (mount/unmount).
 */
function generateConditionalUpdate(op: any, ctx: any) {
  // EVERY branch shares one body, applyBranch_*: the mount/unmount decision is the
  // same whoever asks (the branch's own dependency, its parent's mount, or the
  // initial pass that applies the whole template once against the current state).
  ctx.code.push(`      // Update conditional rendering`)
  ctx.code.push(`      applyBranch_${op.target}(state, ctx, refs)`)
}

/**
 * Generate loop update (reconciliation).
 */
function generateLoopUpdate(op: any, ctx: any) {
  const ref = `refs.${op.target}`
  // A loop bound DIRECTLY to the dependency (`each="bridge.cart.items"`) IS the
  // notified value: the state proxy passes the state key's value and a bridge
  // subscription passes the subscribed key's value, and re-reading a
  // derived bridge inside its own notification would re-enter it. A loop bound to
  // anything else — a projection such as `computed.items` — must re-evaluate that
  // expression instead: the notified value is the RAW dependency, and feeding it
  // to the reconciler would render the unfiltered source list.
  const rawExpr = String(op.expression || '').trim()
  const isBare = rawExpr.replace(/^\{\{\s*|\s*\}\}$/g, '').trim() === ctx.currentDep
  const expression = isBare
    ? 'newValue'
    : compileExpression(rawExpr, 'ctx.state')
  ctx.code.push(`      // Update loop`)
  ctx.code.push(`      if (${ref}) {`)
  // `false`: the collection changed — only rows whose item object is new get re-applied.
  ctx.code.push(`        reconcileLoop_${op.target}(${ref}, ${expression}, state, ctx, false)`)
  ctx.code.push(`      }`)
}

/**
 * Generate branch mount function for conditional.
 * @param {object} branchMeta - Branch metadata from refMap
 * @param {object} refMap - Reference map
 * @returns {string} Generated code
 */
export function generateBranchMountFunction(branchMeta: any, refMap: any, options: any = {}) {
  const branchId = `branch_${pathToId(branchMeta.path)}`
  return generateNodeListFunction(`mountBranch_${branchId}`, branchId, branchMeta.path, branchMeta.originalNode?.children, refMap, options.shells || null, null, options.islandRef || null)
}

/**
 * `mountRegion_<id>` — the content builder of a `<ClientOnly>` region. It is the same builder a branch uses: the region's children are built
 * into a detached node list, which the call site inserts between the anchors.
 *
 * @param {object} regionMeta - Region metadata from refMap
 * @param {object} refMap - Reference map
 * @returns {string} Generated builder code
 */
export function generateRegionMountFunction(regionMeta: any, refMap: any, options: any = {}) {
  const id = `${regionMeta.kind}_${pathToId(regionMeta.path)}`
  return generateNodeListFunction(`mountRegion_${id}`, id, regionMeta.path, regionMeta.originalNode?.children, refMap, options.shells || null, null, options.islandRef || null)
}

/**
 * `mountFallback_eb_<path>` — the `#fallback` arm of one `<ErrorBoundary>` as a
 * module-scope `(state, ctx, refs) → nodes[]` builder.
 *
 * The MOUNT path builds the arm inline, inside its own closure, because it is the
 * only path that runs there. Hydration needs the same arm from outside any mount:
 * the SSR page's boundary is built by `hydrateSSR` out of the marker's anchors, and a
 * later failure has to put the arm in the adopted subtree's place. This builder is
 * that arm, spelled once for both paths, and it registers the arm's own refs and
 * hydrates the control flow the arm owns exactly like a branch body (the arm is the
 * same kind of thing to build).
 *
 * The `#fallback` arm is NOT in the SSR markup (the emitter skips a `#`-named
 * `<Template>`), so the failed region is the only thing on the page until the arm is
 * built — which is why the builder, not the server, is the only source of that DOM.
 * @private
 */
export function generateBoundaryFallbackFunction(boundaryMeta: any, refMap: any, options: any = {}) {
  const id = `eb_${pathToId(boundaryMeta.path)}`
  const children = boundaryMeta.originalNode?.children || []
  const armIndex = Number.isInteger(boundaryMeta.fallbackIndex) ? boundaryMeta.fallbackIndex : -1
  if (armIndex < 0) return null
  const arm = children[armIndex]
  // The arm's own path is its index under the boundary, so the ids this builder
  // writes (`el_<path>`) are the same ones the update ops look up — and the owner id
  // scopes the tail hydration to the ARM, never to the boundary's live subtree
  // (whose anchors were already adopted and must not be reconciled twice).
  const armPath = [...boundaryMeta.path, armIndex]
  // The arm takes the failure as a fourth parameter: the same `error` name the mount
  // path binds and the SSR rescue binds, so one arm spells `{{ error.message }}` once
  // and reads correctly in all three places.
  return generateNodeListFunction(`mountFallback_${id}`, `eb_${pathToId(armPath)}`, armPath, arm?.children, refMap, options.shells || null, 'error', options.islandRef || null)
}

/**
 * One `(state, ctx, refs) → nodes[]` builder, shared by branches and regions.
 *
 * A `<If>` body and a `<ClientOnly>` body are the same kind of thing to build: a
 * document-order node list whose nested control flow owns anchors that only exist
 * once the list is mounted (which is why the owned loops/branches are hydrated at
 * the end of the builder instead of waiting for a dependency change that will never
 * come — nothing they read has changed).
 * @private
 */
function generateNodeListFunction(fnName: any, ownerId: any, path: any, children: any, refMap: any, shells: any = null, extraParam: any = null, islandRef: any = null) {
  const code: any[] = []
  let uid = 0

  code.push(`function ${fnName}(state, ctx, refs${extraParam ? `, ${extraParam}` : ''}) {`)
  code.push(`  const nodes = []`)

  const escape = (s: any) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r?\n/g, '\\n')
  const hasRef = (id: any) => refMap.elements.has(id) || refMap.branches.has(id) || refMap.loops.has(id)
  const attrValueOf = (value: any) => (value && typeof value === 'object' ? value.value : value)

  /**
   * Build one node and return the JS variables it contributes, in document order:
   * an element or a text run contributes one, a REGION contributes its start anchor,
   * content and end anchor. The list shape is what lets a nested `<Show>`/`<Portal>`/
   * `<ClientOnly>`/`<Html>` keep the same boundary SSR wrote.
   */
  const buildNode = (node: any, path: any) => {
    if (node.type === 'text') {
      const id = `text_${pathToId(path)}`
      const v = varFor('t')
      if (typeof node.value === 'string' && node.value.includes('{{')) {
        code.push(`  const ${v} = document.createTextNode(String(${compileExpression(node.value, 'state')}))`)
        code.push(`  refs.${id} = ${v}`)
      } else {
        code.push(`  const ${v} = document.createTextNode('${escape(node.value || '')}')`)
      }
      return [v]
    }

    if (node.type === 'cabin') {
      // Unreachable: the pre-pass inlined every cabin before this generator ran.
      throw new Error(`[Loomor codegen] <Cabin> reached the branch generator unexpanded (${ownerId}) — expandCabins must run in compilePipeline`)
    }

    if (node.type !== 'element') return []

    // Nested <If>: same anchor contract as the top-level branch (comment +
    // refs entry); the nested condition's own update op drives it after mount.
    if (node.tag === 'If') {
      const id = `branch_${pathToId(path)}`
      const v = varFor('br')
      code.push(`  const ${v} = document.createComment('if')`)
      code.push(`  refs.${id} = { comment: ${v}, current: null }`)
      return [v]
    }

    // Nested <For>: anchor + empty map. Items arrive through the loop's own
    // update op (reconcileLoop_*) once the branch is mounted.
    if (node.tag === 'For') {
      const id = `loop_${pathToId(path)}`
      const v = varFor('lp')
      code.push(`  const ${v} = document.createComment('for')`)
      code.push(`  refs.${id} = { comment: ${v}, items: new Map() }`)
      return [v]
    }

    // Nested region: the same anchor pair the top-level mount emits,
    // with its content built in place; the region's own apply function (called by
    // this builder's tail) applies the display state, the DOM move or the raw
    // insertion — hydration never sees a region without its boundary.
    if (REGION_TAGS[node.tag]) {
      const kind = REGION_TAGS[node.tag]
      const id = `${kind}_${pathToId(path)}`
      const start = varFor('gs')
      const end = varFor('ge')
      const list = varFor('gl')
      /**
       * The vars this region's markup built, in document order.
       *
       * A COMPILE-TIME array, distinct from the runtime `${list}` above: the parent
       * appends what this function returns, and the runtime list holds the same nodes
       * for the region's own apply/replace step. Returning `${list}` itself (as
       * `[...list]`) spread the STRING `gl_b5` into its characters — the parent emitted
       * `appendChild(g); appendChild(l); appendChild(b); appendChild(5)`, identifiers that
       * exist nowhere in the module, so `mount()` threw `g is not defined` and the island
       * never hydrated while the SSR document looked perfectly fine (the parity pass
       * compares two equally broken frames). A region — `<Show>`, `<Portal>`,
       * `<ClientOnly>`, `<Html>` — inside an `<If>` arm or a `<For>` row was the way in.
       */
      const content: string[] = []
      code.push(`  const ${start} = document.createComment('loomor:${kind}:${id}')`)
      code.push(`  const ${list} = []`)
      if (kind !== 'html') {
        for (const [i, child] of (node.children || []).entries()) {
          const childVars = buildNode(child, [...path, i])
          for (const cv of childVars) { content.push(cv); code.push(`  ${list}.push(${cv})`) }
        }
      }
      code.push(`  const ${end} = document.createComment('loomor:/${kind}:${id}')`)
      code.push(`  refs.${id} = { start: ${start}, end: ${end}, nodes: ${list} }`)
      return [start, ...content, end]
    }

    const elementId = `el_${pathToId(path)}`
    const v = varFor('el')
    // A static subtree is one precomputed shell (compiler/staticShell). The
    // branch/region builder is a second mount path, so it must honour the same
    // table the root mount does or a cabin's markup would be built two ways.
    const shellId = shells ? shells.get(node) : undefined
    if (shellId !== undefined) {
      code.push(`  const ${v} = __staticShell(__LOOMOR_SHELL_${shellId})`)
      return [v]
    }
    code.push(`  const ${v} = ${elementCreationExpression(node.tag, node.ns)}`)
    // Motion marker: the branch/region builder is a second mount path,
    // so it must stamp the same payload the root mount and SSR stamp — a target
    // inside `<If>` is created HERE, and without this line its timeline would never
    // have a marker to arm (the root-only stamping gap).
    const motionMarker = motionMarkerValues(node)
    if (motionMarker) {
      code.push(`  ${v}.setAttribute('data-motion-id', ${JSON.stringify(motionMarker.ids)})`)
      code.push(`  ${v}.setAttribute('data-motion', ${JSON.stringify(motionMarker.json)})`)
    }
    if (hasRef(elementId)) code.push(`  refs.${elementId} = ${v}`)

    for (const [key, value] of Object.entries<any>(node.attrs || {})) {
      if (key.startsWith('@')) {
        // null = nothing to run (no handler and no modifier): skip rather than
        // emit an empty listener, which is invalid JavaScript.
        const listener = compileEventListener(value, { ctxRef: 'ctx', islandRef, boundaryId: boundaryForRef(elementId, refMap) })
        // Bookkept by the runtime so the island's teardown removes it (F25).
        if (listener) code.push(`  bindIslandEvent(${v}, '${key.slice(1)}', ${listener})`)
        continue
      }
      if (key.startsWith(':')) {
        const prop = key.slice(1)
        const expr = attrValueOf(value)
        if (prop === 'class' || prop === 'style') {
          // Same grammar as SSR (compiler/classStyle): object entries are names with
          // conditions, not a value to stringify — the old local regex silently
          // dropped any entry it could not match (`!state.x`, a ternary, a quoted key)
          // and fell back to `String({…})` = "[object Object]" for object syntax.
          const isClass = prop === 'class'
          const source = expr
          const dynamic = isObjectLiteral(source)
            ? (isClass
              ? classExpression(String(source), (e) => compileExpression(e, 'state'))
              : styleExpression(String(source), (e) => compileExpression(e, 'state')))
            : compileExpression(source, 'state')
          const staticValue = (node.attrs || {})[prop]
          const combined = isClass ? classValue(staticValue, dynamic) : styleValue(staticValue, dynamic)
          code.push(isClass
            ? `  ${v}.setAttribute('class', (${combined}) ?? '')`
            : `  ${v}.style.cssText = safeStyle(${combined})`)
        } else if (isURLAttribute(prop)) {
          code.push(`  { const __u = safeURL('${prop}', ${compileExpression(expr, 'state')}); __u == null ? ${v}.removeAttribute('${prop}') : ${v}.setAttribute('${prop}', String(__u)) }`)
        } else if (!bindingIsAttribute(prop, isForeignNamespace(node.ns))) {
          // Only names that are valid DOM PROPERTIES may be assigned — and on an SVG
          // element nothing is (compiler/dom-props): its `cx`/`d` are read-only.
          code.push(`  ${v}.${prop} = ${compileExpression(expr, 'state')}`)
        } else {
          // A hyphenated name (`:data-active`, `:aria-expanded`) is an ATTRIBUTE:
          // `el.data-active = x` is not even valid JavaScript, so a branch that
          // SSR renders perfectly would fail to parse in the browser (same rule as the mount and loop-item paths).
          code.push(`  { const __bound = ${compileExpression(expr, 'state')}; `
            + `__bound == null ? ${v}.removeAttribute('${prop}') : ${v}.setAttribute('${prop}', String(__bound)) }`)
        }
        continue
      }
      // A static `class`/`style` is a PIECE of the dynamic value (see above), never a
      // second write: emitting it here would overwrite the combined result whenever
      // the author put `class` after `:class`.
      if ((key === 'class' || key === 'style') && `:${key}` in (node.attrs || {})) continue
      // A PLAIN attribute is TEXT and interpolates. SSR computes it; this
      // builder used to write the authored string verbatim, so a `title="of {{ state.n }}"`
      // inside an `<If>`/`<Show>` arm read as the literal mustache the moment the arm was
      // built on the client (the same defect the mount path had — found while locking F17).
      const plain = String(attrValueOf(value) ?? '')
      code.push(plain.includes('{{')
        ? `  ${v}.setAttribute('${key}', String(${compileExpression(plain, 'state')}))`
        : `  ${v}.setAttribute('${key}', '${escape(plain)}')`)
    }

    for (const [i, child] of (node.children || []).entries()) {
      for (const childV of buildNode(child, [...path, i])) code.push(`  ${v}.appendChild(${childV})`)
    }
    return [v]
  }

  const varFor = (prefix: any) => `${prefix}_b${uid++}`

  for (const [i, child] of (children || []).entries()) {
    for (const v of buildNode(child, [...path, i])) code.push(`  nodes.push(${v})`)
  }

  // THE BODY IS ATTACHED BEFORE ITS CONTROL FLOW IS HYDRATED.
  //
  // A nested branch inserts its content with `anchor.after(...)`, and `after()` on a
  // node with no parent is a NO-OP (DOM spec: "if this's parent is null, return").
  // The top-level nodes of this body were only pushed into the `nodes` array, so an
  // anchor that is a DIRECT child of the branch (`<If><If>…`) had no parent at the
  // moment the nested apply ran: the child's nodes were built, dropped, and recorded
  // as `current`, so no later update retried. The cart page's free-shipping bar is
  // exactly that shape and never appeared on a filled cart.
  //
  // A fragment gives every top-level node a parent while the body is still detached
  // from the document: the anchors can be inserted beside, and the nested content
  // lands in the same list the caller inserts. `nodes` is then re-collected from the
  // fragment, so the returned array carries the nested content in document order —
  // the one contract `comment.after(...nodes)` and `current = nodes` rely on.
  // Only a body that OWNS an anchor needs the attachment: a leaf body's nodes are
  // already parented to each other by the code above, and an extra fragment round
  // trip would just be an allocation per mount. Regions count too — a region's
  // apply inserts or moves its content relative to its own comment pair.
  const owned = ownedControlFlow(ownerId, refMap)
  const ownedRegionList = ownedRegions(ownerId, refMap)
  if (owned.length > 0 || ownedRegionList.length > 0) {
    code.push('  const __host = document.createDocumentFragment()')
    code.push('  for (const node of nodes) __host.appendChild(node)')
  }

  // The branch was mounted LAZILY: the loops and nested branches it owns were
  // created as empty anchors above, and no dependency change will ever fire for
  // them (nothing they read has changed). Hydrate them here, right after their
  // anchors exist, in document order. Their later updates are driven normally.
  for (const entry of owned) {
    if (entry.kind === 'loop') {
      code.push(`  reconcileLoop_${entry.id}(refs.${entry.id}, ${loopSourceExpression(entry.meta)}, state, ctx, true)`)
    } else {
      code.push(`  applyBranch_${entry.id}(state, ctx, refs)`)
    }
  }
  // The regions this body owns need the same treatment: their anchors were created
  // above and nothing will notify them (no dependency they read has changed), so the
  // display state, the DOM move and the client-side/raw content are applied here.
  for (const region of ownedRegionList) {
    code.push(`  ${regionApplyCall(region)}`)
  }

  // Re-collect: the nested applies above inserted their nodes beside the anchors, so
  // the fragment — not the array built so far — is the body in document order.
  if (owned.length > 0 || ownedRegionList.length > 0) {
    code.push('  nodes.length = 0')
    code.push('  for (const node of __host.childNodes) nodes.push(node)')
  }
  code.push(`  return nodes`)
  code.push(`}`)

  return code.join('\n')
}

/**
 * The REGIONS a body owns, in document order (same path-prefix rule as the
 * control-flow anchors): a nested region's boundary is created by the body's
 * builder, so the body is also what applies it — no dependency change will notify a
 * region whose condition or value did not move.
 * @private
 */
function ownedRegions(ownerId: any, refMap: any) {
  if (!refMap.regions) return []
  const ownerPath = stripRefKind(ownerId)
  const owned: any[] = []
  for (const [id, meta] of refMap.regions) {
    if (!stripRefKind(id).startsWith(`${ownerPath}_`)) continue
    owned.push({ id, meta })
  }
  return owned.sort((a, b) => comparePaths(a.meta.path || [], b.meta.path || []))
}

/**
 * The apply call one region needs after its boundary exists — used by a body's
 * builder for the regions it owns and by the initial pass at the island root.
 *
 * @param {{ id: string, meta: object }} region - Region entry, as `refMap.regions`
 * @param {string} [stateRef='state'] - The reactive state in scope at the call site
 *   (a builder's `state` parameter, or `ctx.state` inside `hydrate()`)
 * @returns {string} Generated call statement
 */
export function regionApplyCall(region: any, stateRef = 'state') {
  const id = region.id
  const args = `${stateRef}, ctx, refs`
  if (region.meta.kind === 'show') return `if (refs.${id}) applyShow_${id}(${args})`
  if (region.meta.kind === 'portal') return `if (refs.${id}) movePortal_${id}(${args})`
  if (region.meta.kind === 'clientonly') {
    return `if (refs.${id} && !refs.${id}.nodes.length) __insertRegion(refs.${id}, mountRegion_${id}(${args}))`
  }
  return `if (refs.${id} && !refs.${id}.nodes.length) applyHtml_${id}(${args})`
}

/**
 * The per-region apply functions and the runtime helpers they share:
 * `<Show>`'s display toggle, `<ClientOnly>`'s client-side build, `<Portal>`'s DOM
 * move and `<Html>`'s raw insertion. Every helper is emitted only when a region of
 * that kind exists, so a template without regions gains no runtime code.
 *
 * @param {object} refMap - Reference map (its `regions` map)
 * @param {object} [options]
 * @param {Array<{line: number, sourceLine: number, sourceColumn: number}>} [options.lineMap]
 *   Receives one entry per line of each per-region apply function, mapped to that
 *   region's authored node (row 61). Shared helpers are left unmapped: they have no
 *   single authored origin.
 * @param {number} [options.lineOffset=0] - Lines already emitted before this chunk,
 *   so the recorded entries land in the CALLER's chunk coordinates
 * @returns {string} Generated helper code (possibly empty)
 */
export function generateRegionHelpers(refMap: any, options: any = {}) {
  if (!refMap.regions || refMap.regions.size === 0) return ''
  const regions = [...refMap.regions.entries()]
  const kinds = new Set(regions.map(([, meta]) => meta.kind))
  const code: any[] = []
  const lineMap: ChunkLineMap | null = options.lineMap || null
  const lineOffset = Number.isFinite(options.lineOffset) ? options.lineOffset : 0
  /** Record the lines appended since `from` against one region node. @private */
  const record = (from: number, id: string) => {
    if (!lineMap) return
    const entries: ChunkLineMap = []
    recordChunkLines(entries, code, from, authoredPosition(id, refMap))
    for (const entry of entries) lineMap.push({ ...entry, line: entry.line + lineOffset })
  }

  if (kinds.has('html')) {
    // The PARSE CONTEXT is what decides a fragment's namespace, and an orphan `<template>`
    // parses in HTML: an `<Html>` region inside `<svg>` used to come back as HTML unknown
    // elements while SSR wrote real shapes, because the browser parsed those in the SVG
    // context — one markup, two DOMs, and the parity guard compares text, not namespaces.
    // A holder in the region's OWN namespace hands the browser the context its parser had.
    const holderExpr = `ns === ${NS_SVG}`
      + ` ? document.createElementNS('${NAMESPACE_URLS[NS_SVG]}', '${NAMESPACE_ROOT_TAGS[NS_SVG]}')`
      + ` : ns === ${NS_MATHML}`
      + ` ? document.createElementNS('${NAMESPACE_URLS[NS_MATHML]}', '${NAMESPACE_ROOT_TAGS[NS_MATHML]}')`
      + ` : document.createElement('template')`
    code.push('/**')
    code.push(' * The nodes of a raw-HTML value, detached and in document order. The region owns')
    code.push(' * no element, so the parsed children ARE the region: the identical markup the SSR')
    code.push(' * path wrote, re-materialized whenever the value changes.')
    code.push(' *')
    code.push(' * `ns` is the REGION\'s namespace (compiler/dom-props), and it is the parse CONTEXT:')
    code.push(' * an HTML context is what a region outside foreign content wants, and an `<svg>`/')
    code.push(' * `<math>` holder makes a region inside one materialize what SSR wrote. The holder')
    code.push(' * is discarded — the children ARE the region.')
    code.push(' */')
    code.push('function __materializeHtml(value, ns) {')
    code.push(`  const holder = ${holderExpr}`)
    code.push("  holder.innerHTML = value == null ? '' : String(value)")
    code.push('  // `<template>.content` is where a real DOM parses; a foreign holder has none, and')
    code.push('  // the fallback keeps a minimal DOM double (no parser) working instead of throwing.')
    code.push('  const source = holder.content || holder')
    code.push('  const nodes = []')
    code.push('  while (source.firstChild) nodes.push(source.removeChild(source.firstChild))')
    code.push('  return nodes')
    code.push('}')
    code.push('')
  }

  if (kinds.has('show')) {
    code.push('/**')
    code.push(' * Toggle one region\'s ELEMENT nodes by `display` — `<Show>` keeps its DOM (focus,')
    code.push(' * input values, scroll) and only hides it. The inline display that is hidden is')
    code.push(' * remembered on the node, so showing the region restores the author\'s own style')
    code.push(' * (and the SSR `display:none` of a region that shipped hidden is restored as')
    code.push(' * "no inline display" — the server wrote it, it is not the author\'s).')
    code.push(' */')
    code.push('function __applyDisplay(nodes, visible) {')
    code.push("  if (!visible) __rescueFocus(nodes)")
    code.push('  for (const node of nodes || []) {')
    code.push('    if (!node || node.nodeType !== 1) continue')
    code.push('    if (visible) {')
    code.push("      if (node.style.display === 'none') node.style.display = node.__loomorDisplay || ''")
    code.push("    } else if (node.style.display !== 'none') {")
    code.push("      node.__loomorDisplay = node.style.display || ''")
    code.push("      node.style.display = 'none'")
    code.push('    }')
    code.push('  }')
    code.push('}')
    code.push('')
    code.push('/**')
    code.push(' * Hiding a region whose content holds the focus would drop the focus on `body`.')
    code.push(' * Move it to the nearest visible focusable element before the hidden one (the')
    code.push(' * control that opened it, in the common case), or the first one after it.')
    code.push(' */')
    code.push('function __rescueFocus(nodes) {')
    code.push("  const active = typeof document !== 'undefined' ? document.activeElement : null")
    code.push('  if (!active || active === document.body) return')
    code.push('  const hides = (el) => (nodes || []).some((node) => node && node.contains && node.contains(el))')
    code.push('  if (!hides(active)) return')
    code.push("  const selector = 'a[href],button,input,select,textarea,summary,[tabindex]'")
    code.push('  const candidates = [...document.querySelectorAll(selector)].filter((el) => !el.disabled && el.getClientRects().length > 0 && !hides(el))')
    code.push('  if (candidates.length === 0) { if (active.blur) active.blur(); return }')
    code.push('  const before = candidates.filter((el) => el.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING)')
    code.push('  ;(before.length ? before[before.length - 1] : candidates[0]).focus()')
    code.push('}')
    code.push('')
  }

  code.push('/** Put a region\'s node list in the DOM between its own anchors. */')
  code.push('function __insertRegion(region, nodes) {')
  code.push('  for (const node of nodes) region.end.parentNode.insertBefore(node, region.end)')
  code.push('  region.nodes = nodes')
  code.push('}')
  code.push('')
  code.push('/** Replace a region\'s content (raw insertion re-materializes). */')
  code.push('function __replaceRegion(region, nodes) {')
  code.push('  for (const node of region.nodes || []) node.remove()')
  code.push('  __insertRegion(region, nodes)')
  code.push('}')
  code.push('')

  for (const [id, meta] of regions) {
    if (meta.kind === 'show') {
      const condition = compileExpression(meta.condition || 'false', 'state')
      const from = code.length
      code.push(`/** <Show> — apply its display state. */`)
      code.push(`function applyShow_${id}(state, ctx, refs) {`)
      code.push(`  const region = refs.${id}`)
      code.push('  if (!region) return')
      code.push(`  __applyDisplay(region.nodes, !!(${condition}))`)
      code.push('}')
      code.push('')
      record(from, id)
      continue
    }
    if (meta.kind === 'html') {
      const value = compileExpression(String(meta.value || "''"), 'state')
      const from = code.length
      code.push('/** <Html> — re-materialize the region content from its value (row 16). */')
      code.push(`function applyHtml_${id}(state, ctx, refs) {`)
      code.push(`  const region = refs.${id}`)
      code.push('  if (!region) return')
      code.push(`  __replaceRegion(region, __materializeHtml(${value}, ${meta.originalNode?.ns ?? NS_HTML}))`)
      code.push('}')
      code.push('')
      record(from, id)
      continue
    }
    if (meta.kind === 'portal') {
      const target = portalTargetExpression(meta.target)
      const from = code.length
      code.push('/**')
      code.push(' * <Portal> — move the region\'s ELEMENT content into its target.')
      code.push(' *')
      code.push(' * The region\'s own anchor pair STAYS in the island. Those two comments are where')
      code.push(' * content built LATER is inserted (an arm a click opens, a row a reconciler adds),')
      code.push(' * and moving them would carry that insertion point into the target: a shell that')
      code.push(' * removed its target afterwards would take the point with it and the content would')
      code.push(' * be built into a detached subtree — drawn nowhere, reported nowhere. Left behind,')
      code.push(' * the next apply carries the new content over, and a target that is gone simply')
      code.push(' * leaves it in place, which is the fallback the server already gave.')
      code.push(' *')
      code.push(' * Only nodes that are not already inside the target move, so re-applying a portal')
      code.push(' * (every state write does) is a no-op instead of a re-append that would reorder.')
      code.push(' *')
      code.push(' * The moved nodes LEFT the boundary, so clearing the marker on teardown cannot reach')
      code.push(' * them: every unmount or ISR patch left another panel in the target beside the')
      code.push(' * previous one (F38 — 50 cycles left 50 drawers, listeners 30 → 480). They are')
      code.push(' * remembered on the region and taken back out through `ctx.onUnmount` — the same')
      code.push(' * one teardown door `destroyIsland` runs for a mount, a soft swap or a patch. The')
      code.push(' * list is CUMULATIVE, because a later apply that moves nothing new (`region.nodes')
      code.push(' * = []`) must not forget the nodes already over there, and it is pruned to what is')
      code.push(' * still attached so a rebuilt panel does not pin its retired nodes forever.')
      code.push(' */')
      code.push(`function movePortal_${id}(state, ctx, refs) {`)
      code.push(`  const region = refs.${id}`)
      code.push('  if (!region || !region.start || !region.start.parentNode) return')
      code.push('  const moving = []')
      code.push('  for (let node = region.start.nextSibling; node && node !== region.end; node = node.nextSibling) {')
      code.push('    // Elements, and TEXT the author wrote — not the indentation between them. A')
      code.push('    // whitespace-only run is layout, and carrying it into the target would put the')
      code.push('    // template\'s line breaks into the page shell\'s slot.')
      code.push('    if (node.nodeType === 1) moving.push(node)')
      code.push('    else if (node.nodeType === 3 && /\\S/.test(node.nodeValue || \'\')) moving.push(node)')
      code.push('  }')
      code.push(`  const target = document.querySelector(${target})`)
      code.push('  if (!target) { region.nodes = moving; return }')
      code.push('  for (const node of moving) if (node.parentNode !== target) target.appendChild(node)')
      code.push('  region.nodes = moving')
      code.push('  const __moved = region.__portalNodes || (region.__portalNodes = [])')
      code.push('  for (let index = __moved.length - 1; index >= 0; index--) if (!__moved[index].parentNode) __moved.splice(index, 1)')
      code.push('  for (const node of moving) if (__moved.indexOf(node) === -1) __moved.push(node)')
      code.push('  if (!region.__portalUnmount) {')
      code.push('    region.__portalUnmount = true')
      code.push('    if (ctx && typeof ctx.onUnmount === \'function\') {')
      code.push('      ctx.onUnmount(() => {')
      code.push('        for (const node of region.__portalNodes || []) if (node.parentNode) node.remove()')
      code.push('      })')
      code.push('    }')
      code.push('  }')
      code.push('}')
      code.push('')
      record(from, id)
    }
  }

  return code.join('\n')
}

/**
 * A `<Portal to>` target: a plain selector string stays one, while a rooted
 * expression or a quoted literal is compiled like any other template expression.
 * @private
 */
function portalTargetExpression(raw: any) {
  const value = String(raw ?? '').trim()
  if (!value) return 'null'
  if (/^['"`]/.test(value)) return compileExpression(value, 'state')
  if (/^(state|props|computed|bridge)\./.test(value)) return compileExpression(value, 'state')
  return JSON.stringify(value)
}

/**
 * The control-flow anchors one branch owns: every loop/branch below it, in
 * document order. Ids are `branch_<path>` / `loop_<path>` and the path is a
 * prefix of every descendant's path, so ownership compares paths only.
 * @private
 */
/**
 * Which generated body reconciles one loop, decided by PATH alone.
 *
 * A loop's `each` may read the alias of an enclosing row (`group.cells`), so that
 * expression only exists where the row itself is in scope — and a row builds its child
 * lists through its own `__apply`, not through a reconciler. The nearest enclosing LOOP
 * therefore wins outright; then the nearest enclosing BRANCH (that arm's builder creates
 * the anchor); only a loop outside both belongs to the island root.
 *
 * Without this, mounting a branch reconciled EVERY loop below it: a loop in an unselected
 * nested arm evaluated `state.moderation.items` (a key that arm never loaded) and took
 * hydration down, and a loop inside a row was reconciled with `group` out of scope.
 *
 * @param {string} loopId - The loop's ref id (`loop_<path>`)
 * @param {object} refMap - Reference map
 * @returns {{ kind: 'loop' | 'branch' | 'root', id: (string | null) }} The body that owns it
 */
export function loopOwnerOf(loopId: any, refMap: any) {
  const path = stripRefKind(loopId)
  const nearest = (map: any) => {
    if (!map) return null
    let best: string | null = null
    for (const id of map.keys()) {
      const candidate = stripRefKind(id)
      if (!path.startsWith(`${candidate}_`)) continue
      if (best === null || candidate.length > best.length) best = candidate
    }
    return best
  }
  const enclosingLoop = nearest(refMap?.loops)
  if (enclosingLoop !== null) return { kind: 'loop' as const, id: `loop_${enclosingLoop}` }
  const enclosingBranch = nearest(refMap?.branches)
  if (enclosingBranch !== null) return { kind: 'branch' as const, id: `branch_${enclosingBranch}` }
  return { kind: 'root' as const, id: null }
}

/**
 * The loops that get a reconciler of their own: every loop the ISLAND ROOT or a branch
 * body owns. A loop inside a row does not — that row's `__apply` owns the list — so
 * emitting one for it would be a function no scope may call (`loopOwnerOf`).
 *
 * @param {object} refMap - Reference map
 * @returns {Array<[string, object]>} `refMap.loops` entries that own a reconciler
 */
export function loopsWithReconciler(refMap: any) {
  const entries: any[] = []
  for (const [id, meta] of refMap?.loops || new Map<any, any>()) {
    if (loopOwnerOf(id, refMap).kind === 'loop') continue
    entries.push([id, meta])
  }
  return entries
}

function ownedControlFlow(branchId: any, refMap: any) {
  const ownerPath = stripRefKind(branchId)
  const owns = (id: any) => stripRefKind(id).startsWith(`${ownerPath}_`)
  const owned: any[] = []
  for (const [id, meta] of refMap.loops) {
    if (!owns(id)) continue
    // A row owns its child lists, and a nested arm owns the loops in its body: the
    // NEAREST owner is the only body whose scope can evaluate their `each`, so the
    // others must not call them (see `loopOwnerOf`). Teardown follows the same list —
    // the branch that mounts a loop is the branch that releases it.
    const owner = loopOwnerOf(id, refMap)
    if (owner.kind !== 'branch' || owner.id !== branchId) continue
    owned.push({ id, meta, kind: 'loop' })
  }
  for (const [id, meta] of refMap.branches) {
    if (owns(id)) owned.push({ id, meta, kind: 'branch' })
  }
  return owned.sort((a, b) => comparePaths(a.meta.path || [], b.meta.path || []))
}

// `boundaryForRef` now lives beside the map it queries (reference-tracker), because the
// listeners the compiler emits ask the same question the update guards do.
export { boundaryForRef }

/**
 * The boundary an EFFECT's failure belongs to: the most specific boundary any update op
 * of its dependency keys touches, or null when those keys drive no region.
 *
 * An effect is island-level code — `effects.<name>` is declared in the `<Script>`, not
 * under a tag — so "the boundary above it" has no lexical meaning. What does have one is
 * the REGION its failure leaves stale: the effect reacts to keys, and those keys' update
 * ops live under boundaries. The nearest one (longest path's nearest-LDT rule; document order breaks a tie between siblings) is the boundary that catches the
 * effect's throw, which is what lets an `onUpdate` failure swap the region instead of
 * only printing a line.
 *
 * Null means there is nothing to swap: the effect's deps drive no region, so the failure
 * stays a report (the runtime's own `handleEffectError`, phase `effect`).
 * @private
 */
export function boundaryForEffectDeps(depKeys: any[], bindingMetadata: any, refMap: any): string | null {
  if (!refMap?.boundaries || refMap.boundaries.size === 0) return null
  // The strategy map is keyed by the DEPENDENCY SPELLING the analysis saw
  // (`state.a`, `bridge.cart.total`), while an effect declares deps bare (`a`,
  // `bridge.cart.total`) and the emitted `ctx.__updates` object is keyed the way the
  // state proxy dispatches (the bare name). Both spellings must resolve to the same ops
  // or the rule would silently find no ops at all and never guard anything.
  const opsForDep = (dep: string) => {
    const strategy = bindingMetadata?.updateStrategy
    if (!strategy) return []
    return strategy.get(dep) || strategy.get(`state.${dep}`) || []
  }
  let found: any = null
  let foundLength = -1
  for (const key of depKeys || []) {
    const ops = opsForDep(key)
    for (const op of ops) {
      const owner = boundaryForRef(op.target, refMap)
      if (!owner) continue
      const length = stripRefKind(owner).length
      // `>` keeps the FIRST of two equally deep regions (map order = document order).
      if (length > foundLength) {
        found = owner
        foundLength = length
      }
    }
  }
  return found
}

/** Numeric path order — `[0,1,2]` before `[0,1,10]` (a string sort would not). @private */
function comparePaths(a: any, b: any) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? -1) - (b[i] ?? -1)
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * Lexical element/text refs a branch owns — every bound handle inside its subtree.
 *
 * A branch unmount removes its DOM, but the refs still point at the detached
 * nodes. A later binding update (same function or another dependency's while the
 * branch is hidden) would then evaluate an expression over state the branch no
 * longer has and throw. Nulling the handles makes the ref guards authoritative:
 * hidden content is skipped until its mount rebuilds the refs.
 * @private
 */
function ownedLexicalRefs(branchId: any, refMap: any) {
  const ownerPath = stripRefKind(branchId)
  const owned: any[] = []
  for (const id of refMap.elements.keys()) {
    if (!/^(el|text)_/.test(id)) continue
    if (stripRefKind(id).startsWith(`${ownerPath}_`)) owned.push(id)
  }
  return owned
}

/**
 * Branches whose update body lives in `applyBranch_*`: ALL of them.
 *
 * One body per branch is what makes the three call sites agree — the branch's own
 * dependency update, the parent's mount (a nested branch is mounted lazily) and the
 * initial pass that applies every region once (`generateHydrationFunction`). It also
 * keeps the unmount path in a single place, where the anchors a branch owned and the
 * handles of the content that just left the DOM are cleared.
 * @private
 */
export function branchesWithApplyHelper(refMap: any) {
  return new Set(refMap.branches.keys())
}

/** The `<For each="…">` source of a loop, as a JS expression against the state var. @private */
function loopSourceExpression(loopMeta: any) {
  let rawExpr = String(loopMeta.expression || '').trim()
  // each="{{ state.items }}" → the bare expression, never a template literal.
  const mustache = /^\{\{([\s\S]+)\}\}$/.exec(rawExpr)
  if (mustache) rawExpr = mustache[1].trim()
  return compileExpression(rawExpr, 'state')
}

/**
 * `applyBranch_<id>` — the mount/unmount decision for one NESTED branch, shared
 * by its own dependency update and its parent's mount (the parent builds the
 * anchor, the child decides whether its content shows). Keeping ONE body is what
 * makes a lazily mounted subtree behave exactly like a top-level one.
 * @private
 */
export function generateBranchApplyFunction(branchMeta: any, refMap: any, options: any = {}) {
  const branchId = `branch_${pathToId(branchMeta.path)}`
  const ref = `refs.${branchId}`
  const condition = compileExpression(branchMeta.condition, 'state')
  const owned = ownedControlFlow(branchId, refMap)
  const code: any[] = []

  // One teardown body per branch, and it recurses. A child branch that mounted
  // AFTER this one is in the document, its nodes are NOT in this branch's `current`
  // array (that array was collected at mount), so removing this branch's own nodes
  // cannot reach them: the child has to remove its own content first.
  code.push(`/** Removes this branch's content, the branches it owns first. @private */`)
  code.push(`function teardownBranch_${branchId}(ctx, refs) {`)
  code.push(`  const ref = ${ref}`)
  code.push(`  if (!ref) return`)
  for (const entry of owned) {
    if (entry.kind === 'branch') code.push(`  teardownBranch_${entry.id}(ctx, refs)`)
    else code.push(`  teardownLoop_${entry.id}(ctx, refs)`)
  }
  if (options.motion) {
    // Cancel BEFORE the nodes leave the document: a record kept for a detached
    // target would never be stopped by `initMotions` again and would leak.
    code.push(`  if (ctx.__cancelMotions && Array.isArray(ref.current)) for (const n of ref.current) ctx.__cancelMotions(n)`)
  }
  code.push(`  if (Array.isArray(ref.current)) for (const n of ref.current) n.remove()`)
  code.push(`  ref.current = null`)
  // Owned element/text handles go with the content (see generateConditionalUpdate):
  // a stale handle would let a later binding evaluate a value the hidden branch no
  // longer has, and throw.
  for (const id of ownedLexicalRefs(branchId, refMap)) code.push(`  refs.${id} = null`)
  // The anchors this branch owned left the DOM with its nodes: drop them so a
  // dependency change cannot mount a detached subtree. mountBranch re-creates them
  // on the next show.
  for (const entry of owned) code.push(`  refs.${entry.id} = null`)
  code.push(`}`)
  code.push('')
  code.push(`function applyBranch_${branchId}(state, ctx, refs) {`)
  code.push(`  if (!${ref}) return`)
  code.push(`  const shouldShow = !!(${condition})`)
  code.push(`  const isShowing = Array.isArray(${ref}.current) && ${ref}.current.length > 0`)
  code.push(`  if (shouldShow && !isShowing) {`)
  code.push(`    const nodes = mountBranch_${branchId}(state, ctx, refs)`)
  code.push(`    ${ref}.comment.after(...nodes)`)
  code.push(`    ${ref}.current = nodes`)
  if (options.motion) {
    // Motions whose target lives inside this branch were built by mountBranch,
    // which stamps the IR on them. Arm them now that the nodes are
    // connected — arming a detached element would start an invisible timeline.
    code.push(`    if (ctx.__initMotions) for (const n of nodes) ctx.__initMotions(n)`)
  }
  code.push(`  } else if (!shouldShow && isShowing) {`)
  code.push(`    teardownBranch_${branchId}(ctx, refs)`)
  code.push(`  }`)
  code.push(`}`)

  return code.join('\n')
}

/**
 * Generate loop reconciliation function.
 * @param {object} loopMeta - Loop metadata from refMap
 * @returns {string} Generated code
 */export function generateLoopReconciliation(loopMeta: any, options: any = {}) {
  const loopId = `loop_${pathToId(loopMeta.path)}`
  const hasKey = !!loopMeta.keyExpr
  const itemName = loopMeta.itemName || 'item'
  // Item-level adoption: with a plan, hydration binds the SSR DOM
  // instead of re-rendering it. Without one, the loop keeps the re-render path.
  const plan = computeItemPlan(loopMeta)
  const code: any[] = []

  // The rows a loop owns are NOT in its enclosing branch's `current` array: they sit
  // beside the loop's own comment anchor, and a row added after the branch mounted is
  // a sibling of the branch's tracked nodes. A `<For>` that is a DIRECT child of a
  // branch body (`<If><For>…`) would therefore outlive the branch that owns it — the
  // branch's teardown removes the anchor and nulls this ref, and the rows stay in the
  // document with nothing left holding them. This is the loop's half of
  // `teardownBranch_*`: one removal path, so a row is released exactly once whether
  // the reconciler dropped it or the branch did.
  code.push(`/** Removes every row this loop owns, for the branch that owned it. @private */`)
  code.push(`function teardownLoop_${loopId}(ctx, refs) {`)
  code.push(`  const loopRef = refs.${loopId}`)
  code.push(`  if (!loopRef) return`)
  code.push(`  for (const data of loopRef.items.values()) {`)
  code.push(`    const el = data && data.element`)
  code.push(`    if (!el) continue`)
  if (options.motion) code.push(`    if (ctx.__cancelMotions) ctx.__cancelMotions(el)`)
  code.push(`    if (el.__loomorMoved) { for (const n of el.__loomorMoved) n.remove(); el.__loomorMoved = null }`)
  code.push(`    el.remove()`)
  code.push(`  }`)
  code.push(`  loopRef.items.clear()`)
  code.push(`  if (loopRef.adopted) { for (const [, el] of loopRef.adopted) el.remove(); loopRef.adopted.clear() }`)
  code.push(`}`)
  code.push('')

  // Branch stamp check: does the server's row hold the arms this item
  // needs? Compiled once per loop, next to the reconciler that calls it, and built
  // from the same conditions `renderLoopItem_*` records — so "matches" always means
  // "the client would have built exactly this".
  if (plan && plan.branches && plan.branches.length > 0) {
    const bits = plan.branches.map((branch: any) =>
      `(() => { try { return !!(${branch.expr}) ? '1' : '0' } catch { return '0' } })()`)
    code.push(`/** Arms this item needs, in the order SSR stamped them. @private */`)
    // `__element`: the item ALIAS is a template identifier (`as="element"` is legal), so
    // no parameter this generator emits may be named after anything an author can write.
    code.push(`function __itemArmsMatch_${loopId}(__element, ${itemName}, state, ctx) {`)
    code.push(`  const __want = [${bits.join(', ')}].join('')`)
    code.push(`  return String(__element.getAttribute('data-loomor-arm')) === __want`)
    code.push(`}`)
    code.push('')
  }
  
  // `all` = the trigger was NOT the collection: some other value the item body reads
  // changed, so every row's bindings must be re-read. Omitted/`false` means the
  // collection itself changed, and then a row whose item is the SAME object cannot
  // carry a changed value (an immutable update replaces the rows it touches) —
  // skipping it is what makes one write cost O(changed rows), not O(rows).
  code.push(`function reconcileLoop_${loopId}(loopRef, newItems, state, ctx, all) {`)
  code.push(`  if (!Array.isArray(newItems)) return`)
  // Every local this reconciler emits is `__`-prefixed, because the ITEM ALIAS is the
  // one identifier here that comes from the template: an author writes `as="i"`, and
  // `for (let i = 0; i < newItems.length; i++) { const i = newItems[i] … }` is a TDZ
  // `ReferenceError: Cannot access 'i' before initialization` for the whole island,
  // not a per-row failure. The same goes for `key`, `items` and `element`.
  code.push(`  const __items = loopRef.items`)
  code.push(`  const __comment = loopRef.comment`)
  code.push(`  `)
  
  if (hasKey) {
    // Key-based reconciliation (preserves identity)
    code.push(`  // Key-based reconciliation`)
    const keyRaw = expandItemKeyRef(loopMeta.keyExpr, itemName)
    code.push(`  const __newKeys = newItems.map(${itemName} => ${compileExpression(keyRaw, 'item')})`)
    // A Set, not `__newKeys.includes(__key)` per old key: the scan was O(rows²) and the
    // probe counted it. `Set.has` is the same
    // SameValueZero comparison `includes` uses, so no key changes meaning.
    code.push(`  const __newKeySet = new Set(__newKeys)`)
    code.push(`  const __oldKeys = Array.from(__items.keys())`)
    code.push(`  `)
    code.push(`  // Remove deleted items`) 
    code.push(`  for (const __key of __oldKeys) {`)
    code.push(`    if (!__newKeySet.has(__key)) {`)
    code.push(`      const __gone = __items.get(__key).element`)
    if (options.motion) code.push(`      if (ctx.__cancelMotions) ctx.__cancelMotions(__gone)`)
    code.push(`      if (__gone.__loomorMoved) { for (const n of __gone.__loomorMoved) n.remove(); __gone.__loomorMoved = null }`)
    code.push(`      __gone.remove()`)
    code.push(`      __items.delete(__key)`)
    code.push(`    }`)
    code.push(`  }`)
    code.push(`  `)
    // The position walk reads `nextSibling` for every row; when the surviving keys are
    // already in the new order nothing can be out of place, so that O(rows) DOM read is
    // skipped (measured: half the remaining cost of a one-row write). A pure value
    // change leaves the order identical; a reorder or an add/remove sets this true.
    code.push(`  const __kept = Array.from(__items.keys())`)
    code.push(`  let __reordered = __kept.length !== __newKeys.length`)
    code.push(`  if (!__reordered) {`)
    code.push(`    for (let __i = 0; __i < __newKeys.length; __i++) { if (__kept[__i] !== __newKeys[__i]) { __reordered = true; break } }`)
    code.push(`  }`)
    code.push(`  `)
    code.push(`  // Add/reorder items`)
    code.push(`  let __previous = __comment`)
    code.push(`  for (let __i = 0; __i < newItems.length; __i++) {`)
    code.push(`    const ${itemName} = newItems[__i]`)
    code.push(`    const __key = ${compileExpression(keyRaw, 'item')}`)
    code.push(`    `)
    if (options.motion) code.push(`    let __added = false`)
    code.push(`    let __itemData = __items.get(__key)`)
    code.push(`    if (!__itemData) {`)
    if (options.motion) code.push(`      __added = true`)
    if (plan) {
      code.push(`      // Hydration: adopt the SSR item DOM when its key matches —`)
      code.push(`      // bindLoopItem wires the bindings through the emitted handles.`)
      if (plan.branches && plan.branches.length > 0) {
        // Branch stamp: the server's row exists only for the arms it
        // took. When this item's data picks a different arm, the markup is the wrong
        // arm and binding it would leave two dialects disagreeing — rebuild instead.
        code.push(`      let __adopted = loopRef.adopted && loopRef.adopted.get(String(__key))`)
        code.push(`      if (__adopted && !__itemArmsMatch_${loopId}(__adopted, ${itemName}, state, ctx)) {`)
        code.push(`        __adopted.remove()`)
        code.push(`        __adopted = null`)
        code.push(`      }`)
      } else {
        code.push(`      const __adopted = loopRef.adopted && loopRef.adopted.get(String(__key))`)
      }
      code.push(`      if (__adopted) {`)
      code.push(`        loopRef.adopted.delete(String(__key))`)
      code.push(`        bindLoopItem_${loopId}(__adopted, ${itemName}, state, ctx)`)
      code.push(`        __itemData = { element: __adopted, item: ${itemName} }`)
      code.push(`        __items.set(__key, __itemData)`)
      code.push(`      } else {`)
      code.push(`        const __el = renderLoopItem_${loopId}(${itemName}, state, ctx)`)
      code.push(`        __itemData = { element: __el, item: ${itemName} }`)
      code.push(`        __items.set(__key, __itemData)`)
      code.push(`      }`)
    } else {
      code.push(`      // New item - render`)
      code.push(`      const __el = renderLoopItem_${loopId}(${itemName}, state, ctx)`)
      code.push(`      __itemData = { element: __el, item: ${itemName} }`)
      code.push(`      __items.set(__key, __itemData)`)
    }
    code.push(`    } else if (all || __itemData.item !== ${itemName}) {`)
    code.push(`      // Re-apply only an item that is a DIFFERENT object. Re-applying every row`)
    code.push(`      // for one changed row is what made a one-row write O(rows)`)
    code.push(`      // (measured: the loop-item-profile probe).`)
    code.push(`      updateLoopItem_${loopId}(__itemData, ${itemName}, state, ctx)`)
    code.push(`    }`)
    code.push(`    `)
    code.push(`    // Ensure correct position (only when the order can have changed)`)
    code.push(`    if (__reordered && __previous.nextSibling !== __itemData.element) {`)
    code.push(`      __comment.parentNode.insertBefore(__itemData.element, __previous.nextSibling)`)
    code.push(`    }`)
    if (options.motion) {
      // A new row's markers (item root and any descendant a <Motion> targets) are
      // armed after the row is connected. Adopted SSR rows take the
      // same path: their markers exist, and arming them here keeps bind vs render
      // from disagreeing about whether a row animates.
      code.push(`    if (__added && ctx.__initMotions) ctx.__initMotions(__itemData.element)`)
    }
    code.push(`    `)
    code.push(`    __previous = __itemData.element`)
    code.push(`  }`)
    // Re-seat the Map in the order just APPLIED. The next pass derives "did the order
    // change" from `Array.from(__items.keys())`, i.e. from the Map's INSERTION order —
    // and moving elements with insertBefore never touches a Map. So after one reorder the
    // Map still reported the order it was built in, the next reorder BACK compared equal,
    // the position walk was skipped and the DOM kept the previous order (project F19:
    // sortBy title → order left t-005 first while computed.filtered said t-001).
    code.push(`  if (__reordered) {`)
    code.push(`    for (let __i = 0; __i < __newKeys.length; __i++) {`)
    code.push(`      const __key = __newKeys[__i]`)
    code.push(`      const __itemData = __items.get(__key)`)
    code.push(`      if (!__itemData) continue`)
    code.push(`      __items.delete(__key)`)
    code.push(`      __items.set(__key, __itemData)`)
    code.push(`    }`)
    code.push(`  }`)
    if (plan) {
      code.push(`  // Stale SSR items (keys absent from this list) are dropped once, here.`)
      code.push(`  if (loopRef.adopted) {`)
      code.push(`    for (const [, el] of loopRef.adopted) el.remove()`)
      code.push(`    loopRef.adopted.clear()`)
      code.push(`  }`)
    }
  } else {
    // The validators already refuse a keyless <For> (E_COMPILE_FOR_MISSING_KEY); this second gate keeps the invariant for any caller that skips
    // validation. The body it replaces was a silent no-op — the loop rendered once
    // and then went stale forever, which is exactly the ambiguity a compiled
    // framework must never ship.
    throw new Error('[Loomor] E_COMPILE_FOR_MISSING_KEY: <For> without key — reconciliation needs the identity a key carries')
  }
  
  code.push(`}`)
  
  return code.join('\n')
}

/**
 * Generate item render function for loop.
 *
 * Each authored tag inside the item records its OWN line (row 61): the item DOM is
 * built node by node, so an error in `renderLoopItem_*` resolves to the `<i>`/
 * `<button>` the author wrote rather than to the enclosing `<For>`.
 *
 * @param {object} loopMeta - Loop metadata
 * @param {object} [options]
 * @param {Array<{line: number, sourceLine: number, sourceColumn: number}>} [options.lineMap]
 *   Receives one entry per emitted line of the item body, mapped to the authored
 *   node that produced it.
 * @param {number} [options.lineOffset=0] - Lines already emitted before this chunk,
 *   so the recorded entries land in the CALLER's chunk coordinates
 * @returns {string} Generated code
 */
export function generateLoopItemRender(loopMeta: any, options: any = {}) {
  const loopId = `loop_${pathToId(loopMeta.path)}`
  const itemName = loopMeta.itemName || 'item'
  const code: any[] = []
  const lineMap: ChunkLineMap | null = options.lineMap || null
  const lineOffset = Number.isFinite(options.lineOffset) ? options.lineOffset : 0

  /**
   * Append one emitted line and stamp it with the authored node being generated.
   * `recordChunkLines` counts the lines before `from` from the REAL array, so the
   * lines `emitItemApply` appends directly (shared glue, no origin) stay correct.
   * @private
   */
  const push = (chunk: any) => {
    const from = code.length
    code.push(chunk)
    if (!lineMap) return
    const entries: ChunkLineMap = []
    recordChunkLines(entries, code, from, genState.currentLine)
    for (const entry of entries) lineMap.push({ ...entry, line: entry.line + lineOffset })
  }

  const genState: any = {
    code,
    indent: '  ',
    // The island's own name, so a listener inside a row reports the island that owns
    // it — the same value the mount path's listeners carry (codegen-mount).
    islandRef: options.islandRef || null,
    // The boundary that owns this loop — the region a failing row handler swaps in
    // Resolved from the loop's own path, so every row agrees.
    boundaryId: boundaryForRef(`loop_${pathToId(loopMeta.path)}`, { boundaries: options.boundaries }),
    varCounter: 0,
    itemBindings: [] as any[], // { elVar, expr } refs that depend on item
    // <Show>/<Portal> inside the item: `collect` gathers the FIRST
    // element level a <Show> owns while its children are built (the same level
    // the SSR display rule lands on), `ownerVar` is the nearest enclosing element
    // a <Portal> can attribute its moved nodes to. Both stay null outside those
    // two tags, so an item without them renders exactly as before.
    collect: null,
    ownerVar: null,
    // The node whose code is being emitted right now; `push` copies it onto every
    // line it appends, so a mapping exists exactly where codegen knew the origin.
    currentLine: null as null | { line: number, column: number },
    // The arrays the emitters push their generated bindings into. A nested `<For>`
    // swaps them for its own row scope, so one code path builds both the
    // outer row and the rows inside it — no second generator, no runtime decision.
    bindings: '__itemBindings',
    branches: '__itemBranches',
    // The aliases in scope while a row body is generated, nearest first. The item's own
    // alias is the first entry; a nested `<For>` pushes its child alias, so
    // an expression can read `group` from inside `section` from inside `cell` — the same
    // scope SSR emits, and the reason row evaluators take an alias LIST.
    aliasNames: [itemName],
    // The JS expression that carries those aliases' VALUES at the current point.
    scopeExpr: `[${itemName}]`,
    push,
  }

  push(`function renderLoopItem_${loopId}(${itemName}, state, ctx) {`)
  push(`  const __itemBindings = []`)
  // A nested list (`<For>` inside a row) registers INTO this array with a `list` entry:
  // it owns its anchors and the child objects it was last built from, so `__apply` can
  // tell a value write (leave the child nodes alone) from a list change (rebuild THAT
  // list). One array, one applier — a second registry would be a second truth.
  // `<If>` inside the item (follow-up): the chosen arm is BUILT, not
  // hidden, so the DOM holds one branch's nodes — the whole reason an author writes
  // an <If> in a row. Each condition is recorded here so an update can tell a value
  // change (re-apply the bindings) from a branch change (rebuild the row).
  push(`  const __itemBranches = []`)
  
  // Compile the item template from the original AST into real DOM construction
  // code instead of the previous hand-written placeholder.
  const templateNodes = loopMeta.itemTemplate || []
  if (templateNodes.length === 0) {
    push(`  const __element = document.createElement('div')`)
    push(`  return __element`)
    push(`}`)
    return code.join('\n')
  }
  
  const rootVar = genLoopItemNode(templateNodes[0], genState, itemName)
  // If the template root is a text node / interpolation, wrap in a span so we always
  // return an Element suitable for insertion / removal.
  let returnVar = rootVar
  if (templateNodes[0].type !== 'element') {
    push(`${genState.indent}const wrapper_el = document.createElement('div')`)
    push(`${genState.indent}wrapper_el.appendChild(${rootVar})`)
    returnVar = 'wrapper_el'
  }
  
  // Apply initial binding values, then return the root element with bindings attached
  emitItemApply(code, itemName, { islandRef: options.islandRef || null })
  push(`  __apply(${itemName})`)
  push(`  ${returnVar}.__itemApply = __apply`)
  // A row whose conditional flipped cannot be patched in place: the arm that was
  // built is the wrong arm. The reconciler asks this BEFORE the cheap __itemApply
  // path, so a plain value write still costs one apply and a flip rebuilds the row.
  push(`  const __branchChanged = (it) => __itemBranches.some((b) => {`)
  // A condition that cannot be evaluated is not "unchanged": the row would keep the arm
  // it happens to have, and nothing anywhere would say why. Report once per distinct
  // message per branch — this predicate runs before every row update.
  push(`    try { return !!(__itemFn(b.expr)(it, state, ctx, __gb)) !== b.active } catch (__itemError) {`)
  push(`      const __itemMessage = String((__itemError && __itemError.message) || __itemError)`)
  push(`      if (b.__itemFailure !== __itemMessage) {`)
  push(`        b.__itemFailure = __itemMessage`)
  push(`        reportError('loop item branch "' + b.expr + '" failed: ' + __itemMessage, ${options.islandRef || '(ctx && ctx.id)'}, 'render')`)
  push(`      }`)
  push(`      return false`)
  push(`    }`)
  push(`  })`)
  push(`  ${returnVar}.__itemBranches = __itemBranches`)
  push(`  ${returnVar}.__itemBranchChanged = __branchChanged`)
  push(`  return ${returnVar}`)
  push(`}`)
  
  return code.join('\n')
}

/**
 * Emit the shared `__apply` closure that re-resolves an item's bindings.
 * The evaluator's argument is the loop's OWN item alias (`as="task"` → `task`),
 * so templates keep referencing the name the author wrote.
 * @private
 */
function emitItemApply(code: any, itemName: any, options: any = {}) {
  // A nested list's rows are applied by their own function: it takes the
  // rows it must bind instead of closing over the outer row's array, so a row INSIDE a
  // row uses the same applier, the same expression cache and the same rules — the
  // compiler emits one more instance of what it already emits, and the runtime learns
  // nothing new.
  const nested = options.asFunction === true
  const bindingsVar = options.bindingsVar || '__itemBindings'
  const gbVar = options.gbVar || '__gb'
  const fnsVar = options.fnsVar || '__itemFns'
  const fnVar = options.fnVar || '__itemFn'
  const applyVar = options.applyVar || '__apply'
  // The island a row failure belongs to, as an expression: the compiler knows the name,
  // and a hand-written entry (no islandRef) falls back to the live context.
  const islandOf = options.islandRef || '(ctx && ctx.id)'
  // Every catch in this applier keeps the row and CHANGES nothing on screen, which is
  // right — one bad value must not take the list down — but silence is not (a catch with no compensating path hides the bug from every reader).
  // `__apply` runs on every change to the row's dependencies, so an unconditional
  // report would print once per frame: each binding object remembers the message it
  // last reported and stays quiet until the failure changes.
  const pushItemFailureReport = (messageExpr: string) => {
    code.push(`          if (b.__itemFailure !== __itemMessage) {`)
    code.push(`            b.__itemFailure = __itemMessage`)
    code.push(`            reportError(${messageExpr}, ${islandOf}, 'render')`)
    code.push(`          }`)
  }
  // A nested row reads EVERY alias in scope — its own and every enclosing row's (SSR
  // emits the same scopes: the inner `for` sits inside the outer one, however deep).
  // The enclosing values arrive as the apply function's `__scope` array, nearest row
  // first, so an evaluator can bind `cell`, `section` and `group` by name instead of
  // silently resolving an outer alias to '' inside its try/catch.
  const aliasNames = Array.isArray(options.aliasNames) ? options.aliasNames : []
  const evalParams = [itemName, ...aliasNames].map((name: any) => `'${name}', `).join('')
  const evalArgs = aliasNames.length > 0 ? 'it, ...__scope, ' : 'it, '
  // Item expressions are evaluated with `new Function`, which sees NONE of the
  // module scope — so the runtime helpers they may reference have to be handed in
  // as arguments. `typeof` keeps this safe in modules/harnesses where the binding
  // is absent (a non-bridge item expression must not fail just because of it).
  code.push(`  const ${gbVar} = typeof getBridge === 'function' ? getBridge : null`)
  // One evaluator per distinct expression. `new Function` parses AND compiles, and an
  // item's bindings are re-applied on every change to an item-relative dependency
  // (see reconcileLoop_*: one write re-applies every row), so compiling the same
  // expression again per row per write was the item path's largest cost — measured at
  // ~4x a 500-row list on 2000 rows (the loop-item-profile probe). The cache
  // lives with the item's own bindings; nothing is shared between items or islands.
  code.push(`  const ${fnsVar} = new Map()`)
  code.push(`  const ${fnVar} = (expr) => {`)
  code.push(`    let fn = ${fnsVar}.get(expr)`)
  code.push(`    if (!fn) { fn = new Function(${evalParams}'state', 'ctx', 'getBridge', 'return (' + expr + ')'); ${fnsVar}.set(expr, fn) }`)
  code.push(`    return fn`)
  code.push(`  }`)
  if (nested) {
    // `it` is the child item; `__scope` holds the enclosing rows' items, nearest first,
    // so an expression may read any alias the authored template can see. The array is
    // always present (a one-level list passes `[parent]`), so a caller that re-applies a
    // row after its parent changed passes it the same way every time.
    code.push(`  function ${applyVar}(${bindingsVar}, it, __scope, state, ctx) {`)
  } else {
    code.push(`  const ${applyVar} = (it) => {`)
  }
  // The rows of a list this row owns read `it` and every alias above it; at the item
  // root the only enclosing alias is the item itself.
  const ownScope = nested ? '[it, ...__scope]' : '[it]'
  code.push(`    for (const b of ${bindingsVar}) {`)
  // A nested list (`<For>` inside this row): the row owns its anchors and the child
  // objects it was last built from. A value write leaves the child nodes alone; a list
  // that changed identity rebuilds THAT list only — the row keeps every other node.
  code.push(`      if (b.list) {`)
  code.push(`        try {`)
  code.push(`          const next = ${fnVar}(b.list.expr)(${evalArgs}state, ctx, ${gbVar}) || []`)
  code.push(`          const prev = b.list.prev`)
  // The list's identity rule is the template's, not JavaScript's (01):
  // a row is the same row when its KEY is the same. Identity of the child object used
  // to BE the rule here, so a `computed` that re-projects its rows on every read — the
  // normal shape of a projection, and what the reported 260-seat hall did — rebuilt the
  // whole list on every click and took focus, scroll and DOM state with it. Identity
  // stays the fallback for an entry with no key.
  code.push(`          let __changed = prev.length !== next.length`)
  code.push(`          let __keys = null`)
  code.push(`          if (b.list.key) {`)
  code.push(`            try { __keys = next.map((__child) => b.list.key(__child, ${ownScope}, state, ctx)) }`)
  code.push(`            catch { __changed = true }`)
  code.push(`            if (__keys) {`)
  code.push(`              if (!__changed) __changed = (b.list.keys || []).some((__key, __index) => __key !== __keys[__index])`)
  code.push(`              b.list.keys = __keys`)
  code.push(`            }`)
  code.push(`          } else if (!__changed) {`)
  code.push(`            __changed = prev.some((row, index) => row !== next[index])`)
  code.push(`          }`)
  // A row of a nested `<For>` holds its `<If>` arms BUILT, once (genLoopItemIf), so a
  // condition that flips while the list itself stays is a change the applier cannot patch
  // by re-evaluating bindings: the row keeping the wrong arm has to be rebuilt. Each row
  // travels with the conditions it was built under (`row.branches`), and a flip rebuilds
  // THIS list — the same coarse rule the row above follows through
  // `__itemBranchChanged`. Without this the arm never opened or closed: the write reached
  // the applier, which only re-evaluated the row's bindings.
  code.push(`          if (!__changed && b.list.rows.some((row) => (row.branches || []).some((br) => {`)
  code.push(`            try { return !!(${fnVar}(br.expr)(${evalArgs.replace(/^it, /, 'row.item, ')}state, ctx, ${gbVar})) !== br.active } catch (__itemError) {`)
  code.push(`              const __itemMessage = String((__itemError && __itemError.message) || __itemError)`)
  code.push(`              if (br.__itemFailure !== __itemMessage) {`)
  code.push(`                br.__itemFailure = __itemMessage`)
  code.push(`                reportError('loop item branch "' + br.expr + '" failed: ' + __itemMessage, ${islandOf}, 'render')`)
  code.push(`              }`)
  code.push(`              return false`)
  code.push(`            }`)
  code.push(`          }))) { __changed = true }`)
  code.push(`          if (__changed) {`)
  code.push(`            for (let node = b.list.start.nextSibling; node && node !== b.list.end;) {`)
  code.push(`              const following = node.nextSibling`)
  code.push(`              node.remove()`)
  code.push(`              node = following`)
  code.push(`            }`)
  code.push(`            const parent = b.list.start.parentNode`)
  code.push(`            if (parent) b.list.rows = b.list.render(next, ${ownScope}, state, ctx, parent, b.list.end)`)
  code.push(`            b.list.prev = next.slice()`)
  code.push(`          } else {`)
  // The list stays, but its rows still read THIS row (a parent value that changed,
  // `group.name` inside a cell) and they must read the FRESH item now: a key-stable
  // list can hold new objects whose values moved (the projection above it rebuilt
  // them), and a row left on its old object would paint the old values.
  code.push(`            for (let __index = 0; __index < b.list.rows.length; __index++) {`)
  code.push(`              const row = b.list.rows[__index]`)
  code.push(`              row.item = next[__index]`)
  code.push(`              b.list.apply(row.bindings, row.item, ${ownScope}, state, ctx)`)
  code.push(`            }`)
  code.push(`            b.list.prev = next.slice()`)
  code.push(`          }`)
  code.push(`        } catch (__itemError) {`)
  code.push(`          const __itemMessage = String((__itemError && __itemError.message) || __itemError)`)
  // A nested list that fails evaluates to "nothing": the row keeps the rows it has.
  // Naming the list's own expression is what makes the line actionable.
  pushItemFailureReport(`'loop item list "' + b.list.expr + '" failed: ' + __itemMessage`)
  code.push(`        }`)
  code.push(`        continue`)
  code.push(`      }`)
  code.push(`      if (!b.el) continue`)
  // <Show when> inside an item: a display binding re-applies
  // the region's rule with the same helper the anchored regions use, so the
  // author's own inline display is remembered and restored the same way.
  code.push(`      if (b.display !== undefined) {`)
  code.push(`        try {`)
  code.push(`          const v = ${fnVar}(b.display)(${evalArgs}state, ctx, ${gbVar})`)  
  code.push(`          __applyDisplay([b.el], !!v)`)
  code.push(`        } catch (__itemError) {`)
  code.push(`          const __itemMessage = String((__itemError && __itemError.message) || __itemError)`)
  // A display condition that throws keeps the region visible as it was — silently, it
  // used to look like the author's own rule had decided that.
  pushItemFailureReport(`'loop item display "' + b.display + '" failed: ' + __itemMessage`)
  code.push(`        }`)
  code.push(`        continue`)
  code.push(`      }`)
  // Property bindings carry an expression, not a template: evaluate it against
  // the item and write the VALUE (boolean-safe), like the mount generator does
  // for `:checked` / `:value`.
  code.push(`      if (b.prop) {`)
  code.push(`        try {`)
  // `getBridge` is injected: item expressions are module-scope-free, and a mapped
  // `bridge.x.y` reference must actually resolve when the item is (re)applied.
  code.push(`          const v = ${fnVar}(b.expr)(${evalArgs}state, ctx, ${gbVar})`)
  code.push(`          if (b.prop === 'class') b.el.setAttribute('class', v == null ? '' : String(v))`)
  code.push(`          else if (b.prop === 'style') b.el.style.cssText = safeStyle(v)`)
  code.push(`          else if (v != null && safeURL(b.prop, v) == null) b.el.removeAttribute(b.prop)`)
  code.push(`          else if (!b.foreign && /^[A-Za-z_$][\\w$]*$/.test(b.prop)) b.el[b.prop] = v`)
  code.push(`          else if (v == null) b.el.removeAttribute(b.prop)`)
  code.push(`          else b.el.setAttribute(b.prop, String(v))`)
  code.push(`        } catch (__itemError) {`)
  code.push(`          const __itemMessage = String((__itemError && __itemError.message) || __itemError)`)
  // A property/attribute binding that throws keeps the previous value — which can be
  // the PREVIOUS ROW's value on a reused node, so the stale DOM looks deliberate.
  pushItemFailureReport(`'loop item property "' + b.prop + '" (' + b.expr + ') failed: ' + __itemMessage`)
  code.push(`        }`)
  code.push(`        continue`)
  code.push(`      }`)
  // The emitted applier splits with the SAME body the compiler used; retyping the
  // regex here is exactly how the client ended up matching `[^}]+` while SSR matched
  // lazily (mustache.ts — review temp06 §L04).
  code.push(`      const resolved = b.template.replace(new RegExp(${JSON.stringify(MUSTACHE_PATTERN.source)}, 'g'), (_, expr) => {`)
  code.push(`        try {`)
  code.push(`          return String(${fnVar}(expr.trim())(${evalArgs}state, ctx, ${gbVar}) ?? '')`)
  // A throwing row expression leaves an empty cell: the report is what makes the hole
  // visible, and it names the expression that failed.
  code.push(`        } catch (__itemError) {`)
  code.push(`          const __itemMessage = String((__itemError && __itemError.message) || __itemError)`)
  pushItemFailureReport(`'loop item expression "' + expr.trim() + '" failed: ' + __itemMessage`)
  code.push(`          return ''`)
  code.push(`        }`)
  code.push(`      })`)
  code.push(`      if (b.attr) { const __u = safeURL(b.attr, resolved); if (__u == null) b.el.removeAttribute(b.attr); else b.el.setAttribute(b.attr, String(__u)) }`)
  // Same rule as the island-level writer: a row's text does not replace what the
  // person is typing inside it (a row of an editable list is the same `contenteditable`).
  code.push(`      else writeBoundText(b.el, resolved)`)
  code.push(`    }`)
  code.push(`  }`)
}

/**
 * Generate the bind function that wires an ADOPTED SSR item.
 * Instead of re-rendering the item, the emitted markup is queried through its
 * `data-loomor-iref` handles and the same __itemBindings/__itemApply machinery
 * the render path installs is attached to the server's DOM node.
 *
 * @param {object} loopMeta - Loop metadata from reference-tracker
 * @param {object} plan - From computeItemPlan(loopMeta)
 * @returns {string} Generated code
 */
/**
 * Map one loop-item expression the way every other binding site maps its
 * expression.
 *
 * Item payloads are stored as STRINGS and later evaluated with `new Function`,
 * which does NOT see the module scope: an unmapped `computed.x` there is a
 * ReferenceError at apply time — swallowed by the item applier's try/catch, so
 * the binding stays silently dead (the island looks hydrated and never updates).
 * `bridge.x.y` maps to `getBridge("x").get("y")`, which is why `emitItemApply`
 * injects `getBridge` into the evaluation scope.
 * @private
 */
function mapItemExpr(expr: any) {
  const raw = String(expr ?? '')
  // `:checked="{{ item.done }}"` (mustache-wrapped binding) is the SSR spelling;
  // the evaluated scope wants the bare expression.
  const mustache = raw.trim().match(/^\{\{([\s\S]+)\}\}$/)
  return compileExpression(mustache ? mustache[1].trim() : raw, 'state')
}

/**
 * Map the `{{ … }}` runs of a stored item template, keeping the placeholders (and
 * their original spacing — the emitted payload is compared literally elsewhere).
 * @private
 */
function mapItemTemplate(template: any) {
  return replaceMustache(template, (match, expr) => {
    // Spacing is read from the MATCH, not the trimmed group: the emitted payload is
    // compared literally elsewhere, so `{{ x }}` must keep its two spaces.
    const inner = match.slice(2, -2)
    const lead = /^\s*/.exec(inner)?.[0] ?? ''
    const trail = /\s*$/.exec(inner)?.[0] ?? ''
    return `{{${lead}${mapItemExpr(expr)}${trail}}}`
  })
}

export function generateLoopItemBind(loopMeta: any, plan: any, options: any = {}) {
  const loopId = `loop_${pathToId(loopMeta.path)}`
  const itemName = plan.itemName
  const code: any[] = []
  const lineMap: ChunkLineMap | null = options.lineMap || null
  const lineOffset = Number.isFinite(options.lineOffset) ? options.lineOffset : 0

  /** Append one bind line and map it to the authored node of its plan entry. @private */
  const push = (chunk: any, entry?: any) => {
    const from = code.length
    code.push(chunk)
    if (!lineMap) return
    const entries: ChunkLineMap = []
    recordChunkLines(entries, code, from, authoredNodePosition(entry))
    for (const item of entries) lineMap.push({ ...item, line: item.line + lineOffset })
  }

  push(`function bindLoopItem_${loopId}(__element, ${itemName}, state, ctx) {`)
  push(`  const __itemBindings = []`)
  // The item ROOT may carry a handle of its own (`data-loomor-iref` sits next to
  // the key stamp) — `element.querySelector` never matches its own element, so
  // the root is checked first (a binding on the item root otherwise went
  // unbound after adoption: class/text stayed at the server's value).
  push(`  const __q = (h) => (__element.getAttribute('data-loomor-iref') || '').split(/\\s+/).includes(h)`)
  push(`    ? __element`)
  push(`    : __element.querySelector('[data-loomor-iref="' + h + '"]')`)
  for (const entry of plan.entries) {
    if (entry.kind === 'text') {
      push(`  __itemBindings.push({ el: __nthTextNode(__q('${entry.handle}'), ${entry.ordinal}), template: ${JSON.stringify(mapItemTemplate(entry.template))} })`, entry)
    } else if (entry.kind === 'attr') {
      push(`  __itemBindings.push({ el: __q('${entry.handle}'), attr: ${JSON.stringify(entry.attr)}, template: ${JSON.stringify(mapItemTemplate(entry.template))} })`, entry)
    } else if (entry.kind === 'display') {
      // `<Show>` inside the row: the adopted element takes the same display binding the
      // render path installs, so the server's `display:none` is what the first apply
      // corrects (and `__applyDisplay` remembers the author's own display).
      push(`  __itemBindings.push({ el: __q('${entry.handle}'), display: ${JSON.stringify(entry.expr)} })`, entry)
    } else if (entry.kind === 'prop') {
      // `:class`/`:style` arrive as a grammar, not a value (compiler/classStyle):
      // the adopted item re-applies the SAME expression the render path stores, or an
      // adopted row would write `[object Object]` over the server's class names.
      const expr = entry.prop === 'class' || entry.prop === 'style'
        ? classStyleValue(entry.prop, { expression: entry.expr, staticValue: entry.staticValue }, (e: any) => mapItemExpr(e))
        : mapItemExpr(entry.expr)
      push(`  __itemBindings.push({ el: __q('${entry.handle}'), prop: ${JSON.stringify(entry.prop)}, expr: ${JSON.stringify(expr)}${entry.foreign ? ', foreign: true' : ''} })`, entry)
    } else {
      const listener = compileEventListener(entry.value, {
        ctxRef: 'ctx',
        islandRef: options.islandRef || null,
        // A row's region is the loop's enclosing boundary: `<ErrorBoundary>` may not sit
        // inside `<For>` (the boundary count would be data, not topology), so a failing
        // row handler swaps the list it belongs to.
        boundaryId: boundaryForRef(`loop_${pathToId(loopMeta.path)}`, { boundaries: options.boundaries }),
      })
      // The handle may be in the arm this row did not take (a conditional item lists
      // both arms' bindings): nothing to attach to, and nothing to miss — a flip
      // rebuilds the row through the render path, which binds the new arm itself.
      if (listener) {
        push(`  { const __el = __q('${entry.handle}'); if (__el) bindIslandEvent(__el, '${entry.event}', ${listener}) }`, entry)
      }
    }
  }
  emitItemApply(code, itemName, { islandRef: options.islandRef || null })
  push(`  __apply(${itemName})`)
  push(`  __element.__itemBindings = __itemBindings`)
  push(`  __element.__itemApply = __apply`)
  // A conditional row is adopted only when its arms already match, so the row needs
  // the same `__itemBranchChanged` a rendered one gets — otherwise a flip in an
  // adopted row would update values inside the WRONG arm and never swap it. The
  // server's stamp seeds `active`, so the first update compares against what was
  // actually shipped instead of re-deciding which arm exists.
  if (plan.branches && plan.branches.length > 0) {
    push(`  const __armBits = String(__element.getAttribute('data-loomor-arm') || '')`)
    const seeded = plan.branches.map((branch: any, index: number) =>
      `{ expr: ${JSON.stringify(branch.expr)}, active: __armBits.charAt(${index}) === '1' }`)
    push(`  __element.__itemBranches = [${seeded.join(', ')}]`)
    push(`  const __branchChanged = (it) => __element.__itemBranches.some((b) => {`)
    push(`    try { return !!(__itemFn(b.expr)(it, state, ctx, __gb)) !== b.active } catch (__itemError) {`)
    push(`      const __itemMessage = String((__itemError && __itemError.message) || __itemError)`)
    push(`      if (b.__itemFailure !== __itemMessage) {`)
    push(`        b.__itemFailure = __itemMessage`)
    push(`        reportError('loop item branch "' + b.expr + '" failed: ' + __itemMessage, ${options.islandRef || '(ctx && ctx.id)'}, 'render')`)
    push(`      }`)
    push(`      return false`)
    push(`    }`)
    push(`  })`)
    push(`  __element.__itemBranchChanged = __branchChanged`)
  }
  push(`}`)

  return code.join('\n')
}

/**
 * Generate a child node of a loop-item template.
 * Returns the variable name that holds the created node.
 * @private
 */
function genLoopItemNode(node: any, genState: any, itemName: any) {
  const { push, indent } = genState
  const varName = `it_el${genState.varCounter++}`
  // Every line this node emits is stamped with ITS authored position; the previous
  // node's position is restored after the subtree, so a parent's trailing lines
  // (appendChild) stay the parent's and a child's own lines are the child's (row 61).
  const previousLine = genState.currentLine
  genState.currentLine = authoredNodePosition(node)
  try {
    return genLoopItemNodeBody(node, genState, itemName, varName, push, indent)
  } finally {
    genState.currentLine = previousLine
  }
}

/**
 * The body of one item node, under `genLoopItemNode`'s position scope. Split out so
 * the position is restored on every return path (including the throws below).
 * @private
 */
function genLoopItemNodeBody(node: any, genState: any, itemName: any, varName: any, push: any, indent: any) {
  if (node.type === 'text') {
    const text = node.value ?? node.content ?? ''
    if (text.includes('{{')) {
      // The actual substitution happens in the __apply closure below; at construction
      // time we only need an (empty) placeholder text node.
      push(`${indent}const ${varName} = document.createTextNode('')`)
      push(`${indent}${genState.bindings}.push({ el: ${varName}, template: ${JSON.stringify(mapItemTemplate(text))} })`)
    } else {
      push(`${indent}const ${varName} = document.createTextNode(${JSON.stringify(text)})`)
    }
    return varName
  }
  
  if (node.type === 'comment') {
    push(`${indent}const ${varName} = document.createComment(${JSON.stringify(node.content ?? '')})`)
    return varName
  }
  
  if (node.type !== 'element') {
    // The parser types unsupported constructs (e.g. cabins) outside the element
    // kind — emitting nothing would leave an undefined node reference in the
    // generated module (the old silent breakage). Fail at compile time.
    throw new Error(`[Loomor] <${node.tag || node.type}> inside a <For> item is not supported by the client codegen yet — the SSR path renders it, but the item render/bind path cannot`)
  }
  
  // Slot templates (`<Template #name>`) are arms, not markup: SSR never renders
  // them inline and neither does this path (a `<template>` element would put
  // content the server did not render into the item).
  if (node.tag === 'Template') return null

  // <Show when> inside the item keeps its meaning without a boundary: the display
  // rule rides the item's own bindings (genLoopItemShow).
  if (node.tag === 'Show') return genLoopItemShow(node, genState, itemName)

  // <Portal to> inside the item moves its nodes at render and remembers them for
  // cleanup (genLoopItemPortal).
  if (node.tag === 'Portal') return genLoopItemPortal(node, genState, itemName)

  // Group tags put no element of their own in the item: their
  // children ride in through a fragment, exactly like the mount path.
  if (ITEM_GROUP_TAGS.has(node.tag)) return genLoopItemGroup(node, genState, itemName)

  if (node.tag === 'Await') return genLoopItemAwait(node, genState, itemName)

  // `<Html>` inside an item: the item is re-rendered as a whole (see UNSUPPORTED_TAGS
  // in computeItemPlan), so the raw markup is materialized here like anywhere else.
  if (node.tag === 'Html') return genLoopItemHtml(node, genState)

  // `<If>` inside the item builds the chosen arm and nothing else (genLoopItemIf).
  // The update side is the reconciler's branch check, so the row rebuilds when the
  // condition flips and only re-applies its bindings when it does not.
  if (node.tag === 'If') return genLoopItemIf(node, genState, itemName)

  // A list inside a row is a list: the compiler emits one more loop, so the row owns
  // its own child rows — no runtime list machinery, no decision the compiler did not
  // already make.
  if (node.tag === 'For') return genLoopItemFor(node, genState)

  // A cabin that reaches this point was never resolved (a missing source fails earlier,
  // in the cabin pre-pass, with the clearer "source not provided" error), so emitting a
  // literal `<Cabin>` element here would produce a module that renders nothing. Fail.
  if (node.tag === 'Cabin') {
    throw new Error('[Loomor] <Cabin> inside a <For> item was not inlined — the cabin pre-pass runs before the item generator, so this is a compiler bug, not a template error')
  }
  
  push(`${indent}const ${varName} = ${elementCreationExpression(node.tag, node.ns)}`)
  // Motion marker: loop rows are a third element-creation path; the
  // item root and every descendant that a <Motion> targets carries the same IR the
  // server wrote, so arming after insertion can find it.
  const itemMotion = motionMarkerValues(node)
  if (itemMotion) {
    push(`${indent}${varName}.setAttribute('data-motion-id', ${JSON.stringify(itemMotion.ids)})`)
    push(`${indent}${varName}.setAttribute('data-motion', ${JSON.stringify(itemMotion.json)})`)
  }
  
  // Attributes
  if (node.attrs) {
    for (const [attrKey, attrVal] of Object.entries<any>(node.attrs)) {
      // Skip expressions that point back into loop metadata. `as` is not loop
      // metadata on a real element: `<link as="font">` must survive adoption too.
      if (attrKey === 'each' || attrKey === ':each' || attrKey === 'key') continue
      
      if (attrKey.startsWith('@')) {
        const eventName = attrKey.slice(1)
        // Both spellings resolve through ctx (loop-item functions receive the
        // island ctx, not the `handlers` alias); the short form
        // (e.g. `toggle(task.id)`) falls back handlers → methods.
        // The whole value carries the modifiers; null means nothing to run.
        const listener = compileEventListener(attrVal, {
          ctxRef: 'ctx',
          islandRef: genState.islandRef,
          boundaryId: genState.boundaryId,
        })
        if (listener) push(`${indent}bindIslandEvent(${varName}, '${eventName}', ${listener})`)
        continue
      }
      
      if (attrKey.startsWith(':')) {
        // Initial value here, and an entry so later item updates re-apply it
        // (the render path shares __apply with the adoption path).
        const propName = attrKey.slice(1)
        const rawSource = typeof attrVal === 'object' ? (attrVal as any).value : attrVal
        if (propName === 'class' || propName === 'style') {
          // The item path used to stringify the object literal, so a `<For>` row
          // shipped `class="[object Object]"` while SSR shipped `class="active"`.
          // The value comes from the shared grammar and is stored as ONE binding, so
          // `__apply` re-evaluates it per item exactly like the mount path does.
          const isClass = propName === 'class'
          const combined = classStyleValue(propName, {
            expression: rawSource,
            staticValue: staticPiece(node.attrs, propName),
          }, (e: any) => mapItemExpr(e))
          // The initial value is a convenience: `__apply` below evaluates the SAME
          // expression for the real value and reports when it throws. Evaluating it here
          // unguarded meant a bad value killed the row (and the rest of the list) before
          // any of the applier's catches existed — so a throw here just defers to it.
          push(`${indent}try { const __val = ${combined}; ${varName}.${isClass
            ? `setAttribute('class', __val == null ? '' : String(__val))`
            : `style.cssText = safeStyle(__val)`} } catch { /* deferred to __apply, which reports */ }`)
          push(`${indent}${genState.bindings}.push({ el: ${varName}, prop: ${JSON.stringify(propName)}, expr: ${JSON.stringify(combined)} })`)
          continue
        }
        const rawVal = mapItemExpr(rawSource)
        // Only names that are valid DOM PROPERTIES may be assigned: a hyphenated
        // name (`:data-amount`, `:aria-checked`) is an ATTRIBUTE, and
        // `el.data-amount = x` is not even valid JavaScript (same rule as mount).
        // Same rule as the class/style branch: this is the row's INITIAL value, and
        // `__apply` re-evaluates the same expression right after the row is built — with
        // a catch that reports. Unguarded, a null here threw before the row existed, so
        // the list lost it and the only line was a generic update failure.
        // The ATTRIBUTE name the author wrote (`:tabindex`) is not always the DOM
        // property (`tabIndex`); `__apply` assigns `prop`, so the mapped name is what
        // goes in the binding as well as in the initial write (compiler/dom-props).
        const prop = domPropertyName(propName)
        // A FOREIGN element takes every name as an attribute (compiler/dom-props): `cx`/`d`
        // are read-only accessors, so a property assignment throws and the row paints
        // nothing. The flag travels into the binding so `__apply` writes it the same way.
        const foreign = isForeignNamespace(node.ns)
        if (isURLAttribute(propName)) push(`${indent}try { const __u = safeURL('${propName}', ${rawVal}); __u == null ? ${varName}.removeAttribute('${propName}') : ${varName}.setAttribute('${propName}', String(__u)) } catch { /* deferred to __apply, which reports */ }`)
        else if (!bindingIsAttribute(prop, foreign)) push(`${indent}try { ${varName}.${prop} = ${rawVal} } catch { /* deferred to __apply, which reports */ }`)
        else push(`${indent}try { const __bound = ${rawVal}; __bound == null ? ${varName}.removeAttribute('${propName}') : ${varName}.setAttribute('${propName}', String(__bound)) } catch { /* deferred to __apply, which reports */ }`)
        push(`${indent}${genState.bindings}.push({ el: ${varName}, prop: ${JSON.stringify(prop)}, expr: ${JSON.stringify(rawVal)}${foreign ? ', foreign: true' : ''} })`)
        continue
      }
      
      // A plain static `class`/`style` is already folded into the binding above; a
      // second write here would drop it whenever the author wrote `class` after
      // `:class`. An INTERPOLATED one (`class="tag-{{ item.kind }}"`) is not part of
      // that value, so it keeps its own template binding.
      if ((attrKey === 'class' || attrKey === 'style') && `:${attrKey}` in (node.attrs || {})
          && !String(typeof attrVal === 'string' ? attrVal : (attrVal?.value ?? attrVal ?? '')).includes('{{')) continue
      const staticVal = typeof attrVal === 'string' ? attrVal : String(attrVal?.value ?? attrVal ?? '')
      if (staticVal.includes('{{')) {
        // Interpolated attribute (e.g. data-testid="add-{{ item.id }}") —
        // resolved per item by the __apply closure.
        push(`${indent}${genState.bindings}.push({ el: ${varName}, attr: ${JSON.stringify(attrKey)}, template: ${JSON.stringify(mapItemTemplate(staticVal))} })`)
      } else {
        push(`${indent}${varName}.setAttribute('${attrKey}', ${JSON.stringify(staticVal)})`)
      }
    }
  }
  
  // Children
  if (node.children && node.children.length > 0) {
    // The FIRST element level a <Show> owns stops here: this element IS that level,
    // so it is collected while a collector is active and its own children are not —
    // a nested <Show> starts a fresh collector of its own. `ownerVar` is the nearest
    // enclosing element a <Portal> can attribute its moved nodes to.
    const collect = genState.collect
    if (collect) collect.push(varName)
    const ownerVar = genState.ownerVar
    genState.ownerVar = varName
    genState.collect = null
    for (const child of node.children) {
      const childVar = genLoopItemNode(child, genState, itemName)
      if (childVar) push(`${indent}${varName}.appendChild(${childVar})`)
    }
    genState.collect = collect
    genState.ownerVar = ownerVar
  }
  
  return varName
}

/**
 * Group tags inside a `<For>` item: no element of their own. The
 * fragment the caller appends carries the children, so the item's DOM keeps the
 * shape the SSR emitter produced for the same template. `<Show>` and `<Portal>`
 * are NOT here: they keep their own meaning inside an item too (a display binding
 * per first-level element, a DOM move with cleanup) — see their own generators.
 * @private
 */
const ITEM_GROUP_TAGS = new Set([
  'Fragment', 'Slot', 'ErrorBoundary', 'ClientOnly', 'Case', 'Default',
])

function genLoopItemGroup(node: any, genState: any, itemName: any) {
  const { push, indent } = genState
  const varName = `it_frag${genState.varCounter++}`
  const previousLine = genState.currentLine
  genState.currentLine = authoredNodePosition(node)
  try {
    push(`${indent}const ${varName} = document.createDocumentFragment()`)
    for (const child of node.children || []) {
      const childVar = genLoopItemNode(child, genState, itemName)
      if (childVar) push(`${indent}${varName}.appendChild(${childVar})`)
    }
    return varName
  } finally {
    genState.currentLine = previousLine
  }
}

/**
 * `<For>` inside a `<For>` item — a nested list, compiled as one more emitted loop.
 *
 * Why this is not runtime intelligence: the child list is part of the ROW's data, so
 * the compiler knows the whole shape at build time and emits (a) a renderer that builds
 * the child rows and (b) an applier that binds them with the child alias. The runtime
 * only runs those closures — it never reads a template, never diffs and never asks what
 * a row contains.
 *
 * The update rule is deliberately coarse: a row keeps a shallow copy of the child
 * objects it was built from, and `__apply` rebuilds the list only when that array's
 * IDENTITY changed (a value write to the child objects cannot reach the DOM without a
 * new object under the framework's write model, so nothing can go stale in place). When
 * identity changes, the change is re-rendered by this generated function; the rest of
 * the row keeps every node it had.
 *
 * Adoptions stays off for a row that holds a list (`computeItemPlan` refuses it), which
 * is the existing fallback: the client renders such rows itself instead of adopting the
 * server's DOM. Arrays in the markup would otherwise have to agree handle-for-handle.
 * @private
 */
function genLoopItemFor(node: any, genState: any) {
  const { push, indent } = genState
  const id = genState.varCounter++
  const varName = `it_nest${id}`
  const startVar = `it_nstart${id}`
  const endVar = `it_nend${id}`
  const listVar = `it_nlist${id}`
  const fragVar = `it_nfrag${id}`
  const rowVar = `it_nrow${id}`
  const rowBranches = `it_nbranch${id}`
  const rowsVar = `it_nrows${id}`
  const renderVar = `__nestedList_${id}`
  const applyVar = `__applyNested_${id}`
  const raw = (value: any) => (typeof value === 'object' && value !== null ? (value as any).value : value)
  const childName = String(raw(node.attrs?.as) ?? node.attrs?.as ?? 'item') || 'item'
  const eachRaw = node.attrs?.each ?? node.attrs?.[':each'] ?? '[]'
  const eachExpr = mapItemExpr(String(raw(eachRaw) ?? '[]'))
  // The child loop's KEY, compiled here because this is where both the
  // child alias and the child's own expression evaluator are in scope: `it_nfn<id>`
  // binds the child alias plus every enclosing alias, so the applier that owns this
  // list can ask for a row's key without knowing the alias chain. A loop with no key
  // keeps the identity fallback (the validator refuses one; a hand-written entry may
  // not have been through it).
  const keyAttr = node.attrs?.key
  const keySource = keyAttr === undefined || keyAttr === null ? '' : String(raw(keyAttr) ?? '').trim()
  const keyExpr = keySource ? mapItemExpr(expandItemKeyRef(keySource, childName)) : null

  const previousLine = genState.currentLine
  genState.currentLine = authoredNodePosition(node)
  const outerBindings = genState.bindings
  const outerBranches = genState.branches
  const outerCollect = genState.collect
  const outerOwner = genState.ownerVar
  // The aliases visible at the LIST's position, nearest first, and the expression that
  // carries their values. The child rows sit one level deeper: their evaluators get the
  // child alias plus all of these, and their `__scope` is `[child, ...enclosing]`.
  const outerAliasNames = genState.aliasNames || []
  const ownerScopeExpr = genState.scopeExpr
  try {
    // The child rows' applier: the same rules as the row's own, one alias down.
    emitItemApply(genState.code, childName, {
      asFunction: true,
      bindingsVar: rowVar,
      gbVar: `it_ngb${id}`,
      fnsVar: `it_nfns${id}`,
      fnVar: `it_nfn${id}`,
      applyVar,
      aliasNames: outerAliasNames,
      islandRef: genState.islandRef || null,
    })

    // Build (and rebuild) the child rows for one list. `__before` is the list's closing
    // comment, so the same function serves the first build (into a fragment) and a
    // later rebuild (into the live parent, before that comment). `__scope` is the alias
    // chain above the rows (values, nearest first).
    push(`${indent}function ${renderVar}(__nextList, __scope, state, ctx, __container, __before) {`)
    push(`${indent}  const __rows = []`)
    push(`${indent}  for (const __child of (__nextList || [])) {`)
    // The build-time initial writes below are emitted as expressions over the CHILD
    // alias (`cell.id`), so the alias has to exist in the loop body as well as in the
    // evaluator: without this the row builds and then throws ReferenceError.
    push(`${indent}    const ${childName} = __child`)
    push(`${indent}    const ${rowVar} = []`)
    push(`${indent}    const ${rowBranches} = []`)
    push(`${indent}    const ${fragVar} = document.createDocumentFragment()`)
    genState.bindings = rowVar
    genState.branches = rowBranches
    genState.collect = null
    genState.ownerVar = null
    genState.aliasNames = [childName, ...outerAliasNames]
    genState.scopeExpr = `[${childName}, ...__scope]`
    for (const child of node.children || []) {
      const childVar = genLoopItemNode(child, genState, childName)
      if (childVar) push(`${indent}    ${fragVar}.appendChild(${childVar})`)
    }
    genState.bindings = outerBindings
    genState.branches = outerBranches
    genState.collect = outerCollect
    genState.ownerVar = outerOwner
    genState.aliasNames = outerAliasNames
    genState.scopeExpr = ownerScopeExpr
    push(`${indent}    ${applyVar}(${rowVar}, __child, __scope, state, ctx)`)
    push(`${indent}    __container.insertBefore(${fragVar}, __before)`)
    // The rows are kept so a later value write on THIS row can re-apply them (a child
    // binding may read the parent alias) without rebuilding the list.
    // The branch records travel WITH the row: a nested row's `<If>` arm is built once, so
    // the applier has to remember the condition it was built under to tell a value change
    // from a flip (the row-level `__itemBranchChanged` rule, one level down).
    push(`${indent}    __rows.push({ item: __child, bindings: ${rowVar}, branches: ${rowBranches} })`)
    push(`${indent}  }`)
    push(`${indent}  return __rows`)
    push(`${indent}}`)

    // The list in place: two invisible anchors (a comment has no box and no effect on
    // selectors), the child rows between them, and the entry that lets `__apply` tell a
    // value write from a list change.
    // A nested list whose expression throws builds empty instead of taking the row (and
    // the update) down: `__apply`'s list branch re-evaluates the same expression and
    // reports it, so nothing is lost but the rows that could not be computed.
    push(`${indent}let ${listVar} = []`)
    push(`${indent}try { ${listVar} = (${eachExpr}) || [] } catch { /* deferred to __apply, which reports */ }`)
    push(`${indent}const ${varName} = document.createDocumentFragment()`)
    push(`${indent}const ${startVar} = document.createComment('for')`)
    push(`${indent}const ${endVar} = document.createComment('/for')`)
    push(`${indent}${varName}.appendChild(${startVar})`)
    push(`${indent}const ${rowsVar} = ${renderVar}(${listVar}, ${ownerScopeExpr}, state, ctx, ${varName}, null)`)
    push(`${indent}${varName}.appendChild(${endVar})`)
    // One key function per list, reading the client's `it_nfn<id>` evaluator: the applier
    // re-asks it on every pass so a keyed list decides reuse by KEY, exactly like the
    // reconciler above it (see `emitItemApply`'s list branch). `state`/`ctx` are passed
    // in rather than captured, so a row re-applied later never reads a stale context.
    if (keyExpr) {
      push(`${indent}const it_nkey${id} = (__child, __scope, state, ctx) => it_nfn${id}(${JSON.stringify(keyExpr)})(__child, ...__scope, state, ctx, it_ngb${id})`)
    }
    // The keys of the list as built: the first pass over it compares against these, so a
    // projection that re-created every child object but kept the keys rebuilds nothing.
    const keysVar = keyExpr
      ? `${listVar}.map((__child) => it_nkey${id}(__child, ${ownerScopeExpr}, state, ctx))`
      : 'null'
    push(`${indent}${outerBindings}.push({ list: { expr: ${JSON.stringify(eachExpr)}, prev: ${listVar}.slice(), keys: ${keysVar}, key: ${keyExpr ? `it_nkey${id}` : 'null'}, start: ${startVar}, end: ${endVar}, rows: ${rowsVar}, render: ${renderVar}, apply: ${applyVar} } })`)
    return varName
  } finally {
    genState.currentLine = previousLine
  }
}

/**
 * `<If cond>` inside a `<For>` item: a real conditional, not a display
 * toggle. Only the chosen arm is built, so a row of 66 links is not carrying the
 * branch it did not take (the reason the docs sidebar could not use an <If> here).
 *
 * The item has no region boundary and no adoption stamps, so the arm is rendered
 * once, when the row is built, and its own bindings join the item's list like any
 * other child's. What a value change cannot do is swap the arm: that is
 * `__itemBranches` + the reconciler's branch check, which re-renders the whole row
 * when a recorded condition flips.
 *
 * The grammar has no `<Else>`: the second arm is a sibling `<If>`
 * with the inverse condition, and it costs the arm it did not take nothing.
 * @private
 */
function genLoopItemIf(node: any, genState: any, itemName: any) {
  const { push, indent } = genState
  const varName = `it_frag${genState.varCounter++}`
  const raw = node.attrs?.cond ?? node.attrs?.[':cond'] ?? node.attrs?.is ?? node.attrs?.[':is'] ?? 'false'
  const expr = mapItemExpr(typeof raw === 'object' ? (raw as any).value : raw)
  const previousLine = genState.currentLine
  genState.currentLine = authoredNodePosition(node)
  try {
    push(`${indent}const ${varName} = document.createDocumentFragment()`)
    push(`${indent}{`)
    // A condition that throws while the row is BUILT used to abort the row (and the rest
    // of the list update, with only a generic 'Update failed for key …' line). It is
    // reported and treated as "arm not taken", and the message is carried on the branch
    // object so the reconciler's own check does not repeat the same line.
    push(`${indent}  let __cond = false`)
    push(`${indent}  let __condError = ''`)
    push(`${indent}  try { __cond = !!(${expr}) } catch (__itemError) {`)
    push(`${indent}    __condError = String((__itemError && __itemError.message) || __itemError)`)
    const branchPrefix = JSON.stringify(`loop item branch "${expr}" failed: `)
    push(`${indent}    reportError(${branchPrefix} + __condError, ${genState.islandRef || '(ctx && ctx.id)'}, 'render')`)
    push(`${indent}  }`)
    // Recorded on EVERY build, taken or not: the reconciler compares this value
    // against the same expression on the next item object.
    push(`${indent}  ${genState.branches}.push({ expr: ${JSON.stringify(expr)}, active: __cond, __itemFailure: __condError })`)
    push(`${indent}  if (__cond) {`)
    for (const child of node.children || []) {
      const childVar = genLoopItemNode(child, genState, itemName)
      if (childVar) push(`${indent}    ${varName}.appendChild(${childVar})`)
    }
    push(`${indent}  }`)
    push(`${indent}}`)
    return varName
  } finally {
    genState.currentLine = previousLine
  }
}

/**
 * `<Show when>` inside a `<For>` item: the item owns no region
 * boundary, so the display rule rides the item's own binding machinery — every
 * FIRST-LEVEL element the region owns gets a display binding, and `__apply` (which
 * the render path already runs once per item and re-runs on every item update)
 * toggles it through `__applyDisplay`, the very helper the anchored regions use —
 * an item panel and a top-level panel hide and restore identically. A group child
 * contributes no element, so the collector keeps descending through it, which is
 * the exact level the SSR display rule lands on. Bare text cannot be hidden (a
 * text node has no display) — the same caveat as the anchored region.
 * @private
 */
function genLoopItemShow(node: any, genState: any, itemName: any) {
  const { push, indent } = genState
  const varName = `it_frag${genState.varCounter++}`
  const when = node.attrs?.when ?? node.attrs?.[':when'] ?? 'false'
  const expr = mapItemExpr(typeof when === 'object' ? when.value : when)
  const previousLine = genState.currentLine
  genState.currentLine = authoredNodePosition(node)
  try {
    push(`${indent}const ${varName} = document.createDocumentFragment()`)
    const outer = genState.collect
    genState.collect = []
    for (const child of node.children || []) {
      const childVar = genLoopItemNode(child, genState, itemName)
      if (childVar) push(`${indent}${varName}.appendChild(${childVar})`)
    }
    const owned = genState.collect
    genState.collect = outer
    for (const el of owned) {
      push(`${indent}${genState.bindings}.push({ el: ${el}, display: ${JSON.stringify(expr)} })`)
    }
    return varName
  } finally {
    genState.currentLine = previousLine
  }
}

/**
 * `<Portal to>` inside a `<For>` item: the DOM move is the
 * tag's whole meaning, so it happens at render — the region's nodes go to the
 * page-shell target and the fragment keeps an empty slot in the item, the same
 * slot the SSR emitter left. The moved nodes stay the item's CONTENT wherever they
 * live: the nearest enclosing element remembers them (`__loomorMoved`), and the
 * loop takes them back out when the item is re-rendered or deleted, so a
 * re-rendered list never leaks the previous run's nodes into the target. A
 * missing target leaves the content where the server rendered it.
 * @private
 */
function genLoopItemPortal(node: any, genState: any, itemName: any) {
  const { push, indent } = genState
  const varName = `it_frag${genState.varCounter++}`
  const previousLine = genState.currentLine
  genState.currentLine = authoredNodePosition(node)
  try {
    push(`${indent}const ${varName} = document.createDocumentFragment()`)
    const moved: any[] = []
    for (const child of node.children || []) {
      const childVar = genLoopItemNode(child, genState, itemName)
      if (childVar) {
        push(`${indent}${varName}.appendChild(${childVar})`)
        moved.push(childVar)
      }
    }
    const rawTo = node.attrs?.to ?? node.attrs?.[':to'] ?? ''
    const to = portalTargetExpression(typeof rawTo === 'object' ? rawTo.value : rawTo)
    if (to !== 'null' && moved.length > 0) {
      const owner = genState.ownerVar || varName
      push(`${indent}{`)
      push(`${indent}  const __target = document.querySelector(${to})`)
      push(`${indent}  if (__target) {`)
      for (const nodeVar of moved) push(`${indent}    __target.appendChild(${nodeVar})`)
      push(`${indent}    ${owner}.__loomorMoved = [${moved.join(', ')}]`)
      push(`${indent}  }`)
      push(`${indent}}`)
    }
    return varName
  } finally {
    genState.currentLine = previousLine
  }
}

/**
 * `<Html>` inside a `<For>` item: the value materializes into the item's DOM
 * The item render/bind path re-renders per item, so there is no
 * region boundary to update — the markup is rebuilt with the item.
 * @private
 */
function genLoopItemHtml(node: any, genState: any) {
  const { push, indent } = genState
  const varName = `it_frag${genState.varCounter++}`
  const value = node.attrs?.value ?? node.attrs?.[':value'] ?? "''"
  const expr = typeof value === 'object' ? value.value : value
  const previousLine = genState.currentLine
  genState.currentLine = authoredNodePosition(node)
  try {
    push(`${indent}const ${varName} = document.createDocumentFragment()`)
    push(`${indent}for (const it_html of __materializeHtml(${mapItemExpr(expr)}, ${node.ns ?? NS_HTML})) ${varName}.appendChild(it_html)`)
    return varName
  } finally {
    genState.currentLine = previousLine
  }
}

/** `<Await>` inside an item: only its `#pending` arm is built (see the mount path). @private */
function genLoopItemAwait(node: any, genState: any, itemName: any) {
  const { push, indent } = genState
  const varName = `it_frag${genState.varCounter++}`
  const arm = (node.children || []).find((child: any) => child && child.type === 'element'
    && child.tag === 'Template' && Object.keys(child.attrs || {}).some((name) => name === '#pending'))
  const previousLine = genState.currentLine
  genState.currentLine = authoredNodePosition(node)
  try {
    push(`${indent}const ${varName} = document.createDocumentFragment()`)
    for (const child of (arm && arm.children) || []) {
      const childVar = genLoopItemNode(child, genState, itemName)
      if (childVar) push(`${indent}${varName}.appendChild(${childVar})`)
    }
    return varName
  } finally {
    genState.currentLine = previousLine
  }
}

/**
 * Generate item update function for loop.
 * @param {object} loopMeta - Loop metadata
 * @returns {string} Generated code
 */
export function generateLoopItemUpdate(loopMeta: any) {
  const loopId = `loop_${pathToId(loopMeta.path)}`
  const itemName = loopMeta.itemName || 'item'
  const code: any[] = []
  
  // Re-render on item identity change is the simple, correct baseline for now.
  // (Targeted per-field item updates are a documented P2 performance follow-up.)
  code.push(`function updateLoopItem_${loopId}(__itemData, ${itemName}, state, ctx) {`)
  // A conditional row whose arm changed takes the rebuild path below; every other
  // row keeps the cheap re-apply. Checking here (rather than in __itemApply) keeps
  // the branch rule out of the shared adoption path, where no branches can exist.
  code.push(`  if (!(__itemData.element.__itemBranchChanged && __itemData.element.__itemBranchChanged(${itemName})) && __itemData.element.__itemApply) {`)
  code.push(`    __itemData.element.__itemApply(${itemName})`)
  code.push(`    __itemData.item = ${itemName}`)
  code.push(`    return`)
  code.push(`  }`)
  code.push(`  const fresh = renderLoopItem_${loopId}(${itemName}, state, ctx)`)
  code.push(`  // A <Portal> in the old item moved nodes into the page shell; they are the`) 
  code.push(`  // old item's content wherever it lived, so they leave with it (no leaks).`)
  code.push(`  if (__itemData.element.__loomorMoved) { for (const n of __itemData.element.__loomorMoved) n.remove(); __itemData.element.__loomorMoved = null }`)
  code.push(`  __itemData.element.replaceWith(fresh)`)
  code.push(`  __itemData.element = fresh`)
  code.push(`  __itemData.item = ${itemName}`)
  code.push(`}`)
  
  return code.join('\n')
}

/**
 * Convert path to ID string.
 * @private
 */
function pathToId(path: any) {
  return path.join('_')
}
