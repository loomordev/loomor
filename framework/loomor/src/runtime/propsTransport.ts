// Props transport — runtime side.
//
// The page carries ONE `<script type="application/json" data-loomor-props>` whose
// payload is `{ "<data-loomor-id>": { ...props } }`. Hydration looks a marker up by
// its deterministic instance id, so two instances of the same island keep distinct
// props and no island ever parses JSON out of an HTML attribute.
//
// The authoring attribute (`data-loomor-props` ON A MARKER) is still accepted as a
// fallback for static pages that were not produced by the SSR pipeline and for a
// page whose props script is missing. The SSR output never emits it.
//
// A loader's structured values arrive TAGGED (`{ "$loomor": "date", "v": … }`) because
// JSON has no Date/Map/Set/URL; `decodeRich` revives them here, so an
// island's prop is the type the loader returned rather than the tag object the wire
// carried. One codec, shared with the compiler half.
import { decodeRich, revivePropsMap } from '../utils/pageDataCodec.js'

const PROPS_SCRIPT_SELECTOR = 'script[data-loomor-props]'

let cachedScript: any = null
let cachedText: string | null = null
let cachedMap: Record<string, any> = {}

function asProps(value: any): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

/**
 * The page's id→props map, parsed once and re-parsed only when the script element
 * or its text changes (soft navigation / ISR replaces the script). A missing or
 * malformed script is an empty map, never a thrown mount.
 */
export function readPagePropsMap(): Record<string, any> {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return {}
  const script = document.querySelector(PROPS_SCRIPT_SELECTOR) as any
  if (!script) {
    cachedScript = null
    cachedText = null
    cachedMap = {}
    return cachedMap
  }
  // Guard the type when the element exposes it; data attributes are enough for shims.
  if (script.type && script.type !== 'application/json') return {}
  const text = script.textContent ?? ''
  if (script !== cachedScript || text !== cachedText) {
    try {
      // `revivePropsMap` resolves the shared-subtree table (F6) and revives structured
      // values in the same pass, so a page written with or without refs reads alike.
      cachedMap = asProps(revivePropsMap(JSON.parse(text)))
    } catch {
      cachedMap = {}
    }
    cachedScript = script
    cachedText = text
  }
  return cachedMap
}

/**
 * Props for one island boundary: the page map entry for its instance id, else the
 * legacy authoring attribute on the marker (static/fallback), else `{}`.
 */
export function readIslandProps(el: any): Record<string, any> {
  if (!el) return {}
  const id = typeof el.getAttribute === 'function' ? el.getAttribute('data-loomor-id') : null
  const map = readPagePropsMap()
  if (id && Object.prototype.hasOwnProperty.call(map, id)) return asProps(map[id])
  const attr = el.dataset?.loomorProps
  if (attr) {
    try {
      return asProps(decodeRich(JSON.parse(attr)))
    } catch {
      return {}
    }
  }
  return {}
}

/** Drop the cache (tests and full page swaps that reuse the same script element). */
export function resetPagePropsCache(): void {
  cachedScript = null
  cachedText = null
  cachedMap = {}
}
