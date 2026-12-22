/**
 * Fine-Grained Reactivity Code Generator (ORCHESTRATOR)
 * 
 * Philosophy:
 * "Runtime is small, dumb, and predictable. Intelligence lives in the compiler."
 * 
 * This module orchestrates the complete fine-grained code generation:
 * 1. Parse reactive expressions (parser-reactive)
 * 2. Analyze bindings (binding-analyzer)
 * 3. Track references (reference-tracker)
 * 4. Generate mount function (codegen-mount)
 * 5. Generate update functions (codegen-updates)
 * 6. Generate hydration function
 * 
 * @module compiler/codegen-fine-grained
 */

import { analyzeBindings } from './binding-analyzer.js'
import { reconcileAuthorImports } from './codegen-script.js'
import { trackReferences } from './reference-tracker.js'
import { observeAST } from './astWalker.js'
import { generateMountFunction, compileExpression as compileExpr, compileEventListener } from './codegen-mount.js'
import { domPropertyName, bindingIsAttribute, isForeignNamespace } from './dom-props.js'
import { boundaryForRef } from './reference-tracker.js'
import { 
  generateUpdateFunctions, 
  generateBranchMountFunction,
  generateBranchApplyFunction,
  branchesWithApplyHelper,
  generateLoopReconciliation, 
  generateLoopItemRender,
  generateLoopItemUpdate,
  computeItemPlan,
  generateLoopItemBind,
  loopOwnerOf,
  loopsWithReconciler,
  generateRegionMountFunction,
  generateBoundaryFallbackFunction,
  boundaryForEffectDeps,
  generateRegionHelpers,
  regionApplyCall,
  recordChunkLines,
} from './codegen-updates.js'
import { extractComputedDeps, expandEffectDeps, extractDepsFromExpr } from './parser-reactive.js'
import { propsRuntimeCode } from './propsCodegen.js'
import { collectStaticShells } from './staticShell.js'
import { authoredEvidence } from './sourceMap.js'

/**
 * The catalogue code this file raises.
 *
 * A named constant, not inline text, so `check-contract-artifacts` can see the code in
 * a quoted form — without it the catalogue entry read as "catalogued but no source
 * raises it" and the code was missing from `docs/contracts/errors.json` entirely.
 * @private
 */
const CODE_EFFECT_DEP = 'E_COMPILE_EFFECT_DEP'

/**
 * Generate fine-grained reactive code for an Island (MAIN ENTRY POINT).
 * 
 * Complete Pipeline:
 * 1. Analyze bindings (dependencies, update strategy)
 * 2. Track references (element IDs, hierarchy)
 * 3. Generate mount function (create DOM)
 * 4. Generate update functions (fine-grained updates)
 * 5. Generate control flow (conditionals, loops)
 * 6. Generate hydration function (wire everything)
 * 
 * @param {object} ast - Template AST
 * @param {string} script - Script content
 * @param {object} config - Island config (state, handlers, etc.)
 * @param {string} islandName - Island name
 * @returns {string} Complete generated code
 */
/**
 * Every `<Sandbox>` of a LOWERED template, in document order.
 *
 * The tag lowered to its host element plus this record; the client entry needs the
 * list because the capsule objects must exist BEFORE `init` (so the island can wire
 * io.* and hand over a factory) while the host element only exists after the render.
 * A duplicate name is a compile error (E_COMPILE_SANDBOX_NAME); an unvalidated call
 * still keeps only the first, so one name never maps to two capsules.
 * @private
 */
function sandboxPlan(ast: any) {
  const sandboxes: any[] = []
  const seen = new Set<any>()
  observeAST(ast, (node: any) => {
    if (!node || node._loomor !== 'sandbox' || !node.sandbox) return
    if (seen.has(node.sandbox.name)) return
    seen.add(node.sandbox.name)
    sandboxes.push(node.sandbox)
  })
  return sandboxes
}

export function generateFineGrainedCode(ast: any, script: any, config: any, islandName: any, options: any = {}) {
  // Phase 1: Analyze bindings and dependencies
  const bindingMetadata = analyzeBindings(ast, script, { validate: true })
  
  // Phase 2: Track element references
  const refMap = trackReferences(ast, bindingMetadata)

  // one island-wide fact drives three emissions — the runtime import, the
  // teardown hooks, and whether branch/loop builders arm what they create. A
  // motion-free island keeps the exact output it had (no dead `ctx.__initMotions`
  // guards in every branch).
  const hasMotion = Array.isArray(ast?._motionIRs) && ast._motionIRs.length > 0

  // Static shells: one compile-time pass, shared by the mount and branch/region
  // builders (compiler/staticShell). A repeated cabin contributes ONE literal.
  const shells = options.staticShell === false ? null : collectStaticShells(ast)
  const shellLookup = shells ? shells.idOf : null
  const shellCode = shells && shells.entries.length > 0 ? clientShellPrelude(shells) : ''
  
  // Phase 3: Generate mount function. `mountLineMap` collects the authored line of
  // every line the mount body emits; `generateHydrationFunction` shifts it into
  // module coordinates and appends it to `options.lineMap` (row 61).
  const mountLineMap: any[] = []
  const mountCode = generateMountFunction(ast, refMap, bindingMetadata, {
    shells: shellLookup,
    lineMap: options.lineMap ? mountLineMap : null,
    islandRef: JSON.stringify(islandName),
  })
  
  // Phase 4: Generate update functions. Each operation records the authored node
  // its target ID names, so a throw inside an update reports the `.loomor` line that
  // wrote the binding — not the state key that dispatched it (row 61).
  const updateLineMap: any[] = []
  const updateCode = generateUpdateFunctions(bindingMetadata, refMap, {
    shells: shellLookup,
    lineMap: options.lineMap ? updateLineMap : null,
    islandRef: JSON.stringify(islandName),
  })
  
  // Phase 5: Generate control flow helpers. One mapping per helper body to the
  // `<If>`/`<For>`/`<Show>`/`<Html>` node it was built from: these are the functions
  // an update calls, so an error inside them must also name an authored line.
  const awaits = Array.isArray(ast?._awaits) ? ast._awaits : []
  const controlLineMap: any[] = []
  const controlFlowCode = generateControlFlowHelpers(refMap, awaits, {
    shells: shellLookup,
    lineMap: options.lineMap ? controlLineMap : null,
    motion: hasMotion,
    // Row listeners are authored code too: the item builders report their failures
    // against this island, exactly like the mount path's listeners.
    islandRef: JSON.stringify(islandName),
    // The boundary map, so a row's listener can name the region that owns its loop
    // without every item builder receiving the whole refMap.
    boundaries: refMap.boundaries,
  })
  
  // Phase 6: Generate hydration function
  const hydrateCode = generateHydrationFunction(
    config,
    islandName,
    mountCode,
    updateCode,
    controlFlowCode,
    bindingMetadata,
    refMap,
    script,
    awaits,
    shellCode,
    {
      mountLineMap, updateLineMap, controlLineMap, lineMap: options.lineMap || null,
      // phases 2–3: only an island that actually owns a MotionIR imports the
      // executor; a motion-free island ships no motion runtime at all. The IRs travel
      // too — a triggered motion needs a compiled predicate, not a runtime parser.
      sandbox: sandboxPlan(ast),
      motion: hasMotion,
      motions: hasMotion ? ast._motionIRs : [],
      // Script bodies (row 61): the authored line of every printed line of each
      // handler/method/computed, plus the file line the `<Script>` content starts on
      // — the positions are script-relative while the map is template-relative.
      fnLines: options.fnLines || null,
      scriptLine: options.scriptLine,
      templateLine: options.templateLine,
    }
  )
  
  return hydrateCode
}

/**
 * The module-scope table for precomputed static subtrees (compiler/staticShell).
 *
 * One literal per distinct markup, then one helper. `content.children[0]` is the
 * single element a shell always describes; using a `<template>` means the browser
 * parses the subtree once and the fragment is inert until it is inserted.
 * @private
 */
function clientShellPrelude(shells: any) {
  const lines: any[] = [
    '// Precomputed static shells — one literal per distinct static subtree.',
    '// A cabin used N times resolves to this same table entry (dedupe by markup).',
  ]
  for (const entry of shells.entries) {
    lines.push(`const __LOOMOR_SHELL_${entry.id} = ${JSON.stringify(entry.html)}`)
  }
  lines.push(
    '/** Build one precomputed static subtree from its markup. */',
    'function __staticShell(html) {',
    "  const __t = document.createElement('template')",
    '  __t.innerHTML = html',
    '  return __t.content.children[0]',
    '}',
  )
  return lines.join('\n')
}

/**
 * The `<Await>` starters of one generated module, as object literals.
 *
 * The source is an arrow function literal (its expression is compiled like every
 * other template expression), and `deps` are the REGISTRY keys the starter re-runs
 * for: a state key's own key (that is what the proxy dispatches by) and a bridge
 * dependency's full path. A source depending on nothing (`methods.load()`)
 * has no restart channel — it runs once, at mount.
 *
 * The arrow takes ONE parameter named `signal`: an authored `src` may spell it
 * (`methods.load(state.query, signal)`), and the starter hands it the run's
 * `AbortSignal`, so a request that a newer run replaced can be cancelled instead of
 * landing later. A source that never writes `signal` keeps the previous shape — the
 * promise settles and the generation guard still ignores its arm (C23 follow-up).
 * @private
 */
function awaitSourceDeps(entry: any) {
  const deps: any[] = []
  for (const dep of extractDepsFromExpr(String(entry.src || ''))) {
    if (dep.startsWith('bridge.')) { if (!deps.includes(dep)) deps.push(dep); continue }
    if (!dep.startsWith('state.')) continue
    const key = dep.slice('state.'.length).split('.')[0]
    if (key && !deps.includes(key)) deps.push(key)
  }
  return deps
}

/**
 * The bridge paths the `<Await>` starters re-run for.
 *
 * A state key dispatches by itself (the state proxy calls every entry of
 * `ctx.__updates[key]`), but a BRIDGE path has no such channel: it needs a
 * declarative subscription emitted next to the interpolation, computed and effect
 * deps, or the callback the starter registers is never called. Without this list an
 * island whose `src` reads only a bridge ran once — at mount — and then kept the
 * value the bridge happened to hold before anyone wrote it.
 * @private
 */
function awaitBridgeDeps(awaits: any) {
  const deps: any[] = []
  for (const entry of awaits) {
    for (const dep of awaitSourceDeps(entry)) {
      if (dep.startsWith('bridge.') && !deps.includes(dep)) deps.push(dep)
    }
  }
  return deps
}

/** @private */
function awaitSources(awaits: any) {
  return awaits.map((entry: any) => {
    const deps = awaitSourceDeps(entry)
    return `{ key: ${JSON.stringify(entry.key)}, deps: ${JSON.stringify(deps)}, source: (signal) => (${awaitSourceExpression(entry.src)}) }`
  }).join(', ')
}

/**
 * One `<Await src>` expression, as JS in the generated scope.
 *
 * The spellings are the same ones every template expression has:
 * `state.`/`props.`/`computed.`/`bridge.` map as usual, and a callable reaches the
 * island through `methods.`/`handlers.` — a bare `load()` has no such scope, so it
 * throws and the island renders the `#rejected` arm instead of crashing hydration.
 * @private
 */
function awaitSourceExpression(src: any) {
  const raw = String(src || '').trim()
  if (!raw) return 'undefined'
  const mapped = raw
    .replace(/\bmethods\./g, 'ctx.methods.')
    .replace(/\bhandlers\./g, 'ctx.handlers.')
  return compileExpr(mapped, 'ctx.state')
}

/** Numeric AST-path order (`[0,1,2]` before `[0,1,10]`). @private */
function comparePathArrays(a: any, b: any) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? -1) - (b[i] ?? -1)
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * Generate control flow helper functions (conditionals, loops).
 * @private
 */
function generateControlFlowHelpers(refMap: any, awaits: any[] = [], options: any = {}) {
  const code: any[] = []
  // Whether this island owns any MotionIR: branch/loop helpers only carry the arm /
  // cancel hooks when there is something to arm.
  const hasMotion = options.motion === true
  const lineMap: any[] | null = options.lineMap || null
  /**
   * Push one generated helper and map every one of its lines to the authored node it
   * came from. Shared helpers (`generateRegionHelpers`) have no single origin and are
   * left unmapped rather than pointed at an arbitrary region.
   * @private
   */
  const pushMapped = (generated: any, meta: any) => {
    const from = code.length
    code.push(generated)
    const node = meta?.originalNode
    recordChunkLines(
      lineMap,
      code,
      from,
      node && Number.isFinite(node.line) && node.line > 0
        ? {
            line: node.line,
            column: Number.isFinite(node.column) ? node.column : 0,
            // The tag the helper was built from — what the self-check looks for on
            // the authored line (row 61).
            evidence: authoredEvidence(node),
          }
        : null,
    )
  }
  
  // Generate branch mount functions
  for (const branchMeta of refMap.branches.values()) {
    pushMapped(generateBranchMountFunction(branchMeta, refMap, options), branchMeta)
    code.push('')
  }

  // Branches with an apply helper: every branch (see branchesWithApplyHelper). One
  // body serves the dependency update, the parent's mount and the initial pass.
  const withHelper = branchesWithApplyHelper(refMap)
  for (const [branchId, branchMeta] of refMap.branches.entries()) {
    if (withHelper.has(branchId)) {
      pushMapped(generateBranchApplyFunction(branchMeta, refMap, { motion: hasMotion }), branchMeta)
      code.push('')
    }
  }

  // Regions: the content builder of every client-built region plus the
  // shared helpers and the per-region apply function (display toggle, DOM move, raw
  // re-materialization) its boundary needs.
  for (const [, regionMeta] of (refMap.regions || new Map<any, any>())) {
    if (regionMeta.kind !== 'clientonly') continue
    pushMapped(generateRegionMountFunction(regionMeta, refMap, options), regionMeta)
    code.push('')
  }
  // Error boundaries: the `#fallback` arm of every `<ErrorBoundary>`
  // that declares one, as a module-scope builder. The mount path builds its arm
  // inline; hydration has no mount closure to build it in and must still be able to
  // PUT the arm where the failed subtree was — one arm, spelled once for both.
  for (const boundaryMeta of (refMap.boundaries || new Map<any, any>()).values()) {
    const builder = generateBoundaryFallbackFunction(boundaryMeta, refMap, options)
    if (!builder) continue
    pushMapped(builder, boundaryMeta)
    code.push('')
  }

  // The per-region apply functions are one string, but each applies ONE authored
  // region: record them against the region node, offset into this chunk's lines.
  const regionHelpers = generateRegionHelpers(refMap, {
    lineMap,
    lineOffset: code.reduce((total: number, chunk: any) => total + String(chunk).split('\n').length, 0),
  })
  if (regionHelpers) {
    code.push(regionHelpers)
    code.push('')
  }
  
  // Generate loop reconciliation functions
  let hasAdoptableLoop = false
  /** Lines already emitted in this chunk — the offset a nested chunk starts at. @private */
  const linesSoFar = () => code.reduce((total: number, chunk: any) => total + String(chunk).split('\n').length, 0)
  // Only the loops with a reconciler: one inside a row is built and rebuilt by that row's
  // own `__apply`, and no scope may call a reconciler for it (see `loopOwnerOf`).
  for (const loopMeta of loopsWithReconciler(refMap).map(([, meta]: any) => meta)) {
    pushMapped(generateLoopReconciliation(loopMeta, { motion: hasMotion }), loopMeta)
    code.push('')
    // The item render and bind builders know each authored tag inside the item, so
    // they record their own lines against those tags (row 61) instead of the whole
    // body pointing at `<For>`. `lineOffset` puts their entries in this chunk's
    // coordinates. The generic re-render update helper has no per-tag structure and
    // keeps mapping to the `<For>` it belongs to.
    pushMapped(
      lineMap
        ? generateLoopItemRender(loopMeta, { lineMap, lineOffset: linesSoFar(), islandRef: options.islandRef || null, boundaries: options.boundaries })
        : generateLoopItemRender(loopMeta, { islandRef: options.islandRef || null, boundaries: options.boundaries }),
      null,
    )
    code.push('')
    pushMapped(generateLoopItemUpdate(loopMeta), loopMeta)
    code.push('')
    // Item-level adoption: the bind function wires an adopted SSR
    // item through its data-loomor-iref handles instead of re-creating the DOM.
    const plan = computeItemPlan(loopMeta)
    if (plan) {
      pushMapped(
        lineMap
          ? generateLoopItemBind(loopMeta, plan, { lineMap, lineOffset: linesSoFar(), islandRef: options.islandRef || null, boundaries: options.boundaries })
          : generateLoopItemBind(loopMeta, plan, { islandRef: options.islandRef || null, boundaries: options.boundaries }),
        null,
      )
      code.push('')
      hasAdoptableLoop = true
    }
  }
  if (awaits.length > 0) {
    code.push('/**')
    code.push(' * Start one <Await> source. The arms are ordinary branches')
    code.push(' * over the compiler-owned status key, so resolving is a state write: setting it')
    code.push(" * to 'fulfilled'/'rejected' swaps the pending arm for the matching one through")
    code.push(' * the same mount/unmount path every other branch uses.')
    code.push(' *')
    code.push(' * A source that is not a promise settles as fulfilled immediately (a value is a')
    code.push(' * resolved value), and one that throws is a rejection — never an exception out of')
    code.push(' * hydration. `ctx.__awaitRun` is a per-key generation counter: a source that is')
    code.push(' * restarted (a dependency changed) ignores the settle of the run it replaced.')
    code.push(' *')
    code.push(' * The run also owns an AbortSignal (`ctx.__awaitAbort`), handed to the source as its')
    code.push(' * only argument: the run that replaces this one aborts it first, and unmount aborts')
    code.push(' * whatever is still in flight, so a request whose result can no longer be shown is')
    code.push(' * not also kept alive. A source that ignores the argument is unaffected.')
    code.push(' */')
    code.push('function __startAwait(key, source, ctx) {')
    code.push('  if (!ctx.__awaitRun) ctx.__awaitRun = {}')
    code.push('  if (!ctx.__awaitAbort) ctx.__awaitAbort = {}')
    code.push('  const run = (ctx.__awaitRun[key] = (ctx.__awaitRun[key] || 0) + 1)')
    code.push('  const previous = ctx.__awaitAbort[key]')
    code.push('  if (previous) previous.abort()')
    code.push("  const controller = typeof AbortController === 'function' ? new AbortController() : null")
    code.push('  ctx.__awaitAbort[key] = controller')
    code.push('  const settle = (status) => () => {')
    code.push('    if (ctx.__awaitRun[key] !== run) return')
    code.push('    ctx.state[key] = status')
    code.push('  }')
    code.push('  let result')
    code.push('  try {')
    code.push('    result = source(controller ? controller.signal : undefined)')
    code.push('  } catch (error) {')
    code.push('    settle(\'rejected\')()')
    code.push('    return')
    code.push('  }')
    code.push("  if (result && typeof result.then === 'function') {")
    code.push("    result.then(settle('fulfilled'), settle('rejected'))")
    code.push('  } else {')
    code.push("    settle('fulfilled')()")
    code.push('  }')
    code.push('}')
    code.push('')
  }

  if (hasAdoptableLoop) {
    code.push('/** Select the nth text-node child of an element (adopted text runs). */')
  code.push('function __nthTextNode(el, n) {')
  code.push('  if (!el) return null')
  code.push('  let seen = n')
  code.push('  for (const child of el.childNodes) {')
  code.push("    if (child.nodeType !== 3) continue")
  code.push('    // Whitespace-only nodes are layout indentation, not text runs — the')
  code.push('    // item plan numbers runs without them (mirrors codegen-ssr collectEntries).')
  code.push("    if (!child.textContent.trim()) continue")
  code.push('    if (seen === 0) return child')
  code.push('    seen--')
  code.push('  }')
  code.push('  return null')
  code.push('}')
    code.push('')
  }
  
  return code.join('\n')
}

/**
 * Generate hydration function (wire everything together).
 * @private
 */
function generateHydrationFunction(config: any, islandName: any, mountCode: any, updateCode: any, controlFlowCode: any, bindingMetadata: any, refMap: any, script: any, awaits: any[] = [], shellCode: any = '', sourceMapOptions: any = {}) {
  const code: any[] = []
  /** Lines the module has emitted so far — the offset a spliced chunk starts at. @private */
  const emittedLines = () => code.reduce((total: number, chunk: any) => total + String(chunk).split('\n').length, 0)

  // The compile-time dependency map of the computed block — what
  // the memoization registers its invalidators against, and what expands a
  // computed NAME authored as an effect dep into source keys (review 06, decisions 2+3).
  const computedDeps = extractComputedDeps(script)
  // Effects with a static deps array AND an onUpdate are the wirable ones; the
  // map holds their registry keys (deps: ['total'] → ['a', 'b']).
  const effectsMeta = Array.isArray(config.effectsMeta) ? config.effectsMeta : []
  // Does this island have a hook that runs BEFORE the first render and may write state?
  // `init` and `effects[*].onMount` both do (runtime/Island.ts runs them for "data
  // availability"), and a write from one of them must still paint — see the first-paint
  // pass in `generateHydrationFunction`. An island with no hooks emits none of it.
  const hasHookWrites = Boolean(config.init) || effectsMeta.some((effect: any) => effect.hasOnMount)
  // A dep is wirable only in a form the registry can dispatch: a `state.` key,
  // a bare DECLARED state key ('total' — the documented form),
  // a `bridge.<id>.<key>` key, a `props.` read (no channel — dropped), or the
  // NAME of a computed (expanded to its sources). Anything else ('cart.total',
  // a stray word) would register in ctx.__updates under a key nobody dispatches —
  // a SILENTLY DEAD effect, the exact trap review 18 §3 walked into. The compiler
  // refuses it loudly instead (E_COMPILE_EFFECT_DEP).
  const validDepForms = /^(state\.|bridge\.|props\.)/
  const declaredStateKeys = new Set(Object.keys(config.state || {}))
  for (const effect of effectsMeta) {
    if (!effect.hasOnUpdate || !Array.isArray(effect.deps)) continue
    for (const dep of effect.deps) {
      if (typeof dep !== 'string' || dep === '') continue
      if (validDepForms.test(dep)) continue
      if (dep in computedDeps || declaredStateKeys.has(dep)) continue // computed NAME / bare state key
      throw new Error(
        `[Loomor] ${CODE_EFFECT_DEP}: effect '${effect.name}' deps on '${dep}', ` +
        `which no invalidation channel can dispatch. Valid forms: a declared state key ` +
        `('total'), 'state.<key>', 'bridge.<id>.<key>' (e.g. 'bridge.cart.total'), ` +
        `or the name of a computed.`)
    }
  }
  const effectDepsMap: Record<string, any> = {}
  for (const effect of effectsMeta) {
    if (!effect.hasOnUpdate || !Array.isArray(effect.deps)) continue
    const keys = expandEffectDeps(effect.deps, computedDeps)
    if (keys.length > 0) effectDepsMap[effect.name] = keys
  }
  
  code.push('/**')
  code.push(` * Auto-generated by Loomor Compiler (Fine-Grained Reactivity)`)
  code.push(` * Island: ${islandName}`)
  code.push(` * Generated: ${new Date().toISOString()}`)
  code.push(` * `)
  code.push(` * Stats:`)
  code.push(` *   - State Keys: ${bindingMetadata.stats.stateKeys}`)
  code.push(` *   - References: ${bindingMetadata.stats.totalReferences}`)
  code.push(` *   - Loops: ${bindingMetadata.stats.loopsRequiringKeys}`)
  code.push(' */')
  code.push('')
  // the capsules this island declares, from the lowered tag records.
  const sandboxes = Array.isArray(sourceMapOptions.sandbox) ? sourceMapOptions.sandbox : []
  code.push("import { reactive } from 'loomor/runtime/state'")
  // `writeBoundText` is the text writer every `{{ }}` patch goes through: it holds the
  // value back while the target sits under a live caret in a `contenteditable`
  // (runtime/RuntimeAPI.ts :: writeBoundText) instead of clobbering what is being typed.
  code.push("import { reportError, installAsyncErrorRoute, bindIslandCall, islandTurn, bindIslandEvent, registerActiveInstance, isInstanceActive, nextInstanceId, destroyIsland, getHostOf, reportAdoption, writeBoundText, safeURL, safeStyle } from 'loomor/runtime/RuntimeAPI'")
  code.push("import { getBridge } from 'loomor/runtime/Bridge'")
  code.push("import { LoomorError } from 'loomor/runtime/errors'")
  if (sandboxes.length > 0) code.push("import { createSandbox } from 'loomor/runtime/Sandbox'")
  // <ErrorBoundary> groups are owned by a runtime boundary — the same
  // object that reports a failed step and swaps the `#fallback` arm in. Emitted only
  // when the template declares one.
  if (refMap.boundaries && refMap.boundaries.size > 0) {
    // `handleBoundaryFailure` is what a failing handler calls: it reports in phase
    // `effect` and swaps the owning region's arm.
    code.push("import { createErrorBoundary, handleBoundaryFailure } from 'loomor/runtime/ErrorBoundary'")
  }
  // DevTools: a compiled island feeds the panel's registry
  // (tracking rides on `registerActiveInstance`, which the island already calls) and
  // reports adoption through `reportAdoption` on the RuntimeAPI import above — so an
  // island module emits NO `loomor/runtime/devtools` specifier at all. That edge used
  // to be static in every island, which put 6 KB gzip and a request on every built
  // page: `IS_DEV` is true in any browser without a bundler, so nothing pruned it.
  // The channel is now decided by the DOCUMENT (`IS_DEV_CHANNEL`) and reached lazily.
  // Effects with deps wire through the runtime's own effect machinery (the same createEffect the registerIsland path uses); the import is
  // emitted only when there is something to wire.
  if (Object.keys(effectDepsMap).length > 0) {
    code.push("import { createEffect } from 'loomor/runtime/Effect'")
  }
  // Motion DSL: the generated client reads the same
  // `data-motion` payload SSR wrote and starts it after the DOM is in place. The
  // import is conditional — a motion-free island must not pay for the executor.
  if (sourceMapOptions.motion) {
    // `cancelMotions` rides along: a branch close or a loop row removal releases the
    // timelines it created, so a detached target never keeps a live record.
    code.push("import { initMotions, cancelMotions } from 'loomor/runtime/motion'")
  }
  // Dev predicate for contract assertions — a MIRROR of the runtime's
  // one gate (runtime/errors `IS_DEV`, locked by dev-gate.test.js), inlined because a
  // bundler build must be able to fold the whole expression to a literal and drop the
  // dev-only branch. A bundler defines DEV/PROD (either wins), a browser served by
  // `loomor dev` has neither `process` nor an env and so is dev, and raw Node falls
  // back to NODE_ENV.
  code.push("const __isDev = () => import.meta.env?.DEV ?? (typeof process !== 'undefined'")
  code.push("  ? process.env?.NODE_ENV !== 'production'")
  code.push("  : !(import.meta.env?.PROD ?? false))")
  // Author's own imports from the Script block (services/bridges/utils) —
  // the server/build rewrites specifiers at emit/serve time. Their INDICES are kept: a
  // specifier the TypeScript strip's usage analysis dropped is put back at the end,
  // once this module's own text can answer whether it is really unused.
  const authoredImportLines: number[] = []
  for (const imp of config.imports || []) {
    authoredImportLines.push(code.length)
    code.push(imp)
  }
  code.push('')

  // Props defaults/validation: one emitted helper, applied before the
  // first render so the client evaluates exactly the object SSR rendered with.
  const propsCode = propsRuntimeCode(config.propsSchema, islandName)
  for (const line of propsCode) code.push(line)
  if (propsCode.length > 0) code.push('')

  // Precomputed static shells (compiler/staticShell): the literals first, then the
  // one helper that parses them. Emitted at module scope so `mount`, branch builders
  // and region builders all share the same table — and a cabin used N times ships
  // its markup once.
  if (shellCode) {
    code.push(shellCode)
    code.push('')
  }
  
  /**
   * Splice one generated chunk into the module and shift its chunk-relative mappings
   * into module coordinates. Mount, update and control-flow builders each record
   * their own lines; this is the ONE place that knows the offset (row 61).
   * @private
   */
  const spliceChunk = (chunk: any, chunkMap: any[] | undefined) => {
    if (!chunk) return
    const startLine = emittedLines() + 1
    code.push(chunk)
    if (sourceMapOptions.lineMap && chunkMap?.length) {
      for (const entry of chunkMap) {
        sourceMapOptions.lineMap.push({
          line: startLine + entry.line - 1,
          sourceLine: entry.sourceLine,
          sourceColumn: entry.sourceColumn,
        })
      }
    }
  }

  /**
   * Append one hydration statement and map it to the authored node it wires.
   * Hydration glue has no single origin, so only statements that ARE about one
   * authored construct (a region apply, a loop reconcile, a listener) are mapped;
   * the rest stays blank rather than pointing at line 1.
   * @private
   */
  const pushHydration = (text: any, node: any) => {
    const from = code.length
    code.push(text)
    recordChunkLines(
      sourceMapOptions.lineMap || null,
      code,
      from,
      node && Number.isFinite(node.line) && node.line > 0
        ? { line: node.line, column: Number.isFinite(node.column) ? node.column : 0, evidence: authoredEvidence(node) }
        : null,
    )
  }

  // Mount function — every line carries the authored node that emitted it.
  spliceChunk(mountCode, sourceMapOptions.mountLineMap)
  code.push('')
  
  // Update functions — each operation maps to the node its target ID names.
  spliceChunk(updateCode, sourceMapOptions.updateLineMap)
  code.push('')
  
  // Control flow helpers — each helper maps to its `<If>`/`<For>`/region node.
  if (controlFlowCode.trim()) {
    spliceChunk(controlFlowCode, sourceMapOptions.controlLineMap)
    code.push('')
  }
  
  // SSR Hydration function — adopts the server markup through the ref handles
  // the SSR emitter writes: `data-loomor-ref` on bound elements
  // and text runs (`id#ordinal`), plus comment anchors at loop/branch mount points.
  code.push('/**')
  code.push(' * SSR Hydration — adopt the server markup through its ref handles')
  code.push(' */')
  code.push('function hydrateSSR(element, ctx) {')
  code.push('  const refs = {}')
  code.push('')
  // A hosted child is ANOTHER island's DOM inside this one's boundary (`host-of`). Every handle below is keyed by an id derived from the AUTHORED PATH
  // (`el_0_1`, `loop_0_1_0`), which is unique inside ONE island and says nothing across
  // two: reading the whole subtree made a host adopt its child's anchors as regions of
  // its own, and the child's rows — not stamped with the HOST's item handles — were the
  // "unstamped nodes between a pair of anchors" the loop walk removes. A live child
  // instance with no DOM and 0 errors to say so (F33, measured: two isomorphic `<For>`s,
  // child hydrated first, host adopted second, `[data-graph-node]` 2 → 0 while the
  // marker kept `data-loomor-hydrated="1"`). An island adopts its OWN markup only, and
  // the child adopts the same bytes when its own module runs.
  code.push('  const __nestedIsland = (node) => {')
  code.push('    let parent = node && node.parentNode')
  code.push('    while (parent && parent !== element) {')
  code.push("      if (parent.getAttribute && parent.getAttribute('data-loomor-island')) return true")
  code.push('      parent = parent.parentNode')
  code.push('    }')
  code.push('    return false')
  code.push('  }')
  code.push('')
  code.push('  // Element handles, and text handles as `id#<n>` (nth text node child)')
  code.push('  for (const el of element.querySelectorAll(\'[data-loomor-ref]\')) {')
  code.push('    if (__nestedIsland(el)) continue // another island\'s handle space')
  code.push('    for (const token of el.getAttribute(\'data-loomor-ref\').split(/\\s+/)) {')
  code.push('      if (!token) continue')
  code.push('      const [id, ordinal] = token.split(\'#\')')
  code.push('      if (ordinal === undefined) { refs[id] = el; continue }')
  code.push('      let seen = Number(ordinal)')
  code.push('      let handle = null')
  code.push('      for (const child of el.childNodes) {')
  code.push('        if (child.nodeType !== 3) continue')
  code.push('        // Layout indentation between elements is NOT a text run — the emitter')
  code.push('        // counts runs the way collectEntries does (whitespace dropped), so the')
  code.push('        // resolver must skip whitespace-only nodes instead of consuming an ordinal.')
  code.push("        if (!child.textContent.trim()) continue")
  code.push('        if (seen === 0) { handle = child; break }')
  code.push('        seen--')
  code.push('      }')
  code.push('      if (!handle) {')
  code.push('        // A run that rendered to an empty string parses to NO text node, so the')
  code.push('        // handle has nothing to bind to — materialize it (the value lands here')
  code.push('        // on the first update; SSR rendered the empty string).')
  code.push('        handle = document.createTextNode(\'\')')
  code.push('        if (Number(ordinal) === 0 && el.firstChild) el.insertBefore(handle, el.firstChild)')
  code.push('        else el.appendChild(handle)')
  code.push('      }')
  code.push('      refs[id] = handle')
  code.push('    }')
  code.push('  }')
  code.push('')
  code.push('  // Loop, branch and boundary mount points are comment anchors (same nodes the')
  code.push('  // mount path creates). An ADOPTABLE loop keeps its anchor and adopts its stamped')
  code.push('  // server items through their data-loomor-iref handles (bound')
  code.push('  // later by bindLoopItem); a loop with no build plan drops the markup instead.')
  code.push('  const __comments = []')
  code.push('  const __walker = document.createTreeWalker(element, NodeFilter.SHOW_COMMENT)')
  code.push('  while (__walker.nextNode()) {')
  code.push('    // A nested island\'s anchors are ITS regions, not this host\'s (see __nestedIsland)')
  code.push('    const __comment = __walker.currentNode')
  code.push('    if (!__nestedIsland(__comment)) __comments.push(__comment)')
  code.push('  }')
  code.push('  const __open = new Map()')
  // The boundaries an SSR page can hand over, keyed like every other anchor: what a
  // report must name, and the `#fallback` arm's builder (absent when the tag declared
  // no arm). The builder is a module-scope function declaration, so a plain reference
  // is what the swap calls — never a name looked up at failure time.
  const boundaryTable: Record<string, any> = {}
  for (const [boundaryId, boundaryMeta] of (refMap.boundaries || new Map<any, any>())) {
    boundaryTable[boundaryId] = {
      name: boundaryMeta.name || boundaryId,
      fallback: boundaryMeta.fallback ? `mountFallback_${boundaryId}` : null,
    }
  }
  const boundaryEntries = Object.entries(boundaryTable)
    .map(([boundaryId, meta]: any) => `${JSON.stringify(boundaryId)}: { name: ${JSON.stringify(meta.name)}, fallback: ${meta.fallback || 'null'} }`)
  code.push(`  const __boundaries = { ${boundaryEntries.join(', ')} }`)
  code.push(`  const __adoptable = new Set(${JSON.stringify(loopsWithReconciler(refMap)
    .filter(([, loopMeta]: any) => computeItemPlan(loopMeta))
    .map(([id]: any) => id))})`)
  code.push('  for (const comment of __comments) {')
  code.push('    // `loomor:loop:<loop_0_0>`, `loomor:/loop:<loop_0_0>`, `loomor:branch:<branch_0_1>`,')
  code.push('    // `loomor:show|portal|clientonly|html:<region id>`, and')
  code.push('    // `loomor:boundary:<eb_region id>`.')
  code.push('    const match = /^loomor:(\\/)?(loop|branch|boundary|show|portal|clientonly|html):([\\w]+)$/.exec(comment.data)')
  code.push('    if (!match) continue')
  code.push('    const id = match[3]')
  code.push('    if (!match[1]) { __open.set(id, comment); continue }')
  code.push('    const start = __open.get(id)')
  code.push('    if (!start) continue')
  code.push("    if (match[2] === 'branch') {")
  code.push('      // Branch adoption (P4 fix): the SSR body sits BETWEEN the paired')
  code.push('      // anchors, so hydration adopts exactly those nodes (trimming layout')
  code.push('      // whitespace) and a later toggle unmounts the very same set.')
  code.push('      const __nodes = []')
  code.push('      let __node = start.nextSibling')
  code.push('      while (__node && __node !== comment) { __nodes.push(__node); __node = __node.nextSibling }')
  code.push("      while (__nodes.length && __nodes[0].nodeType === 3 && !__nodes[0].textContent.trim()) __nodes.shift()")
  code.push("      while (__nodes.length && __nodes[__nodes.length - 1].nodeType === 3 && !__nodes[__nodes.length - 1].textContent.trim()) __nodes.pop()")
  code.push('      refs[id] = { comment: start, end: comment, current: __nodes.length ? __nodes : null }')
  code.push('      __open.delete(id)')
  code.push('      continue')
  code.push('    }')
  code.push("    if (match[2] === 'boundary') {")
  code.push('      // Boundary adoption: the nodes between the anchors ARE the')
  code.push('      // region this boundary owns, so a later failure swaps exactly the subtree')
  code.push('      // the server rendered — the same region the mount path adopts from its')
  code.push('      // fragment. Without this, an SSR page had no boundary at all: `mount()`')
  code.push('      // was the only builder, so `__guard` ran unguarded (`refs.eb_*` undefined)')
  code.push('      // and a failed update left stale markup on screen with no report.')
  code.push('      const __meta = __boundaries[id] || { name: id, fallback: null }')
  code.push("      const __boundary = createErrorBoundary({ scopeId: id, name: __meta.name, islandId: " + JSON.stringify(islandName) + ' })')
  code.push('      // The anchor pair IS the region: read at swap time, so an arm a nested')
  code.push('      // boundary put there later is removed with the rest of it.')
  code.push('      __boundary.setRegion(start, comment)')
  code.push('      if (__meta.fallback) {')
  code.push('        // The arm is built on demand, never by the server: SSR skips a `#`-named')
  code.push('        // `<Template>`, so this builder is the only source of that markup.')        // The failure is handed to the arm: `error` in a `#fallback` names what went
        // wrong, and it is the SAME name the server-side rescue binds (codegen-ssr)
        // and the mount path's arm function takes.
        code.push('        __boundary.setFallback((__error) => {')
        code.push('          const __frag = document.createDocumentFragment()')
        code.push('          for (const __arm of __meta.fallback(ctx.state, ctx, refs, __error)) __frag.appendChild(__arm)')
  code.push('          return __frag')
  code.push('        })')
  code.push('      }')
  code.push('      const __nodes = []')
  code.push('      let __node = start.nextSibling')
  code.push('      while (__node && __node !== comment) { __nodes.push(__node); __node = __node.nextSibling }')
  code.push('      // Layout indentation at the group edges is the parent list’s, not content:')
  code.push('      // a whitespace run that spans a newline is dropped, while a space inside a')
  code.push("      // sentence survives (it is a text run the author wrote).")
  code.push("      const __layout = (n) => n.nodeType === 3 && !n.textContent.trim() && n.textContent.includes('\\n')")
  code.push('      while (__nodes.length && __layout(__nodes[0])) __nodes.shift()')
  code.push('      while (__nodes.length && __layout(__nodes[__nodes.length - 1])) __nodes.pop()')
  code.push('      __boundary.adopt(__nodes)')
  code.push('      refs[id] = __boundary')
  // Keep the instance's boundaries on its ctx, so a listener in a branch or an item
  // function — which never sees `refs` — can still hand its failure to the region it
  // belongs to. Per instance, so two islands of one name stay apart.
  code.push('      ctx.__boundaries = ctx.__boundaries || {}')
  code.push('      ctx.__boundaries[id] = __boundary')
  code.push('      __open.delete(id)')
  code.push('      continue')
  code.push('    }')
  code.push("    if (match[2] !== 'loop') {")
  code.push('      // Region adoption: a `<Show>`/`<Portal>`/`<Html>` region adopts')
  code.push('      // the nodes the server rendered between its anchors — the identical boundary a')
  code.push('      // later update works inside. A region the server SKIPPED (`<ClientOnly>`) adopts')
  code.push('      // as empty; the initial pass builds its content in.')
  code.push('      const __nodes = []')
  code.push('      let __node = start.nextSibling')
  code.push('      while (__node && __node !== comment) { __nodes.push(__node); __node = __node.nextSibling }')
  code.push("      while (__nodes.length && __nodes[0].nodeType === 3 && !__nodes[0].textContent.trim()) __nodes.shift()")
  code.push("      while (__nodes.length && __nodes[__nodes.length - 1].nodeType === 3 && !__nodes[__nodes.length - 1].textContent.trim()) __nodes.pop()")
  code.push('      refs[id] = { start, end: comment, nodes: __nodes }')
  code.push('      __open.delete(id)')
  code.push('      continue')
  code.push('    }')
  code.push('    refs[id] = { comment: start, items: new Map(), adopted: __adoptable.has(id) ? new Map() : null }')
    code.push('    // Item-level adoption: stamped SSR items are keyed and kept —')
    code.push('    // reconcileLoop binds them through their data-loomor-iref handles instead')
    code.push('    // of re-rendering. Loops without a plan drop their markup as before.')
    code.push('    let node = start.nextSibling')
    code.push('    while (node && node !== comment) {')
    code.push('      const next = node.nextSibling')
    code.push("      const stamped = refs[id].adopted && node.nodeType === 1 ? node.getAttribute('data-loomor-item') : null")
    code.push('      if (stamped) refs[id].adopted.set(stamped, node)')
    code.push('      else node.remove()')
    code.push('      node = next')
    code.push('    }')
    code.push('    __open.delete(id)')
  code.push('  }')
  code.push('')
  
  // Generate event handler attachments from refMap
  // Extract event handlers from AST nodes
  const loopPaths = Array.from<any>(refMap.loops.values()).map(l => l.path.join(','))
  const loopAncestorOf = (element: any) => {
    if (!element.path) return false
    const p = element.path.join(',')
    return loopPaths.some(lp => p === lp || p.startsWith(lp + ','))
  }
  const elementsWithEvents: any[] = []
  for (const [refId, element] of refMap.elements.entries()) {
    if (element.originalNode && element.originalNode.attrs) {
      const events: any[] = []
      for (const [key, value] of Object.entries<any>(element.originalNode.attrs)) {
        if (key.startsWith('@')) {
          const eventName = key.slice(1)
          let handler = typeof value === 'object' ? (value as any).handler : value
          // Call form (e.g. "handlers.remove(item.id)") inside a <For> references
          // loop-scope vars and is bound by renderLoopItem_* — skip it here. At the
          // top level, eval args at dispatch time with $event available.
          const isCall = /\([\s\S]*\)$/.test(String(handler).trim())
          if (isCall && loopAncestorOf(element)) continue
          // Both spellings resolve through compileEventListener: the
          // short form (bare name) falls back from ctx.handlers to ctx.methods.
          // The whole attribute value is kept so `.stop`/`.prevent` survive.
          events.push({ name: eventName, value })
        }
      }
      if (events.length > 0) {
        elementsWithEvents.push({ refId, events })
      }
    }
  }
  
  if (elementsWithEvents.length > 0) {
    code.push('  // Attach event handlers')
    for (const { refId, events } of elementsWithEvents) {
      for (const event of events) {
        // null = nothing to run (no handler and no modifier): skip the binding
        // rather than emit `addEventListener('click', )`, which is invalid JS.
        const listener = compileEventListener(event.value, {
          ctxRef: 'ctx',
          islandRef: JSON.stringify(islandName),
          boundaryId: boundaryForRef(refId, refMap),
        })
        if (!listener) continue
        // Hydration glue is generated too: map the registration lines to the
        // authored element, so a throw while wiring (or a listener stack's
        // registration frame) names the `.loomor` line instead of blank glue.
        const node = refMap.elements.get(refId)?.originalNode
        pushHydration(`  if (refs.${refId}) {`, node)
        pushHydration(`    bindIslandEvent(refs.${refId}, '${event.name}', ${listener})`, node)
        pushHydration(`  }`, node)
      }
    }
    code.push('')
  }
  
  // Adoption report (09 row 102) — the ONE dev-only READER over the
  // server's markup. Every static binding the server stamped is compared with the value
  // this module would write; a difference is NAMED and never repaired, because one value
  // has one writer and the boot payload can be older than the markup it hydrates. Rows
  // are excluded: a `<For>` row is reconciled by its own applier, so its bindings are
  // repaired rather than reported. Only attribute-form bindings (the writers' own
  // predicate — SVG geometry, `data-*`, `aria-*`) and text runs are compared;
  // `:class`/`:style` and property writers (`:value`, `:tabindex`) are out of scope.
  //
  // The table is BUILT here and EMITTED at the end of `hydrate`, after every
  // synchronous writer this path has: comparing inside `hydrateSSR` compared the
  // server's bytes with a value a later statement was about to paint, so a healthy
  // page reported its own mount (measured in the field: keys a hook writes in `init`, and
  // the live record beside row 95's boot copy — every line a write in flight, none of them
  // a divergence).
  const adoptionChecks: string[] = []
  for (const [refId, element] of refMap.elements.entries()) {
    if (loopAncestorOf(element)) continue
    if (element.type === 'textNode') {
      const value = String(element.originalNode?.value ?? '')
      if (!value.includes('{{')) continue
      adoptionChecks.push(`[${JSON.stringify(refId)}, 'text', null, () => String(${compileExpr(value, 'ctx.state')})]`)
      continue
    }
    const attrs = element.originalNode?.attrs || {}
    for (const [key, raw] of Object.entries<any>(attrs)) {
      if (!key.startsWith(':')) continue
      const name = key.slice(1)
      if (name === 'class' || name === 'style') continue
      if (!bindingIsAttribute(domPropertyName(name), isForeignNamespace(element.originalNode?.ns))) continue
      const expr = typeof raw === 'object' && raw ? (raw as any).value : raw
      if (typeof expr !== 'string' || !expr.trim()) continue
      adoptionChecks.push(`[${JSON.stringify(refId)}, 'attr', ${JSON.stringify(name)}, () => (${compileExpr(expr, 'ctx.state')})]`)
    }
  }
  code.push('  return { root: element, refs }')
  code.push('}')
  code.push('')
  
  // Main hydrate function
  code.push('/**')
  code.push(' * Hydrate island - main entry point')
  code.push(' */')
  code.push('export function hydrate(element, props = {}) {')
  // A handler's async half can reject long after the listener returned:
  // install the page-level rejection route before the first listener exists. Idempotent.
  code.push('  installAsyncErrorRoute()')
  if (propsCode.length > 0) {
    code.push('  // Schema defaults first; explicit page props always win.')
    code.push('  const __propsResult = __applyIslandProps(props)')
    code.push('  props = __propsResult.props')
    code.push('  // A violation is an authoring error: loud in dev, never a dead island.')
    code.push('  if (__propsResult.errors.length > 0 && __isDev()) {')
    code.push(`    reportError({ message: __propsResult.errors.join('; '), islandId: ${JSON.stringify(islandName)}, phase: 'render' })`)
    code.push('  }')
    code.push('')
  }
  code.push('  // Initial state')
  code.push('  const initialState = {')
  for (const [key, value] of Object.entries<any>(config.state || {})) {
    const valueStr = JSON.stringify(value)
    code.push(`    ${key}: ${valueStr},`)
  }
  code.push('  }')
  code.push('')
  
  // Handlers
  code.push('  // Event handlers (wrapped to receive ctx)')
  code.push('  // Create context first (without state)')
  code.push('  const ctx = {')
  code.push('    props,')
  code.push('    el: element,')
  // the documented ctx surface, and ONLY it: this literal plus the
  // assignments below must leave the same non-`__` keys as `mountIsland` and
  // `hydrateExistingIsland` (`island-ctx-surface.test.js` compares the three sets).
  // `id` claims the deterministic id the SSR wrapper carries; a
  // client-only marker has none, so the island name stands in. `host` is the mount
  // boundary (el === host on this path). The island's NAME is an instance property
  // (`__loomorInstance.name`), not a ctx member — it used to be both.
  code.push(`    id: element.getAttribute('data-loomor-id') || ${JSON.stringify(islandName)},`)
  code.push('    host: element,')
  code.push('    handlers: {}, // Will be populated below')
  code.push('    methods: {}, // full config surface')
  code.push('    computed: {}, // derived getters, defined below')
  code.push('    state: null, // Will be set later')
  // An OBJECT from creation, like the other two paths: it is the registry `reactive()`
  // dispatches into and `Effect.mount(ctx)` appends to, so "null until after mount" made
  // the same ctx answer `typeof __updates` differently per path (island-ctx-surface C6).
  code.push('    __updates: {}, // registry from creation — merged below, never replaced')
  code.push('    __cleanups: []')
  code.push('  }')
  code.push('  // ctx.onUnmount(fn) is the only declarative teardown path.')
  code.push('  ctx.onUnmount = (fn) => { ctx.__cleanups.push(fn) }')
  if (sandboxes.length > 0) {
    // Sandbox capsules: the tag declared them, so the capsule object
    // exists BEFORE init — the island can wire `io.*` and hand its factory over. The
    // host element arrives with the render; the attach below starts the factory.
    code.push('  // Sandbox capsules — created before init, attached after the render.')
    code.push('  ctx.__sandboxes = {}') // internal map, never authored surface
    sandboxes.forEach((sandbox: any, index: number) => {
      const capsule = `__capsule${index}`
      const options = [`profile: ${JSON.stringify(sandbox.profile)}`]
      if (sandbox.lazy) options.push('lazy: true')
      code.push(`  const ${capsule} = createSandbox(${JSON.stringify(sandbox.name)}, { ${options.join(', ')} })`)
      code.push(`  ctx.__sandboxes[${JSON.stringify(sandbox.name)}] = ${capsule}`)
      code.push(`  ctx.__cleanups.push(() => ${capsule}.dispose())`)
      if (sandbox.props && sandbox.props.kind === 'literal') {
        code.push(`  ${capsule}.io.input('props', ${JSON.stringify(sandbox.props.value)})`)
      }
    })
    code.push('')
  }
  // ctx.sandbox(name) — the island-facing handle, defined on EVERY island,
  // capsule or not: a path that only defines it when the markup declared one turns the same
  // author call into a TypeError on the other island. An unknown name is an authoring error:
  // loud in dev, `undefined` in production.
  code.push('  ctx.sandbox = (name) => {')
  code.push('    const capsule = (ctx.__sandboxes || {})[name]')
  code.push('    if (!capsule && __isDev()) {')
  code.push(` reportError({ message: 'ctx.sandbox("' + name + '") — island ${islandName} declares no <Sandbox name="' + name + '">', islandId: ${JSON.stringify(islandName)}, phase: 'render' })`)
  code.push('    }')
  code.push('    return capsule')
  code.push('  }')

  code.push('')
  /**
   * Emit one authored Script function, mapping every printed line back to the line
   * the author wrote it on (row 61).
   *
   * The whole text is pushed line by line so each one can carry its own origin; the
   * joined module bytes are the same as a single push, and the trailing comma rides
   * the last line.
   * @private
   */
  const pushAuthoredFunction = (prefix: any, name: any, fn: any, section: any) => {
    const lines = String(fn).split('\n')
    const positions = sourceMapOptions.fnLines?.[section]?.[name] || []
    // `fnLines` counts lines inside the `<Script>` content, while a line-map entry
    // is template-relative (buildSourceMap adds the template offset back).
    const templateOffset = Number.isFinite(sourceMapOptions.templateLine) ? sourceMapOptions.templateLine - 1 : 0
    const scriptOffset = Number.isFinite(sourceMapOptions.scriptLine) ? sourceMapOptions.scriptLine - 1 : 0
    lines.forEach((line: any, index: number) => {
      const position = positions[index]
      pushHydration(
        `${index === 0 ? prefix : ''}${line}${index === lines.length - 1 ? ',' : ''}`,
        position
          ? {
              line: position.line + scriptOffset - templateOffset,
              column: position.column,
              evidence: position.evidence ?? null,
            }
          : null,
      )
    })
  }

  code.push('  // Wrap handlers to pass ctx as first argument')
  code.push('  const rawHandlers = {')
  const handlers = config.handlers || {}
  for (const [key, fn] of Object.entries<any>(handlers)) {
    pushAuthoredFunction(`    ${key}: `, key, fn, 'handlers')
  }
  code.push('  }')
  code.push('')
  code.push('  // Wrap each handler to inject ctx (variadic — call-form handlers such as')
  code.push('  // @click="handlers.changeQty(item.id, -1)" pass extra arguments)')
  code.push('  for (const [name, handler] of Object.entries(rawHandlers)) {')
  // The call runs inside the island's turn, so a promise the handler STARTS and drops
  // still carries the island that started it. Bound once, not per click.
  // One binder for both tables: it injects `ctx` FIRST and corrects a call site that
  // re-passes it (`handlers.f(c)`, `methods.load(c)`) instead of shifting every argument
  // by one in silence (report C1).
  code.push(`    ctx.handlers[name] = bindIslandCall(${JSON.stringify(islandName)}, ctx, 'handlers.' + name, handler)`)
  code.push('  }')
  code.push('')

  // Methods — bound with ctx first
  const methods = config.methods || {}
  if (Object.keys(methods).length > 0) {
    code.push('  // Methods (bound with ctx)')
    code.push('  const rawMethods = {')
    for (const [key, fn] of Object.entries<any>(methods)) {
      pushAuthoredFunction(`    ${key}: `, key, fn, 'methods')
    }
    code.push('  }')
    code.push('  for (const [name, m] of Object.entries(rawMethods)) {')
    // One binder for the rule (ctx is injected FIRST): a call site that re-passes `ctx`
    // used to shift every argument by one and do nothing, silently (report C1).
    code.push(`    ctx.methods[name] = bindIslandCall(${JSON.stringify(islandName)}, ctx, 'methods.' + name, m)`)
    code.push('  }')
    code.push('')
  }

  // Computed — MEMOIZED getters over ctx (review 06, decision 2).
  // Cache + dirty invalidation, lazy re-evaluation, and NO runtime tracking: the
  // deps are the compile-time ones (extractComputedDeps), so a read of something
  // UNDECLARED (Date.now(), Math.random()) is served from the cache until a
  // declared source key changes — the documented non-reactive trap.
  const computed = config.computed || {}
  // Each computed's source deps as REGISTRY keys: state.x → x (the state proxy
  // dispatches by top-level key), bridge.x.y verbatim (bridge subscriptions
  // dispatch by the full dep). props and unknown reads have no channel.
  const registryDepsOf = (name: any) => (computedDeps[name] || []).flatMap((dep: any) => {
    if (dep.startsWith('state.')) return [dep.slice(6).split('.')[0]]
    if (dep.startsWith('bridge.')) return [dep]
    return []
  })
  if (Object.keys(computed).length > 0) {
    code.push('  // Computed getters — memoized: the value is cached, and only a declared')
    code.push('  // source key changing marks it dirty again (lazy re-evaluation on read).')
    code.push('  const rawComputed = {')
    for (const [key, fn] of Object.entries<any>(computed)) {
      pushAuthoredFunction(`    ${key}: `, key, fn, 'computed')
    }
    code.push('  }')
    code.push('  // The compile-time source deps of each computed, as registry keys.')
    code.push(`  const __computedDeps = ${JSON.stringify(Object.fromEntries(Object.keys(computed).map((key) => [key, registryDepsOf(key)])))}`)
    code.push('  const __computedCache = {}')
    code.push('  const __computedDirty = {}')
    code.push('  for (const [name, fn] of Object.entries(rawComputed)) {')
    code.push('    __computedDirty[name] = true')
    code.push('    Object.defineProperty(ctx.computed, name, {')
    code.push('      get() {')
    code.push('        if (__computedDirty[name]) {')
    // A computed is authored code, and its throw used to kill the mount SILENTLY: the
    // marker never carried `data-loomor-hydrated`, the console was empty and the page
    // reported no error (project F36). Reported with the island and the computed's own
    // name, then rethrown — the handler rule: a catch that only logged would swallow it.
    // The dirty flag stays set when the read throws, so the next read retries instead of
    // serving a cache nothing wrote.
    // `error: __computedError` is the identity the report SPEAKS FOR: the record itself is
    // throwaway, and the page entry that catches this rethrow asks `wasErrorReported(e)` —
    // without the field it restated the failure as `mount "X" failed` and absorbed it, so
    // the page ended with no error at all (F36, second half).
    code.push('          try {')
    code.push('            __computedCache[name] = fn.call(null, ctx)')
    code.push('            __computedDirty[name] = false')
    code.push('          } catch (__computedError) {')
    code.push(`            reportError({ message: 'computed "' + name + '" on island "' + ${JSON.stringify(islandName)} + '" failed: ' + __computedError.message, islandId: ${JSON.stringify(islandName)}, phase: 'render', error: __computedError })`)
    code.push('            throw __computedError')
    code.push('          }')
    code.push('        }')
    code.push('        return __computedCache[name]')
    code.push('      },')
    code.push('      enumerable: true,')
    code.push('    })')
    code.push('  }')
    code.push('')
  }

  // ctx.bridge(name) — the functional model. Every island gets it.
  // Membership in `bridges` is a DEV assertion: the template path compiles to
  // declared subscriptions, so production falls through to the registry
  // (a dev error, not a silent report).
  const declaredBridges = config.bridges || []
  code.push(`  const __declaredBridges = ${JSON.stringify(declaredBridges)}`)
  code.push('  ctx.bridge = (bridgeName) => {')
  code.push('    if (!__declaredBridges.includes(bridgeName) && __isDev()) {')
  code.push(`      throw new LoomorError('E_BRIDGE_SUGAR_UNDECLARED', 'Bridge "' + bridgeName + '" is not declared by island ${JSON.stringify(islandName)}. Declared: [' + __declaredBridges.join(', ') + '] (declare it in IslandConfig.bridges).', { island: ${JSON.stringify(islandName)}, bridge: bridgeName })`)
  code.push('    }')
  code.push('    return getBridge(bridgeName)')
  code.push('  }')
  code.push('')

  // Reactive state BEFORE init (runtime Island ordering)
  code.push('  // Create reactive state proxy before init/effects (ctx.__updates attached after mount)')
  code.push('  ctx.state = reactive(initialState, ctx)')
  // The state the hooks found, kept only when there ARE hooks to change it: the first
  // paint pass below dispatches exactly the keys they moved. `reactive()` copies its
  // argument, so this is a copy of the proxy's own target — the comparison is by value
  // for primitives and by reference for objects, the same rule the proxy itself uses.
  if (hasHookWrites) {
    code.push('  // The state the authored hooks found (see the first-paint pass at the end)')
    code.push('  const __hookState = { ...ctx.state }')
  }
  code.push('')

  // init (authored lifecycle — errors reported as phase:effect)
  if (config.init) {
    code.push('  // init(ctx)')
    code.push(`  const rawInit = ${config.init}`)
    code.push(`  try { islandTurn(${JSON.stringify(islandName)}, () => rawInit(ctx)) }`)
    code.push(`  catch (e) { reportError({ message: e.message, islandId: ${JSON.stringify(islandName)}, phase: 'effect' }) }`)
    code.push('')
  }

  // Effects onMount — run before mount for data availability (same ordering as runtime Island)
  if (typeof config.effects === 'string' && config.effects.trim()) {
    code.push('  // effects.onMount')
    code.push(`  const rawEffects = ${config.effects}`)

    code.push('  for (const [, ec] of Object.entries(rawEffects)) {')
    code.push('    if (ec && typeof ec.onMount === \'function\') {')
    code.push('      try {')
    code.push(`        const cleanup = islandTurn(${JSON.stringify(islandName)}, () => ec.onMount(ctx))`)
    code.push('        if (typeof cleanup === \'function\') ctx.__cleanups.push(cleanup)')
    code.push('      }')
    code.push(`      catch (e) { reportError({ message: e.message, islandId: ${JSON.stringify(islandName)}, phase: 'effect' }) }`)
    code.push('    }')
    code.push('  }')
    code.push('')
  }
  
  // Check if SSR-rendered or need to mount
  code.push('  // Check if element is SSR-rendered (has data-loomor-ssr attribute)')
  // The attribute is ALWAYS present once a marker was scanned: the injector writes
  // `data-loomor-ssr="true"` only for a marker whose body it rendered, and the scan
  // writes `="false"` for an island that declared `ssr="false"`. So presence is not
  // the question — the VALUE is: `hasAttribute` read the declared false as an SSR
  // marker, adopted an empty container, and an `ssr="false"` island rendered nothing
  // at all. The runtime's own gate (runtime/hydration.ts) asks the same question the
  // same way.
  code.push('  const isSSR = element.getAttribute(\'data-loomor-ssr\') === \'true\'')
  code.push('  let mountResult')
  code.push('')
  code.push('  if (isSSR) {')
  code.push('    // SSR path: adopt the server markup through its ref handles')
  code.push('    mountResult = hydrateSSR(element, ctx)')
  code.push('  } else {')
  code.push('    // CSR path: create new elements')
  // The render reads the LIVE state, not the raw pre-hook object: `init`/`onMount` run
  // before the first render precisely so their data is available to it (runtime/Island.ts
  // builds its DOM after the hooks for the same reason), and a state copy handed to
  // `mount()` painted the pre-hook values instead — a header whose language came from
  // `onMount` showed the default while `ctx.state` already held the hook's value.
  code.push('    mountResult = mount(ctx.state, ctx.handlers, ctx)')
  code.push('    element.appendChild(mountResult.root)')
  code.push('  }')
  code.push('')
  
  // Create update functions
  code.push('  // Create update functions (with access to refs and state)')
  // Update functions read the REACTIVE state (ctx.state), not the raw initial
  // snapshot — otherwise compiled expressions like `state.items` go stale.
  // MERGED, not replaced: a subscription that reached the registry before mount (and the
  // object identity ctx exposed from creation) survives.
  code.push('  Object.assign(ctx.__updates, createUpdateFunctions(mountResult.refs, ctx.state, ctx))')
  code.push('')

  // Initial render of each <For> loop against the current state (mount and hydrate paths).
  for (const [loopNodeId, loopMeta] of refMap.loops.entries()) {
    // Only the loops the ISLAND ROOT owns are rendered here. One inside a row is built
    // by that row's own item path, and one inside a branch arm by the arm's builder —
    // both evaluate their `each` where the alias it reads is in scope. Rendering them
    // here compiled `if (refs.X) reconcileLoop_X(refs.X, group.cells, …)`: an island
    // whose ref happened to exist died with `group is not defined`, and one whose ref
    // did not was a no-op that hid the question (see `loopOwnerOf`).
    if (loopOwnerOf(loopNodeId, refMap).kind !== 'root') continue
    let rawExpr = String(loopMeta.expression || '').trim()
    // each="{{ state.items }}" → raw expression (not a template literal)
    const mustache = /^\{\{([\s\S]+)\}\}$/.exec(rawExpr)
    if (mustache) rawExpr = mustache[1].trim()
    const expr = compileExpr(rawExpr, 'ctx.state')
    pushHydration(
      // `true`: the first render has no item map to diff, so a full apply is the
// honest call (and the only one that can be correct here).
      `  if (mountResult.refs.${loopNodeId}) reconcileLoop_${loopNodeId}(mountResult.refs.${loopNodeId}, ${expr}, ctx.state, ctx, true)`,
      loopMeta.originalNode,
    )
  }
  code.push('')

  // ── Control-flow regions, applied once ──────
  // The state proxy dispatches on SET only, so a region whose condition or value is
  // `state.*` would stay empty — or visible when it should be hidden — until the
  // first write. Every region is therefore applied here against the current state,
  // in dependency order: the client-built and raw content first (branches and nested
  // regions inside them need their anchors to exist), then branches, then the display
  // toggles, the DOM moves and the `<Await>` sources.
  const regions = [...(refMap.regions || new Map<any, any>()).entries()]
  if (regions.length > 0 || refMap.branches.size > 0) {
    // The apply functions address the ref map the way mount/hydrateSSR returned it;
    // one alias keeps the generated calls identical in both paths.
    code.push('  const refs = mountResult.refs')
  }
  for (const [id, meta] of regions) {
    if (meta.kind !== 'clientonly' && meta.kind !== 'html') continue
    pushHydration(`  ${regionApplyCall({ id, meta }, 'ctx.state')}`, meta.originalNode)
  }
  const branchOrder = [...refMap.branches.entries()]
    .sort((a, b) => comparePathArrays(a[1].path || [], b[1].path || []))
  for (const [branchId, branchMeta] of branchOrder) {
    pushHydration(`  applyBranch_${branchId}(ctx.state, ctx, refs)`, branchMeta.originalNode)
  }
  for (const [id, meta] of regions) {
    if (meta.kind !== 'show' && meta.kind !== 'portal') continue
    pushHydration(`  ${regionApplyCall({ id, meta }, 'ctx.state')}`, meta.originalNode)
  }

  // ── The rows of a loop hydration could not adopt, inside an arm it DID adopt ──
  // `hydrateSSR` drops the server markup of an un-adoptable loop (nothing can re-bind
  // it handle-for-handle), and TWO passes were supposed to put the rows back: the
  // island-root pass above — which runs before a branch exists, so it skips these —
  // and the branch's own mount, which never happens because `applyBranch_*` finds the
  // arm already "showing": it adopted the server's nodes and its `current` array is
  // non-empty, so `shouldShow && !isShowing` is false. The reported shape is a `<For>`
  // holding a nested `<For>` inside an `<If>` (report C21): the served page showed ten
  // `fieldset`s to a client without JS and NONE to a client with JS, and an unrelated
  // write to the branch's condition was what finally rebuilt them. One forced full
  // apply here — after every branch and region of the root has built or adopted its
  // anchors, before the `<Await>` sources start — restores them from the same live
  // state a mount would have read. `items.size === 0` is exactly "hydration left no
  // client row behind", so an arm that MOUNTED keeps its rows and skips this.
  const unadoptedBranchLoops = loopsWithReconciler(refMap)
    .filter(([id, meta]) => loopOwnerOf(id, refMap).kind === 'branch' && !computeItemPlan(meta))
  if (unadoptedBranchLoops.length > 0) {
    code.push('  // Rows of a loop hydration could not adopt (inside an arm it did adopt)')
    code.push('  if (isSSR) {')
    for (const [loopNodeId, loopMeta] of unadoptedBranchLoops) {
      let rawExpr = String(loopMeta.expression || '').trim()
      const mustache = /^\{\{([\s\S]+)\}\}$/.exec(rawExpr)
      if (mustache) rawExpr = mustache[1].trim()
      const expr = compileExpr(rawExpr, 'ctx.state')
      pushHydration(
        `    if (mountResult.refs.${loopNodeId} && mountResult.refs.${loopNodeId}.items.size === 0) reconcileLoop_${loopNodeId}(mountResult.refs.${loopNodeId}, ${expr}, ctx.state, ctx, true)`,
        loopMeta.originalNode,
      )
    }
    code.push('  }')
    code.push('')
  }

  // <Await> starters are emitted further down, right after the bridge subscriptions:
  // a bridge dep's subscription fires ONE initial apply, so a starter registered
  // before it ran twice at mount — once by itself, once by that apply. Subscribe, then
  // start.


  if (sandboxes.length > 0) {
    code.push('  // Sandbox hosts: both render paths are past their mount here, so')
    code.push('  // every capsule finds the element its tag produced. A factory the island parked')
    code.push('  // earlier starts now — or waits for visibility when the capsule is lazy.')
    code.push("  for (const __host of element.querySelectorAll('[data-loomor-sandbox]')) {")
    code.push("    const __capsule = ctx.__sandboxes[__host.getAttribute('data-loomor-sandbox')]")
    code.push('    if (!__capsule) continue')
    code.push('    try { __capsule.attach(__host) }')
    code.push(`    catch (e) { reportError({ message: e.message, islandId: ${JSON.stringify(islandName)}, phase: 'render' }) }`)
    code.push('  }')
    code.push('')
    for (const sandbox of sandboxes) {
      if (!sandbox.props || sandbox.props.kind !== 'binding') continue
      // A `:props="computed.x"` expression has no state.*/bridge.* token of its own:
      // its dependencies are the computed's sources, so the extractor needs the map.
      // Without it the dep list was empty and the capsule only ever saw the first
      // frame (found by the store's chart demo, locked in sandbox-tag.test.js).
      const deps = expandEffectDeps(extractDepsFromExpr(sandbox.props.expr, { computed: computedDeps }), computedDeps)
      const expression = compileExpr(sandbox.props.expr, 'ctx.state')
      code.push('  {')
      code.push(`    // <Sandbox name="${sandbox.name}"> :props — the capsule's input is pushed on mount`)
      code.push('    // and on every dependency change, through the registry the bindings dispatch with')
      code.push('    //.')
      code.push(`    const __pushProps = () => { const __c = ctx.__sandboxes[${JSON.stringify(sandbox.name)}]; if (__c) __c.io.input('props', ${expression}) }`)
      code.push(`    for (const __dep of ${JSON.stringify(deps)}) {`)
      code.push('      const __entry = ctx.__updates[__dep]')
      code.push('      if (Array.isArray(__entry)) __entry.push(__pushProps)')
      code.push("      else if (typeof __entry === 'function') ctx.__updates[__dep] = [__entry, __pushProps]")
      code.push('      else ctx.__updates[__dep] = [__pushProps]')
      code.push('    }')
      code.push('    __pushProps()')
      code.push('  }')
    }
    code.push('')
  }

  // Computed invalidators (review 06, decision 2) — registered AFTER the update
  // registry exists (createUpdateFunctions replaces it wholesale) and BEFORE the
  // bridge subscriptions run their initial apply. A declared source key changing
  // marks the cache dirty; the getter re-evaluates on its NEXT read (lazy), so
  // several changes in one frame coalesce into one re-evaluation. The mark is
  // UNSHIFTED before the binding update of the same key, so a binding that reads
  // the getter in the same dispatch paints the fresh value, never the stale cache.
  if (Object.keys(computed).length > 0) {
    code.push('  // Computed invalidators — mark the cache dirty BEFORE the bindings of the same key run')
    code.push('  for (const [__name, __deps] of Object.entries(__computedDeps)) {')
    code.push('    for (const __dep of __deps) {')
    code.push('      const __mark = () => { __computedDirty[__name] = true }')
    code.push('      const __entry = ctx.__updates[__dep]')
    code.push('      if (Array.isArray(__entry)) __entry.unshift(__mark)')
    code.push("      else if (typeof __entry === 'function') ctx.__updates[__dep] = [__mark, __entry]")
    code.push('      else ctx.__updates[__dep] = [__mark]')
    code.push('    }')
    code.push('  }')
    code.push('')
  }

  // ── One paint for what the authored hooks changed ────────────────────────
  // The lifecycle puts `init`/`onMount` BEFORE the first render (data availability), but
  // on the SSR path the first render IS the server's markup and the update channels are
  // built only after it — so a hook's write landed in state and painted nothing, and the
  // DOM kept the pre-hook value for good: a header whose mount hook restored the
  // document's language reported `en` from `getState()` while its button still offered
  // `EN`. The keys the hooks actually moved are dispatched once here: after the registry
  // exists (so the bindings of that key run) and before the effect subscriptions, so an
  // `onUpdate` is still not told about a write made during mount — the rule the runtime
  // path states for itself. The CSR path needs none of this: `mount()` above already
  // rendered from the live state.
  if (hasHookWrites) {
    code.push('  // First paint of the keys the hooks changed (SSR adoption rendered the server\u2019s')
    code.push('  // pre-hook markup; the change has no channel of its own because the hooks ran first).')
    code.push('  if (isSSR) {')
    code.push('    for (const __hookKey of Object.keys(ctx.state)) {')
    code.push('      if (__hookKey in __hookState && ctx.state[__hookKey] === __hookState[__hookKey]) continue')
    code.push('      const __hookOps = ctx.__updates[__hookKey]')
    code.push('      if (!__hookOps) continue')
    code.push('      try {')
    code.push('        for (const __hookFn of (Array.isArray(__hookOps) ? __hookOps : [__hookOps])) __hookFn(ctx.state[__hookKey], __hookState[__hookKey])')
    code.push(`      } catch (e) { reportError({ message: e.message, islandId: ${JSON.stringify(islandName)}, phase: 'render' }) }`)
    code.push('    }')
    code.push('  }')
    code.push('')
  }

  // Declarative bridge subscriptions (sugar): every
  // `{{ bridge.<name>.<key> }}` / `each="bridge.<name>.<key>"` dependency in the
  // template drives the same update function the state proxy would drive. A
  // computed's own bridge sources join the list — the memoized cache needs the
  // invalidation channel even when the template never binds that key, so an
  // imperative read stays as fresh as a rendered one (proven live for SYNCED homes too — the runtime-computed-synced probe). Note the
  // channel can ALSO arrive through the binding path (a template binding of the
  // computed expands to its source keys), so an undeclared source may still be
  // listed — its getter throws the dev membership error on read, loudly.
  const bridgeDeps = Array.from<any>(bindingMetadata.updateStrategy.keys()).filter((k) => k.startsWith('bridge.'))
  const seenBridgeDep = new Set(bridgeDeps)
  const computedBridgeDeps: any[] = []
  const pushBridgeDep = (dep: any) => {
    if (!dep.startsWith('bridge.') || seenBridgeDep.has(dep)) return false
    if (!declaredBridges.includes(dep.split('.')[1])) return false
    seenBridgeDep.add(dep)
    computedBridgeDeps.push(dep)
    return true
  }
  for (const name of Object.keys(computed)) {
    for (const dep of registryDepsOf(name)) pushBridgeDep(dep)
  }
  // Effects with bridge deps ride the SAME subscription (review 18 §3, gap
  // found while fact-checking it): the effect registers its callback in
  // ctx.__updates['bridge.<id>.<key>'], but WITHOUT a subscription that dispatches
  // the key the effect was silently dead — wired here exactly like a computed's
  // own bridge source.
  let wiredEffectBridgeDeps = 0
  for (const keys of Object.values<any>(effectDepsMap)) {
    for (const dep of keys) {
      if (dep.startsWith('bridge.') && pushBridgeDep(dep)) wiredEffectBridgeDeps++
    }
  }
  // Sandbox `:props` expressions may read a bridge; their deps join the same list
  // (a dep with no subscription is a dead input).
  for (const sandbox of sandboxes) {
    if (sandbox.props?.kind !== 'binding') continue
    for (const dep of extractDepsFromExpr(sandbox.props.expr, { computed: computedDeps })) pushBridgeDep(dep)
  }
  // <Await> starters that read a bridge ride the same subscription (C23 follow-up):
  // the starter registers its restart in ctx.__updates['bridge.<id>.<key>'], and an
  // entry nothing dispatches is a run that only ever happens at mount.
  let wiredAwaitBridgeDeps = 0
  for (const dep of awaitBridgeDeps(awaits)) {
    if (pushBridgeDep(dep)) wiredAwaitBridgeDeps++
  }
  const allBridgeDeps = [...bridgeDeps, ...computedBridgeDeps]
  if (allBridgeDeps.length > 0) {
    code.push('  // Declarative bridge subscriptions — one per {{ bridge.* }} dependency, plus the')
    code.push('  // bridge sources of the computed block (the memoization channel), plus the')
    code.push(`  // bridge deps of the effects block (${wiredEffectBridgeDeps} wired) and of the`)
    code.push(`  // <Await> starters (${wiredAwaitBridgeDeps} wired).`)
    code.push(`  const __bridgeDeps = ${JSON.stringify(allBridgeDeps)}`)
    code.push('  for (const __dep of __bridgeDeps) {')
    code.push("    const [, __name, __key] = __dep.split('.')")
    code.push('    const __bridge = ctx.bridge(__name)')
    code.push('    if (!__bridge) continue')
    // A dep with no key (`bridge.<id>`) or with the `*` wildcard (`bridge.<id>.*`,
    // what a keyless `get()` projects to) is the WHOLE-RECORD dependency: the read is
    // `get()` and the subscription is the all-keys form — a keyed subscription for a
    // key the record does not have would fire on nothing, which is exactly how a
    // projected whole record froze on its first value (and stayed at the server's).
    code.push("    const __whole = __key === undefined || __key === '*'")
    code.push('    const __readRecord = () => (__whole ? __bridge.get() : __bridge.get(__key))')
    code.push('    const __applyBridge = (__value) => {')
    code.push('      const __fn = ctx.__updates[__dep]')
    code.push("      if (typeof __fn === 'function') __fn(__value, undefined)")
    code.push('      // Computed invalidators register as arrays (state.js dispatches both forms) —')
    code.push('      // every callback runs, each failure reported like the single form.')
    code.push('      else if (Array.isArray(__fn)) {')
    code.push('        for (const cb of __fn) {')
    code.push('          try { cb(__value, undefined) }')
    code.push(`          catch (e) { reportError({ message: e.message, islandId: ${JSON.stringify(islandName)}, phase: 'bridge' }) }`)
    code.push('        }')
    code.push('      }')
    code.push('    }')
    code.push('    try { __applyBridge(__readRecord()) }')
    code.push(`    catch (e) { reportError({ message: e.message, islandId: ${JSON.stringify(islandName)}, phase: 'bridge' }) }`)
    // subscribe() returns a SubscriptionId (loomor.d.ts:57), not a disposer, so the
    // old `typeof __off === 'function'` guard silently dropped the cleanup and every
    // compiled island leaked one bridge subscription per mount (BUG-11).
    // The whole-record form is the FUNCTION overload (all keys); the keyed one names
    // its key. The callback a wildcard subscription calls receives the updates object
    // rather than one value — the update entries it fans out to re-read the record
    // from state, so the object is what the subscription reports and nothing reads it.
    code.push("    const __subId = __whole ? __bridge.subscribe(__applyBridge, { phase: 'bridge' }) : __bridge.subscribe(__key, __applyBridge, { phase: 'bridge' })")
    code.push('    ctx.__cleanups.push(() => __bridge.unsubscribe(__subId))')
    code.push('  }')
    code.push('')
  }

  if (awaits.length > 0) {
    // Each <Await> source runs once here, and again whenever one of its own
    // dependencies changes (the starter joins the registry of that key). Emitted
    // AFTER the bridge subscriptions: a bridge dep's subscription fires one initial
    // apply, and a starter registered before it would run twice at mount.
    code.push('  // <Await> sources — started once, restarted when their own deps change')
    code.push(`  const __awaitSources = [${awaitSources(awaits)}]`)
    code.push('  // One teardown for every source: unmount aborts what is still in flight.')
    code.push('  ctx.onUnmount(() => {')
    code.push('    for (const __controller of Object.values(ctx.__awaitAbort || {})) {')
    code.push('      if (__controller) __controller.abort()')
    code.push('    }')
    code.push('  })')
    code.push('  for (const __await of __awaitSources) {')
    code.push('    const __restart = () => __startAwait(__await.key, __await.source, ctx)')
    code.push('    for (const __dep of __await.deps) {')
    code.push('      const __entry = ctx.__updates[__dep]')
    code.push('      if (Array.isArray(__entry)) __entry.push(__restart)')
    code.push("      else if (typeof __entry === 'function') ctx.__updates[__dep] = [__entry, __restart]")
    code.push('      else ctx.__updates[__dep] = [__restart]')
    code.push('    }')
    code.push('    __restart()')
    code.push('  }')
    code.push('')
  }

  // Effects with deps — the compiled twin of the runtime wiring (review 06, decision 3): deps expand at COMPILE time, so a computed NAME
  // (deps: ['total']) resolves to its source keys and the effect fires. The
  // callback registers AFTER the binding updates of the same key (bindings before effects), batches through the runtime scheduler (one microtask,
  // dedup, E_UPDATE_LOOP guard), and the disposer joins ctx.__cleanups.
  if (Object.keys(effectDepsMap).length > 0 && typeof config.effects === 'string') {
    code.push('  // Effects with deps — onUpdate wired into the invalidation registry.')
    code.push('  // The deps are already expanded: a computed NAME resolved to its source keys.')
    code.push(`  const __effectDeps = ${JSON.stringify(effectDepsMap)}`)
    // The region an effect's failure leaves stale: the most specific boundary its dep
    // keys' update ops live under. An effect is island-level code, so "the boundary
    // above it" has no lexical meaning — the REGION its deps drive does. With no
    // region there is nothing to replace, and the throw stays the runtime's own report
    // (`handleEffectError`, phase `effect`).
    const effectBoundaries: Record<string, any> = {}
    for (const [name, keys] of Object.entries<any>(effectDepsMap)) {
      effectBoundaries[name] = boundaryForEffectDeps(keys, bindingMetadata, refMap)
    }
    code.push(`  const __effectBoundary = ${JSON.stringify(effectBoundaries)}`)
    code.push('  for (const [__name, __keys] of Object.entries(__effectDeps)) {')
    code.push('    const __ec = rawEffects[__name]')
    code.push("    if (!__ec || typeof __ec.onUpdate !== 'function') continue")
    code.push('    const __effect = createEffect({')
    code.push('      name: __name,')
    code.push('      deps: __keys,')
    code.push('      onUpdate: (c, changes) => {')
    code.push('        const __owner = __effectBoundary[__name]')
    code.push("        const __run = () => __ec.onUpdate(c, changes)")
    code.push("        if (!__owner) { __run(); return }")
    code.push("        __guard(mountResult.refs[__owner], __run, 'effect')")
    code.push('      },')
    code.push('    })')
    code.push('    __effect.mount(ctx)')
    code.push('    ctx.__cleanups.push(() => __effect.destroy())')
    code.push('  }')
    code.push('')
  }

  // unmount — the `onDestroy` effects join the cleanup list, exactly as `mountIsland` wires
  // them. There is ONE teardown door for a compiled island: `destroyIsland(instance)` (the
  // instance handle below delegates to it, and `navigation.ts` reaches the same function
  // through `instance.unmount()`). It runs `instance.cleanups` — this array — and empties it
  // as it goes. A second call is a no-op because the instance has LEFT the active set, not
  // because two doors are each idempotent: the module defines no second teardown function.
  if (typeof config.effects === 'string' && config.effects.trim()) {
    code.push('  ctx.__cleanups.push(() => {')
    code.push('    for (const [, ec] of Object.entries(rawEffects)) {')
    code.push('      if (ec && typeof ec.onDestroy === \'function\') { try { ec.onDestroy(ctx) } catch { /* best effort */ } }')
    code.push('    }')
    code.push('  })')
  }
  code.push('')

  // Motion start — after branches, loops and regions produced every target, so
  // `initMotions` finds the full island. The disposer joins ctx.__cleanups, which
  // `destroyIsland` runs; it cancels by root as well.
  if (sourceMapOptions.motion) {
    // Trigger predicates (phase 3): the compiler emits the condition as a
    // function over the island's runtime objects (the same `compileExpression` mapping
    // every binding uses), so the executor never parses an authored expression. Only
    // motions with a `when` get one; the rest run at mount.
    const triggered = (Array.isArray(sourceMapOptions.motions) ? sourceMapOptions.motions : [])
      .filter((motion: any) => typeof motion?.triggers?.[0]?.when === 'string' && motion.triggers[0].when)
    code.push('  // Motion DSL: compiled timelines start here; a triggered motion')
    code.push('  // is armed on its dependency channels and evaluated by its compiled predicate.')
    code.push('  const __motionOptions = {')
    code.push(`    islandId: ${JSON.stringify(islandName)},`)
    code.push('    ctx,')
    if (triggered.length > 0) {
      code.push('    predicates: {')
      for (const motion of triggered) {
        const condition = compileExpr(motion.triggers[0].when, 'ctx.state')
        code.push(`      ${JSON.stringify(String(motion.id))}: () => (${condition}),`)
      }
      code.push('    },')
    }
    code.push('  }')
    // Branch and loop emitters receive only `ctx`: these two hooks are how a target
    // created AFTER mount is armed with the island's predicates, and how a removed
    // subtree releases its timelines (root scan alone cannot see a node that does not exist yet).
    code.push('  ctx.__initMotions = (root) => initMotions(root, __motionOptions)')
    code.push('  ctx.__cancelMotions = (root) => cancelMotions(root)')
    code.push('  ctx.__cleanups.push(initMotions(element, __motionOptions))')
    code.push('')
  }

  // Mark the element once mount COMPLETED (parity with runtime/hydration.js, which
  // sets el.dataset.loomorHydrated at the end of its mount). A throw mid-mount must
  // not leave an element claiming to be hydrated, and a page with two markers of one
  // island must be distinguishable from a page with one — this is the per-occurrence
  // evidence the runtime path already had and the compiled path lacked.
  // Soft-navigation handle: the ELEMENT survives a preserve move,
  // so it is where navigation finds the snapshot hooks. Only ctx.state is exposed;
  // the navigation path injects nothing into the island.
  code.push('  if (element) {')
  // The instance is REGISTERED, like both runtime mount paths do. Without that, a
  // compiled island lived only on its element: `getInstancesByName`/
  // `getAllMountedIslands` never saw it, so `destroyIsland` found nothing — the ISR
  // patch, a doomed soft-navigation island, and any host teardown left the island's
  // `ctx.__cleanups` unrun (a Sandbox capsule stayed live) and its
  // `effects.*.onDestroy` effects un-executed. Measured on a real package island:
  // `getAllMountedIslands().size === 0` right after hydration, and `patchIslands`
  // built a second instance while the first kept its listeners.
  //
  // The id rule is the hydration path's, so a server-stamped marker keeps its id and
  // two instances of one island on one page cannot collide on a minted one.
  code.push('    const __instanceId = (element.dataset?.loomorId && !isInstanceActive(element.dataset.loomorId))')
  code.push('      ? element.dataset.loomorId')
  code.push(`      : nextInstanceId(${JSON.stringify(islandName)})`)
  code.push('    const __instance = {')
  code.push(`      name: ${JSON.stringify(islandName)},`)
  code.push('      el: element,')
  code.push('      ctx,')
  code.push('      id: __instanceId,')
  code.push('      hostOf: getHostOf(element),')
  code.push('      state: ctx.state,')
  code.push('      props: ctx.props,')
  // The declared bridge list, which the compiled island otherwise keeps private.
  code.push('      bridges: __declaredBridges,')
  code.push('      handlers: ctx.handlers,')
  // This instance's own cleanup list: `destroyIsland` runs exactly this, which is what
  // makes capsule disposal, every `ctx.onUnmount` callback and the `onDestroy` effects
  // reachable from the ONE teardown door. `destroyIsland` empties the list as it runs.
  code.push('      cleanups: ctx.__cleanups,')
  code.push('      isMounted: () => isInstanceActive(__instanceId),')
  code.push('      getState: () => ({ ...ctx.state }),')
  code.push('      restoreState: (snapshot) => {')
  code.push("        if (snapshot && typeof snapshot === 'object') Object.assign(ctx.state, snapshot)")
  code.push('      },')
  // A straight delegate, not a second implementation: one door means no pairing, no
  // ordering question and nothing that can run a disposer twice.
  code.push('      unmount: () => destroyIsland(__instance),')
  code.push('    }')
  code.push('    element.__loomorInstance = __instance')
  // The id lives in the registry, NOT in the DOM: the markup a page builds stays what the
  // author and the server wrote, so two runs of one page produce the same bytes (the
  // static-shell walk compares exactly that) rather than a minted ordinal. A server-stamped
  // `data-loomor-id` is still CLAIMED above, which is what keeps hydration parity.
  // `registerActiveInstance` also records the instance for the DevTools panel, so the
  // mount path names no dev-only module (see the import block above).
  code.push('    registerActiveInstance(__instance)')
  code.push('  }')
  code.push("  if (element) element.dataset.loomorHydrated = '1'")

  // Adoption report (dev only) — emitted at the END of the mount so it reads the
  // SETTLED document: every synchronous writer this path has ran before it (the hooks'
  // first paint of row 73, the loops, the regions and branches, the sandbox attach, the
  // bridge subscriptions' initial apply). Comparing at adoption time (the old place,
  // inside `hydrateSSR`) compared the server's bytes with a value a later statement was
  // about to paint: a field report measured mismatch lines on healthy pages and no real
  // divergence — keys a hook wrote in `init`, and the live record beside row 95's boot
  // copy. What is left to disagree is a REAL
  // divergence: a static binding no writer owns, which is what a proxy, a CDN or a
  // stale cache breaks. It still only READS: nothing is assigned, so the server's
  // markup stands (row 102).
  if (adoptionChecks.length > 0) {
    code.push('')
    code.push('  // Adoption report (dev only): name the ref whose server value disagrees. Emitted')
    code.push('  // at the end of the mount, after the island’s own writers, so a write in flight')
    code.push('  // is never reported as a divergence.')
    code.push('  if (isSSR && __isDev()) {')
    code.push(`    reportAdoption(${JSON.stringify(islandName)}, mountResult.refs, [`)
    for (const check of adoptionChecks) code.push(`      ${check},`)
    code.push('    ])')
    code.push('  }')
  }

  code.push('  return ctx')
  code.push('}')
  code.push('')
  
  // Export config for SSR
  code.push('export const config = {')
  code.push(`  name: '${islandName}',`)
  code.push(`  state: ${JSON.stringify(config.state || {})},`)
  code.push(`  props: ${JSON.stringify(config.props || [])},`)
  if (propsCode.length > 0) code.push(`  propsSchema: ${JSON.stringify(config.propsSchema || {})},`)
  code.push('}')

  // Last, with the whole module in hand: put back the author imports the TypeScript
  // strip elided for being unused in the SCRIPT — this module carries the template's
  // compiled code too, and that is what calls them (see `reconcileAuthorImports`).
  reconcileAuthorImports(code, authoredImportLines, config.elidedImports || [])

  return code.join('\n')
}
