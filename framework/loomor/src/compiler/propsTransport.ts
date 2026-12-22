// Props transport — compiler side.
//
// AUTHORING: a page marker may carry `data-loomor-props='{...}'`. That attribute
// is INPUT ONLY: it is the one place an author states route-independent props.
//
// OUTPUT: every page emits ONE `<script type="application/json" data-loomor-props>`
// whose payload is a map `{ "<data-loomor-id>": { ...props } }`. The marker itself
// carries no props. Keying by instance id (not island name) is what makes two
// instances of the same island on one page carry different props, and it removes
// the attribute-escaping/quotes failure mode from the output entirely.
//
// Precedence is the contract: route params < marker props <
// explicit per-island props passed to renderPageHTML.
//
// Three props-carrying shapes exist on purpose (audit FYI): this compiler producer, the
// runtime reader in runtime/propsTransport.ts, and the legacy marker-attr fallback in
// Island.ts. The first two are the canonical pair; the third only serves static pages the
// SSR pipeline did not produce.
//
// The structured values a loader can return (`Date`, `Map`, `Set`, `URL`) are tagged by
// `utils/pageDataCodec.ts` on the way out and revived on the way in — the same module, so
// the two halves cannot disagree about a tag.
import { PAGE_REFS_KEY, dedupePropsMap, encodeRich } from '../utils/pageDataCodec.js'

/**
 * Decode the handful of HTML entities an author attribute can carry. JSON itself
 * only needs these five; anything else is left alone (and will fail JSON.parse,
 * which is reported as empty props for that one marker, never as a page crash).
 */
function decodeAttrEntities(value: string): string {
  return String(value)
    .replace(/&#39;|&#x27;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
}

/** Read one marker's props from its opening tag. Malformed input is `{}` (one marker, not the page). */
export function parseMarkerProps(openTag: string): Record<string, any> {
  const single = /\bdata-loomor-props\s*=\s*'([^']*)'/.exec(String(openTag))
  const double = /\bdata-loomor-props\s*=\s*"([^"]*)"/.exec(String(openTag))
  const raw = single?.[1] ?? double?.[1]
  if (raw === undefined) return {}
  try {
    const parsed = JSON.parse(decodeAttrEntities(raw))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** Remove the authoring attribute from the marker that is emitted to the client. */
export function stripMarkerProps(openTag: string): string {
  return String(openTag)
    .replace(/\s+data-loomor-props\s*=\s*'[^']*'/g, '')
    .replace(/\s+data-loomor-props\s*=\s*"[^"]*"/g, '')
}

/** Merge order for one marker: params < author props < explicit per-island props. */
export function resolveMarkerProps(
  params: Record<string, any>,
  markerProps: Record<string, any>,
  override?: Record<string, any>,
): Record<string, any> {
  return { ...params, ...markerProps, ...(override || {}) }
}

/**
 * Serialize the page map for a `<script type="application/json">`.
 * `<`, `>` and `&` are escaped as JSON unicode escapes so a prop value can never
 * terminate the script element (`</script>`), and U+2028/U+2029 are escaped for
 * engines where those are line terminators in JS source.
 *
 * A loader may return a `Date`, a `Map`, a `Set` or a `URL`. JSON has no
 * shape for those, so `encodeRich` tags them before the stringify and the runtime reader
 * revives them (`utils/pageDataCodec.ts`): one wire format, both halves. A plain value is
 * encoded as itself, so a page whose data is strings and numbers keeps the exact bytes it
 * had before the codec existed.
 */
export function serializePropsScript(map: Record<string, any>): string {
  let text: string
  try {
    // One copy per repeated subtree (F6): the map is encoded first, so equality is the
    // canonical JSON text, and the refs table is a sibling key the reader resolves.
    const encoded = encodeRich(map) as Record<string, unknown>
    const { props, refs } = dedupePropsMap(encoded)
    text = JSON.stringify(Object.keys(refs).length > 0 ? { ...props, [PAGE_REFS_KEY]: refs } : props)
  } catch (error: any) {
    // A named codec refusal already says which prop (`E_CODEC_BIGINT` /
    // `E_CODEC_CIRCULAR`, utils/pageDataCodec.ts) — keep its name. Anything else JSON
    // refused (a getter that throws, a Proxy) is wrapped with the same contract so the
    // client never receives an anonymous 500: an error without a code is a defect (F13).
    if (error?.code) throw error
    const wrapped: any = new Error(`[Loomor props] E_CODEC_UNSERIALIZABLE: ${error?.message || String(error)}`)
    wrapped.code = 'E_CODEC_UNSERIALIZABLE'
    wrapped.cause = error
    throw wrapped
  }
  return text
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

/** DOM selector the runtime uses; one attribute keeps it portable across DOM shims. */
export const PROPS_SCRIPT_SELECTOR = 'script[data-loomor-props]'
