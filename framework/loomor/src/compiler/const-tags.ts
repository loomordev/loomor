// `<Const>` — a name for an expression, at the point of use.
//
// The gap it fills is the one neither `state` nor `computed` can reach: a value derived
// from TEMPLATE-LOCAL scope. A `<For>` body sees its row through `new Function('row', …)`
// (codegen-updates.ts), and `computed` lives at island scope, so before this tag the only
// ways to name `row.price * row.qty` were to repeat it at every use or to write it into
// state — a WRITE, for a derived value.
//
// What it is: a compile-time alias. The declaration is removed from the tree and every
// read inside its scope is replaced by the expression, so nothing new reaches SSR, mount,
// the update registry, the item applier or hydration. That is also why the output of a
// template with `<Const>` is byte-identical to the same template written inline — the
// acceptance suite asserts exactly that (the const-tag suite).
//
// What it is NOT: a value cell. It is evaluated per use, so it must be pure (the computed
// purity list, plus `handlers.*`, which is a write). A heavy value belongs in `computed`.
//
// Scope: a declaration is visible from its own position to the end of its
// container — the `<Template>` root, an element, a control-flow body/arm, a loop body.
// Not above it, not before it, not outside it. Four refusals are raised here rather than
// left to a runtime ReferenceError: a read above the declaration (R7), a parent-scope
// expression that reads a row name (R3), a name that is reserved/duplicate/shadowing
// (R5/R6), and an impure expression.
import { createError, EXPRESSION_SLOTS, RESERVED_NAMES, KEYWORDS, IDENTIFIER_NAME as IDENTIFIER, isDeclarableConstName } from './validator.js'
import { replaceMustache } from './mustache.js'
import { codedMessage } from './codedError.js'

// What a declaration may not be called — `RESERVED_NAMES`/`KEYWORDS` — lives in
// `validator.ts` because a `<For>` alias is refused with the same lists (E_COMPILE_FOR_ALIAS):
// both names become parameters of the same generated evaluator.

/**
 * Side effects are not a value.
 *
 * The list is `validateComputedPurity`'s, because a `<Const>` is a computed that lives in
 * the template instead of the island: same purity, same reasons. `handlers.*` is added
 * because calling one is a write, and `getBridge` because a bridge lookup inside an
 * expression is a second way to leave the tree.
 * @private
 */
const IMPURE_PATTERNS = [
  { pattern: /\bawait\b/, name: 'await' },
  { pattern: /\bfetch\s*\(/, name: 'fetch()' },
  { pattern: /\blocalStorage\b/, name: 'localStorage' },
  { pattern: /\bsessionStorage\b/, name: 'sessionStorage' },
  { pattern: /\bsetTimeout\s*\(/, name: 'setTimeout()' },
  { pattern: /\bsetInterval\s*\(/, name: 'setInterval()' },
  { pattern: /\.then\s*\(/, name: 'Promise.then()' },
  { pattern: /\bconsole\.(log|warn|error)\s*\(/, name: 'console.*' },
  { pattern: /\bhandlers\s*[.[]/, name: 'handlers.*' },
  { pattern: /(?<![\w$.])getBridge\s*\(/, name: 'getBridge()' },
]

/** Attribute spellings that are expressions only when the tag's slot says so (see below). */
const STATIC_SLOTS = new Set(['Motion.target', 'Animate.to'])

const IDENT_CHAR = /[\w$]/
const IDENT_START = /[A-Za-z_$]/

export interface ConstPassResult {
  /** Validation-shaped findings; the caller decides whether they fail the compile. */
  errors: any[]
  /** How many declarations were consumed (for callers that report compile stats). */
  count: number
}

/** Is this an element node (the parser emits `type: 'element'`, older nodes `1`)? */
function isElement(node: any) {
  return !!node && (node.type === 'element' || node.type === 1) && typeof node.tag === 'string'
}

/** The attribute map, whatever shape the node carries. */
function attrsOf(node: any): Record<string, any> {
  return node.attrs && typeof node.attrs === 'object' ? node.attrs : {}
}

/** Index just past a quoted string (or template literal body) that starts at `start`. */
function skipQuoted(expr: string, start: number) {
  const quote = expr[start]
  let i = start + 1
  while (i < expr.length) {
    if (expr[i] === '\\') { i += 2; continue }
    if (expr[i] === quote) return i + 1
    i++
  }
  return expr.length
}

/** Index of the `}` that closes the `{` at `open` (quotes and nesting respected). */
function closingBrace(expr: string, open: number) {
  let depth = 0
  let i = open
  while (i < expr.length) {
    const ch = expr[i]
    if (ch === '"' || ch === "'" || ch === '`') { i = skipQuoted(expr, i); continue }
    if (ch === '{') depth++
    else if (ch === '}') { depth--; if (depth === 0) return i }
    i++
  }
  return expr.length
}

/** The previous character that is not whitespace, or '' at the start. */
function before(expr: string, index: number) {
  let i = index - 1
  while (i >= 0 && /\s/.test(expr[i])) i--
  return i >= 0 ? expr[i] : ''
}

/** The next character that is not whitespace, or '' at the end. */
function after(expr: string, index: number) {
  let i = index
  while (i < expr.length && /\s/.test(expr[i])) i++
  return i < expr.length ? expr[i] : ''
}

/**
 * Rewrite a template literal, keeping its raw text untouched and recursing into `${…}`.
 * @private
 */
function rewriteTemplate(expr: string, start: number, scope: Map<string, string>, onRead: (name: string) => void) {
  let i = start + 1
  let out = '`'
  while (i < expr.length && expr[i] !== '`') {
    if (expr[i] === '\\') { out += expr.slice(i, i + 2); i += 2; continue }
    if (expr[i] === '$' && expr[i + 1] === '{') {
      const close = closingBrace(expr, i + 1)
      out += '${' + rewriteExpression(expr.slice(i + 2, close), scope, onRead) + '}'
      i = close + 1
      continue
    }
    out += expr[i]
    i++
  }
  return { text: out + '`', end: i + 1 }
}

/**
 * Replace every READ of a bound name in one expression, leaving everything else byte for
 * byte: string contents, template-literal text, property accesses (`row.total`), object
 * keys (`{ total: 1 }`) and the declaration's own name are not reads of a const.
 *
 * `onRead` is called for a free identifier that is not bound — that is how R3/R7 are
 * found, without a second pass over the tree.
 */
export function rewriteExpression(expr: string, scope: Map<string, string>, onRead: (name: string) => void = () => {}): string {
  let out = ''
  let i = 0
  while (i < expr.length) {
    const ch = expr[i]

    if (ch === '"' || ch === "'") {
      const end = skipQuoted(expr, i)
      out += expr.slice(i, end)
      i = end
      continue
    }

    if (ch === '`') {
      const template = rewriteTemplate(expr, i, scope, onRead)
      out += template.text
      i = template.end
      continue
    }

    if (IDENT_START.test(ch)) {
      let j = i + 1
      while (j < expr.length && IDENT_CHAR.test(expr[j])) j++
      const name = expr.slice(i, j)
      // `a.total` — a member name, not a read. A shorthand `{ total }` IS a read and
      // must survive as one, which is why the key test needs a `:` after it as well.
      const member = before(expr, i) === '.'
      const key = (before(expr, i) === '{' || before(expr, i) === ',') && after(expr, j) === ':'
      if (!member && !key && scope.has(name)) {
        out += `(${scope.get(name)})`
      } else {
        if (!member && !key) onRead(name)
        out += name
      }
      i = j
      continue
    }

    out += ch
    i++
  }
  return out
}

/** Rewrite a piece of TEXT: only what is inside `{{ … }}` is an expression. */
export function rewriteText(text: string, scope: Map<string, string>, onRead: (name: string) => void = () => {}) {
  if (!text || !text.includes('{{')) return text
  return replaceMustache(text, (_match, expression) => `{{ ${rewriteExpression(expression, scope, onRead)} }}`)
}

/** The first impurity in an expression, or null. @private */
function impurityOf(expr: string) {
  for (const { pattern, name } of IMPURE_PATTERNS) {
    if (pattern.test(expr)) return name
  }
  return null
}

/** `name` and `expr` of a `<Const>`, plus any attribute it is not allowed to carry. @private */
function readConst(node: any) {
  const attrs = attrsOf(node)
  const allowed = new Set(['name', 'expr'])
  const extra = Object.keys(attrs).filter((key) => !allowed.has(key))
  const name = typeof attrs.name === 'string' ? attrs.name.trim() : null
  const expr = typeof attrs.expr === 'string' ? attrs.expr.trim() : null
  return { name, expr, extra }
}

/** One node's attributes: bindings, events, expression slots and text interpolation. */
function rewriteNode(node: any, scope: Map<string, string>, onRead: (name: string) => void) {
  const attrs = attrsOf(node)
  for (const [name, raw] of Object.entries<any>(attrs)) {
    if (raw && typeof raw === 'object') {
      if (raw.event) {
        if (typeof raw.handler === 'string' && raw.handler) {
          raw.handler = rewriteExpression(raw.handler, scope, onRead)
        }
        continue
      }
      if (typeof raw.value === 'string') {
        // `:attr` is an expression as a whole (`{ on: state.on }` included).
        raw.value = rewriteExpression(raw.value, scope, onRead)
        continue
      }
      continue
    }
    if (typeof raw !== 'string') continue
    const slot = (EXPRESSION_SLOTS[node.tag] || []).includes(name) && !STATIC_SLOTS.has(`${node.tag}.${name}`)
    if (slot) {
      attrs[name] = rewriteExpression(raw, scope, onRead)
      continue
    }
    // A plain attribute is text: interpolate, never re-read as an expression.
    if (raw.includes('{{')) attrs[name] = rewriteText(raw, scope, onRead)
  }
}

/**
 * Consume every `<Const>` in the tree: validate it, remove it, and substitute its name at
 * each read inside its scope. Mutates `ast`; returns the findings.
 *
 * Runs after `<Cabin>` expansion (so a declaration inside a cabin body is judged in the
 * tree that actually renders) and before lowering/codegen, which is what keeps SSR,
 * mount, updates, the item applier and hydration free of a second declaration mechanism.
 */
export function applyConstTags(ast: any): ConstPassResult {
  const errors: any[] = []
  const seen = new Set<string>()
  let count = 0

  /** One finding per (code, subject): a repeated read must not turn into ten errors. */
  const report = (code: string, message: string, loc: any, subject: string) => {
    const key = `${code}:${subject}`
    if (seen.has(key)) return
    seen.add(key)
    errors.push(createError(code, message, loc))
  }

  /**
   * `outerAbove` carries the ANCESTOR containers' "used above its declaration" check:
   * a read inside a nested element is still below the point where an ancestor container
   * will declare a name, so R7 has to reach down. R3 deliberately does NOT travel: a
   * read inside a loop body is judged by the loop's own scope, and re-judging it in the
   * parent would report every legitimate `row.price` as "outside the loop".
   */
  const walk = (
    container: any,
    visible: Map<string, string>,
    aliases: Set<string>,
    outerAbove: (name: string, node: any) => void = () => {},
  ) => {
    const children: any[] = Array.isArray(container.children) ? container.children : []

    // What this container declares, and which row names its loops introduce: both are
    // needed BEFORE the first child is visited, because R6 (duplicate/shadowing) and
    // R7 (read above the declaration) are about the container, not the child order.
    const declaredHere = new Map<string, any>()
    const aliasesHere = new Set<string>()
    for (const child of children) {
      if (!isElement(child)) continue
      const attrs = attrsOf(child)
      if (child.tag === 'For' && typeof attrs.as === 'string' && attrs.as) aliasesHere.add(attrs.as)
      if (child.tag !== 'Const') continue
      const name = typeof attrs.name === 'string' ? attrs.name.trim() : null
      // Only a name that COULD be declared counts here: `name="state"` never enters the
      // scope (it is refused as reserved), so it must not turn every `state.x` read above
      // it into a false "above the declaration".
      if (isDeclarableConstName(name) && !declaredHere.has(name)) {
        declaredHere.set(name, child)
      }
    }

    const active = new Map(visible)
    const declaredSoFar = new Set<string>()

    // R7 — this container's own name, read before its declaration. A visible row name is
    // a legitimate read: the loop this container sits in IS its scope, so `row.price` is
    // not "above a declaration", even next to a (refused) `<Const name="row">`.
    const above = (name: string, node: any) => {
      if (declaredHere.has(name) && !declaredSoFar.has(name) && !aliases.has(name)) {
        report('E_COMPILE_CONST_SCOPE',
          `'${name}' is read above its '<Const>' declaration. A name is visible from the declaration to the end of its container — move the declaration up, or the read down.`,
          node?.loc, `above:${name}`)
      }
      outerAbove(name, node)
    }

    // R3 belongs to the rewrite this container performs itself: a `<Const>` here whose
    // expression reads a row introduced by a `<For>` here is outside that row's life.
    const onRead = (name: string, node: any) => {
      above(name, node)
      if (aliasesHere.has(name) && !aliases.has(name)) {
        report('E_COMPILE_CONST_SCOPE',
          `'${name}' is a <For> row name, and this <Const> sits OUTSIDE that loop. A row exists only inside the loop body, so declare the value there.`,
          node?.loc, `outside-loop:${name}`)
      }
    }

    const kept: any[] = []
    for (const child of children) {
      if (isElement(child) && child.tag === 'Const') {
        count++
        const { name, expr, extra } = readConst(child)

        for (const attribute of extra) {
          report('E_COMPILE_CONST_ATTR',
            `'<Const>' takes 'name' and 'expr' only; '${attribute}' has no meaning here. The attribute list is closed — a silently ignored attribute is worse than an error.`,
            child.loc, `attr:${attribute}`)
        }
        if (Array.isArray(child.children) && child.children.length > 0) {
          report('E_COMPILE_CONST_ATTR',
            `'<Const>' is an empty declaration: it names a value, it does not contain markup. Write '<Const name="…" expr="…" />' and render the value where it is used.`,
            child.loc, 'children')
        }
        if (!name || !expr) {
          report('E_COMPILE_CONST_ATTR',
            `'<Const>' needs both 'name' and 'expr' (got ${name ? `name="${name}"` : 'no name'}${expr ? `, expr="${expr}"` : ', no expr'}).`,
            child.loc, 'required')
        }

        if (name && expr) {
          if (!IDENTIFIER.test(name)) {
            report('E_COMPILE_CONST_NAME',
              `'${name}' is not an identifier: a <Const> name is read as a bare name in expressions.`,
              child.loc, `invalid:${name}`)
          } else if (RESERVED_NAMES.has(name) || KEYWORDS.has(name)) {
            report('E_COMPILE_CONST_NAME',
              `'${name}' is reserved: '${name}' already means something in every expression, so a declaration would shadow it.`,
              child.loc, `reserved:${name}`)
          } else if (active.has(name)) {
            report('E_COMPILE_CONST_NAME',
              `'${name}' is already declared in this scope. One name, one meaning — a later read must not have to guess which declaration it sees.`,
              child.loc, `duplicate:${name}`)
          } else if (aliases.has(name)) {
            report('E_COMPILE_CONST_NAME',
              `'${name}' shadows the row name of the <For> this declaration sits in. Rename the declaration, or the loop's 'as'.`,
              child.loc, `alias:${name}`)
          }

          const impure = impurityOf(expr)
          if (impure) {
            report('E_COMPILE_CONST_IMPURE',
              codedMessage('E_COMPILE_CONST_IMPURE', { name, call: impure }),
              child.loc, `impure:${name}`)
          }

          // The value may read an EARLIER declaration of the same container, so it is
          // rewritten against the scope as it stands at this point — never against its
          // own name (that read is R7, and `onRead` names it).
          if (!active.has(name) && isDeclarableConstName(name)) {
            active.set(name, rewriteExpression(expr, active, (read) => onRead(read, child)))
            declaredSoFar.add(name)
          }
        }
        // A declaration produces no node: leaving it in the tree would make it an element.
        continue
      }

      if (isElement(child)) {
        const attrs = attrsOf(child)
        const ownAlias = child.tag === 'For' && typeof attrs.as === 'string' ? attrs.as : null
        // A loop's OWN attributes (`key="row.id"`) are part of the loop's grammar, not
        // reads from outside it — they are the one place the row name is legal before
        // the body starts. Everything else in the container still answers to R3.
        rewriteNode(child, active, (name) => {
          if (ownAlias && name === ownAlias) return
          onRead(name, child)
        })
        let childAliases = aliases
        if (ownAlias) {
          childAliases = new Set(aliases)
          childAliases.add(ownAlias)
        }
        walk(child, new Map(active), childAliases, above)
      } else if (child && typeof child.value === 'string') {
        child.value = rewriteText(child.value, active, (name) => onRead(name, child))
      }

      kept.push(child)
    }

    container.children = kept
  }

  if (ast && typeof ast === 'object') walk(ast, new Map(), new Set())
  return { errors, count }
}
