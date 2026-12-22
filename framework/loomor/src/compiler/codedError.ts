/**
 * Build a catalogued error's message from `docs/contracts/errors.json`.
 *
 * Every `E_*`/`W_*` a source raises has an entry (both directions are enforced by the
 * contract-artifacts gate), and that entry carries the message template.
 * Re-typing the sentence at the raise site is what let a code ship with a summary in the
 * catalogue and a different sentence in the message a user actually sees: the two were
 * checked for EXISTENCE and never for agreement.
 *
 * Two properties this keeps, and one it cannot:
 *
 *   - a placeholder with no parameter throws HERE, at the raise site, instead of printing
 *     `{tag}` into an error a reader is trying to act on;
 *   - the code's own entry is the single source of the sentence, so a catalogue edit
 *     reaches the message without touching the caller;
 *   - a code raised from several sites with genuinely different wording needs either one
 *     shared sentence (what this gives) or a split code — migrating such a site is a
 *     contract decision, not a mechanical edit (`10-verification.md` §2).
 *
 * COMPILER-ONLY for now: a raise site in `src/runtime/` cannot use this. The browser is
 * served the framework graph rooted at `dist/runtime` and `dist/utils` (the dev server's
 * `assertFrameworkModuleGraph`, and the build's artifact gate), so a runtime import of
 * `../compiler/*` is a 404 in the browser — measured by `source-maps.test.js` when this was
 * first tried. Graduating a runtime code needs the catalogue module moved under one of
 * those roots first; until then that code keeps its literal text and is not flagged
 * `builtInSource`, so the ratchet never claims a message it does not build.
 */
import { CATALOGUE } from './errorCatalog.generated.js'

/**
 * The catalogue's message for `code`, with `{placeholders}` filled from `params`.
 *
 * @param {string} code a catalogued `E_*`/`W_*` code
 * @param {Record<string, string | number>} [params] values for its `{placeholders}`
 * @returns {string} the message, ready to hand to `createError`
 * @throws {Error} the code is not catalogued, or a placeholder has no value
 */
export function codedMessage(code: string, params: Record<string, string | number> = {}): string {
  const entry = CATALOGUE[code]
  if (!entry) {
    throw new Error(
      `[loomor] no catalogue entry for '${code}' — add it to docs/contracts/errors.json ` +
        '(the artifact gate fails a code that exists in one place and not the other)',
    )
  }
  const missing: string[] = []
  const message = entry.message.replace(/\{([a-z][a-z0-9_]*)\}/g, (whole, name: string) => {
    if (!(name in params)) {
      missing.push(name)
      return whole
    }
    return String(params[name])
  })
  if (missing.length > 0) {
    throw new Error(
      `[loomor] '${code}' needs a value for ${missing.map((name) => `{${name}}`).join(', ')} — ` +
        'the catalogue templates are filled at the raise site, never left as placeholders',
    )
  }
  return message
}
