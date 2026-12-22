// Loomor Validator — architectural rules
// Normative error codes: docs/contracts/errors.json
// legacyCode keeps the old LOO-* ids for transition tooling.

import { observeAST } from './astWalker.js'
import { lineOf, columnOf } from './parser.js'
import { AUTHOR_ATTRS, COMPILER_ATTRS } from './markerAttrs.js'
import { parse as parseExpression } from '@babel/parser'
import { mapBridgeRefs, templateBridgeRefs } from './expressionRefs.js'
import { codedMessage } from './codedError.js'
import traverseModule from '@babel/traverse'

// Babel ships CommonJS; this package is ESM, so Node hands back the namespace object —
// the same unwrap `codegen-script.ts` does.
const traverse = (traverseModule.default ?? traverseModule) as typeof traverseModule.default
import {
  MOTION_MODES, MOTION_SCOPES, MOTION_STRATEGIES,
  analyzeMotionWhen, isMotionEasing, isMotionProperty, parseMotionTime,
} from './motion.js'

/**
 * the closed LDT catalog: 23 rows, 25 tags (the Switch row carries
 * Switch/Case/Default; the four Motion tags are; `<Form>`/`<Field>` are the form pair).
 * Nothing outside this set plus standard HTML is a tag.
 *
 * `<Form>`/`<Field>` are DEFAULTS, not elements: they lower to a real `<form>` and a
 * real `<input>` (compiler/lower-tags.ts), so the platform keeps every property it
 * had — Enter-to-submit, constraint validation, autofill, FormData — and the tag only
 * adds the one thing documentation cannot: a single spelling for the three form
 * shapes. The raw `<form>` stays first-class; `native` is the escape hatch.
 *
 * `<Else>` is deliberately NOT a tag ("no else; write two `<If>`").
 * It used to be accepted here because codegen-ssr still printed the legacy If/Else
 * leg for the fixture; the leg is gone, so the catalog and the emitter
 * agree again and `<Else>` is rejected like any other unknown tag.
 *
 * The Motion tags enter the catalog one phase before their execution does: phase 1 gives them grammar, validation and SSR data; the runtime is phase 2.
 * The catalog rule in and the matrix note that exception explicitly.
 */
export const LDT_TAGS = new Set([
  'Island', 'Cabin', 'Template', 'Slot', 'If', 'For', 'Show', 'Switch', 'Case', 'Default',
  'Await', 'Portal', 'ClientOnly', 'Image', 'ErrorBoundary', 'Sandbox', 'Text', 'Html', 'Fragment',
  'Motion', 'Animate', 'Sequence', 'Parallel', 'Form', 'Field',
  // `Const` is a declaration, not an element: it is consumed before codegen
  // (compiler/const-tags.ts) and produces no node.
  'Const',
])

/** The catalogue by LOWERCASE spelling: the map a case-only near-miss is read from (F19). @private */
const LDT_BY_LOWER: Map<string, string> = new Map([...LDT_TAGS].map((tag) => [tag.toLowerCase(), tag]))

/**
 * Lowercase tag names that are REAL HTML/SVG elements, so `form`, `html`, `image`, `slot`,
 * `template` and `text` are author markup rather than a mis-cased declaration. They are the
 * one exception to the case rule: `<form method="get">` is the documented GET shape (`03`
 * R6), so refusing it would break the recipe the guide teaches (F19).
 * @private
 */
const AUTHOR_HTML_NAMES = new Set(['form', 'html', 'image', 'slot', 'template', 'text'])

/** The step tags of a `<Motion>` body. @private */
const MOTION_STEP_TAGS = new Set(['Animate', 'Sequence', 'Parallel'])

/**
 * the flow tags an Island MUST NOT be hoisted into
 * (`Case`/`Default` count because they live inside a `<Switch>`).
 *
 * The set mirrors the conformance set's own spec-level LDT validator, the one the
 * LDT grammar suite already ran against: the production checker and the spec must
 * agree, or the suite is testing a rule nobody enforces.
 * @private
 */
const ISLAND_FORBIDDEN_IN = new Set(['If', 'For', 'Show', 'Await', 'Case', 'Default'])

/** The only attributes `<For>` accepts; anything else is rejected. */
const FOR_ATTRS = new Set(['each', 'as', 'key'])

/**
 * What a template-declared name may not be: the island's sections and the names the
 * compiler's own evaluator already means.
 *
 * The row alias of a `<For>` is a PARAMETER of the item evaluator
 * (`new Function('<alias>', …, 'state', 'ctx', 'getBridge', …)`), and so is every
 * resolved name — so an alias equal to one of these is a duplicate parameter: a
 * `SyntaxError: Duplicate parameter name not allowed in this context` when the module
 * evaluates, before any code runs. Nothing in the page names the template that caused it.
 *
 * `<Const>` names are the other caller (`const-tags.ts` imports this list), which is why
 * it lives here rather than beside one of them.
 */
export const RESERVED_NAMES = new Set([
  'state', 'props', 'computed', 'methods', 'handlers', 'effects', 'ctx', 'error',
  'refs', 'bridge', 'it', '__scope', 'getBridge', 'defineIsland',
])

/** JS words an identifier cannot be. */
export const KEYWORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for',
  'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let',
  'new', 'null', 'of', 'package', 'private', 'protected', 'public', 'return', 'static',
  'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'undefined', 'var',
  'void', 'while', 'with', 'yield',
])

/** An identifier a generated module can declare (`<Const>` names and `<For>` aliases). */
export const IDENTIFIER_NAME = /^[A-Za-z_$][\w$]*$/

/**
 * True when a `<Const name="…">` would really enter a scope: an identifier the const pass
 * accepts (see `const-tags.ts`). A name it refuses — reserved, a keyword or not an identifier
 * — never substitutes a read, so a scope built from raw declarations would wrongly exempt a
 * read that still reaches the module scope.
 */
export function isDeclarableConstName(name: unknown): name is string {
  return typeof name === 'string'
    && IDENTIFIER_NAME.test(name)
    && !RESERVED_NAMES.has(name)
    && !KEYWORDS.has(name)
}

/**
 * Built-ins a key expression may call without declaring anything: `Number(row.n)`,
 * `Math.max(a, b)`, `JSON.stringify(row.id)`. A name that is neither one of these, nor a
 * section (`RESERVED_NAMES`), nor an alias or a `<Const>` in scope, is a name the key
 * site does not provide.
 * @private
 */
/**
 * The expression slots OUTSIDE the loop grammar that must resolve where they sit.
 *
 * Two slots are deliberately ABSENT, and neither is an oversight:
 *
 *   - `<Case match>` / `<Case when>`: `lower-tags.ts :: matchExpression` reads a bare word
 *     there as a LITERAL (`match="idle"` compares against the string), so that is a value
 *     grammar, not a reference;
 *   - `<Await src>`: a source has a DESIGNED degradation path — `methods.`/`handlers.` map, and
 *     a bare callable throws inside the promise wrapper so the island renders `#rejected`
 *     instead of crashing hydration (see `awaitSourceExpression`). Refusing it here would delete
 *     a behaviour the framework documents.
 *
 * What a slot PROVIDES is read from the site it sits in: the island's sections, the built-ins,
 * an enclosing `<For>` alias, the `<Const>` names IN SCOPE at the node (the substitution scope,
 * not the file — see `constScopeByNode`) and, when the slot is NOT inside a `<For>`, the
 * `<Script>`'s imports. The import half is the one that differs by WHERE the slot is compiled:
 * outside a row the expression is written INLINE into the module, where its imports live; inside
 * a row it is handed to the row's own `new Function` evaluator, which has no module scope, and
 * `rowImportReads` refuses an import read there for exactly that reason.
 * @private
 */
const SITE_EXPRESSION_SLOTS: Record<string, string> = {
  If: 'cond',
  Show: 'when',
  Switch: 'value',
}

/**
 * The `<For>` row aliases in scope at a node.
 *
 * The walk stack carries each ancestor as a FRAME (`{ tag, attribs, loc }`), and a frame's
 * `attribs` is the raw props object the parser produced — not the node.
 * @private
 */
function rowAliasesIn(parentStack: any[]): string[] {
  return parentStack
    .filter((frame: any) => frame && frame.tag === 'For')
    .map((frame: any) => {
      const raw = frame && frame.attribs
      const map = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : attrsOf(frame)
      return String(map.as ?? '').trim()
    })
    .filter(Boolean)
}

const KEY_SITE_GLOBALS = new Set([
  'Array', 'BigInt', 'Boolean', 'Date', 'Infinity', 'Intl', 'JSON', 'Map', 'Math', 'NaN',
  'Number', 'Object', 'RegExp', 'Set', 'String', 'Symbol', 'undefined',
  'decodeURIComponent', 'encodeURIComponent', 'isFinite', 'isNaN', 'parseFloat', 'parseInt',
])

/**
 * One attribute's text, whatever the parser stored: a `:bound`/`@event` attribute is a
 * wrapper object, a plain attribute is the string itself.
 * @private
 */
function attrText(raw: any): string {
  if (raw && typeof raw === 'object') return String(raw.value ?? '')
  return raw === undefined || raw === null ? '' : String(raw)
}

/**
 * The names one key expression READS — the identifiers, not the property names it walks
 * (`row.id` reads `row`).
 *
 * `null` when the text is not one JavaScript expression: `{{ ... }}` on an expression
 * slot is the JSX-spelling rule's finding (`E_COMPILE_JSX_ATTR`), and a syntax error is
 * not this rule's to guess at, so anything unreadable is left alone.
 * @private
 */
function readIdentifiers(expr: string): string[] | null {
  // A bridge id may be kebab-case (`bridge.gift-cards.count`), which parses as SUBTRACTION —
  // `bridge.gift - cards.count` — so the reference grammar rewrites it first, exactly as the
  // two evaluators do (expressionRefs.ts: "a raw spelling would leak to JS as
  // `bridge.gift - cards....`"). Only the shape matters here, not the accessor.
  const source = mapBridgeRefs(expr, (id, key) => `bridge.${id.replace(/-/g, '_')}.${key}`)
  let program: any
  try {
    program = parseExpression(`(${source})`, { sourceType: 'module' })
  } catch {
    return null
  }
  const names = new Set<string>()
  traverse(program, {
    ReferencedIdentifier(path: any) {
      // A name the expression DECLARES itself is not a read of the site: the `line` of
      // `items.every((line) => line.id !== suggestion.id)` is local to the expression,
      // while `suggestion` (read from the row it sits in) is what this rule is about.
      if (path.scope.getBinding(path.node.name)) return
      names.add(path.node.name)
    },
  })
  return [...names]
}

/**
 * The `{{ … }}` runs of one text or attribute value, as written between the braces.
 *
 * The row rule below reads these because a plain attribute is TEXT that may interpolate —
 * `title="of {{ state.n }}"` is prose plus one expression — and only the run is the
 * expression whose names matter.
 * @private
 */
function mustacheRuns(value: any): string[] {
  const runs: string[] = []
  const pattern = /\{\{([\s\S]*?)\}\}/g
  const text = String(value ?? '')
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) runs.push(match[1].trim())
  return runs
}

/**
 * The local names a `<Script>`'s own top-level `import`s bind — the module-scope bindings
 * the generated module CARRIES but a `<For>` row's evaluator cannot see.
 *
 * Fail-open on purpose: a script this cannot parse answers NO names, and a rule that stays
 * silent is the smaller defect when the parse is the uncertain part (refusing a
 * well-formed file would be the larger one). `import type` and a `type` specifier carry no
 * runtime binding — the module the compiler emits keeps value imports only — so neither is
 * one of its names.
 * @private
 */
function scriptImportNames(script: string): Set<string> {
  const names = new Set<string>()
  if (!script) return names
  let ast: any = null
  // The same plugin ladder `parseTemplate`/the script reader tolerate: TS+JSX, then JSX,
  // then plain. The first shape that parses is the script's own.
  for (const plugins of [['typescript', 'jsx'], ['jsx'], []]) {
    try {
      ast = parseExpression(script, { sourceType: 'module', plugins: plugins as any })
      break
    } catch {
      ast = null
    }
  }
  if (!ast) return names
  for (const node of ast.program?.body || []) {
    if (node.type !== 'ImportDeclaration' || node.importKind === 'type') continue
    for (const specifier of node.specifiers || []) {
      if (specifier.importKind === 'type') continue
      const name = specifier.local?.name
      if (name) names.add(name)
    }
  }
  return names
}

/** The consts in scope at a node that no `<Const>` reaches: empty. @private */
const EMPTY_CONSTS: Map<string, string> = new Map()

/**
 * The `<Const>` names and their expressions IN SCOPE at each node — the declarations
 * `applyConstTags` really rewrites a read of (name → its `expr`), keyed by the node that carries
 * the read.
 *
 * The row rule needs the SUBSTITUTION scope, not the file's declaration list: a `<Const>` only
 * rewrites a read it is in scope for, so a declaration in a sibling container leaves the read
 * standing — and a read of an import that survives substitution is the `ReferenceError` the row
 * rule exists to refuse (a file-wide set let it through). The walk mirrors `const-tags.ts`: a
 * declaration is visible from its own position to the end of its container, and a child
 * container inherits the names in scope above it. The EXPRESSION is carried too, because a read of
 * a const is really a read of what that expression names — and an expression that names an import
 * puts the import under the row's `new Function` (`constImportReads`).
 *
 * A node's OWN declarations are absent from its entry on purpose: the element's attributes are
 * rewritten before its body is entered (`applyConstTags :: rewriteNode` runs before the child's
 * own walk), so a read there never sees a `<Const>` of that element.
 * @private
 */
function constScopeByNode(ast: any): Map<any, Map<string, string>> {
  const byNode = new Map<any, Map<string, string>>()
  const walk = (container: any, visible: Map<string, string>) => {
    const active = new Map<string, string>(visible)
    const children: any[] = Array.isArray(container?.children) ? container.children : []
    for (const child of children) {
      if (!child || typeof child !== 'object') continue
      if (isElement(child) && child.tag === 'Const') {
        // Only a name the const pass itself would declare (see `isDeclarableConstName`): a
        // reserved, keyword or non-identifier name never substitutes a read.
        const attrs = attrsOf(child)
        const name = String(attrs.name ?? '').trim()
        if (isDeclarableConstName(name)) active.set(name, String(attrs.expr ?? '').trim())
        continue
      }
      byNode.set(child, new Map(active))
      if (isElement(child)) walk(child, active)
    }
  }
  walk(ast, EMPTY_CONSTS)
  return byNode
}

/**
 * The `<Script>` import names reading the `<Const>` `name` would pull into an expression, or an
 * empty list when it pulls none.
 *
 * Resolved through the consts in scope, because a const's expression is substituted at its
 * DECLARATION against the consts visible there (`applyConstTags`): if it reads an earlier const,
 * that declaration's own imports come along. `seen` keeps a cycle — already refused as R7 or a
 * duplicate — from looping.
 * @private
 */
function constImportReads(name: string, consts: Map<string, string>, importNames: Set<string>, seen: Set<string> = new Set()): string[] {
  if (seen.has(name)) return []
  seen.add(name)
  const expr = consts.get(name)
  if (!expr) return []
  const reads = readIdentifiers(expr)
  if (!reads) return []
  const reached: string[] = []
  for (const read of reads) {
    if (read === name) continue
    if (consts.has(read)) reached.push(...constImportReads(read, consts, importNames, seen))
    else if (importNames.has(read)) reached.push(read)
  }
  return [...new Set(reached)]
}

/**
 * Why a `<For as="…">` alias is refused, or `null` when it is acceptable.
 *
 * A missing `as` is `E_COMPILE_FOR_MISSING_KEY`, not this rule; an alias that is present
 * but unusable is a defect the author cannot see in the markup — every case below is a
 * generated module that fails at load or reads the wrong thing.
 * @private
 * @returns {string | null} The reason, ready to paste into the error message
 */
function aliasRefusal(alias: any, enclosingAliases: any[]) {
  if (!alias) return null
  if (!IDENTIFIER_NAME.test(alias)) {
    return `'${alias}' is not an identifier, so the row cannot be read as a name inside its own expressions`
  }
  if (KEYWORDS.has(alias)) return `'${alias}' is a JavaScript keyword`
  if (RESERVED_NAMES.has(alias)) {
    return `'${alias}' is a name the row's own expressions already mean (the island's sections and the evaluator's own parameters)`
  }
  if (enclosingAliases.includes(alias)) {
    return `an enclosing <For> already declares '${alias}', and the inner row is a second parameter of the same evaluator`
  }
  return null
}

/**
 * The ONE `data-loomor-*` attribute an AUTHOR writes: a stable handle an island's own
 * script can reach (`ctx.el.querySelector(…)`, a `<Motion target>` CSS selector)
 * without dressing a behaviour up as a test fixture.
 *
 * The rest of the family is compiler OUTPUT — `data-loomor-ref`, `-iref`, `-item`,
 * `-arm`, `-id`, `-ssr` are written by codegen so the mount path can find bound
 * elements and item roots (compiler/markerAttrs.ts). `data-testid` keeps the meaning
 * its name states: a test's handle, free to change with a test, and never the thing a
 * selector inside an island depends on.
 *
 * The name says what the element is to the island: its TARGET — the node its own
 * script queries, the node a `<Motion target>` animates, the node it measures. It is
 * not a lifecycle name (`hook`), because the attribute starts nothing.
 */
export const ISLAND_TARGET_ATTR = 'data-loomor-target'

/** A target value: one identifier-shaped token, so it survives as a CSS selector. @private */
const ISLAND_TARGET_TOKEN = /^[A-Za-z][A-Za-z0-9_-]*$/
/** Does the authored value interpolate (`bill-{{ line.id }}`)? Then only the literal runs can be checked. @private */
const hasInterpolation = (value: any) => /\{\{[\s\S]*\}\}/.test(String(value))

/** `<Await>`'s arms. @private */
const AWAIT_VARIANTS = new Set(['pending', 'fulfilled', 'rejected'])

/**
 * The tags whose body is REBUILT by the branch builder, so a nested
 * `<ErrorBoundary>` would be handed to the DOM as a plain element.
 *
 * `Switch`/`Case`/`Default` and `Await` are here because they LOWER onto `<If>`
 * before codegen, so their bodies reach the same builder — not because they have a
 * builder of their own. `<Show>`, `<Portal>` and `<ClientOnly>` are deliberately
 * absent: they adopt a region of the document instead of rebuilding one, and a
 * boundary inside them keeps its guard and its arm (measured).
 */
const BRANCH_BODY_TAGS = new Set(['If', 'Case', 'Default', 'Switch', 'Await'])

/** The `#name` (or `v-slot`) arms a `<Template>` declares, as authored. @private */
const templateVariantOf = (node: any) => {
  const key = Object.keys(attrsOf(node)).find((name) => name.startsWith('#'))
  return key ? key.slice(1) : null
}

/**
 * Element node? The parser emits `type: 'element'` for markup, `type: 'cabin'`
 * for a `<Cabin>` tag, and numeric `1` on the Vue-shaped path — all three are
 * elements as far as the grammar is concerned.
 * @private
 */
const isElement = (node: any) => !!node &&
  (node.type === 1 || node.type === 'element' || node.type === 'cabin') && typeof node.tag === 'string'
/** The authored attributes of an element node. @private */
const attrsOf = (node: any) => (node && node.attrs) || {}
/** Does the node declare this attribute at all? @private */
const hasAttr = (node: any, name: any) => name in attrsOf(node)

/**
 * Island must not appear inside control flow.
 *
 * Covers every flow tag, not just For/If: an `<Await>` arm or a `<Switch>` case
 * that contains an island puts topology under runtime state just as surely as a
 * loop does. (An island inside `<ClientOnly>` or a `<Slot>` is reported by the
 * nesting check instead — the spec draws the same line.)
 * @param {Object} ast
 * @returns {Array<ValidationError>}
 */
export function checkIslandControlFlow(ast: any) {
  const errors: any[] = []

  observeAST(ast, (node: any, parentStack: any) => {
    if (!isElement(node) || node.tag !== 'Island') return

    for (const parent of parentStack) {
      if (!ISLAND_FORBIDDEN_IN.has(parent.tag)) continue
      const legacyCode = parent.tag === 'For' ? 'LOO-001' : parent.tag === 'If' ? 'LOO-002' : null
      errors.push(createError('E_COMPILE_ISLAND_IN_CONTROL_FLOW',
        `Island cannot be placed inside <${parent.tag}>. Declare islands statically and repeat Cabins instead.`,
        node.loc, { legacyCode }))
      break
    }
  })

  return errors
}

/**
 * Declaration-site nesting: an `<Island>` written
 * inside a template is an island declaring an island — the compiler MUST reject
 * it. (`<Cabin>` *use* inside a template is the legal form, §3 catalog.)
 * @param {Object} ast
 * @returns {Array<ValidationError>}
 */
export function checkDeclarationSiteNesting(ast: any) {
  const errors: any[] = []

  observeAST(ast, (node: any, parentStack: any) => {
    if (!isElement(node)) return
    const ancestors = parentStack.map((parent: any) => parent.tag)

    if (node.tag === 'Island') {
      // Inside control flow the dedicated check reports it; anywhere else an
      // `<Island>` in a template is a declaration nested in a declaration.
      if (ancestors.some((tag: any) => ISLAND_FORBIDDEN_IN.has(tag))) return
      const child = String(attrsOf(node).name || 'Island')
      errors.push(createError('E_COMPILE_NESTED_ISLAND',
        `Island '${child}' is declared inside '${ancestors[ancestors.length - 1] || 'Template'}'. Declaration-site nesting is forbidden; declare islands flat and connect with data-loomor-host.`,
        node.loc, { legacyCode: 'LOO-006' }))
      return
    }

    // `<Cabin name="…">` is a USE (legal anywhere); a `<Cabin>` with
    // no name is a DEFINITION, and a definition may only be a file root.
    if (node.tag === 'Cabin' && !hasAttr(node, 'name')) {
      const inCabin = ancestors.includes('Cabin')
      errors.push(createError('E_COMPILE_NESTED_ISLAND',
        inCabin
          ? 'Cabin inside Cabin is forbidden.'
          : `A Cabin definition must be a file root, not nested inside '${ancestors[ancestors.length - 1] || 'Template'}'.`,
        node.loc, { legacyCode: 'LOO-006' }))
    }
  })

  return errors
}

/**
 * The structural rules of that need the tree, not the script:
 * `<Default>`/`<Case>` outside `<Switch>`, `<Slot>` inside `<Slot>`, a named
 * `<Template>` outside the tag that owns those arms, `<ClientOnly>` holding an
 * island, an invalid `<Portal to>`, a `<For>` missing `each`/`as`/`key`, and the two
 * `<ErrorBoundary>` shapes cannot honour (`E_COMPILE_BOUNDARY_FALLBACK`,
 * `E_COMPILE_BOUNDARY_IN_LOOP`).
 * @param {Object} ast
 * @returns {Array<ValidationError>}
 */
export function checkLdtStructure(ast: any, options: any = {}) {
  const errors: any[] = []
  // The `<Const>` names and expressions IN SCOPE at each node, read once and only if a rule asks
  // (below).
  let constScope: Map<any, Map<string, string>> | null = null
  // The `<Script>`'s own import names, read once and only if a row asks (below). `null`
  // means "not read yet".
  let importNames: Set<string> | null = null
  /** The consts in scope at `node` (name → expr, the substitution scope), built on the first ask. */
  const constsAt = (node: any): Map<string, string> => {
    if (constScope === null) constScope = constScopeByNode(ast)
    return constScope.get(node) ?? EMPTY_CONSTS
  }
  /** Every name an expression at `node` may read: the reserved sections, the key built-ins, the enclosing `<For>` aliases and the `<Const>` names in scope there. */
  const siteNamesAt = (node: any, aliases: Iterable<string>): Set<string> =>
    new Set<string>([...RESERVED_NAMES, ...KEY_SITE_GLOBALS, ...aliases, ...constsAt(node).keys()])
  const misplaced = (node: any, reason: any) => errors.push(createError('E_COMPILE_MISPLACED_TAG',
    `Tag '<${node.tag}>' is misplaced: ${reason}. (Default outside Switch, Template #pending/#fulfilled/#rejected outside Await, Slot inside Slot, ErrorBoundary #fallback rules).`,
    node.loc))

  /**
   * Refuse a `<For>` ROW's own expression that reads a `<Script>` import, wherever the row
   * keeps it: an element's `:`-binding, an interpolated plain attribute, or a text run.
   *
   * A row's expression is compiled to a STRING and evaluated per row by an evaluator built
   * with `new Function` (`codegen-updates :: emitItemApply`): it is handed the row's alias,
   * the enclosing aliases, `state`, `ctx` and the bridge reader — and NONE of the module
   * scope. An `import` IS a module-scope binding (the emitted module carries it — 01 §4), so
   * inside a `<For>` body it is a `ReferenceError` at apply time, and the item applier's own
   * try/catch reports it once to the console and leaves the binding DEAD: the server renders
   * the row, the browser stays inert, and `build`/`scan`/`doctor`/`serve` all stay green.
   *
   * Only an IMPORT name is refused, deliberately: the names a row CAN still reach at runtime
   * are open-ended — every global `new Function`'s own scope provides (`window`, `document`,
   * `console`, `fetch`) — so a rule that refused every name a row does not itself declare
   * would break working templates. The imports are the one closed, knowable set.
   *
   * A name the row's OWN scope provides is skipped even when it spells an import: the row alias
   * IS the evaluator's own parameter, and a `<Const>` is rewritten to its expression before
   * codegen — so neither read reaches the module scope, UNLESS the const's own expression reads
   * an import (`constImportReads`): the substitution then puts that import where the row's
   * evaluator cannot see it. Refusing the collision alone was a false positive (`as="label"` on a
   * `<For>` beside an imported `label` worked at runtime and failed the build).
   *
   * The `<Const>` half follows the SUBSTITUTION scope, not the file: a declaration only rewrites
   * a read it is in scope for, so one in a SIBLING container leaves the read standing — and a
   * read of an import that survives substitution is exactly the `ReferenceError` this rule
   * refuses. `constScopeByNode` answers the names in scope at each node.
   *
   * An `@event` handler is absent on purpose: the loop's own bind generator compiles it
   * INLINE into the module (`codegen-updates :: generateLoopItemBind`), so a handler inside a
   * row DOES read the imports. Cabin files are exempt for the same reason as the loop rules
   * above — their bare names are the CALL SITE's props, substituted after validation.
   * @private
   */
  const rowImportReads = (node: any, parentStack: any[], attrs: any | null) => {
    if (options.isCabin) return
    const aliases = rowAliasesIn(parentStack)
    if (aliases.length === 0) return
    if (importNames === null) importNames = scriptImportNames(String(options.script ?? ''))
    if (importNames.size === 0) return
    // The names the row's OWN scope provides: an alias is the evaluator's own parameter, and a
    // `<Const>` is substituted where its scope reaches — so neither reads the module scope, even
    // when the name spells an import (see the docblock). Only the consts IN SCOPE at THIS node
    // count: a declaration in a sibling container never rewrites this read. The const's EXPRESSION
    // is checked separately below, because it may itself read an import the row cannot reach.
    const aliasNames = new Set<string>(aliases)
    const consts = constsAt(node)
    const slots: Array<{ label: string; expr: string }> = []
    if (attrs) {
      for (const [key, raw] of Object.entries<any>(attrs)) {
        // `@click="handlers.go()"` is inline module code (see the docblock): not a slot here.
        if (key.startsWith('@')) continue
        const text = attrText(raw)
        if (key.startsWith(':')) slots.push({ label: `${key}="${text}"`, expr: text })
        else if (text.includes('{{')) {
          for (const run of mustacheRuns(text)) slots.push({ label: `${key}="${text}"`, expr: run })
        }
      }
    } else {
      for (const run of mustacheRuns(node.value ?? node.content)) slots.push({ label: `{{ ${run} }}`, expr: run })
    }
    // A text node has no tag of its own: the nearest element ancestor names the site.
    const tag = attrs ? node.tag : ([...parentStack].reverse().find((frame: any) => frame && frame.tag)?.tag || 'For')
    const at = node.loc || parentStack[parentStack.length - 1]?.loc
    for (const slot of slots) {
      const reads = slot.expr ? readIdentifiers(slot.expr) : null
      // `null` is "not one JavaScript expression": a syntax error is not this rule's to guess at.
      if (!reads) continue
      for (const name of reads) {
        if (aliasNames.has(name)) continue
        if (consts.has(name)) {
          // The const the read NAMES is provided — but its expression may reach the module scope
          // the row cannot. Refuse only that case: a const whose expression the row can reach
          // stays a legitimate local (the sibling case above).
          for (const brought of constImportReads(name, consts, importNames)) {
            errors.push(createError('E_COMPILE_SLOT_UNRESOLVED',
              `<${tag}> reads '${brought}' through the <Const name="${name}"> it names in ${slot.label}, and '${brought}' is a <Script> import: a <Const> is substituted at each read, so inside a <For> the import is compiled into the row's OWN evaluator — the row alias, the enclosing aliases, state, ctx and the bridge reader, but not the module scope the import lives in — so the browser throws \`${brought} is not defined\` while the server renders the row. Read it through the island (computed: { value(c) { return ${brought}(…) } }) and call that from the row, or give the <Const> an expression the row can reach.`,
              at))
          }
          continue
        }
        if (!importNames.has(name)) continue
        errors.push(createError('E_COMPILE_SLOT_UNRESOLVED',
          `<${tag}> reads '${name}' in ${slot.label}, and '${name}' is a <Script> import: an expression inside a <For> is compiled to the row's OWN evaluator — the row alias, the enclosing aliases, state, ctx and the bridge reader, but not the module scope the import lives in — so the browser throws \`${name} is not defined\` while the server renders the row. Read it through the island (computed: { value(c) { return ${name}(…) } }) and call that from the row.`,
          at))
      }
    }
  }

  observeAST(ast, (node: any, parentStack: any) => {
    // A ROW's TEXT expression — the same evaluator, the same missing module scope as an
    // attribute: see `rowImportReads`.
    if (node && node.type === 'text') {
      rowImportReads(node, parentStack, null)
      return
    }
    if (!isElement(node)) return
    const ancestors = parentStack.map((parent: any) => parent.tag)

    if ((node.tag === 'Case' || node.tag === 'Default') && !ancestors.includes('Switch')) {
      misplaced(node, `it is outside <Switch>`)
    }

    if (node.tag === 'Slot' && ancestors.includes('Slot')) {
      misplaced(node, 'a Slot is nested inside another Slot')
    }

    // Named arms belong to their owner: `#fallback` to an
    // ErrorBoundary, `#pending`/`#fulfilled`/`#rejected` to an Await.
    if (node.tag === 'Template') {
      const variant = templateVariantOf(node)
      if (variant === 'fallback' && !ancestors.includes('ErrorBoundary')) {
        misplaced(node, 'Template #fallback is outside <ErrorBoundary>')
      }
      if (AWAIT_VARIANTS.has(variant as string) && !ancestors.includes('Await')) {
        misplaced(node, `Template #${variant} is outside <Await>`)
      }
    }

    // `<Await>` inside a `<For>`: the tag has ONE status key per island and ONE starter,
    // compiled where the row alias does not exist — measured: every row rendered the
    // `#rejected` arm (`source: () => ctx.methods.load(row.id)` threw a ReferenceError in
    // the island scope, `__await_0` became 'rejected'), and nothing was reported. A row's
    // async data belongs to the record the list is built from (03 R27).
    if (node.tag === 'Await' && ancestors.includes('For')) {
      misplaced(node, 'an <Await> inside a <For> cannot settle — the tag has one status ' +
        'per island, not one per row, and its source is compiled outside the row scope. ' +
        'Put the async data in the record the list is built from, and branch inside a row ' +
        'with <If> (03 R27)')
    }

    // The two <ErrorBoundary> shapes the runtime cannot honour, refused instead of
    // compiled into silence.
    //
    // 1. No `#fallback` arm. The arm is what the group's own guard swaps in, and the
    //    mount body is only wrapped in `attempt()` when there IS one to swap — so an
    //    arm-less boundary meant a throw during mount escaped `hydrate()`, the island
    //    rendered NOTHING and nothing was reported. Read as "a wrapper that catches
    //    and shows nothing", the tag was worse than absent.
    // 2. Inside a `<For>`. The item render/build codegen has no boundary branch: the
    //    group is dropped, so the item renders unguarded with no boundary object and
    //    no report — the failure surfaces as a missing cell, not as an error.
    if (node.tag === 'ErrorBoundary') {
      const name = String(attrsOf(node).name ?? '').trim() || 'boundary'
      const arms = (node.children || []).filter((child: any) => isElement(child)
        && child.tag === 'Template'
        && templateVariantOf(child) === 'fallback')
      if (arms.length === 0) {
        errors.push(createError('E_COMPILE_BOUNDARY_FALLBACK',
          `<ErrorBoundary name="${name}"> has no <Template #fallback> arm. The arm is the ` +
          'only thing the boundary can put where a failed subtree was — without it a ' +
          'failure during mount kills the whole island and nothing is reported. Declare ' +
          'the arm as a direct child of the boundary.',
          node.loc))
      } else if (arms.length > 1) {
        errors.push(createError('E_COMPILE_BOUNDARY_FALLBACK',
          `<ErrorBoundary name="${name}"> declares ${arms.length} <Template #fallback> arms; ` +
          'only one can be mounted, so the others would be dead markup. Keep one.',
          arms[1].loc))
      }
      // `<For>` is the ancestor that matters: an item body is built by the loop's own
      // builder, and a boundary the item builder never creates cannot catch anything.
      if (ancestors.includes('For')) {
        errors.push(createError('E_COMPILE_BOUNDARY_IN_LOOP',
          `<ErrorBoundary name="${name}"> is inside a <For>: the loop builds its items ` +
          'itself and has no boundary to hand the failure to, so the arm would never be ' +
          'mounted and the failure would never be reported. Move the boundary outside the ' +
          'loop so the list gets one arm, and put the per-row fallback in the item markup ' +
          '(a per-row <Island> is refused too — E_COMPILE_ISLAND_IN_CONTROL_FLOW).',
          node.loc))
      }
      // A BRANCH body is rebuilt by the branch builder, and that builder knows loops and
      // regions but not boundaries: it emitted a literal `<ErrorBoundary>` element with
      // its `#fallback` text beside the content, no guard and no report — measured on
      // `<If>`, on a matched `<Switch>/<Case>`, and on an `<Await>` arm, all of which
      // lower onto the same builder. Refused rather than rendered.
      //
      // `<Show>` and `<ClientOnly>` are NOT in this set, and the probe says why: they
      // adopt a region of the document instead of rebuilding one, so a boundary inside
      // them keeps its guard and its arm (measured the same way). Rejecting them would
      // turn a working shape into an error.
      const branch = [...ancestors].reverse().find((tag: any) => BRANCH_BODY_TAGS.has(tag))
      if (branch) {
        errors.push(createError('E_COMPILE_BOUNDARY_IN_BRANCH',
          `<ErrorBoundary name="${name}"> is inside <${branch}>, and a branch body is rebuilt ` +
          'as new nodes: the boundary becomes a literal element, so its `#fallback` arm is ' +
          'never mounted and a failure is never reported. Move the boundary outside the ' +
          `branch, or keep the content mounted and toggle it with <Show cond> or ` +
          '<ClientOnly> — those adopt a region instead of rebuilding one.',
          node.loc))
      }
    }

    if (node.tag === 'Portal') {
      const to = String(attrsOf(node).to ?? '').trim()
      if (!/^[#.[a-zA-Z]/.test(to)) {
        misplaced(node, `'to' must be a non-empty selector (got '${to}')`)
      }
    }

    if (node.tag === 'ClientOnly') {
      const holds = (child: any) => {
        if (!child || typeof child !== 'object') return false
        if (isElement(child) && (child.tag === 'Island' || child.tag === 'Cabin')) return true
        return (child.children || []).some(holds)
      }
      if ((node.children || []).some(holds)) {
        errors.push(createError('E_COMPILE_NESTED_ISLAND',
          '<ClientOnly> must not contain an Island or Cabin — declaration-site nesting is forbidden.',
          node.loc))
      }
    }

    if (node.tag === 'For') {
      const attrs = attrsOf(node)
      if (!attrs.each || !attrs.as || !attrs.key) {
        errors.push(createError('E_COMPILE_FOR_MISSING_KEY',
          codedMessage('E_COMPILE_FOR_MISSING_KEY'),
          node.loc))
      }
      // The loop's attribute set is CLOSED. `index`, `filter`,
      // destructuring helpers and friends used to be accepted and silently
      // ignored — a reader saw a filter in the template that never ran. A loop
      // is each/as/key; anything else is a compile error, not dead markup.
      for (const name of Object.keys(attrs)) {
        const bare = name.replace(/^:/, '')
        if (FOR_ATTRS.has(bare)) continue
        errors.push(createError('E_COMPILE_FOR_ATTR',
          codedMessage('E_COMPILE_FOR_ATTR', { attr: name }),
          node.loc))
      }
      // The alias is the only name a loop DECLARES, and it becomes a generated
      // identifier (`E_COMPILE_FOR_ALIAS`). Refused at compile time rather than left to
      // the module it produces: `as="state"` is a duplicate parameter of the item
      // evaluator (SyntaxError at load), a repeated alias is the same thing one level
      // down, and a non-identifier never reaches the row at all.
      const alias = String(attrs.as ?? '').trim()
      const enclosingAliases = rowAliasesIn(parentStack)
      const refusal = aliasRefusal(alias, enclosingAliases)
      if (refusal) {
        errors.push(createError('E_COMPILE_FOR_ALIAS',
          `<For as="${alias}"> cannot declare that alias: ${refusal}. The alias names the row inside the loop's own expressions, so it must be an identifier that is neither a JS keyword nor a name those expressions already mean ('state', 'props', 'computed', 'methods', 'handlers', 'effects', 'ctx', 'error', 'refs', 'bridge', 'it', '__scope', 'getBridge', 'defineIsland') and must not repeat the alias of an enclosing <For>.`,
          node.loc))
      }

      // the other half of that sentence: "key must reference an item
      // field". A key reading a name nothing at the key site provides compiled into
      // `newItems.map(row => id)`: the module loaded, the loop's FIRST reconcile threw
      // `id is not defined`, and the report named generated code instead of the
      // attribute that caused it. Read the keys you use (09 row 78).
      //
      // A Cabin is exempt, for a mechanical reason: its bare names are the CALL SITE's
      // props and `expandCabins` — the pass that substitutes them — runs AFTER this
      // validation by design ("the validators must see the author's own template"). An island's bare names have no second reading.
      if (!options.isCabin) {
        // Every name a loop-site expression may reach. Which of them is IN SCOPE differs
        // per attribute: `each` is read where the loop sits (no row exists yet), while
        // `key` is evaluated per row, so only the key may name the loop's own alias.
        const siteNames = siteNamesAt(node, enclosingAliases)

        const keyText = attrText(attrs.key).trim()
        const reads = keyText ? readIdentifiers(keyText) : null
        if (reads && reads.length > 0) {
          const declared = new Set<string>(siteNames)
          if (alias) declared.add(alias)
          for (const name of reads) {
            if (declared.has(name)) continue
            const suggestion = alias && !reads.includes(alias) ? ` Did you mean key="${alias}.${name}"?` : ''
            errors.push(createError('E_COMPILE_FOR_KEY',
              `<For key="${keyText}"> reads '${name}', which nothing at the key site provides.${suggestion} A key is one expression over the row — its own alias (key="${alias || 'row'}.id"), an enclosing <For> alias, state/props/computed/methods/bridge, a <Const> name or a built-in — because the reconciler matches rows by it, and a name nothing declares is a ReferenceError inside the generated module.`,
              node.loc))
          }
        }

        // The LIST expression is read at the LOOP SITE, before any row exists — so the
        // loop's own alias is NOT in scope there, and a bare name compiled into
        // `for (const x of rows)`: the island threw at mount with `rows is not defined`
        // while the template looked complete (`E_COMPILE_FOR_EACH`).
        const eachText = attrText(attrs.each).trim()
        const eachReads = eachText ? readIdentifiers(eachText) : null
        if (eachReads && eachReads.length > 0) {
          for (const name of eachReads) {
            if (siteNames.has(name)) continue
            const own = alias && name === alias
              ? ` '${name}' is this loop's OWN alias, and a list is evaluated before any row exists.`
              : ''
            errors.push(createError('E_COMPILE_FOR_EACH',
              `<For each="${eachText}"> reads '${name}', which nothing at the loop site provides.${own} A list is one expression read where the loop sits — state.rows, computed.rows, bridge.<id>.<key>, a <Const> name, an ENCLOSING row alias or a built-in — and a bare name is a ReferenceError when the island mounts.`,
              node.loc))
          }
        }
      }
    }

    // The element's OWN expression slots — a `:binding`, an interpolated plain attribute —
    // take the row rule when the element sits inside a `<For>`: see `rowImportReads`.
    rowImportReads(node, parentStack, attrsOf(node))

    // Every OTHER expression slot is resolved at the site it sits in, for the same reason:
    // `<Show when="ok">` compiled to `ok` and threw the moment that branch was evaluated,
    // while the typo of the section it meant was invisible in the markup.
    // `<Case match>` and `<Await src>` stay out — see `SITE_EXPRESSION_SLOTS`.
    const slotAttr = SITE_EXPRESSION_SLOTS[node.tag]
    if (slotAttr && !options.isCabin) {
      const slotText = attrText(attrsOf(node)[slotAttr]).trim()
      const slotReads = slotText ? readIdentifiers(slotText) : null
      if (slotReads && slotReads.length > 0) {
        // The consts IN SCOPE at THIS node: a declaration in a SIBLING container never
        // rewrites the read, so it must not exempt the name (the same bound the row rule
        // carries — see `siteNamesAt`).
        const enclosingAliases = rowAliasesIn(parentStack)
        const siteNames = siteNamesAt(node, enclosingAliases)
        // OUTSIDE a `<For>` this slot is compiled INLINE into the module (`applyBranch_*`,
        // the region appliers, the SSR pass), where a `<Script>` import IS in scope — so an
        // import read there is not the `ReferenceError` this rule refuses, and refusing it
        // was a false positive. INSIDE a row the same slot becomes the row's own evaluator
        // (a `new Function` without the module scope), so an import stays refused — see
        // `rowImportReads`.
        if (enclosingAliases.length === 0) {
          if (importNames === null) importNames = scriptImportNames(String(options.script ?? ''))
          for (const name of importNames) siteNames.add(name)
        }
        for (const name of slotReads) {
          if (siteNames.has(name)) continue
          errors.push(createError('E_COMPILE_SLOT_UNRESOLVED',
            `<${node.tag} ${slotAttr}="${slotText}"> reads '${name}', which nothing at that site provides. An expression is evaluated where it sits — state/props/computed/methods/bridge, an enclosing <For> row alias, a <Const> name in scope, a <Script> import (outside a row) or a built-in — and a bare name is a ReferenceError the moment that branch or request is evaluated.`,
            node.loc))
        }
        // The `<Const>` hole the exemption above opens: a const NAME is provided, so the loop
        // above skips it — but a const is substituted at the read, and an expression that reads a
        // `<Script>` import cannot be reached from the row's own evaluator. OUTSIDE a row the
        // import IS in scope (added just above), so only a row is checked.
        if (enclosingAliases.length > 0) {
          const consts = constsAt(node)
          if (consts.size > 0) {
            if (importNames === null) importNames = scriptImportNames(String(options.script ?? ''))
            for (const name of slotReads) {
              if (!consts.has(name)) continue
              for (const brought of constImportReads(name, consts, importNames)) {
                errors.push(createError('E_COMPILE_SLOT_UNRESOLVED',
                  `<${node.tag} ${slotAttr}="${slotText}"> reads '${brought}' through the <Const name="${name}"> it names, and '${brought}' is a <Script> import: a <Const> is substituted at each read, so inside a <For> the import is compiled into the row's OWN evaluator — the row alias, the enclosing aliases, state, ctx and the bridge reader, but not the module scope the import lives in — so the browser throws \`${brought} is not defined\` while the server renders the row. Read it through the island (computed: { value(c) { return ${brought}(…) } }) and call that from the row, or give the <Const> an expression the row can reach.`,
                  node.loc))
              }
            }
          }
        }
      }
    }
  })

  return errors
}

/**
 * Motion grammar: `<Motion target>` owns a timeline of
 * `Animate`/`Sequence`/`Parallel`; the steps are meaningless outside it, the
 * motion lives under a declaration site (not under control flow), every value is
 * compile-time data, and every enum/time value stays inside the grammar. The
 * target selector is resolved later, against the expanded/lowered tree, by
 * `compiler/motion.ts` — here only the presence of a target is a grammar rule.
 * @param {Object} ast
 * @returns {Array<ValidationError>}
 */
export function checkMotionStructure(ast: any) {
  const errors: any[] = []

  observeAST(ast, (node: any, parentStack: any) => {
    const ancestors = parentStack.map((parent: any) => parent.tag)
    const parentTag = ancestors[ancestors.length - 1]
    const inMotion = ancestors.includes('Motion')
    const inStepGroup = parentTag === 'Motion' || parentTag === 'Sequence' || parentTag === 'Parallel'

    // Whitespace between tags is layout; anything else in a timeline is markup.
    if (node && node.type === 'text') {
      if (inStepGroup && String(node.value ?? node.content ?? '').trim() !== '') {
        errors.push(createError('E_COMPILE_MISPLACED_TAG',
          `Text cannot be a motion step; <Motion> holds Animate/Sequence/Parallel only.`,
          node.loc))
      }
      return
    }
    if (!isElement(node)) return

    if (MOTION_STEP_TAGS.has(node.tag) && !inMotion) {
      errors.push(createError('E_MOTION_ORPHAN_STEP',
        codedMessage('E_MOTION_ORPHAN_STEP', { tag: node.tag }),
        node.loc))
      return
    }

    if (node.tag === 'Animate' && inMotion) {
      const attrs = attrsOf(node)
      const property = attrs.property === undefined ? '' : String(attrs.property)
      if (!property || !isMotionProperty(property)) {
        errors.push(createError('E_MOTION_UNKNOWN_PROPERTY',
          `<Animate> property '${property}' is outside the property grammar; use a CSS property, a transform.* path, or a '--custom' property.`,
          node.loc))
      }
      if (attrs.to === undefined) {
        errors.push(createError('E_MOTION_MISSING_TO',
          '<Animate> requires a \'to\' value.',
          node.loc))
      }
      if (attrs.duration === undefined) {
        errors.push(createError('E_MOTION_MISSING_DURATION',
          '<Animate> requires a duration.',
          node.loc))
      } else if (parseMotionTime(attrs.duration) === null) {
        errors.push(createError('E_MOTION_BAD_TIME',
          `<Animate> duration '${attrs.duration}' is outside the Time grammar (Number ms | Number s, non-negative).`,
          node.loc))
      }
      if (attrs.delay !== undefined && parseMotionTime(attrs.delay) === null) {
        errors.push(createError('E_MOTION_BAD_TIME',
          `<Animate> delay '${attrs.delay}' is outside the Time grammar (Number ms | Number s, non-negative).`,
          node.loc))
      }
      if (attrs.easing !== undefined && !isMotionEasing(attrs.easing)) {
        errors.push(createError('E_MOTION_BAD_ATTRIBUTE',
          `<Animate> easing '${attrs.easing}' is not an Easing production.`,
          node.loc))
      }
      if ((node.children || []).some((child: any) => child && (child.type === 'element' || String(child.value ?? '').trim() !== ''))) {
        errors.push(createError('E_COMPILE_MISPLACED_TAG',
          '<Animate> is atomic: it takes no children.',
          node.loc))
      }
      for (const [name, raw] of Object.entries<any>(attrs)) {
        if (typeof raw === 'string' && raw.includes('{{')) {
          errors.push(createError('E_MOTION_BAD_ATTRIBUTE',
            `<Animate> ${name}='${raw}' is a runtime expression; Motion IR is compile-time data (No-Escape).`,
            node.loc))
        }
      }
      return
    }

    if ((node.tag === 'Sequence' || node.tag === 'Parallel') && inMotion) {
      for (const child of node.children || []) {
        if (!child || typeof child !== 'object') continue
        if (child.type === 'element' && !MOTION_STEP_TAGS.has(child.tag)) {
          errors.push(createError('E_COMPILE_MISPLACED_TAG',
            `<${child.tag}> cannot be a child of <${node.tag}>; a motion group holds Animate/Sequence/Parallel only.`,
            child.loc))
        }
      }
      return
    }

    if (node.tag !== 'Motion') return

    // A motion is declared where the island declares things, never under runtime
    // control: the same line draws for islands.
    if (ancestors.some((tag: any) => ISLAND_FORBIDDEN_IN.has(tag))) {
      errors.push(createError('E_COMPILE_MISPLACED_TAG',
        `<Motion> cannot be declared inside <${ancestors.filter((tag: any) => ISLAND_FORBIDDEN_IN.has(tag)).pop()}>. Declare it beside the target, not under runtime control flow.`,
        node.loc))
    }

    const attrs = attrsOf(node)
    if (!String(attrs.target ?? '').trim()) {
      errors.push(createError('E_MOTION_NO_TARGET',
        '<Motion> requires an explicit target selector — motion never animates an implicit parent.',
        node.loc))
    }

    const enums = [
      ['scope', MOTION_SCOPES, ''],
      ['mode', MOTION_MODES, ''],
      ['strategy', MOTION_STRATEGIES, ''],
    ] as const
    for (const [name, allowed, ref] of enums) {
      if (attrs[name] !== undefined && !allowed.has(String(attrs[name]))) {
        errors.push(createError('E_MOTION_BAD_ATTRIBUTE',
          `<Motion> ${name} '${attrs[name]}' is outside the grammar; allowed: ${[...allowed].join(', ')} (${ref}).`,
          node.loc))
      }
    }
    if (attrs.easing !== undefined && !isMotionEasing(attrs.easing)) {
      errors.push(createError('E_MOTION_BAD_ATTRIBUTE',
        `<Motion> easing '${attrs.easing}' is not an Easing production.`,
        node.loc))
    }
    if (attrs.when !== undefined) {
      const trigger = analyzeMotionWhen(attrs.when)
      if ('reason' in trigger) {
        errors.push(createError('E_MOTION_UNANALYZABLE_WHEN', trigger.reason, node.loc))
      }
    }
    for (const [name, raw] of Object.entries<any>(attrs)) {
      if (typeof raw === 'string' && raw.includes('{{')) {
        errors.push(createError('E_MOTION_BAD_ATTRIBUTE',
          `<Motion> ${name}='${raw}' is a runtime expression; the timeline is compile-time data.`,
          node.loc))
      }
    }

    for (const child of node.children || []) {
      if (!child || typeof child !== 'object') continue
      if (child.type !== 'element') continue
      if (!MOTION_STEP_TAGS.has(child.tag)) {
        errors.push(createError('E_COMPILE_MISPLACED_TAG',
          `<${child.tag}> cannot be a child of <Motion>; the body is Animate/Sequence/Parallel only.`,
          child.loc))
      }
    }
  })

  return errors
}

/**
 * The catalog is closed: a tag that is neither LDT nor standard
 * HTML is an error, not an element the compiler guesses about. JSX-style values
 * (`width={10}`) are rejected for the same reason.
 *
 * The ONE miss worth naming: a PascalCase tag that is a cabin this file can inline.
 * `<Panel title="…">` is what a component-shaped habit writes, and the closed-catalog
 * sentence does not say a cabin is called BY NAME — so the message says it, and names the
 * call shape, when the compiler already knows the name (`options.cabins`). Without the set
 * it still says the shape, because "a cabin, not a tag" is true either way (project 09 F6).
 *
 * @param {Object} ast
 * @param {Object} [options={}]
 * @param {string[]} [options.cabins=[]] - Cabin names in the compiler's scope
 * @returns {Array<ValidationError>}
 */
export function checkTagCatalog(ast: any, options: { cabins?: string[]; warnings?: any[] } = {}) {
  const errors: any[] = []
  const warnings = options.warnings || []
  const knownCabins = new Set((options.cabins || []).map((name) => String(name)))

  observeAST(ast, (node: any) => {
    if (!isElement(node)) return

    // Author markup is HTML (lowercase) plus the closed LDT catalog (PascalCase):
    // a PascalCase tag outside the catalog is a component the compiler has no
    // rule for — the same reading as the conformance set's LDT validator.
    //
    // A tag that differs from a catalog name only by CASE is its own refusal (F19):
    // names are EXACT, and the old reading judged the capitalised spellings only, so
    // `<if cond="state.open">` compiled and shipped as an inert unknown element.
    if (!LDT_TAGS.has(node.tag)) {
      const intended = LDT_BY_LOWER.get(String(node.tag).toLowerCase())
      const spelling = String(node.tag)
      if (intended && !AUTHOR_HTML_NAMES.has(spelling)) {
        // An all-lowercase spelling is AUTHOR HTML by the catalogue's own rule (review C-01), so it COMPILES — with a warning that names the tag it may have meant.
        // A mixed or all-uppercase spelling is neither the tag nor meaningful markup, so it is
        // refused with the catalogue's spelling.
        const lowercase = spelling === spelling.toLowerCase()
        if (lowercase) {
          warnings.push(createError('W_COMPILE_TAG_CASE',
            `Tag '<${spelling}>' differs from the catalogue tag '<${intended}>' only by case. LDT ` +
            `names are exact, and a tag that starts with a lowercase letter is AUTHOR HTML — so this ` +
            `one is an element, never the tag. Write '<${intended}>' when you meant the tag ` +
            `.`,
            node.loc))
        } else {
          errors.push(createError('E_COMPILE_UNKNOWN_TAG',
            `Tag '<${spelling}>' is not a tag: LDT names are EXACT and capitalised, and the catalogue ` +
            `has '<${intended}>'. A mixed or all-uppercase spelling is neither the tag nor author ` +
            `markup — write '<${intended}>' when you meant the tag.`,
            node.loc))
        }
        return
      }
    }
    if (!LDT_TAGS.has(node.tag) && /^[A-Z]/.test(node.tag)) {
      // The count is DERIVED: it used to be hard-coded, so every catalog change left a
      // message naming a number that was no longer true.
      const cabin = knownCabins.has(node.tag)
        ? ` '${node.tag}' is a cabin in this project, and a cabin is inlined BY NAME.`
        : ' A cabin is inlined by name.'
      errors.push(createError('E_COMPILE_UNKNOWN_TAG',
        `Unknown tag '<${node.tag}>'. The LDT tag catalog is closed: ${LDT_TAGS.size} tags.` +
        `${cabin} Write \`<Cabin name="${node.tag}" … />\`.`,
        node.loc))
      return
    }

  })

  return errors
}

/**
 * The attributes whose value IS an expression slot: lowering compiles
 * them as an expression, so there is exactly one form to write and no text around it.
 *
 * A PLAIN attribute is text by contrast, and text may interpolate — `data-id="{{ state.id }}"`
 * is evaluated by the SSR writer's `exprOfText`, and the reference store ships it
 * (`ProductCard`), so treating the two families alike was the actual mistake.
 * @private
 */
export const EXPRESSION_SLOTS: Record<string, string[]> = {
  // `<Const expr>` is an expression slot for the SAME reason as `each`/`cond`: one
  // spelling, so `expr="{{ … }}"` is refused as a second one.
  Const: ['expr'],
  For: ['each', 'key'],
  If: ['cond'],
  Show: ['when'],
  Switch: ['value'],
  Case: ['match'],
  Await: ['src'],
  Html: ['value'],
  Text: ['value'],
  Motion: ['when', 'target'],
  Animate: ['to'],
}

/** @private */
const isExpressionSlot = (tag: any, name: any) => (EXPRESSION_SLOTS[tag] || []).includes(name)

/**
 * One attribute value, one spelling.
 *
 * The families are not the same, and collapsing them hid a bug in both directions:
 *
 *   - a `:`-binding IS an expression (`:width="state.width"`), so `{{ … }}` and `{ … }`
 *     are second spellings of a value it already carries;
 *   - an expression SLOT (`<For each>`, `<If cond>`, `<Switch value>`, …) is compiled as
 *     an expression too — same rule;
 *   - a PLAIN attribute is text. `{{ … }}` there is interpolation, not a wrapper, and
 *     `{ … }` alone is the JSX form the grammar refuses.
 *
 * A binding parses to `{ dynamic: true, value }` (parser.ts), so a check that only looks
 * at strings never saw one — which is how `:class="{{ state.tone }}"` stayed legal while
 * the same shape on a plain attribute was refused.
 *
 * It runs on the EXPANDED tree (index.ts), because a cabin body is inlined after the
 * author's-tree pass: a wrapped slot there would otherwise reach lowering, which is why
 * every lowering path carried its own `stripMustache` copy.
 * @param {Object} ast
 * @returns {Array<ValidationError>}
 */
export function checkAttributeValues(ast: any) {
  const errors: any[] = []

  observeAST(ast, (node: any) => {
    if (!isElement(node)) return

    for (const [name, raw] of Object.entries<any>(attrsOf(node))) {
      // `<Sandbox props=…>` is the ONE attribute whose value IS a JSON literal
      // (`props='{"theme":"dark"}'`): the brace shape is the grammar's
      // `json_literal`, not a JSX expression. Its content is checked in
      // checkSandboxRules (E_COMPILE_SANDBOX_PROPS), so a bad literal is still loud.
      if (node.tag === 'Sandbox' && name === 'props') continue
      const isBinding = name.startsWith(':')
      const value = isBinding && raw && typeof raw === 'object' ? raw.value : raw
      if (typeof value !== 'string') continue
      const trimmed = value.trim()
      if (!/^\{[\s\S]*\}$/.test(trimmed)) continue

      const wrapped = /^\{\{[\s\S]*\}\}$/.test(trimmed)
      const slot = isExpressionSlot(node.tag, name)

      if (isBinding) {
        // `:class` / `:style` DO take an object literal — that is their grammar (a set of conditional entries), not a JSX value — so only the wrapper is a
        // second spelling there.
        if (!wrapped && (name === ':class' || name === ':style')) continue
      } else if (slot) {
        // An expression slot has one form too — see below.
      } else if (wrapped) {
        // A PLAIN attribute is text: `data-id="{{ state.id }}"` is interpolation, which
        // the SSR writer evaluates with `exprOfText`. That is the documented text form,
        // not a second spelling of an expression, so it is legal.
        continue
      }

      const bare = wrapped ? trimmed.slice(2, -2).trim() : trimmed.slice(1, -1).trim()
      const fix = `${name}="${bare}"`
      const shape = wrapped ? `'{{ … }}'` : `'{ … }'`
      const where = isBinding ? 'binding' : 'attribute'
      const why = isBinding
        ? `a ':'-binding already IS the expression`
        : slot
          ? `'${name}' is compiled as an expression`
          : `a plain attribute is text, and '${shape}' alone is the JSX form`
      errors.push(createError('E_COMPILE_JSX_ATTR',
        `Tag '<${node.tag}>': ${where} '${name}=${value}' wraps the value in ${shape} — ${why}. ` +
        `Write ${fix}.`,
        node.loc))
    }
  })

  return errors
}

/**
 * Fragment is a compile-time internal tag and must not be imported/exported.
 * @param {Object} ast
 * @returns {Array<ValidationError>}
 */
export function checkFragmentUsage(ast: any) {
  const errors: any[] = []

  if (ast.imports && Array.isArray(ast.imports)) {
    for (const importNode of ast.imports) {
      if (importNode.name === 'Fragment' || importNode.source?.includes('Fragment')) {
        errors.push(createError('E_COMPILE_MISPLACED_TAG',
          'Fragment cannot be imported. It is a compile-time internal; use <div> or another element.',
          importNode.loc, { legacyCode: 'LOO-003' }))
      }
    }
  }

  if (ast.exports && Array.isArray(ast.exports)) {
    for (const exportNode of ast.exports) {
      if (exportNode.name === 'Fragment' || exportNode.value?.includes('Fragment')) {
        errors.push(createError('E_COMPILE_MISPLACED_TAG',
          'Fragment cannot be exported. Export a real component instead.',
          exportNode.loc, { legacyCode: 'LOO-003' }))
      }
    }
  }

  return errors
}

/**
 * A file is exactly ONE thing: an Island or a Cabin. Two roots used to resolve to
 * "Island wins, the Cabin is ignored" — a silently lost declaration.
 *
 * @param {Object} options
 * @param {boolean} [options.rootConflict] - From parseFileBlocks: both roots present
 * @returns {Array<ValidationError>}
 */
export function checkDualRoot(options: any = {}) {
  if (!options.rootConflict) return []
  return [createError('E_COMPILE_DUAL_ROOT',
    'The file declares both <Island> and <Cabin> at the root. A file is one or the other: declare the Cabin in its own.cabin.loomor and use it inside the island\'s <Template>.',
    null, {})]
}

/**
 * Cabin scripts must not access ctx.bridge (read-only template access is allowed, writes go through the host island's methods).
 * @param {Object} ast
 * @param {string} script
 * @returns {Array<ValidationError>}
 */
export function checkCabinBridgeAccess(_ast: any, script = '', options: any = {}) {
  const errors: any[] = []

  // Only a Cabin-rooted file is bound by Island's own script may
  // legitimately use ctx.bridge(...) — and islands routinely contain <Cabin> uses.
  // The flag must be an explicit `true`: `isCabin: undefined` used to run this
  // cabin-only rule, so a caller that did not know the file kind (validateASTStrict)
  // flagged every island's own ctx.bridge call.
  if (options.isCabin !== true) return errors

  if (script && script.includes('ctx.bridge')) {
    const regex = /ctx\.bridge/g
    let match
    while ((match = regex.exec(script)) !== null) {
      errors.push(createError('E_COMPILE_CABIN_BRIDGE_ACCESS',
        codedMessage('E_COMPILE_CABIN_BRIDGE_ACCESS'),
        { start: { line: 0, column: match.index, offset: match.index }, end: { line: 0, column: match.index + match[0].length, offset: match.index + match[0].length }, source: match[0] },
        { legacyCode: 'LOO-005' }))
    }
  }

  return errors
}

/**
 * A Cabin inside control flow must not contain an Island (declaration-site nesting).
 * @param {Object} ast
 * @returns {Array<ValidationError>}
 */
export function checkCabinIslandAccess(ast: any) {
  const errors: any[] = []

  observeAST(ast, (node: any, parentStack: any) => {
    if (node.type !== 'element' && node.type !== 1 && node.type !== 'cabin') return
    if (node.tag !== 'Cabin' && node.type !== 'cabin') return

    let insideForOrIf = false
    for (const parent of parentStack) {
      if (parent.tag === 'For' || parent.tag === 'If') { insideForOrIf = true; break }
    }

    if (insideForOrIf && hasIslandInChildren(node)) {
      errors.push(createError('E_COMPILE_NESTED_ISLAND',
        'A Cabin inside control flow must not contain an Island. Declaration-site nesting is forbidden.',
        node.loc, { legacyCode: 'LOO-006' }))
    }
  })

  return errors
}

function hasIslandInChildren(node: any) {
  if (!node.children || !Array.isArray(node.children)) return false
  for (const child of node.children) {
    if ((child.type === 'element' || child.type === 1) && child.tag === 'Island') return true
    if (hasIslandInChildren(child)) return true
  }
  return false
}

/**
 * Skip a JavaScript literal/comment starting at `index`.
 *
 * The sandbox check needs to know where a factory body ENDS, and brace counting
 * cannot do that inside a template literal or a comment. Returns the index just
 * after the literal, or -1 when the character there starts nothing special.
 * @private
 */
function skipJsLiteral(src: string, index: number): number {
  const ch = src[index]

  if (ch === '/' && src[index + 1] === '/') {
    const end = src.indexOf('\n', index)
    return end === -1 ? src.length : end + 1
  }
  if (ch === '/' && src[index + 1] === '*') {
    const end = src.indexOf('*/', index + 2)
    return end === -1 ? src.length : end + 2
  }
  if (ch === "'" || ch === '"') {
    let i = index + 1
    while (i < src.length) {
      if (src[i] === '\\') { i += 2; continue }
      if (src[i] === ch) return i + 1
      i++
    }
    return i
  }
  if (ch === '`') {
    let i = index + 1
    while (i < src.length) {
      if (src[i] === '\\') { i += 2; continue }
      if (src[i] === '`') return i + 1
      if (src[i] === '$' && src[i + 1] === '{') {
        const close = matchBracket(src, i + 1, '{', '}')
        if (close === -1) return src.length
        i = close + 1
        continue
      }
      i++
    }
    return i
  }
  return -1
}

/**
 * Index of the bracket that closes the one at `openIndex`, skipping literals.
 * @private
 */
function matchBracket(src: string, openIndex: number, open: string, close: string): number {
  if (src[openIndex] !== open) return -1
  let depth = 0
  for (let i = openIndex; i < src.length; i++) {
    const skipped = skipJsLiteral(src, i)
    if (skipped !== -1) { i = skipped - 1; continue }
    if (src[i] === open) depth++
    else if (src[i] === close) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * The argument-list spans of every `.mount(...)` call in the island script.
 *
 * forbids the CAPSULE from reaching `ctx.bridge`, not the island that
 * hosts it: the host is exactly where a bridge write belongs (an `io.onOutput`
 * listener is island code). The check therefore has to look inside the factory
 * handed to `mount`, and nowhere else — the old file-wide search rejected the
 * documented pattern of §6.1 and made every bridge-reading capsule island
 * uncompilable.
 *
 * @private
 */
function mountArgumentSpans(script: string): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  const call = /\.mount\s*\(/g
  let match
  while ((match = call.exec(script)) !== null) {
    const open = script.indexOf('(', match.index)
    const close = matchBracket(script, open, '(', ')')
    if (close === -1) break
    const body = script.slice(open + 1, close)
    // Only a call that actually receives a factory can hold capsule code. A
    // hand-rolled `mount(el)` with no factory is not a region at all.
    if (/=>|\bfunction\b/.test(body)) spans.push([open + 1, close])
    call.lastIndex = close
  }
  return spans
}

/**
 * Sandbox factories must not access ctx.bridge; the host island writes the bridge.
 * @param {Object} ast
 * @param {string} script
 * @returns {Array<ValidationError>}
 */
export function checkSandboxBridgeAccess(ast: any, script = '') {
  const errors: any[] = []

  let hasSandbox = false
  observeAST(ast, (node: any) => {
    if ((node.type === 'element' || node.type === 1) && node.tag === 'Sandbox') hasSandbox = true
  })

  if (hasSandbox && script && script.includes('ctx.bridge')) {
    const spans = mountArgumentSpans(script)
    const regex = /ctx\.bridge/g
    let match
    while ((match = regex.exec(script)) !== null) {
      const insideFactory = spans.some(([start, end]) => match!.index > start && match!.index < end)
      if (!insideFactory) continue
      errors.push(createError('E_COMPILE_SANDBOX_BRIDGE_ACCESS',
        'A sandbox factory cannot access ctx.bridge. Return the value through io.output and let the host island write the bridge.',
        { start: { line: 0, column: match.index, offset: match.index }, end: { line: 0, column: match.index + match[0].length, offset: match.index + match[0].length }, source: match[0] },
        { legacyCode: 'LOO-007' }))
    }
  }

  return errors
}

/** the closed profile enum of a capsule. @private */
const SANDBOX_PROFILES = new Set(['chart', 'editor', 'game', 'animation', 'generic'])

/**
 * Bodies that are BUILT AND DESTROYED at runtime. A capsule may not live in one:
 * its `dispose` is mandatory and a body that unmounts has no owner
 * for it — the listener/RAF leak the contract exists to prevent.
 * @private
 */
const SANDBOX_FORBIDDEN_ANCESTORS = new Set(['For', 'If', 'Switch', 'Case', 'Default', 'Await', 'Portal'])

/**
 * Tags that would cross the capsule's boundary: an island/cabin is a declaration
 * site of its own, and `<Portal>` moves DOM into the page shell — out of the
 * isolated root the capsule is.
 * @private
 */
const SANDBOX_FORBIDDEN_INSIDE = new Set(['Island', 'Portal', 'Sandbox'])

/**
 * the `<Sandbox>` tag's own rules: a name (unique in the island), the
 * closed profile enum, a JSON `props` literal, a stable position in the tree, and
 * nothing inside that would escape the capsule.
 *
 * Position matters because the compiler creates one capsule per host and wires its
 * disposal to the island's unmount; a body the reconciler rebuilds would leave
 * capsules behind. `<Show>` is deliberately allowed (it keeps its nodes), as are
 * `<ClientOnly>`, `<Fragment>`, `<ErrorBoundary>` and a `<Cabin>` use.
 * @param {Object} ast
 * @returns {Array<ValidationError>}
 */
export function checkSandboxRules(ast: any) {
  const errors: any[] = []
  const names = new Set<any>()

  observeAST(ast, (node: any, parentStack: any[]) => {
    if (node.type !== 'element' && node.type !== 1) return
    const ancestors = parentStack.map((parent: any) => parent.tag)

    if (ancestors.includes('Sandbox') && SANDBOX_FORBIDDEN_INSIDE.has(node.tag)) {
      errors.push(createError('E_COMPILE_SANDBOX_NESTED',
        `<${node.tag}> cannot live inside <Sandbox>: the capsule is an opaque boundary — Loomor primitives stop at its edge, and <Portal> would move its content out of the isolated root.`,
        node.loc))
      return
    }
    if (node.tag !== 'Sandbox') return

    const offender = [...ancestors].reverse().find((tag: any) => SANDBOX_FORBIDDEN_ANCESTORS.has(tag))
    if (offender) {
      errors.push(createError('E_COMPILE_SANDBOX_NESTED',
        `<Sandbox> cannot live inside <${offender}>: that body is built and destroyed at runtime, and a capsule's dispose has no owner there. Keep the capsule in a stable part of the island.`,
        node.loc))
    }

    const attrs = attrsOf(node)
    const name = String(attrs.name ?? '').trim()
    if (!name) {
      errors.push(createError('E_COMPILE_SANDBOX_NAME',
        '<Sandbox> requires a name: it is the key the island script uses to reach the capsule (ctx.sandbox(name)).',
        node.loc))
    } else if (names.has(name)) {
      errors.push(createError('E_COMPILE_SANDBOX_NAME',
        `<Sandbox name="${name}"> is declared twice in this island; a name identifies exactly one capsule.`,
        node.loc))
    } else {
      names.add(name)
    }

    if (attrs.profile !== undefined && !SANDBOX_PROFILES.has(String(attrs.profile))) {
      errors.push(createError('E_COMPILE_SANDBOX_PROFILE',
        `<Sandbox> profile '${attrs.profile}' is outside the closed enum; allowed: ${[...SANDBOX_PROFILES].join(', ')}.`,
        node.loc))
    }

    if (typeof attrs.props === 'string') {
      try {
        JSON.parse(attrs.props)
      } catch (error) {
        errors.push(createError('E_COMPILE_SANDBOX_PROPS',
          `<Sandbox props='${attrs.props}'> is not valid JSON. The attribute is the capsule's initial input as a JSON literal; use:props="<expression>" for a live value.`,
          node.loc))
      }
    }
  })

  return errors
}

/**
 * An island target is a NAME, not a projection.
 *
 * `data-loomor-target="feed-sentinel"` gives one element a handle the island's own
 * script queries, so the selector stops being `[data-testid="…"]` — a fixture whose
 * name a test owns. Three shapes are refused because each one breaks the selector
 * quietly instead of loudly:
 *
 *   - a `:`-binding (`:data-loomor-target="state.id"`): a handle identifies an element
 *     in the template, so it is authored once, not recomputed per frame;
 *   - an empty value;
 *   - a value with a quote, space or backslash — it is used inside `[attr="…"]`.
 *     Interpolation is allowed (a `<For>` body legitimately names each row); its
 *     literal runs are what get checked.
 * @param {Object} ast
 * @returns {Array<ValidationError>}
 */
export function checkIslandTargetAttrs(ast: any) {
  const errors: any[] = []

  observeAST(ast, (node: any) => {
    if (!isElement(node)) return

    for (const [name, raw] of Object.entries<any>(attrsOf(node))) {
      const isBinding = name === `:${ISLAND_TARGET_ATTR}`
      if (!isBinding && name !== ISLAND_TARGET_ATTR) continue

      if (isBinding) {
        errors.push(createError('E_COMPILE_ISLAND_TARGET',
          `'${name}' is a binding, but ${ISLAND_TARGET_ATTR} is a static name: it identifies this element for the island's own selectors, so it is authored once rather than computed. Write ${ISLAND_TARGET_ATTR}="feed-sentinel".`,
          node.loc))
        continue
      }

      const value = raw && typeof raw === 'object' ? raw.value : raw
      const text = typeof value === 'string' ? value.trim() : ''
      if (!text) {
        errors.push(createError('E_COMPILE_ISLAND_TARGET',
          `${ISLAND_TARGET_ATTR} is empty. It is the handle the island's script queries, so give it a name — ${ISLAND_TARGET_ATTR}="feed-sentinel".`,
          node.loc))
        continue
      }

      // Interpolated values are checked on their literal runs only: `line-{{ id }}` is
      // one token per row, which is exactly what a `<For>` body needs.
      const literal = hasInterpolation(text) ? text.replace(/\{\{[\s\S]*?\}\}/g, 'x') : text
      if (!ISLAND_TARGET_TOKEN.test(literal)) {
        errors.push(createError('E_COMPILE_ISLAND_TARGET',
          `${ISLAND_TARGET_ATTR}="${text}" is not a target name. The value lands inside a CSS attribute selector, so it is one identifier-shaped token — letters, digits, '-' and '_' — e.g. ${ISLAND_TARGET_ATTR}="feed-sentinel".`,
          node.loc))
      }
    }
  })

  return errors
}

/**
 * What an `<Image>` must say, and what it should.
 *
 * `<Image>` is the one catalogue tag whose purpose is a rendering property the browser
 * cannot recover later: the plan needs `width`/`height` (the intrinsic ratio is what
 * keeps the layout from jumping while the bytes arrive) and `alt` (a missing `alt` is
 * not "no name", it is a screen reader reading the file name). The docs claimed the
 * dimensions were required while nothing enforced them, so a tag that skipped both
 * shipped and nothing said so.
 *
 * Dimensions are an ERROR because the tag has no meaning without them — the plan is
 * the tag. `alt` is a WARNING: an image can be decorative, and an
 * author who writes `alt=""` deliberately has already answered; only an ABSENT `alt`
 * is the mistake, and it is not a page that cannot be served.
 *
 * A bound `:width`/`:height`/`:alt` counts as present: the value is computed, and this
 * pass has no value to judge.
 *
 * @param {object} ast - The authored tree (before lowering: `<Image>` is still there)
 * @param {Array} [warnings] - Sink for the non-fatal findings (host logs them)
 * @returns {Array} Dimension errors (fatal)
 * @public
 */
export function checkImageAttrs(ast: any, warnings: any[] = []) {
  const errors: any[] = []

  observeAST(ast, (node: any) => {
    if (!isElement(node) || node.tag !== 'Image') return
    const attrs = attrsOf(node)
    const present = (name: any) => attrs[name] !== undefined && attrs[name] !== null

    const missing: string[] = []
    if (!present('width') && !present(':width')) missing.push('width')
    if (!present('height') && !present(':height')) missing.push('height')
    if (missing.length > 0) {
      errors.push(createError('E_COMPILE_IMAGE_DIMENSIONS',
        `<Image> needs ${missing.join(' and ')} — the intrinsic ratio is the plan: it is ` +
        'what keeps the layout still while the bytes arrive, and the width is the candidate ' +
        'the generated srcset ladder is built from. Authored e.g. ' +
        '<Image src="/img/cover.svg" alt="…" width="1280" height="720">.',
        node.loc))
    }

    if (!present('alt') && !present(':alt')) {
      warnings.push(createError('W_COMPILE_IMAGE_ALT',
        '<Image> has no alt. A missing alt is not "no name": assistive tech reads the file ' +
        'name instead. Write alt="…" for a meaningful image, or alt="" for a decorative one.',
        node.loc))
    }
  })

  return errors
}

/**
 * A form that posts to nowhere.
 *
 * `<form method="post">` with no `action` submits to the CURRENT URL — the classic
 * progressive-enhancement move — and Loomor answers it with a 404, because a page is a
 * GET document: the framework serves no POST route for a page and has no server actions
 * in this version. The submission fails silently from the author's point of view (the
 * browser navigates to a 404), so the compiler says it once, as a warning, and the
 * recipe for each supported shape lives in the docs (`learn/forms`).
 *
 * A bound `:action` or `:method` is not judged: the value is computed, and this pass has
 * no value to read.
 *
 * @param {object} ast - The authored tree
 * @param {Array} [warnings] - Sink for the finding
 * @public
 */
export function checkFormAttrs(ast: any, warnings: any[] = []) {
  observeAST(ast, (node: any) => {
    if (!isElement(node)) return
    // `<Form native>` IS a raw form after lowering, so the rule has to see it here —
    // lowering runs after validation, and the warning is about the author's tag.
    const attrsPre = attrsOf(node)
    if (node.tag === 'Form' && !('native' in attrsPre)) return
    if (node.tag !== 'form' && node.tag !== 'Form') return
    const attrs = attrsOf(node)
    const method = attrs.method
    const methodText = String(method && typeof method === 'object' ? method.value ?? '' : method ?? '').trim().toLowerCase()
    if (methodText !== 'post') return
    if (attrs.action !== undefined || attrs[':action'] !== undefined) return
    warnings.push(createError('W_COMPILE_FORM_POST',
      '<form method="post"> has no action, so it submits to the current URL — and a Loomor ' +
      'page is a GET document: the POST has no route, so the submit 404s. Either drop ' +
      'method="post" (a GET form needs no client code), or post to a feature service\u2019s ' +
      'endpoint with an explicit action (learn/forms).',
      node.loc))
  })
  return warnings
}

/**
 * The declared-default keys that are NOT the empty paint, at every depth.
 *
 * The "empty paint" is what `undefined`, `null`, `false`, `0`, `''`, `[]` and `{}`
 * render as — the value a server with no snapshot produces. A default is worth
 * reporting only when it carries something a reader can SEE: the F5 measurement was
 * `{ blockId: 'b3' }`, where the browser painted the selected block and the server
 * painted "no block selected".
 *
 * The path is returned rather than a boolean so the warning can name the exact key
 * (`blockId`, not "state") — a finding that does not name the value sends the reader
 * back to the file the warning was about.
 * @private
 */
function nonEmptyKeys(value: any, prefix = '', out: string[] = []): string[] {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return out
  if (Array.isArray(value)) {
    if (value.length > 0) out.push(prefix || 'value')
    return out
  }
  if (typeof value === 'object') {
    for (const [key, entry] of Object.entries<any>(value)) {
      nonEmptyKeys(entry, prefix ? `${prefix}.${key}` : key, out)
    }
    return out
  }
  out.push(prefix || 'value')
  return out
}

/**
 * A template that reads a home with NO record (`record: 'none'`) whose declared defaults
 * are not the empty paint.
 *
 * The server renders every island from a map of SNAPSHOTS (`codegen-ssr.ts :: __b`), and
 * NO RECORD FILE stands in for a `record: 'none'` home — its record is the caller's (a visitor's session), so the model withholds the file. What the map holds
 * instead is what the home DECLARES: `cli/projectModel.ts :: buildSnapshots` seeds it from
 * each live bridge's own `get()`, and a bridge created with its declared `state` answers
 * exactly that. So the first paint is not empty — it STATES THE DECLARED DEFAULTS AS FACT,
 * and the browser replaces them when the owner's record arrives: a divergence measured
 * from both sides on a field project (its `blockEditor` manifest carried the declared
 * `{ blockId: 'b3' }`, while the browser painted the owner's state), and the parity pass is
 * the only gate that can see it, because both arms are valid markup.
 *
 * Two facts are named because they are different: the READ (`bridge.<id>.<key>`, which the
 * template wrote) and the home's non-empty default keys (which decide whether the first
 * paint is a claim). The judgment is per HOME — a template may read a key whose own
 * default IS the empty paint while a SIBLING key is not — so a message that named the
 * home's first non-empty key instead of the read path pointed the reader at a key the
 * page never writes.
 *
 * The finding is a WARNING, not an error: the split is legal (the visitor's first write
 * supplies the rest), and the value that makes it correct — the empty default, or a home
 * with a record — is the author's to choose (03 R3). The host passes the homes it knows
 * (`options.recordlessHomes`); a host that passes nothing gets nothing, which keeps every
 * existing caller's output byte-identical.
 *
 * @param {string} template - The authored TEMPLATE text (a script read is not a paint)
 * @param {object} homes - `record: 'none'` home id → the defaults it DECLARES
 * @param {Array} [warnings] - Sink for the finding
 * @public
 */
export function checkRecordlessBridgeReads(template: any, homes: any, warnings: any[] = []) {
  if (!homes || typeof homes !== 'object') return warnings
  const reported = new Set<string>()
  for (const { id, key } of templateBridgeRefs(template)) {
    if (!(id in homes)) continue
    // One finding per READ, not per repetition: a template that reads a key twice made
    // one read, and the home's defaults are the same answer both times.
    const read = `${id}.${key}`
    if (reported.has(read)) continue
    reported.add(read)
    const keys = nonEmptyKeys(homes[id])
    // The empty paint is the fix, so a home that declares nothing else says nothing here.
    if (keys.length === 0) continue
    // No node loc: the read is template TEXT, and the whole template is the site — a
    // line number picked out of the template would be the one this pass did not read.
    warnings.push(createError('W_COMPILE_RECORDLESS_DEFAULT',
      codedMessage('W_COMPILE_RECORDLESS_DEFAULT', {
        bridge: id,
        key,
        keys: keys.map((path) => `\`${path}\``).join(', '),
      }), null))
  }
  return warnings
}

/**
 * `<Form>` and `<Field>` — the contract of the two form tags.
 *
 * They are validated as AUTHORED (lowering happens later, so the rules are about the
 * tag's own vocabulary, not about the `<form>`/`<input>` it becomes):
 *
 *   - `<Form>` needs `submit` — a LITERAL handler name, because the event pass binds it
 *     by name at compile time — unless it is `native` (the escape hatch straight to the
 *     platform). `submit` and a hand-written `@submit` are one owner too many; the tag
 *     would silently win over the author's own handler.
 *   - `<Field>` needs `name`: it is BOTH the DOM name the browser sends and the state
 *     key the writer writes, and `type="file"` cannot be bound to state at all (the
 *     value is a FileList the platform hands to the submission, not to a proxy).
 *   - One owner per binding, on both tags: `<Field>` synthesizes its `@input`, so an
 *     authored `@input` or `:write` is refused instead of replaced (a lost write is
 *     silent data loss), which mirrors `<Form>`'s one-owner rule for `@submit`.
 *   - Neither tag may hide its owner: a `<Form>` inside a `<Form>` is not a shape HTML
 *     supports, and a `<Field>` owned by a cabin would write a host state key that
 *     nothing declared (a cabin receives props and hands events up).
 *
 * `__field` is the compiler-owned writer the tag binds to. A project that declares a
 * handler of that name would have it silently replaced by the injected one, so the
 * collision is refused instead.
 *
 * @param {object} ast - The AUTHORED tree (before lowering)
 * @param {string} [script] - The island's script, for the reserved-name check
 * @returns {Array<ValidationError>}
 */
export function checkFormTagAttrs(ast: any, script = '') {
  const errors: any[] = []
  const declaresWriter = /(?:^|[^\w$.])__field\s*[:(]/.test(String(script || ''))

  observeAST(ast, (node: any, parentStack: any) => {
    if (!isElement(node)) return
    // A form cannot contain a form. The platform has no nesting rule for it: the parser
    // closes the outer form at the inner tag, so the controls the author drew inside the
    // outer one stop being its controls — the submission silently shrinks instead of
    // failing. Refused on the AUTHORED tag in either direction, because `<Form>` and
    // `<form>` are the same element once lowering is done.
    const nested = (parentStack || []).some((parent: any) => parent.tag === 'Form' || parent.tag === 'form')
    if (nested && (node.tag === 'Form' || node.tag === 'form')) {
      errors.push(createError('E_COMPILE_FORM_NESTED',
        'A form cannot be nested inside another <Form>/<form>: HTML has no nested forms, so ' +
        'the browser closes the outer one at the inner tag and the submitted controls are ' +
        'not the ones you drew. Move the inner form out, or make it a `<Form native>` with ' +
        'its own `action`.',
        node.loc))
    }

    if (node.tag === 'Form') {
      const attrs = attrsOf(node)
      const native = 'native' in attrs
      const submit = attrs.submit
      const literal = submit === undefined ? '' : String(typeof submit === 'object' ? submit.value ?? '' : submit).trim()

      if (attrs[':submit'] !== undefined) {
        errors.push(createError('E_COMPILE_FORM_SUBMIT',
          '<Form> cannot take `:submit`: the event pass binds the handler by NAME at compile ' +
          'time (the same rule as `<Motion target>`), so the value must be a literal handler ' +
          'name — `submit="subscribe"`.',
          node.loc))
      }
      if (native && submit !== undefined) {
        errors.push(createError('E_COMPILE_FORM_SUBMIT',
          '<Form native> renders the platform form and synthesizes no event, so `submit` has ' +
          'no reader. Drop `native` to bind a handler, or drop `submit` to keep the native ' +
          'form.',
          node.loc))
      }
      if (!native && submit === undefined && attrs[':submit'] === undefined) {
        errors.push(createError('E_COMPILE_FORM_SUBMIT',
          '<Form> needs `submit="<handler>"` (or `native`). The handler is what keeps the ' +
          'submit from reloading the page — a `<Form>` without one is a native form with the ' +
          'tag’s spelling, which is exactly what `native` names.',
          node.loc))
      }
      if (submit !== undefined && !/^[A-Za-z_$][\w$]*$/.test(literal)) {
        errors.push(createError('E_COMPILE_FORM_SUBMIT',
          `<Form submit="${literal}"> is not a handler name. Write the bare identifier that ` +
          'names a handler in the island’s Script — no call, no arguments.',
          node.loc))
      }
      if (submit !== undefined && Object.keys(attrs).some((key) => key === '@submit')) {
        errors.push(createError('E_COMPILE_FORM_SUBMIT',
          '<Form> has both `submit` and `@submit`: one owner per event. Keep `submit="<handler>"` ' +
          'and let the tag synthesize the prevented binding, or write a raw `<form @submit.prevent>`.',
          node.loc))
      }
    }

    if (node.tag === 'Field') {
      const attrs = attrsOf(node)
      // A cabin is stateless: it receives props and hands events to the
      // host, so a field OWNED by a cabin would write a `state.<name>` of the host island
      // that nothing declared — the same hidden-neighbour rule that refuses `ctx.bridge`
      // in a cabin script. A field the CALLER projects through a `<Slot>` is the island's
      // and stays legal: expansion marks the cabin's own nodes only (expand-cabins).
      if (node._cabinOwner) {
        errors.push(createError('E_COMPILE_CABIN_FIELD_ACCESS',
          `<Field> is owned by cabin '${String(node._cabinOwner)}', but a cabin has no state: the ` +
          'field would write a key of the host island that nothing declared. Put the field in ' +
          'the island and project it into the cabin with a `<Slot>`, or pass its value/binding ' +
          'down as props.',
          node.loc))
      }
      // One writer per field, the same rule `<Form submit>` already enforces for the
      // submit event: the tag synthesizes `@input`, so an authored one is silently
      // replaced today. Refused rather than swallowed — a lost write is silent data loss.
      const authoredInput = Object.keys(attrs).some((key) => key === '@input' || key.startsWith('@input.'))
      if (authoredInput) {
        errors.push(createError('E_COMPILE_FIELD_WRITE',
          '<Field> already binds its `@input` to the compiler’s writer, so an authored `@input` ' +
          'would be silently replaced. Take the write back with `write=\"handlers.x($event)\"` — ' +
          'one writer per field.',
          node.loc))
      }
      if (attrs[':write'] !== undefined) {
        errors.push(createError('E_COMPILE_FIELD_WRITE',
          '<Field> cannot take `:write`: the event binding is an expression the compiler splices ' +
          'at compile time, so it must be a literal (the same rule as `<Form :submit>`). Write ' +
          '`write=\"handlers.x($event)\"`.',
          node.loc))
      }
      const name = attrs.name === undefined ? '' : String(typeof attrs.name === 'object' ? attrs.name.value ?? '' : attrs.name).trim()
      if (attrs[':name'] !== undefined || !name) {
        errors.push(createError('E_COMPILE_FIELD_NAME',
          '<Field> needs a literal `name`. It is two things at once — the DOM name the browser ' +
          'sends and the state key the writer writes — so it cannot be computed.',
          node.loc))
      } else if (!/^[A-Za-z_$][\w$]*$/.test(name)) {
        errors.push(createError('E_COMPILE_FIELD_NAME',
          `<Field name="${name}"> is not an identifier-shaped key: a state key is read as ` +
          '`state.' + name + '`, which this name cannot be.',
          node.loc))
      }
      const state = attrs.state === undefined ? '' : String(typeof attrs.state === 'object' ? attrs.state.value ?? '' : attrs.state).trim()
      if (state && !/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(state)) {
        errors.push(createError('E_COMPILE_FIELD_NAME',
          `<Field state="${state}"> must be a dotted path of identifiers (form, form.contact), ` +
          'because it is read as `state.<state>.<name>`.',
          node.loc))
      }

      const type = String(typeof attrs.type === 'object' ? attrs.type.value ?? '' : attrs.type ?? 'text').trim().toLowerCase()
      if (type === 'file') {
        errors.push(createError('E_COMPILE_FIELD_TYPE',
          '<Field type="file"> cannot be bound: a file input’s value is a FileList that only ' +
          'the submission reads, not a value a state proxy can hold. Write a native ' +
          '`<form enctype="multipart/form-data">` and read `FormData` in the service.',
          node.loc))
      }
      if (type === 'radio' && attrs.value === undefined) {
        errors.push(createError('E_COMPILE_FIELD_TYPE',
          '<Field type="radio"> needs a literal `value`: a radio group’s state is ONE key, and ' +
          'each button is checked when `state.<name>` equals its own value.',
          node.loc))
      }
    }
  })

  // Only a template the compiler writes for is refused: a project may keep a `__field`
  // of its own in an island that never asks for the injected one — either because it
  // has no `<Field>`, or because every field overrides the write with `write="…"`.
  if (declaresWriter) {
    let usesInjectedWriter = false
    observeAST(ast, (node: any) => {
      if (!isElement(node) || node.tag !== 'Field') return
      const attrs = attrsOf(node)
      if (attrs.write === undefined && attrs[':write'] === undefined) usesInjectedWriter = true
    })
    if (usesInjectedWriter) {
      errors.push(createError('E_COMPILE_FIELD_NAME',
        "'__field' is the compiler-owned writer `<Field>` binds to, and this island declares a " +
        'handler of that name. Rename it — the injected writer would replace the authored one.',
        undefined))
    }
  }

  return errors
}

/**
 * The `data-loomor-*` namespace has two owners, and a template may only use its own half.
 *
 * `compiler/markerAttrs.ts` files every name under `COMPILER_ATTRS` (codegen writes it:
 * element handles, item identity, capsule hosts) or `AUTHOR_ATTRS` (a project writes it:
 * `target`, `host`, layout names, page modes). Authoring a compiler-owned name does not
 * fail loudly at runtime — the reconciler overwrites it, or finds an element whose
 * `data-loomor-item` disagrees with its key — so it is refused at compile time instead.
 *
 * `data-loomor-id` and `data-loomor-props` are the marker's own business and never appear
 * in an island template; `MARKER_ATTRS` covers them, and the injector validates a page
 * marker itself.
 * @param {Object} ast
 * @returns {Array<ValidationError>}
 */
export function checkReservedAttrs(ast: any) {
  const errors: any[] = []

  observeAST(ast, (node: any) => {
    if (!isElement(node)) return

    for (const name of Object.keys(attrsOf(node))) {
      const plain = name.startsWith(':') ? name.slice(1) : name
      if (!COMPILER_ATTRS.has(plain)) continue
      // An author-writable spelling of the same word is a different attribute; nothing
      // in the two sets overlaps today, and this keeps a future rename from splitting.
      if (AUTHOR_ATTRS.has(plain)) continue
      errors.push(createError('E_COMPILE_RESERVED_ATTR',
        `'${plain}' is written by the compiler, not by a template (compiler/markerAttrs.ts COMPILER_ATTRS). Use data-loomor-target to name an element for the island's own selectors — a compiler-owned attribute is overwritten on mount or breaks the reconciler's item identity.`,
        node.loc))
    }
  })

  return errors
}

/**
 * Islands must be defined with defineIsland().
 * @param {string} script
 * @returns {Array<ValidationError>}
 */
export function checkDefineIsland(script = '') {
  if (script && !script.includes('defineIsland')) {
    return [createError('E_COMPILE_MISSING_DEFINE_ISLAND',
      'Islands must be defined with defineIsland(), e.g. defineIsland({ bridges: ["cart"], ... }) — ' +
      'the name lives on the root tag alone, so the script never repeats it.',
      { start: { line: 0, column: 0, offset: 0 }, end: { line: 0, column: 0, offset: 0 }, source: '' },
      { legacyCode: 'LOO-010' })]
  }
  return []
}

/**
 * Creates a validation error record.
 * @param {string} code - Normative error code (E_*)
 * @param {string} message - English message
 * @param {Object} loc - Source location
 * @param {{legacyCode?: string}} [extra]
 * @returns {ValidationError}
 */
export function createError(code: any, message: any, loc: any, extra: any = {}) {
  return {
    code,
    legacyCode: extra.legacyCode || null,
    message,
    file: null, // filled by the pipeline
    // Both loc shapes this receives (a parser position, a range) — see `parser.ts ::
    // lineOf`. Reading `loc.start.line` alone made every node error line 0 (project 09 F3).
    line: lineOf(loc),
    column: columnOf(loc),
    loc: loc || { start: { line: 0, column: 0, offset: 0 }, end: { line: 0, column: 0, offset: 0 }, source: '' },
  }
}

/**
 * Full strict validation — runs every check and throws on any error.
 * @param {Object} options
 * @throws {Error} listing every violation
 */
export function validateASTStrict({ ast, script = '', filePath = '', isCabin = false }: any) {
  // Warnings are collected but not fatal here: this aggregate entry point exists to
  // REFUSE a bad tree, and "a decorative image has no alt" is not that.
  const warnings: any[] = []
  const allErrors = [
    ...checkIslandControlFlow(ast),
    ...checkDeclarationSiteNesting(ast),
    ...checkLdtStructure(ast, { isCabin, script }),
    ...checkTagCatalog(ast),
    ...checkFragmentUsage(ast),
    ...checkCabinBridgeAccess(ast, script),
    ...checkCabinIslandAccess(ast),
    ...checkSandboxBridgeAccess(ast, script),
    ...checkSandboxRules(ast),
    ...checkIslandTargetAttrs(ast),
    ...checkReservedAttrs(ast),
    ...checkImageAttrs(ast),
    ...checkFormAttrs(ast, warnings),
    ...checkDefineIsland(script),
  ]

  if (filePath) allErrors.forEach((error) => { error.file = filePath })

  if (allErrors.length > 0) {
    const errorMessages = allErrors
      .map((e) => `[${e.code}${e.legacyCode ? `/${e.legacyCode}` : ''}] ${e.message} (${e.file || 'unknown'}:${e.line}:${e.column})`)
      .join('\n')
    throw new Error(`Validation failed:\n${errorMessages}`)
  }
}

/**
 * @typedef {Object} ValidationError
 * @property {string} code - Normative error code (E_*)
 * @property {string|null} legacyCode - Old LOO-* id (transition alias)
 * @property {string} message - English message
 * @property {string|null} file
 * @property {number} line
 * @property {number} column
 * @property {Object} loc
 */
