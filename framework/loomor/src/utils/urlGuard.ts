// urlGuard.ts — the binding guard shared by the compiler and the runtime.
//
// One rule lives here for every dynamic value that reaches a URL-bearing
// attribute or a style attribute. The compiler emits the same function into
// the SSR module (`safeURL.toString()`), and the runtime imports it directly,
// so the server and the browser can never disagree about a dangerous value.
//
// The guard is a DENY list, and it is deliberately self-contained: `safeURL`
// references no module constant, because the compiler serializes its source
// with `Function.prototype.toString()` into generated server code.

/**
 * Attributes whose value is fetched, navigated to, or parsed as a document.
 *
 * `srcset`, `imagesrcset` and `ping` carry a LIST of URLs; `data` is the
 * `<object>` URL; `cite` is the quotation URL; `srcdoc` is raw HTML (a dynamic
 * value is dropped: there is no safe way to interpolate untrusted HTML).
 */
export const URL_ATTRIBUTES = new Set([
  'href', 'src', 'xlink:href', 'action', 'formaction', 'poster', 'background',
  'data', 'cite', 'ping', 'srcset', 'imagesrcset', 'srcdoc',
])

/** True when a dynamic binding for this attribute must pass through the guard. */
export function isURLAttribute(name: string): boolean {
  return URL_ATTRIBUTES.has(String(name).toLowerCase())
}

/**
 * Guard one dynamic URL-bearing attribute value.
 *
 * Returns null when the value must not be written, and the resolved value
 * otherwise. `javascript:` and `vbscript:` are refused in every URL-bearing
 * attribute. `data:` is refused except for raster image types (SVG is
 * script-capable and is refused). `srcdoc` is always refused dynamically.
 * Control characters and whitespace are ignored when the scheme is read, as
 * the browser ignores them (`java\nscript:` is still `javascript:`). List
 * attributes (`srcset`, `imagesrcset`, `ping`) check every candidate URL.
 */
export function safeURL(name: string, value: unknown): unknown {
  if (value === null || value === undefined) return value
  const attr = String(name).toLowerCase()
  if (attr === 'srcdoc') return null
  if (!/^(?:href|src|xlink:href|action|formaction|poster|background|data|cite|ping|srcset|imagesrcset)$/.test(attr)) return value
  const raw = String(value)
  const parts = /^(?:ping|srcset|imagesrcset)$/.test(attr) ? raw.split(/[\s,]+/) : [raw]
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (!part) continue
    const probe = part.replace(/[\u0000-\u0020]+/g, '').toLowerCase()
    if (probe.indexOf('javascript:') === 0 || probe.indexOf('vbscript:') === 0) return null
    if (probe.indexOf('data:') === 0 && !/^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon)[;,]/.test(probe)) return null
  }
  return value
}

/**
 * Guard one dynamic style value (`:style`) before it reaches `cssText` or the
 * `style` attribute.
 *
 * A CSS value can make the browser fetch a URL (`url(…)`), so a dynamic style
 * built from untrusted text is a request-leak channel even though it is not a
 * script. The guard returns the string, or '' when it contains a construct
 * that loads a resource or evaluates code. Whitespace, control characters and
 * CSS comments are removed before the check, so `url (` and a comment-split
 * `url(` are both read as `url(`. An empty answer writes no style attribute (SSR) and clears `cssText`
 * (client).
 */
export function safeStyle(value: unknown): string {
  if (value === null || value === undefined) return ''
  const raw = String(value)
  const probe = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/[\u0000-\u0020]+/g, '')
    .toLowerCase()
  if (probe.indexOf('url(') !== -1
    || probe.indexOf('expression(') !== -1
    || probe.indexOf('@import') !== -1
    || probe.indexOf('javascript:') !== -1
    || probe.indexOf('vbscript:') !== -1
    || probe.indexOf('behavior:') !== -1
    || probe.indexOf('-moz-binding') !== -1) return ''
  return raw
}
