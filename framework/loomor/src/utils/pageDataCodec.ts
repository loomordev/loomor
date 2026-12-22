// Page-data codec — the ONE spelling of "a value JSON alone cannot carry".
//
// A page loader returns page-level props, and those props travel to the browser inside the
// page's `<script type="application/json" data-loomor-props>` map. JSON has no Date, no Map,
// no Set and no URL, so before this module a loader could only answer in strings and plain
// objects: a `Date` was refused with "the loader must return JSON values only", which is
// correct about JSON and unhelpful about the page — an author had to format on the server
// and lose the value's TYPE for every island that reads it.
//
// The fix is a tag rather than a second wire format: the encoder walks the value and replaces
// exactly the four structured types with a plain object carrying `$loomor`, and the decoder
// revives them at the one place the browser reads the map. Everything else keeps the JSON
// shape it already had, so a page's bytes stay readable and `build`/`dev` parity is untouched.
//
//   Date   → { "$loomor": "date",   "v": "2026-11-24T10:00:00.000Z" }
//   Map    → { "$loomor": "map",    "v": [[key, value], …] }
//   Set    → { "$loomor": "set",    "v": [value, …] }
//   URL    → { "$loomor": "url",    "v": "https://example.com/path" }
//
// `$loomor` is therefore reserved in page data: an app object with that key and one of these
// four tag names is read back as the structured value. The decoder only revives a tag whose
// payload also has the expected shape, so an unrelated object that happens to carry the key
// survives as itself.
//
// This module is PURE (no DOM, no Node) and lives in `utils/` because both halves of the
// transport import it: the compiler writes the script (`compiler/propsTransport.ts`) and the
// runtime reads it (`runtime/propsTransport.ts`). A copy in either half would be the drift
// this project keeps removing.

/** The reserved key that marks an encoded structured value. @public */
export const RICH_TAG = '$loomor'

/** The four structured types the codec understands. @public */
export const RICH_KINDS = ['date', 'map', 'set', 'url'] as const

/**
 * The one reserved key of the props map that is not an island instance id.
 *
 * The page map is `{ "<data-loomor-id>": {…props} }`; this key holds the subtrees that
 * appear more than once, so a 198KB payload read by twenty islands is written ONCE and
 * referenced. Island ids are `Name-page-N` (letters, digits, '-' and '_'), so a key
 * beginning with `$` cannot collide — and `revivePropsMap` ignores it as an island.
 * @public
 */
export const PAGE_REFS_KEY = '$loomor_refs'

/** The smallest repeated value worth a reference, in serialized bytes. @private */
const SHARED_MIN_BYTES = 1024

/** One of `RICH_KINDS`. @public */
export type RichKind = (typeof RICH_KINDS)[number]

/** A tagged value, as it sits in the props script. @private */
interface TaggedValue {
  [RICH_TAG]: RichKind
  v?: unknown
}

/** Is this the tagged object the encoder writes (and only that)? @private */
function tagOf(value: any, kind: RichKind): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Object.keys(value)
  if (keys.length > 2 || keys.some((key) => key !== RICH_TAG && key !== 'v')) return false
  return value[RICH_TAG] === kind
}

/**
 * The ONE constructor of a named refusal, used at BOTH doors a page's data passes (F13).
 *
 * The NAME is part of the contract: JSON's own TypeError ("Do not know how to serialize a
 * BigInt") reaches a browser as an anonymous 500, and a field project could only read it in
 * the server log. `path` is the key trail, so the answer is "which prop", not "somewhere in
 * the page". `scope` names the DOOR that refused — `props` for the script the compiler
 * writes, `page data` for the loader boundary the CLI validates first — because the same
 * value is refused in both places and a log line has to say which half spoke. Before this
 * the loader's walk threw a plain `Error`, so a `bigint` a loader returned answered a 500
 * that named no code while the codec had one ready.
 *
 * @param code - Which refusal: a `bigint`, a cycle, or a value JSON cannot carry at all
 * @param path - The key trail to the offending value (`$.Desk-p-1.total.amount`)
 * @param detail - The sentence after the path ("is a bigint — ...")
 * @param scope - The door that refused: `'props'` (default) or `'page data'`
 * @public
 */
export function codecRefusal(
  code: 'E_CODEC_BIGINT' | 'E_CODEC_CIRCULAR' | 'E_CODEC_UNSERIALIZABLE',
  path: string,
  detail: string,
  scope = 'props',
): Error {
  const error: any = new Error(`[Loomor ${scope}] ${code}: ${path} ${detail}`)
  error.code = code
  error.path = path
  return error
}

/**
 * Encode a value for the props script: the four structured types become tagged plain objects,
 * everything else keeps its JSON shape.
 *
 * Deterministic and non-mutating: the same value twice produces the same bytes, and the
 * caller's object is never altered (the page's own SSR render keeps the live `Date`).
 *
 * A value JSON cannot carry is REFUSED by name rather than by JSON's own TypeError: `bigint` and a
 * circular reference carry `E_CODEC_BIGINT` / `E_CODEC_CIRCULAR` and the key path. A
 * repeated (not cyclic) object is legal — the ancestors set is popped after each branch,
 * so a shared subtree is encoded twice, not mistaken for a loop.
 *
 * @param value - Any value a loader returned (already validated by `cli/pageData.ts`)
 * @returns A JSON-safe value
 */
export function encodeRich(value: unknown, path = '$', ancestors = new WeakSet<object>()): unknown {
  if (typeof value === 'bigint') {
    throw codecRefusal('E_CODEC_BIGINT', path, 'is a bigint — JSON has no bigint; send a string or a number and convert on the client')
  }
  if (value instanceof Date) {
    return { [RICH_TAG]: 'date', v: Number.isNaN(value.getTime()) ? null : value.toISOString() }
  }
  if (value instanceof URL) return { [RICH_TAG]: 'url', v: value.href }
  if (value instanceof Map) {
    return {
      [RICH_TAG]: 'map',
      v: [...value.entries()].map(([key, entry], index) => [
        encodeRich(key, `${path}{map:${index}}.key`, ancestors),
        encodeRich(entry, `${path}{map:${index}}.value`, ancestors),
      ]),
    }
  }
  if (value instanceof Set) {
    return { [RICH_TAG]: 'set', v: [...value.values()].map((entry, index) => encodeRich(entry, `${path}{set:${index}}`, ancestors)) }
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) => encodeRich(entry, `${path}[${index}]`, ancestors))
  }
  if (value && typeof value === 'object') {
    if (ancestors.has(value)) {
      throw codecRefusal('E_CODEC_CIRCULAR', path, 'is a circular reference — JSON cannot write it; break the loop or send the id instead')
    }
    ancestors.add(value)
    try {
      const out: Record<string, unknown> = {}
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        out[key] = encodeRich(entry, `${path}.${key}`, ancestors)
      }
      return out
    } finally {
      ancestors.delete(value)
    }
  }
  return value
}

/** A resolved reference placeholder written by `dedupePropsMap`. @private */
function isPropRef(value: unknown): value is { [RICH_TAG]: 'ref', v: string } {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && (value as any)[RICH_TAG] === 'ref' && typeof (value as any).v === 'string'
}

/**
 * Write every repeated prop subtree ONCE, as `$loomor_refs` plus a reference per use (F6).
 *
 * The map is already encoded (`encodeRich`), so each value has a canonical JSON text. A
 * value at least `SHARED_MIN_BYTES` long that appears under more than one key (across
 * islands, or twice in one) becomes `{ "$loomor": "ref", "v": "r1" }` and the value
 * itself moves to the refs table. The returned map is a copy; the caller's is untouched.
 *
 * Top-level prop values are the unit. A repeated object nested inside two different
 * envelopes is found only when it IS one of those envelopes' own values — which is the
 * shape a page loader produces (`{ blob }`, `{ blob, label }`), and the shape measured on
 * a field project: 22 islands, one 198KB blob, 4.36MB of props for 198KB of data.
 *
 * @param map - Encoded props by island id
 * @returns `{ props, refs }` — `refs` is empty when nothing repeats
 */
export function dedupePropsMap(
  map: Record<string, unknown>,
  minBytes = SHARED_MIN_BYTES,
): { props: Record<string, unknown>, refs: Record<string, unknown> } {
  const counts = new Map<string, { count: number, value: unknown }>()
  for (const props of Object.values(map)) {
    if (!props || typeof props !== 'object' || Array.isArray(props)) continue
    for (const value of Object.values(props as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue
      const text = JSON.stringify(value)
      if (text.length < minBytes) continue
      const seen = counts.get(text)
      if (seen) seen.count++
      else counts.set(text, { count: 1, value })
    }
  }

  const ids = new Map<string, string>()
  const refs: Record<string, unknown> = {}
  for (const [text, entry] of counts) {
    if (entry.count < 2) continue
    const id = `r${ids.size + 1}`
    ids.set(text, id)
    refs[id] = entry.value
  }
  if (ids.size === 0) return { props: map, refs }

  const props: Record<string, unknown> = {}
  for (const [islandId, value] of Object.entries(map)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      props[islandId] = value
      continue
    }
    const next: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const ref = entry && typeof entry === 'object' ? ids.get(JSON.stringify(entry)) : undefined
      next[key] = ref ? { [RICH_TAG]: 'ref', v: ref } : entry
    }
    props[islandId] = next
  }
  return { props, refs }
}

/**
 * Resolve `$loomor_refs` and revive structured values, in one pass over a parsed page map.
 *
 * A page written by an older build has no refs key and is returned as it is. A reference
 * whose id is missing (a truncated script) stays the object it is rather than throwing:
 * the island receives an unusable prop, and the page still renders.
 *
 * @param raw - The parsed props script
 * @returns The id → props map, refs resolved
 */
export function revivePropsMap(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const table = (raw as Record<string, unknown>)[PAGE_REFS_KEY]
  const refs = table && typeof table === 'object' && !Array.isArray(table)
    ? table as Record<string, unknown>
    : null
  const out: Record<string, unknown> = {}
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (id === PAGE_REFS_KEY) continue
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      out[id] = decodeRich(value)
      continue
    }
    const props: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      props[key] = decodeRich(refs && isPropRef(entry) && entry.v in refs ? refs[entry.v] : entry)
    }
    out[id] = props
  }
  return out
}

/**
 * Revive what `encodeRich` wrote. Anything that is not a well-formed tag is walked and left
 * as the object it is, so a page authored by hand (or by an older build) still reads.
 *
 * @param value - The parsed props script
 * @returns The value with Date/Map/Set/URL instances restored
 */
export function decodeRich(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeRich)
  if (!value || typeof value !== 'object') return value

  if (tagOf(value, 'date')) {
    const raw = (value as TaggedValue).v
    return typeof raw === 'string' ? new Date(raw) : value
  }
  if (tagOf(value, 'url')) {
    const raw = (value as TaggedValue).v
    if (typeof raw !== 'string') return value
    try { return new URL(raw) } catch { return value }
  }
  if (tagOf(value, 'map')) {
    const raw = (value as TaggedValue).v
    if (!Array.isArray(raw)) return value
    const map = new Map<unknown, unknown>()
    for (const pair of raw) {
      if (!Array.isArray(pair) || pair.length !== 2) return value
      map.set(decodeRich(pair[0]), decodeRich(pair[1]))
    }
    return map
  }
  if (tagOf(value, 'set')) {
    const raw = (value as TaggedValue).v
    if (!Array.isArray(raw)) return value
    return new Set(raw.map(decodeRich))
  }

  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) out[key] = decodeRich(entry)
  return out
}
