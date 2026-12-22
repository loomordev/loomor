// The ONE `{{ … }}` grammar for TEXT interpolations.
//
// Three places split an interpolation: the SSR text writer, the client mount path and
// the emitted `<For>` item applier (runtime). Two of them carried their own pattern —
// SSR's `/\{\{\s*([\s\S]+?)\s*\}\}/g` and the client's `/\{\{([^}]+)\}\}/g` — so
// `{{ format({ a: 1 }) }}` rendered its value on the server and its SOURCE TEXT in the
// browser: the client regex stopped at the inner `}`, failed to match, and the raw
// string was written to the DOM. Review temp06 §L04.
//
// A lazily-quantified body is what makes an object literal inside an interpolation
// work: only the closing `}}` ends the run, so `}` is ordinary text until then.
//
// SCOPE: this module owns interpolation inside CONTENT only. An expression slot
// (`each`, `cond`, `when`, `value`, `match`, `src`, `to`) and every `:`-binding are
// compiled AS expressions, so they take one bare form — never a second `{{ … }}`
// spelling. That is enforced by `checkAttributeValues` on the EXPANDED tree, which is
// what lets every lowering path stop unwrapping: no `stripMustache` copy lives in the
// compiler any more (2026-11-01). A PLAIN attribute is text and interpolates, so `{{ }}`
// there is this same grammar, not a wrapper.
//
// There is deliberately NO "unwrap a mustache-wrapped attribute" helper here either:
// one would make the refused spelling work again wherever it is reachable, and the
// rejection is what keeps the slots single-form.

/** Matches one interpolation; group 1 is the expression, already trimmed. */
export const MUSTACHE_PATTERN = /\{\{\s*([\s\S]+?)\s*\}\}/g

/**
 * Replace every interpolation in `text`.
 *
 * The replacer receives `(match, expression)`, where `expression` is trimmed. Callers
 * that must preserve the authored spacing read it from `match` instead of the group.
 */
export function replaceMustache(
  text: unknown,
  replacer: (match: string, expression: string) => string,
): string {
  return String(text ?? '').replace(MUSTACHE_PATTERN, replacer as any)
}

/**
 * Escape one LITERAL chunk of authored text for a JS template literal.
 *
 * A template literal treats three things specially: the backslash, the backtick, and the
 * `${` opener. Authored prose is none of those: a book title that writes a code name
 * between backticks, or a price line that writes `${price}` as an EXAMPLE, is text a
 * reader must see exactly as typed. So each chunk AROUND an interpolation is escaped
 * before it is pasted into the literal.
 *
 * Without this, one backtick in the neighbour text of an interpolation closed the
 * generated literal early and the whole island module stopped parsing: the page answered
 * 500, `doctor` stayed green (its compile pass builds the string, its render pass runs the
 * SSR module, and neither asks a parser about the CLIENT module), and the only signal was
 * `GET /islands/bundles/<x>.mjs failed: SyntaxError` in a browser console (loomor-katibeh
 * F17).
 *
 * @param text - literal text, interpolation-free
 * @returns the text with `\\`, `` ` `` and `${` escaped in that order's terms
 */
export function escapeTemplateLiteral(text: unknown): string {
  return String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${')
}

/**
 * Compile `{{ }}`-bearing TEXT into ONE template-literal expression.
 *
 * The two halves are handled differently on purpose, and that difference is the bug this
 * helper closes:
 *
 *   - an interpolation becomes `${compile(expression)}` — generated code, evaluated;
 *   - the text BETWEEN interpolations is prose — escaped, never evaluated.
 *
 * `replaceMustache` cannot do this alone: it hands the replacer only the matches, so the
 * chunks between them are whatever `String.replace` left behind, and the caller would have
 * to re-scan the result to escape them (`${` inside the compiled expression would then be
 * escaped too). Walking the matches by index keeps the two kinds apart.
 *
 * @param text - authored text that carries at least one `{{ }}`
 * @param compile - maps one interpolation's expression to JS (already mapped for the site)
 * @returns a backtick-delimited JavaScript template literal
 */
export function templateLiteralOf(
  text: unknown,
  compile: (expression: string) => string,
): string {
  const source = String(text ?? '')
  // A fresh regex per call: `MUSTACHE_PATTERN` is shared, and `exec` on a global regex
  // carries `lastIndex` between callers.
  const pattern = new RegExp(MUSTACHE_PATTERN.source, 'g')
  let out = ''
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = pattern.exec(source)) !== null) {
    out += escapeTemplateLiteral(source.slice(cursor, match.index))
    out += '${' + compile(match[1]) + '}'
    cursor = match.index + match[0].length
  }
  out += escapeTemplateLiteral(source.slice(cursor))
  return '`' + out + '`'
}
