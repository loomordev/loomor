// class/style binding grammar — ONE definition for every emitter.
//
// `:class` and `:style` are not ordinary attribute bindings: an object literal is
// a set of conditional entries (`{ active: state.on, 'is-wide': props.wide }`),
// not a value. SSR has always read it that way; the client paths each carried a
// copy of the parse (and one of them stringified the literal, so a `<For>` item
// shipped `class="[object Object]"` while the server sent `class="active"`).
// The grammar lives here and every caller only decides how to FORMAT the result:
//   - SSR: `' class="' + __esc(EXPR) + '"'`
//   - mount/branch: `el.setAttribute('class', (EXPR) ?? '')`
//   - loop item: the same EXPR is stored in `__itemBindings` and re-evaluated.
//
// The rules, matching
//   - object syntax → a string of the names/declarations whose condition is truthy;
//   - anything else → the expression's own value (a string class list / cssText);
//   - a static `class`/`style` sibling is a PIECE, never something the binding
//     overwrites: `class="btn" :class="{active: on}"` → `"btn active"`.

/** True when an attribute value is the object form of a class/style binding. */
export function isObjectLiteral(source: unknown): boolean {
  return String(source ?? '').trim().startsWith('{')
}

/**
 * Split `{ a: x, 'b-c': y }` into `[['a','x'], ['b-c','y']]`.
 * Commas inside one nesting level of `{}`/`()`/`[]` and quotes are not separators.
 */
function parseObjectEntries(inner: string): Array<[string, string]> {
  const entries: Array<[string, string]> = []
  let depth = 0
  let quote: string | null = null
  let current = ''
  const parts: string[] = []
  for (const ch of String(inner ?? '')) {
    if (quote) {
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; current += ch; continue }
    if (ch === '{' || ch === '(' || ch === '[') depth++
    if (ch === '}' || ch === ')' || ch === ']') depth--
    if (ch === ',' && depth === 0) { parts.push(current); current = ''; continue }
    current += ch
  }
  if (current.trim()) parts.push(current)

  for (const part of parts) {
    // The key/value colon is the first one OUTSIDE quotes and brackets: a value may
    // be a ternary with `?` and an object of its own.
    let idx = -1
    let level = 0
    let q: string | null = null
    for (let i = 0; i < part.length; i++) {
      const ch = part[i]
      if (q) { if (ch === q) q = null; continue }
      if (ch === "'" || ch === '"' || ch === '`') { q = ch; continue }
      if (ch === '{' || ch === '(' || ch === '[') level++
      if (ch === '}' || ch === ')' || ch === ']') level--
      if (ch === ':' && level === 0) { idx = i; break }
    }
    if (idx === -1) continue
    const key = part.slice(0, idx).trim().replace(/^['"`]|['"`]$/g, '')
    const value = part.slice(idx + 1).trim()
    if (key && value) entries.push([key, value])
  }
  return entries
}

/**
 * `{ active: state.on, 'is-wide': props.wide }` → `[cond ? "active" : '', …].join(' ')`.
 * @param source - the object literal text
 * @param compile - the caller's expression compiler (mount/branch/item/SSR differ)
 */
export function classExpression(source: string, compile: (expr: string) => string): string {
  const entries = parseObjectEntries(String(source).trim().replace(/^\{\s*|\s*\}$/g, ''))
  if (entries.length === 0) return `''`
  const branches = entries.map(([name, condition]) =>
    `((${compile(condition)}) ? ${JSON.stringify(name)} : '')`)
  return `[${branches.join(', ')}].filter(Boolean).join(' ')`
}

/**
 * `{ color: state.c }` → `"color:…"` parts joined with `;`.
 * A falsy value contributes no declaration (an unset property is absent, not `''`).
 */
export function styleExpression(source: string, compile: (expr: string) => string): string {
  const entries = parseObjectEntries(String(source).trim().replace(/^\{\s*|\s*\}$/g, ''))
  if (entries.length === 0) return `''`
  const branches = entries.map(([property, value]) =>
    `((${compile(value)}) ? ${JSON.stringify(`${property}:`)} + String(${compile(value)}) : '')`)
  return `[${branches.join(', ')}].filter(Boolean).join(';')`
}

/**
 * The final class value: the static attribute is a piece, not something the
 * binding replaces. Returns a JS expression that evaluates to the class string.
 */
export function classValue(staticClass: unknown, dynamicExpr: string): string {
  if (staticClass === null || staticClass === undefined || staticClass === '') return dynamicExpr
  return `[${JSON.stringify(String(staticClass))}, ${dynamicExpr}].filter(Boolean).join(' ')`
}

/** The final style value (cssText): static declarations first, dynamic after. */
export function styleValue(staticStyle: unknown, dynamicExpr: string): string {
  if (staticStyle === null || staticStyle === undefined || staticStyle === '') return dynamicExpr
  return `[${JSON.stringify(String(staticStyle))}, ${dynamicExpr}].filter(Boolean).join(';')`
}

/**
 * The static `class`/`style` attribute of an element as a PIECE of the binding.
 *
 * A value that carries its own interpolation (`class="tag-{{ item.kind }}"`) is an
 * attribute binding of its own, not a piece: folding it in would ship the literal
 * `{{ … }}` text, so it returns null and the attribute template keeps meaning what
 * it always meant.
 */
export function staticPiece(attrs: any, name: 'class' | 'style'): string | null {
  const raw = attrs?.[name]
  if (raw === null || raw === undefined) return null
  const value = typeof raw === 'object' ? raw.value : raw
  if (value === null || value === undefined) return null
  const text = String(value)
  return text.includes('{{') ? null : text
}
