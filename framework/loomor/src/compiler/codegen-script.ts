// CodeGen: Script Processing — handles Island script block
// Uses Babel parser, traverse, and generator for accurate JavaScript AST analysis

import { parse } from '@babel/parser'
import traverseModule from '@babel/traverse'
import generateModule from '@babel/generator'
import * as t from '@babel/types'
import { stripTypeScript } from '../utils/typescript-stripper.js'
import { parseFileBlocks, scriptBlockOf } from './parser.js'
import { isStackOverflow, nestingDetail, nestingFailure } from './errorHandler.js'

// Babel ships CommonJS; this package is ESM, so Node hands back the
// module.exports object and the callable lives on `.default`. Narrow ONCE with
// an explicit type: `mod.default || mod` inferred the UNION of both shapes, and
// with two `@babel/types` copies in the tree that widened every call site
// (TS2345/TS2769). See docs/old/core-update/07-review-all-models-01.md PKG-03.
const traverse = (traverseModule.default ?? traverseModule) as typeof traverseModule.default
const generate = (generateModule.default ?? generateModule) as typeof generateModule.default

// Re-export for backward compatibility
export { stripTypeScript }

/**
 * Extract Island configuration from script content using Babel AST.
 * Finds: defineIsland({ ... }) or export default { ... }
 * @param {string} script - Script content
 * @returns {{ config: object, hasConfig: boolean, fnLines: object }}
 *   `fnLines` carries, per section and function name, the authored line of every
 *   printed line of that function (row 61) — the client module maps its emitted
 *   handler/method/computed bodies back through it.
 */
/**
 * The catalogue codes this file raises.
 *
 * They are named constants rather than inline text so `check-contract-artifacts` finds
 * every code in a quoted form (a code that only appears before a colon inside a
 * template looked "catalogued but never raised"), and so the swallow-guard below can
 * match a code without spelling the bare family prefix that the same check reads as a
 * code of its own.
 * @private
 */
const CODE_STATE_KEY = 'E_COMPILE_STATE_KEY'
const CODE_STATE_UNRESOLVED = 'E_COMPILE_STATE_UNRESOLVED'
const CODE_SCRIPT_SCOPE = 'E_COMPILE_SCRIPT_SCOPE'
const CODE_CONFIG_NOT_LITERAL = 'E_COMPILE_CONFIG_NOT_LITERAL'

/**
 * Is this error one of the contract failures above? (`<CODE>: …` with the code first.)
 * @private
 */
const isContractFailure = (message: string) => /^E_COMPILE_[A-Z_]+:/.test(message)

/**
 * The top-level declaration names a `<Script>` states, as a Set.
 *
 * The generated module prints the config's handler/computed/method bodies verbatim
 * but emits only the Script's IMPORTS — so a top-level `const STEP` / `function
 * double()` vanishes while `double(...)` stays in a handler body. The first click
 * is then a ReferenceError neither the compiler nor `loomor doctor` reports.
 * Review temp06 §L01.
 * @private
 */
function scriptScopeDeclarations(ast: any) {
  const names = new Set<string>()
  const add = (node: any) => {
    if (!node) return
    if (t.isIdentifier(node)) { names.add(node.name); return }
    if (t.isObjectPattern(node)) for (const prop of node.properties) add((prop as any).value)
    if (t.isArrayPattern(node)) for (const el of node.elements) add(el)
    if (t.isAssignmentPattern(node)) add(node.left)
    if (t.isRestElement(node)) add(node.argument)
  }
  for (const statement of (ast?.program?.body) || []) {
    if (t.isVariableDeclaration(statement)) for (const decl of statement.declarations) add(decl.id)
    else if (t.isFunctionDeclaration(statement) || t.isClassDeclaration(statement)) add(statement.id)
  }
  return names
}

/**
 * The identifiers a config's function bodies reference, minus the ones bound INSIDE
 * those bodies (parameters, locals) — a name that survives is resolved from the
 * module scope, which is exactly what the generated module does not carry.
 * @private
 */
function referencedFromModuleScope(configNode: any) {
  const referenced = new Set<string>()
  if (!configNode) return referenced
  // The `state` section has its OWN rule (E_COMPILE_STATE_UNRESOLVED): a non-literal
  // default is best diagnosed there, so this broader check steps around it instead
  // of reporting a less precise code first.
  const configProps = (configNode.properties || []).filter(
    (p: any) => !(t.isObjectProperty(p) && t.isIdentifier(p.key, { name: 'state' }))
  )
  const visit = (node: any, bound: Set<string>) => {
    if (!node || typeof node !== 'object') return
    if (t.isIdentifier(node)) {
      if (!bound.has(node.name)) referenced.add(node.name)
      return
    }
    if (t.isFunctionExpression(node) || t.isArrowFunctionExpression(node) || t.isFunctionDeclaration(node)) {
      const inner = new Set(bound)
      for (const param of node.params) collectBindings(param, inner)
      if (t.isFunctionExpression(node) && node.id) inner.add(node.id.name)
      visit(node.body, inner)
      return
    }
    if (t.isVariableDeclarator(node)) {
      const inner = new Set(bound)
      collectBindings(node.id, inner)
      visit(node.init, bound)
      return
    }
    // A NAME IS NOT A REFERENCE. Property keys (`computed: { total: … }`, `handlers: {
    // bump() {} }`) and non-computed member properties (`c.state.a`) are identifiers
    // typed in a declaration/read position — counting them made a Script helper that
    // merely SHARED A NAME with a config key (`const total = 0` beside
    // `computed: { total }`) fail with E_COMPILE_SCRIPT_SCOPE, i.e. the rule refused
    // files that are correct. Only the VALUE side is a reference.
    if (t.isObjectProperty(node)) {
      if (node.computed) visit(node.key, bound)
      visit(node.value, bound)
      return
    }
    if (t.isObjectMethod(node)) {
      const inner = new Set(bound)
      for (const param of node.params) collectBindings(param, inner)
      visit(node.body, inner)
      return
    }
    if (t.isMemberExpression(node)) {
      if (node.computed) visit(node.property, bound)
      visit(node.object, bound)
      return
    }
    if (t.isBlockStatement(node) || t.isProgram(node)) {
      const inner = new Set(bound)
      for (const statement of (node as any).body || []) visit(statement, inner)
      return
    }
    for (const key of Object.keys(node)) {
      const value = (node as any)[key]
      if (Array.isArray(value)) { for (const child of value) visit(child, bound) }
      else if (value && typeof value === 'object' && value.type) visit(value, bound)
    }
  }
  const collectBindings = (node: any, bound: Set<string>) => {
    if (!node) return
    if (t.isIdentifier(node)) { bound.add(node.name); return }
    if (t.isObjectPattern(node)) for (const prop of node.properties) collectBindings((prop as any).value, bound)
    if (t.isArrayPattern(node)) for (const el of node.elements) collectBindings(el, bound)
    if (t.isAssignmentPattern(node)) collectBindings(node.left, bound)
    if (t.isRestElement(node)) collectBindings(node.argument, bound)
  }
  for (const prop of configProps) visit(prop, new Set())
  return referenced
}

/**
 * `true` when the config's bodies reference a name the Script scope declares.
 * @private
 */
function configReferencesScriptScope(configNode: any, ast: any) {
  const referenced = referencedFromModuleScope(configNode)
  for (const name of scriptScopeDeclarations(ast)) {
    if (referenced.has(name)) return name
  }
  return null
}

export function extractIslandConfig(script: any) {
  if (!script) return { config: {}, hasConfig: false, fnLines: emptyFunctionLines() }

  try {
    // Strip TypeScript first. `quiet`: this reader is the one that names a script it cannot
    // read — a stack overflow is rethrown below as the nesting limit, and any other parse
    // failure warns right here — so the stripper's generic `Babel transform failed` line
    // would be a second, wrong-voiced sentence about the same failure (project F35).
    const cleaned = stripTypeScript(script, { quiet: true })
    // The SAME strip with Babel's usage-based import elision OFF, and it is the one the
    // import list is read from. The emit target is not this script: `codegen-fine-grained`
    // writes the template's own compiled expressions into the same module, so a binding
    // the script text never mentions can still be CALLED there — and the default elision
    // (any specifier unreferenced in the file is assumed type-only) dropped it, producing
    // a module that called a name it never imported. Every command stayed green, SSR was
    // right, and only the browser threw `ReferenceError` (see `reconcileAuthorImports`).
    // `onlyRemoveTypeImports` keeps every VALUE import and still removes `import type`
    // declarations and `type` specifiers, which are the only provably type-only forms.
    const importSource = stripTypeScript(script, {
      quiet: true,
      pluginOptions: { onlyRemoveTypeImports: true },
    })
    
    // Parse with Babel
    const ast = parse(cleaned, {
      sourceType: 'module',
      plugins: ['jsx']
    })
    
    const found = findConfigNode(ast)

    // A config the compiler cannot read is a COMPILE ERROR, not an empty one. Reading it
    // as `{}` was the silent death of F20 (see `refuseConfig`).
    if (found.kind === 'notLiteral') {
      refuseConfig(`${found.callee}() is given ${argumentShape(found.argument)}, not an object literal`)
    }
    if (found.kind === 'none' || !found.node) {
      return { config: {}, hasConfig: false, fnLines: emptyFunctionLines() }
    }
    const configNode: any = found.node

    // The same rule one level down: a section the extractors cannot read is refused
    // rather than answered with `{}`/`[]`.
    assertReadableConfig(configNode)

    // Contract: a `<Script>` declaration the CONFIG references is a compile error,
    // never a silent drop — the generated module prints the config's bodies but
    // emits only the Script's imports, so the name would be a ReferenceError at
    // runtime. Checked before anything is extracted or emitted.
    const scopeOffender = configReferencesScriptScope(configNode, ast)
    if (scopeOffender) {
      throw new Error(
        `${CODE_SCRIPT_SCOPE}: '<Script>' declares '${scopeOffender}', which the island ` +
        `config references — only the Script's imports reach the generated module, so ` +
        `'${scopeOffender}' would be a ReferenceError at runtime. Move it inside the ` +
        `island state, a method or a computed.`
      )
    }

    // Positions come from the AUTHORED text, never from `cleaned`: Babel's TS
    // transform re-prints the script (see authoredFunctionSlices).
    const slices = authoredFunctionSlices(script)
    const fnLines = emptyFunctionLines()
    // Each extractor reads ONE section: it gets that section's slices, keyed by
    // function name, and writes that section's positions.
    const authored = (section: string) => ({
      script,
      slices: slices[section],
      positions: fnLines[section],
    })
    
    // Extract config sections using Babel
    const effectsInfo = extractEffectsFromNode(configNode)
    const propsInfo = extractPropsFromNode(configNode)
    const config = {
      name: extractNameFromNode(configNode),
      state: extractStateFromNode(configNode),
      effects: effectsInfo.code,
      effectsMeta: effectsInfo.meta,
      handlers: extractHandlersFromNode(configNode, authored('handlers')),
      computed: extractComputedFromNode(configNode, authored('computed')),
      methods: extractMethodsFromNode(configNode, authored('methods')),
      props: propsInfo.names,
      propsSchema: propsInfo.schema,
      propsSchemaErrors: propsInfo.errors,
      init: extractInitFromNode(configNode),
      bridges: extractBridgesFromNode(configNode),
      imports: extractImportsFromScript(importSource),
      // Every import name the usage-based strip above dropped: type-only ones (which the
      // emitted module never references — the type layer is erased) and template-only
      // ones (which it does, and which must be put back). See `reconcileAuthorImports`.
      elidedImports: elidedImportNames(importLocalNames(importSource), importLocalNames(cleaned)),
    }

    return { config, hasConfig: true, fnLines }
    
  } catch (error: any) {
    // A CONTRACT failure is the ANSWER, not a parse accident. Swallowing it here
    // turned every rule in this function (E_COMPILE_SCRIPT_SCOPE,
    // E_COMPILE_STATE_UNRESOLVED) into a silent `hasConfig: false` — the island
    // compiled with an empty config and the build stayed green.
    // forbids silent death, so a normative code propagates.
    const message = String(error?.message || '')
    if (isContractFailure(message)) throw error
    // A stack overflow is not a parse accident either: the script is nested past what the
    // parser can read, and returning an EMPTY config built the island with none of its
    // state/handlers/computed while every command stayed green (project F35, measured: the
    // build printed `[extractIslandConfig] Failed to parse script` and produced a clean
    // page). It travels to the pipeline's guard, which names it as the nesting limit.
    if (isStackOverflow(error)) throw error
    console.warn('[extractIslandConfig] Failed to parse script:', message)
    return { config: {}, hasConfig: false, fnLines: emptyFunctionLines() }
  }
}

/** The three Script sections whose functions the module prints by name. @private */
function emptyFunctionLines() {
  return { handlers: {}, methods: {}, computed: {} } as Record<string, Record<string, any[]>>
}

/**
 * What the config reader found in a script.
 *
 * `notLiteral` is the shape that used to compile in SILENCE: `defineIsland(cfg)`,
 * `defineIsland(probeConfig('idle'))`, `export default configObject` — any argument that
 * is not an object literal. The old reader only recognised the literal, so the walk
 * found nothing, `extractIslandConfig` answered `{}`, and the island shipped with no
 * state, no declared bridges, no init, no handlers and no computed while the scan, the
 * build and `doctor` stayed green (project F20: five islands defined through a shared
 * factory painted empty `<b>` elements in SSR, and a twin with the literal config sat
 * beside them working).
 * @private
 */
interface ConfigLookup {
  kind: 'config' | 'notLiteral' | 'none'
  node?: any
  argument?: any
  callee?: string
}

/**
 * The `defineIsland({...})` / `export default {...}` object of a parsed script, or the
 * non-literal argument that must be REFUSED instead of read as `{}`.
 * @private
 */
function findConfigNode(ast: any): ConfigLookup {
  let found: ConfigLookup = { kind: 'none' }
  const atCall = (call: any): ConfigLookup => {
    const argument = call.arguments[0]
    if (argument && t.isObjectExpression(argument)) return { kind: 'config', node: argument }
    return { kind: 'notLiteral', argument: argument ?? null, callee: 'defineIsland' }
  }
  traverse(ast, {
    ExportDefaultDeclaration(path: any) {
      const declaration = path.node.declaration
      if (t.isObjectExpression(declaration)) {
        found = { kind: 'config', node: declaration }
      } else if (t.isCallExpression(declaration) && t.isIdentifier(declaration.callee, { name: 'defineIsland' })) {
        found = atCall(declaration)
      } else {
        // `export default configObject` / `export default makeConfig()`: the module is
        // built from whatever this expression evaluates to, and the compiler never runs
        // author code — so it has nothing to read.
        found = { kind: 'notLiteral', argument: declaration, callee: 'export default' }
      }
      path.stop()
    },
    CallExpression(path: any) {
      if (!t.isIdentifier(path.node.callee, { name: 'defineIsland' })) return
      found = atCall(path.node)
      path.stop()
    }
  })
  return found
}

/**
 * How an author wrote the value that is not a literal — for the refusal's sentence.
 * @private
 */
function argumentShape(node: any): string {
  if (!node) return 'no argument'
  if (t.isIdentifier(node)) return `the identifier '${node.name}'`
  if (t.isCallExpression(node)) {
    const name = t.isIdentifier(node.callee) ? `'${node.callee.name}'` : 'an expression'
    return `a call to ${name}`
  }
  if (t.isMemberExpression(node)) return 'a member expression'
  if (t.isConditionalExpression(node)) return 'a conditional expression'
  if (t.isSpreadElement(node)) return 'a spread element'
  return `a ${node.type}`
}

/**
 * Refuse a config the compiler cannot READ — never read it as `{}`.
 *
 * Every key of an island config is extracted at BUILD time: the emitted module carries
 * the state object, the declared bridges, the init/handler/computed/method bodies and the
 * effects record as literals. A value the extractors do not recognise was never an
 * error: each extractor returned `{}` for its own section, so the island compiled with a
 * hole and every command stayed green (no silent death). The project report
 * F20 is the whole class in one gesture: `defineIsland(probeConfig(...))` dropped state,
 * `bridges`, init, handlers, computed, methods and props together, and the two halves of
 * the bridge contract then disagreed — the text reader that decides a page's manifest
 * and imports still saw `bridges: ['ticketList']` while the compiled accessor declared
 * none.
 * @private
 */
function refuseConfig(detail: string): never {
  throw new Error(
    `${CODE_CONFIG_NOT_LITERAL}: ${detail}. The compiler reads an island's config from the ` +
    `object literal written at defineIsland(...) — state, props, bridges, init, handlers, ` +
    `computed, methods and effects are extracted at build time, never evaluated — so a ` +
    `value written any other way compiles to NOTHING while the scan, the build and doctor ` +
    `stay green (project F20). Write the literal at the call site; a shared helper may ` +
    `build DATA for a state key, not the config itself.`
  )
}

/**
 * Every section value the extractors read must be a literal of its declared shape.
 *
 * The argument check (`findConfigNode`) covers the whole-object case; this covers the
 * same hole one level down. `handlers: shared` or `bridges: BRIDGE_IDS` used to compile
 * to `{}`/`[]` in silence — for `bridges` that is the declaration a page's manifest, its
 * bridge imports and the compiled `ctx.bridge()` guard are all decided by, so the two
 * readers of one declaration could disagree with no finding at all.
 * @private
 */
function assertReadableConfig(configNode: any): void {
  /** The literal shape each section must be written as, and what to write instead. */
  const SECTIONS: Record<string, { is: (value: any) => boolean; shape: string }> = {
    handlers: { is: (value: any) => t.isObjectExpression(value), shape: 'an object literal of handlers' },
    computed: { is: (value: any) => t.isObjectExpression(value), shape: 'an object literal of computed values' },
    methods: { is: (value: any) => t.isObjectExpression(value), shape: 'an object literal of methods' },
    effects: { is: (value: any) => t.isObjectExpression(value), shape: 'an object literal of effect records' },
    bridges: { is: (value: any) => t.isArrayExpression(value), shape: "an array literal of bridge ids — `bridges: ['cart']`" },
    init: {
      is: (value: any) => t.isFunctionExpression(value) || t.isArrowFunctionExpression(value),
      shape: 'a function written here',
    },
  }
  for (const property of configNode.properties) {
    if (t.isSpreadElement(property)) {
      refuseConfig(`the config spreads \`...${generate(property.argument).code}\``)
    }
    if (!t.isObjectProperty(property) && !t.isObjectMethod(property)) continue
    const key = t.isIdentifier(property.key) ? property.key.name
      : t.isStringLiteral(property.key) ? property.key.value
      : null
    if (!key) continue
    // `init(c) { ... }` is a legal shorthand for the one function a section may be.
    if (key === 'init' && t.isObjectMethod(property)) continue
    const section = SECTIONS[key]
    if (!section) continue
    if (t.isObjectMethod(property) || !section.is(property.value)) {
      refuseConfig(`'${key}' is ${t.isObjectMethod(property) ? 'a method' : argumentShape(property.value)}, not ${section.shape}`)
    }
    if (key !== 'bridges') {
      for (const member of (property.value as any).properties || []) {
        if (t.isSpreadElement(member)) {
          refuseConfig(`'${key}' spreads \`...${generate(member.argument).code}\``)
        }
      }
      continue
    }
    for (const element of (property.value as any).elements || []) {
      if (!t.isStringLiteral(element)) {
        refuseConfig(
          `'bridges' has an entry that is ${argumentShape(element)} — the declared list is read at build ` +
          `time, so only string literals count (a computed or spread id declares nothing)`
        )
      }
    }
  }
}

/**
 * Where each Script function was WRITTEN, in the authored text (row 61).
 *
 * The tree the other extractors read is parsed from the TypeScript-STRIPPED script,
 * and that transform re-prints the text — `state: { count: 0 }` becomes three lines
 * and blank lines disappear — so a position taken from it points at the wrong
 * authored line. The raw script is parsed a second time, only to record each
 * function's own slice; nothing from this tree reaches codegen.
 *
 * A script that no parser accepts (JSX vs TS plugins) yields no slices, and the
 * emitted functions stay unmapped rather than claiming a guessed line.
 * @private
 */
function authoredFunctionSlices(script: string) {
  const empty = { handlers: {}, methods: {}, computed: {} } as Record<string, any>
  let ast: any = null
  for (const plugins of [['typescript'], ['jsx']]) {
    try {
      ast = parse(script, { sourceType: 'module', plugins: plugins as any })
      break
    } catch {
      ast = null
    }
  }
  if (!ast) return empty
  const found = findConfigNode(ast)
  const configNode = found.kind === 'config' ? found.node : null
  if (!configNode) return empty
  const slices: Record<string, any> = { handlers: {}, methods: {}, computed: {} }
  for (const section of Object.keys(slices)) {
    const sectionProp = configNode.properties.find(
      (p: any) => t.isObjectProperty(p) && t.isIdentifier(p.key, { name: section })
    )
    const sectionValue = sectionProp?.value
    if (!sectionValue || !t.isObjectExpression(sectionValue)) continue
    for (const member of sectionValue.properties) {
      if (!(t.isObjectProperty(member) || t.isObjectMethod(member)) || !member.loc) continue
      const name = getPropertyName(member.key)
      if (!name) continue
      slices[section][name] = {
        start: member.start,
        end: member.end,
        startLine: member.loc.start.line,
        startColumn: member.loc.start.column,
        // The name is the one thing a rewritten signature still shares with the
        // authored line (`inc(ctx) {` prints as `function (ctx) {`), so it is what
        // the self-check can look for there.
        name,
      }
    }
  }
  return slices
}

/**
 * One authored line per printed line of a function — aligned by CONTENT, not by
 * counting.
 *
 * Babel's printer keeps one statement per line but rewrites and re-indents them
 * (blank lines vanish, `ctx.state.count++` gains a `;`, a method shorthand becomes
 * a function expression), so line N of the output is not line N of the author's
 * text. Each printed line is matched against the authored slice in order; a line
 * that has no match stays unmapped instead of pointing at a wrong line, and the
 * HEADER always keeps the authored start line so a stack in a rewritten signature
 * still names the function the author wrote.
 * @private
 */
function alignFunctionLines(printed: string, script: string, slice: any) {
  if (!slice || typeof slice.start !== 'number' || typeof slice.end !== 'number') return []
  const printedLines = String(printed).split('\n')
  if (printedLines.length === 0) return []
  const authoredLines = script.slice(slice.start, slice.end).split('\n')
  const normalize = (line: any) => String(line).trim().replace(/;$/, '').replace(/\s+/g, ' ')
  const positions: any[] = []
  let cursor = 0
  for (const printedLine of printedLines) {
    const want = normalize(printedLine)
    // An EMPTY printed line has no authored origin: matching it would bind the line
    // to whichever blank line the cursor reaches first, which is how a correct map
    // would end up claiming a blank authored line (and failing the self-check).
    if (!want) { positions.push(null); continue }
    let found = -1
    for (let index = cursor; index < authoredLines.length; index++) {
      if (normalize(authoredLines[index]) === want) { found = index; break }
    }
    if (found === -1) { positions.push(null); continue }
    positions.push({
      line: slice.startLine + found,
      column: found === 0 ? slice.startColumn : 0,
      // Only the header is checkable by name: a body line was matched by content,
      // and the printer may have reformatted it, so claiming its text as evidence
      // would fail the self-check on a correct map.
      evidence: found === 0 ? slice.name : null,
    })
    cursor = found + 1
  }
  positions[0] = { line: slice.startLine, column: slice.startColumn, evidence: slice.name }
  return positions
}

/** Record the authored lines of one printed function into its section table. @private */
function recordFunctionLines(positions: any, name: any, code: string, authored: any) {
  if (!positions || !authored?.script || !authored?.slices) return
  positions[name] = alignFunctionLines(code, authored.script, authored.slices[name])
}

/**
 * The name of one `state` key, or null when no template could ever read it.
 *
 * A template reaches state as `state.<name>` and dynamic key access
 * (`state['cart-total']`) is FORBIDDEN by the compiler — so a key that is not an
 * identifier has no reader at all: `{{ state.cart-total }}` is a subtraction, and the
 * emitted read is `initialState.cart-total`, a SyntaxError that took the module down.
 * Quoting the key on the way out would only silence that crash; the form stays
 * unusable, so the declaration is refused instead. Review temp06 §L05.
 * @private
 */
function stateKeyName(key: any): string | null {
  if (t.isIdentifier(key)) return key.name
  if (t.isStringLiteral(key) && /^[A-Za-z_$][\w$]*$/.test(key.value)) return key.value
  return null
}

/**
 * Is this AST node a static JSON value — string/number/boolean/null, an array or
 * object of the same, a template literal with no substitution, or a signed number?
 *
 * `state` is static sugar and props defaults are held to the same
 * contract ("default must be a static JSON value; ... compile error"). Testing only
 * whether the printed object EVALUATES let `Date.now()` through with a compile-time
 * timestamp baked into every instance: the silent snapshot this rule exists to stop.
 * @private
 */
function isStaticJson(node: any): boolean {
  if (!node) return false
  if (t.isStringLiteral(node) || t.isNumericLiteral(node) || t.isBooleanLiteral(node) || t.isNullLiteral(node)) return true
  if (t.isUnaryExpression(node) && (node.operator === '-' || node.operator === '+') && t.isNumericLiteral(node.argument)) return true
  if (t.isTemplateLiteral(node)) return node.expressions.length === 0
  if (t.isArrayExpression(node)) return node.elements.every((el: any) => el === null || isStaticJson(el))
  if (t.isObjectExpression(node)) {
    return node.properties.every((prop: any) =>
      t.isObjectProperty(prop) &&
      !prop.computed &&
      (t.isIdentifier(prop.key) || t.isStringLiteral(prop.key)) &&
      isStaticJson(prop.value)
    )
  }
  return false
}

/**
 * Extract state object from config node.
 *
 * Two contracts are enforced here, both at the DECLARATION (a layer-C authoring rule has to move to the compiler or be deleted):
 *
 *   - every key is an identifier (`E_COMPILE_STATE_KEY`), because `state.<name>` is
 *     the only channel a template has;
 *   - every default is a JSON literal (`E_COMPILE_STATE_UNRESOLVED`), because `state`
 *     is static sugar and a value that only *evaluates* at compile time bakes a
 *     snapshot into the island.
 */
function extractStateFromNode(configNode: any) {
      
  const stateProp = sectionProp(configNode, 'state')

  if (!stateProp) return {}
  if (!t.isObjectExpression(stateProp.value)) {
    // NOT `{}`. A `state` the compiler cannot read shipped as an EMPTY state while the
    // build stayed green — the same silent hole as a non-literal config (project F20).
    throw new Error(
      `${CODE_STATE_UNRESOLVED}: 'state' is ${argumentShape(stateProp.value)}, not an object literal. ` +
      `'state' is static sugar: every key and its JSON default are read at ` +
      `build time, so write the keys here — state: { count: 0 } — and compute a dynamic ` +
      `value in init, a method or a computed.`
    )
  }

  for (const prop of stateProp.value.properties) {
    const name = t.isObjectProperty(prop) && !prop.computed ? stateKeyName(prop.key) : null
    if (name === null) {
      const printed = t.isObjectProperty(prop) ? generate(prop.key).code : '…'
      throw new Error(
        `${CODE_STATE_KEY}: state key '${printed}' is not an identifier. A template reads state ` +
        `as 'state.<name>' and dynamic key access ('state["…"]') is forbidden, so this key can ` +
        `never be read — rename it to an identifier.`
      )
    }
    if (!isStaticJson(prop.value)) {
      throw new Error(
        `${CODE_STATE_UNRESOLVED}: state key '${name}' has a non-literal default ` +
        `\`${generate(prop.value).code}\`. 'state' is static sugar: a default must ` +
        `be a JSON literal — compute the value in init, a method or a computed instead.`
      )
    }
  }
  
  try {
    // Generate code from AST
    const { code } = generate(stateProp.value)
        // Evaluate to get actual object
    const result = eval(`(${code})`)
        return result
  } catch (error: any) {
    // The literals above pass `isStaticJson`, so this is a last-resort guard: a state
    // default that cannot be materialised is NOT a reason to emit an empty state —
    // SSR would render empty text for every key, hydration would have nothing to seed,
    // and the build would stay green (no silent death).
    throw new Error(
      `${CODE_STATE_UNRESOLVED}: state default could not be evaluated — ${error.message}. ` +
      `A state default must be a literal; read the value in a method or computed instead.`
    )
  }
}

/**
 * Extract handlers from config node.
 * Returns object with handler name → function code.
 */
function extractHandlersFromNode(configNode: any, authored: any = null) {
  const handlersProp = sectionProp(configNode, 'handlers')
  
  if (!handlersProp || !t.isObjectExpression(handlersProp.value)) {
    return {}
  }
  
  const handlers: Record<string, any> = {}
  
  for (const prop of handlersProp.value.properties) {
    if (t.isObjectProperty(prop) || t.isObjectMethod(prop)) {
      const name = getPropertyName(prop.key)
      
      if (t.isObjectMethod(prop)) {
        // Method shorthand: handler(ctx) { ... }
        const fn = t.functionExpression(
          null,
          prop.params,
          prop.body,
          prop.generator,
          prop.async
        )
        const { code } = generate(fn)
        handlers[name] = code
        recordFunctionLines(authored?.positions, name, code, authored)
      } else if (t.isFunction(prop.value)) {
        // Function expression: handler: function(ctx) { ... }
        // Arrow function: handler: (ctx) => { ... }
        const { code } = generate(prop.value)
        handlers[name] = code
        recordFunctionLines(authored?.positions, name, code, authored)
      }
    }
  }
  
  return handlers
}

/**
 * Extract computed properties from config node.
 */
function extractComputedFromNode(configNode: any, authored: any = null) {
  const computedProp = sectionProp(configNode, 'computed')
  
  if (!computedProp || !t.isObjectExpression(computedProp.value)) {
    return {}
  }
  
  const computed: Record<string, any> = {}
  
  for (const prop of computedProp.value.properties) {
    if (t.isObjectProperty(prop) || t.isObjectMethod(prop)) {
      const name = getPropertyName(prop.key)
      
      if (t.isObjectMethod(prop)) {
        const fn = t.functionExpression(
          null,
          prop.params,
          prop.body,
          prop.generator,
          prop.async
        )
        const { code } = generate(fn)
        computed[name] = code
        recordFunctionLines(authored?.positions, name, code, authored)
      } else if (t.isFunction(prop.value)) {
        const { code } = generate(prop.value)
        computed[name] = code
        recordFunctionLines(authored?.positions, name, code, authored)
      }
    }
  }
  
  return computed
}

/**
 * Extract methods from config node.
 */
function extractMethodsFromNode(configNode: any, authored: any = null) {
  const methodsProp = sectionProp(configNode, 'methods')
  
  if (!methodsProp || !t.isObjectExpression(methodsProp.value)) {
    return {}
  }
  
  const methods: Record<string, any> = {}
  
  for (const prop of methodsProp.value.properties) {
    if (t.isObjectProperty(prop) || t.isObjectMethod(prop)) {
      const name = getPropertyName(prop.key)
      
      if (t.isObjectMethod(prop)) {
        const fn = t.functionExpression(
          null,
          prop.params,
          prop.body,
          prop.generator,
          prop.async
        )
        const { code } = generate(fn)
        methods[name] = code
        recordFunctionLines(authored?.positions, name, code, authored)
      } else if (t.isFunction(prop.value)) {
        const { code } = generate(prop.value)
        methods[name] = code
        recordFunctionLines(authored?.positions, name, code, authored)
      }
    }
  }
  
  return methods
}

/**
 * Extract effects from config node.
 * Returns the entire effects object as code string, plus the deps side of the
 * same object as DATA (`meta`) — the compiled path wires `onUpdate` from it
 * (review 06 decision 3). A deps array of plain string literals is
 * the only static form; anything else keeps `deps: null` and that effect simply
 * does not wire, exactly as before this existed.
 */
function extractEffectsFromNode(configNode: any) {
  const effectsProp = sectionProp(configNode, 'effects')
  
  if (!effectsProp || !t.isObjectExpression(effectsProp.value)) {
    return { code: {}, meta: [] as any[] }
  }
  
  // Generate code for entire effects object
  const { code } = generate(effectsProp.value)

  const meta: any[] = []
  for (const prop of effectsProp.value.properties) {
    if (!t.isObjectProperty(prop) || !t.isObjectExpression(prop.value)) continue
    const name = getPropertyName(prop.key)
    let deps: any = null
    const depsProp = prop.value.properties.find(
      p => t.isObjectProperty(p) && t.isIdentifier(p.key, { name: 'deps' })
    )
    if (depsProp && t.isArrayExpression((depsProp as any).value)) {
      const literals = (depsProp as any).value.elements
        .filter((el: any) => t.isStringLiteral(el))
        .map((el: any) => el.value)
      // Every element must be a string literal — a spread or expression is not a
      // static dependency and cannot be wired at compile time.
      deps = literals.length === (depsProp as any).value.elements.length ? literals : null
    }
    // `onUpdate(c) { … }` (method shorthand) and `onUpdate: (c) => { … }` are both
    // authored forms — an ObjectMethod as well as a function property.
    const hasOnUpdate = prop.value.properties.some(
      (p) => t.isObjectMethod(p) && t.isIdentifier(p.key, { name: 'onUpdate' })
    ) || prop.value.properties.some(
      (p) => t.isObjectProperty(p) && t.isIdentifier(p.key, { name: 'onUpdate' }) && t.isFunction(p.value)
    )
    // `onMount` is the other hook that can write state, and whether ANY hook exists is
    // what tells the client generator to emit the first-paint pass for those writes (see
    // codegen-fine-grained's hydrate): an island with no hooks pays nothing for it.
    const hasOnMount = prop.value.properties.some(
      (p) => t.isObjectMethod(p) && t.isIdentifier(p.key, { name: 'onMount' })
    ) || prop.value.properties.some(
      (p) => t.isObjectProperty(p) && t.isIdentifier(p.key, { name: 'onMount' }) && t.isFunction(p.value)
    )
    meta.push({ name, deps, hasOnUpdate, hasOnMount })
  }
  return { code, meta }
}

/**
 * A compile-time JSON value from an AST node. Returns `{ ok: false }` for anything
 * that cannot be embedded in the emitted module as data (a function default, a
 * variable reference, a spread) — the caller reports it instead of guessing.
 * @private
 */
function literalValue(node: any): { ok: boolean; value?: any } {
  if (!node) return { ok: false }
  if (t.isStringLiteral(node) || t.isNumericLiteral(node) || t.isBooleanLiteral(node)) {
    return { ok: true, value: node.value }
  }
  if (t.isNullLiteral(node)) return { ok: true, value: null }
  if (t.isIdentifier(node, { name: 'undefined' })) return { ok: true, value: undefined }
  if (t.isUnaryExpression(node) && (node.operator === '-' || node.operator === '+') && t.isNumericLiteral(node.argument)) {
    return { ok: true, value: (node.operator === '-' ? -1 : 1) * node.argument.value }
  }
  if (t.isTemplateLiteral(node) && node.expressions.length === 0) {
    return { ok: true, value: node.quasis.map((q: any) => q.value.cooked ?? q.value.raw).join('') }
  }
  if (t.isArrayExpression(node)) {
    const value: any[] = []
    for (const element of node.elements) {
      const item = literalValue(element)
      if (!item.ok) return { ok: false }
      value.push(item.value)
    }
    return { ok: true, value }
  }
  if (t.isObjectExpression(node)) {
    const value: Record<string, any> = {}
    for (const property of node.properties) {
      if (!t.isObjectProperty(property) || property.computed) return { ok: false }
      const item = literalValue(property.value)
      if (!item.ok) return { ok: false }
      value[getPropertyName(property.key)] = item.value
    }
    return { ok: true, value }
  }
  return { ok: false }
}

/** The simple schema type names (PropDef). @private */
const PROP_TYPES = new Set(['string', 'number', 'boolean', 'array', 'object', 'any'])
/** `PropTypes.Foo` → `{ type, required }`. @private */
const PROPTYPE_CONSTANTS: Record<string, { type: string; required?: boolean }> = {
  String: { type: 'string' },
  Number: { type: 'number' },
  Boolean: { type: 'boolean' },
  Array: { type: 'array' },
  Object: { type: 'object' },
  RequiredString: { type: 'string', required: true },
  RequiredNumber: { type: 'number', required: true },
  RequiredBoolean: { type: 'boolean', required: true },
  RequiredArray: { type: 'array', required: true },
  RequiredObject: { type: 'object', required: true },
}

/**
 * Normalize ONE declared prop to the schema the compiler embeds and the runtime
 * applies (utils/props.ts). Supported forms: a plain `{ type, default, required,
 * values }` object, `PropType.<type>({ … })`, and the `PropTypes.*` constants.
 * A non-static `default` is a compile error (reported through `errors`), never a
 * value silently dropped.
 * @private
 */
function propRule(node: any, propName: string, errors: string[]) {
  const rule: any = {}
  let options: any = null

  if (t.isObjectExpression(node)) {
    options = node
  } else if (t.isCallExpression(node) && t.isMemberExpression(node.callee)) {
    const object = node.callee.object
    const property = node.callee.property
    if (t.isIdentifier(object, { name: 'PropType' }) && t.isIdentifier(property)) {
      rule.type = property.name
      options = node.arguments[0]
    } else if (t.isIdentifier(object, { name: 'PropTypes' }) && t.isIdentifier(property)) {
      const known = PROPTYPE_CONSTANTS[property.name]
      if (known) {
        rule.type = known.type
        if (known.required) rule.required = true
      }
      options = node.arguments[0]
    }
  } else if (t.isMemberExpression(node) && t.isIdentifier(node.object, { name: 'PropTypes' }) && t.isIdentifier(node.property)) {
    const known = PROPTYPE_CONSTANTS[node.property.name]
    if (known) {
      rule.type = known.type
      if (known.required) rule.required = true
    }
  }

  if (t.isObjectExpression(options)) {
    for (const property of options.properties) {
      if (!t.isObjectProperty(property)) continue
      const key = getPropertyName(property.key)
      if (key === 'required') {
        if (t.isBooleanLiteral(property.value)) rule.required = property.value.value
        continue
      }
      if (key === 'type') {
        if (t.isStringLiteral(property.value)) rule.type = property.value.value
        else if (t.isIdentifier(property.value)) {
          const mapped = PROPTYPE_CONSTANTS[property.value.name]
          rule.type = mapped ? mapped.type : property.value.name.toLowerCase()
        }
        continue
      }
      if (key === 'values' && t.isArrayExpression(property.value)) {
        const list = literalValue(property.value)
        if (list.ok) rule.values = list.value
        continue
      }
      if (key === 'default' || key === 'defaultValue') {
        const fallback = literalValue(property.value)
        if (!fallback.ok) {
          errors.push(`prop '${propName}': \`${key}\` must be a static JSON value — the compiler embeds it in the emitted module`)
          continue
        }
        rule.default = fallback.value
      }
    }
  }

  if (rule.type && !PROP_TYPES.has(String(rule.type))) {
    // `PropType.<name>` is open-ended in the runtime; keep the name, validate nothing.
    rule.type = String(rule.type)
  }
  return rule
}

/**
 * Extract the props declaration: the legacy array of names AND the object schema
 * The array form yields no rules — it declares names only.
 * @private
 */
function extractPropsFromNode(configNode: any): { names: string[]; schema: Record<string, any>; errors: string[] } {
  const propsProp = sectionProp(configNode, 'props')

  if (!propsProp) return { names: [], schema: {}, errors: [] }

  if (t.isArrayExpression(propsProp.value)) {
    return {
      names: propsProp.value.elements
        .filter((el: any) => t.isStringLiteral(el))
        .map((el: any) => el.value),
      schema: {},
      errors: [],
    }
  }

  if (!t.isObjectExpression(propsProp.value)) {
    return { names: [], schema: {}, errors: ['`props` must be an array of names or an object schema'] }
  }

  const schema: Record<string, any> = {}
  const errors: string[] = []
  for (const property of propsProp.value.properties) {
    if (!t.isObjectProperty(property)) continue
    const name = getPropertyName(property.key)
    if (!name || name === 'unknown') continue
    schema[name] = propRule(property.value, name, errors)
  }
  return { names: Object.keys(schema), schema, errors }
}

/**
 * What a full `.island.loomor` source declares about itself: the name its SCRIPT
 * repeats (always a violation now — see `name` below) and its props.
 *
 * One call, one parse: the project scanner needs both the forbidden `name` (the declaration rule the tag owns alone) and the props schema
 * (manifest) for every island, and parsing the script twice to answer
 * both is the same work paid twice.
 *
 * `file` is the source the author has open, and it is what an OVERFLOW is named by:
 * this reader is called from the scan and from `loomor migrate`, outside
 * `compilePipeline`, so a script nested past what the parser can read used to reach the
 * command as the bare engine sentence — `❌ build failed: Maximum call stack size
 * exceeded`, no code, no file, no depth (project F35).
 */
export function islandDeclaration(source: any, file?: string): { name: string | null; names: string[]; schema: Record<string, any>; errors: string[] } {
  const script = scriptBlockOf(source)
  if (!script) return { name: null, names: [], schema: {}, errors: [] }
  const { config } = readScriptConfig(source, script, file) as { config: any }
  return {
    name: typeof config.name === 'string' ? config.name : null,
    names: config.props || [],
    schema: config.propsSchema || {},
    errors: config.propsSchemaErrors || [],
  }
}

/**
 * The props declaration of a full `.island.loomor` source — used by the project
 * scanner (manifest) and the page renderer before SSR emits the props map.
 *
 * `file` reaches `islandDeclaration`, so an overflow here names the file too.
 */
export function islandPropsSchema(source: any, file?: string): { names: string[]; schema: Record<string, any>; errors: string[] } {
  const { names, schema, errors } = islandDeclaration(source, file)
  return { names, schema, errors }
}

/**
 * `extractIslandConfig` for a reader that holds the WHOLE file: the same parse, with a
 * stack overflow named as the nesting limit it is.
 *
 * The conversion is the shared one (`isStackOverflow` → `nestingFailure`), for the same
 * reason the pipeline has a guarded door: the scan, `loomor migrate` and the `.d.ts`
 * writer all parse a `<Script>` with no `compilePipeline` above them, so an engine limit
 * used to arrive as `Maximum call stack size exceeded` with nothing to look at.
 *
 * The depth comes from the file the caller holds — the template's element levels and the
 * script's brackets, whichever is deeper — and the reader of the template is called ONLY
 * on this path, where a second parse cannot make things worse.
 * @private
 */
function readScriptConfig(source: any, script: string, file?: string) {
  try {
    return extractIslandConfig(script)
  } catch (error: any) {
    if (!isStackOverflow(error)) throw error
    throw nestingFailure(error, { file, detail: nestingDetail(templateBlockOf(source), script) })
  }
}

/** The `<Template>` body of a whole file, or '' — read only to MEASURE a failure. @private */
function templateBlockOf(source: any): string {
  try {
    return parseFileBlocks(source).template?.content || ''
  } catch {
    return ''
  }
}

/**
 * The `name: 'Cart'` a `defineIsland({…})` config declares, or null when it declares none.
 *
 * The root tag names the file and the script may NOT repeat it: the
 * scanner refuses any `name` here (scan.ts assertDeclaredName). This reader survives
 * for the two places that must still SEE the violation — the refusal itself, and
 * `loomor migrate`, which deletes the key.
 */
function extractNameFromNode(configNode: any): string | null {
  const nameProp = sectionProp(configNode, 'name')
  if (!nameProp || !t.isStringLiteral(nameProp.value)) return null
  return nameProp.value.value
}

/**
 * Extract the init function from config node.
 * Returns the function source string, or null when absent.
 */
function extractInitFromNode(configNode: any) {
  const initProp = sectionProp(configNode, 'init', { methods: true })
  if (!initProp) return null
  try {
    if (t.isObjectMethod(initProp)) {
      const fn = t.functionExpression(null, initProp.params, initProp.body, initProp.generator, initProp.async)
      return generate(fn).code
    }
    if (t.isFunction(initProp.value)) {
      return generate(initProp.value).code
    }
  } catch { /* fall through */ }
  return null
}

/**
 * Extract the declared bridge names (declarative membership).
 */
function extractBridgesFromNode(configNode: any) {
  const bridgesProp = sectionProp(configNode, 'bridges')
  if (!bridgesProp || !t.isArrayExpression(bridgesProp.value)) return []
  return bridgesProp.value.elements
    .filter((el: any) => t.isStringLiteral(el))
    .map((el: any) => el.value)
}

/**
 * Collect top-level import statements from the Script block (verbatim code strings).
 * Emitted modules must carry the author's own imports (services, bridges, utils) —
 * the loader/server rewrites module specifiers at serve time.
 */
function extractImportsFromScript(cleaned: any) {
  try {
    const ast = parse(cleaned, { sourceType: 'module', plugins: ['jsx'] })
    const imports: any[] = []
    for (const node of ast.program.body) {
      if (t.isImportDeclaration(node) || t.isExportNamedDeclaration(node) && node.source) {
        imports.push(generate(node).code.trim())
      }
    }
    return imports
  } catch {
    return []
  }
}

/**
 * The local names a module's top-level import declarations bind.
 *
 * The two strips of one `<Script>` are compared through this: a name present in the
 * usage-based strip's imports but absent from the value-preserving one's is a specifier
 * Babel's type elision dropped (see `extractIslandConfig`).
 * @private
 */
function importLocalNames(code: string): Set<string> {
  const names = new Set<string>()
  let ast: any
  try {
    ast = parse(code, { sourceType: 'module', plugins: ['jsx'] })
  } catch {
    return names
  }
  for (const node of ast.program?.body || []) {
    if (!t.isImportDeclaration(node)) continue
    for (const specifier of node.specifiers) names.add(specifier.local.name)
  }
  return names
}

/**
 * The import names the usage-based strip dropped — `all` minus `kept`.
 * @private
 */
function elidedImportNames(all: Set<string>, kept: Set<string>): string[] {
  return [...all].filter((name) => !kept.has(name))
}

/**
 * Every identifier name the module text mentions, except the specifiers of its own
 * import declarations.
 *
 * An import specifier PROVIDES a name rather than reading one, so counting it would
 * answer "referenced" for every import the module carries and nothing could ever be
 * trimmed. Everything else is counted generously — a property key or a label that
 * shares an import's name counts as a reference — because the two directions are not
 * symmetric: over-counting keeps an import that could have gone, while under-counting
 * removes one the module calls.
 * @private
 */
function moduleIdentifierNames(code: string): Set<string> {
  const names = new Set<string>()
  let ast: any
  try {
    ast = parse(code, { sourceType: 'module', plugins: ['jsx'] })
  } catch {
    return names
  }
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const child of node) walk(child); return }
    if (typeof node.type !== 'string') return
    if (node.type === 'ImportDeclaration') return
    if (node.type === 'Identifier') names.add(node.name)
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue
      walk(node[key])
    }
  }
  walk(ast.program || ast)
  return names
}

/**
 * One import declaration without the named specifiers in `drop`.
 *
 * `''` when nothing is left (the declaration was wholly type-only), the declaration
 * unchanged for a re-export (a module's public surface is not a usage of a name) and for
 * a side-effect import (nothing to weigh). The EMPTY LINE is deliberate: the caller
 * replaces one line of its own output, so no other line moves and the source map the
 * same compile may be building stays true.
 * @private
 */
function dropImportSpecifiers(declaration: string, drop: Set<string>): string {
  let ast: any
  try {
    ast = parse(declaration, { sourceType: 'module', plugins: ['jsx'] })
  } catch {
    return declaration
  }
  const decl = (ast.program?.body || []).find((node: any) => node.type === 'ImportDeclaration')
  if (!decl || decl.specifiers.length === 0) return declaration
  const kept = decl.specifiers.filter((specifier: any) => !drop.has(specifier.local.name))
  if (kept.length === decl.specifiers.length) return declaration
  if (kept.length === 0) return ''
  decl.specifiers = kept
  return generate(decl).code.trim()
}

/**
 * Put back an author import the TypeScript strip's usage analysis elided, unless the
 * emitted module really does not use the name.
 *
 * The module's import list is read from the value-preserving strip, so it carries every
 * specifier the author wrote (`extractIslandConfig`). This is the SECOND half of the rule:
 * a specifier Babel's default elision dropped is kept only when the module the generator
 * just built references it. That is the union the two facts call for — a binding is needed
 * if the SCRIPT mentions it OR if the emitted template code does — and it is what keeps a
 * provably type-only import out of the module: the type layer is erased, so nothing in the
 * emitted text can reference it.
 *
 * Reading "referenced" off the module rather than off the template is deliberate. The
 * template's expressions reach the module through several emitters (mount, update, the
 * loop-item tables, the SSR adoption report), so the emitted text is the one place that
 * answers for all of them, and a future emitter needs no second registry.
 *
 * @param code - The emitted module, one entry per line (mutated in place)
 * @param importLines - The indices of the author's own import declarations within it
 * @param elided - The names the usage-based strip dropped
 */
export function reconcileAuthorImports(code: string[], importLines: number[], elided: string[] = []) {
  if (elided.length === 0 || importLines.length === 0) return
  const referenced = moduleIdentifierNames(code.join('\n'))
  const missing = new Set(elided.filter((name) => !referenced.has(name)))
  if (missing.size === 0) return
  for (const index of importLines) {
    code[index] = dropImportSpecifiers(code[index], missing)
  }
}

/**
 * The config property written under `name`, however its key is spelled.
 *
 * `state: { ... }` and `'state': { ... }` are the same key to JavaScript, while every
 * extractor read only the identifier spelling — so a quoted section declared itself and
 * then silently vanished (the same class as project F20, one spelling over). One reader
 * for both spellings, so what `assertReadableConfig` validates is what is extracted.
 *
 * `methods: true` also matches the method shorthand (`init(c) { ... }`), which is how the
 * one section that IS a function is legally authored.
 * @private
 */
function sectionProp(configNode: any, name: string, { methods = false }: { methods?: boolean } = {}) {
  return configNode.properties.find((p: any) =>
    (t.isObjectProperty(p) || (methods && t.isObjectMethod(p))) &&
    (t.isIdentifier(p.key, { name }) || (t.isStringLiteral(p.key) && p.key.value === name))
  )
}

/**
 * Get property name from key node.
 * Handles Identifier, StringLiteral, NumericLiteral.
 */
function getPropertyName(keyNode: any) {
  if (t.isIdentifier(keyNode)) {
    return keyNode.name
  }
  if (t.isStringLiteral(keyNode)) {
    return keyNode.value
  }
  if (t.isNumericLiteral(keyNode)) {
    return String(keyNode.value)
  }
  return 'unknown'
}

/**
 * Analyze computed property dependencies using Babel traverse.
 * Finds all ctx.state.* and ctx.props.* references.
 * @param {string} computedCode - Computed function code
 * @returns {string[]} Array of dependencies
 */
export function analyzeComputedDependencies(computedCode: any) {
  try {
    const ast = parse(computedCode, {
      sourceType: 'module'
    })
    
    const deps = new Set<any>()
    
    traverse(ast, {
      MemberExpression(path) {
        // Check for ctx.state.xxx or ctx.props.xxx
        if (
          t.isMemberExpression(path.node.object) &&
          t.isIdentifier(path.node.object.object, { name: 'ctx' }) &&
          (t.isIdentifier(path.node.object.property, { name: 'state' }) ||
           t.isIdentifier(path.node.object.property, { name: 'props' }))
        ) {
          const prefix = path.node.object.property.name
          if (t.isIdentifier(path.node.property)) {
            deps.add(`${prefix}.${path.node.property.name}`)
          }
        }
      }
    })
    
    return Array.from<any>(deps)
  } catch (error: any) {
    console.warn('[analyzeComputedDependencies] Failed:', error.message)
    return []
  }
}

/**
 * Validate computed property purity using Babel traverse.
 * Checks for forbidden patterns: await, fetch, side effects.
 * @param {string} computedCode - Computed function code
 * @returns {{ pure: boolean, violations: string[] }}
 */
export function validateComputedPurity(computedCode: any) {
  try {
    const ast = parse(computedCode, {
      sourceType: 'module'
    })
    
    const violations: any[] = []
    
    traverse(ast, {
      AwaitExpression() {
        violations.push('async/await (side effect)')
      },
      CallExpression(path) {
        if (t.isIdentifier(path.node.callee)) {
          const name = path.node.callee.name
          const forbidden = ['fetch', 'setTimeout', 'setInterval', 'alert', 'confirm', 'prompt']
          if (forbidden.includes(name)) {
            violations.push(`${name}() (side effect)`)
          }
        }
        
        // Check for localStorage, sessionStorage
        if (
          t.isMemberExpression(path.node.callee) &&
          t.isIdentifier(path.node.callee.object)
        ) {
          const obj = path.node.callee.object.name
          if (obj === 'localStorage' || obj === 'sessionStorage' || obj === 'console') {
            violations.push(`${obj} access (side effect)`)
          }
        }
      },
      AssignmentExpression() {
        violations.push('assignment (side effect)')
      },
      UpdateExpression() {
        violations.push('increment/decrement (side effect)')
      }
    })
    
    return {
      pure: violations.length === 0,
      violations
    }
  } catch (error: any) {
    console.warn('[validateComputedPurity] Failed:', error.message)
    return { pure: true, violations: [] as any[] }
  }
}