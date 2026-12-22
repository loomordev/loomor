/**
 * A sibling module of the island — the place for helpers the island's computed
 * values call.
 *
 * It runs in BOTH places: the browser loads it from the package's `/vendor/…` URL,
 * and the server inlines it into the island's scope before rendering (
 * §3.5). That is why it must stay plain ES module code:
 *
 *   - named exports only (`export function` / `const` / `class`) — no default
 *     export, no `export { … } from …`;
 *   - no `import` of an npm package (a bare specifier is the browser's import map);
 *   - no DOM, no `window`: the server runs this too.
 */

/** `1` → `1`; `1234` → `1,234`. */
export function formatCount(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return '0'
  return String(Math.round(number)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/** The plural form a count deserves: `1 item`, `2 items`. */
export function pluralize(count, singular, plural) {
  return `${count} ${Number(count) === 1 ? singular : (plural || `${singular}s`)}`
}
