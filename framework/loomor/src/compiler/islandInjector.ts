// Loomor Island Injector — SSR Island discovery + HTML injection
// Normative: (SSR pipeline & injection) (golden shape)
//  - assigns deterministic instance ids `{name}-{page}-{ordinal}`
//  - annotates markers with data-loomor-id when missing
//  - emits the page manifest as <script type="loomor/manifest">
//    which the runtime consumes for mode/page/entries (island-scanner.js)

import { compileIslandFile } from './index.js'
import { cachedIslandRender } from './renderCache.js'
import vm from 'node:vm'
import { resolve } from 'node:path'
import { parseMarkerProps, stripMarkerProps, serializePropsScript } from './propsTransport.js'
import { ssrModulePrelude } from './ssrModules.js'
import { ISLAND_SETTINGS, MARKER_ATTRS, MARKER_DEFAULTS, PAGE_ATTRS_SOURCE, PAGE_TAG_SOURCE, pageTagPattern, readAttributes } from './markerAttrs.js'
import { insideHtmlComment } from './parser.js'
import type { IslandSettings } from './markerAttrs.js'

/**
 * Deterministic instance id `{name}-{page}-{ordinal}`.
 * The ordinal counts markers of this island name in document order.
 */
function makeIdAllocator(page: any) {
  const ordinals = new Map<any, any>()
  return (name: any) => {
    const next = (ordinals.get(name) || 0) + 1
    ordinals.set(name, next)
    return `${name}-${page}-${next}`
  }
}

/**
 * The settings an island declared, or the table's defaults for a name no
 * declaration covers (`{ name → settings }`, from the manifest). @private
 */
function settingsLookup(settings: Record<string, IslandSettings> | undefined) {
  return (name: string): IslandSettings => settings?.[name] || (MARKER_DEFAULTS as unknown as IslandSettings)
}

/** Contract attributes the compiler owns; an author's copy of one is replaced. @private */
const SETTING_ATTRIBUTE_RE = new RegExp(
  `\\s+(?:${Object.values(ISLAND_SETTINGS).map((attribute) => attribute.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})=(?:"[^"]*"|'[^']*')`,
  'g',
)

/**
 * The settings a marker carries in the DOM: only the ones that differ from the table.
 *
 * Writing `priority="medium"` on every one of the four hundred markers of a site would
 * say nothing the default does not already say; a deviation is the fact worth emitting.
 * `host-of` is always written when declared, because it has no default to fall back on.
 *
 * @private
 */
function settingAttributes(settings: IslandSettings): string[] {
  const out: string[] = []
  if (settings.priority !== MARKER_DEFAULTS.priority) out.push(`data-loomor-priority="${settings.priority}"`)
  if (settings.preload !== MARKER_DEFAULTS.preload) out.push(`data-loomor-preload="${settings.preload}"`)
  if (settings.lazy !== MARKER_DEFAULTS.lazy) out.push(`data-loomor-lazy="${settings.lazy ? 'true' : 'false'}"`)
  if (settings.ssr !== MARKER_DEFAULTS.ssr) out.push(`data-loomor-ssr="${settings.ssr ? 'true' : 'false'}"`)
  if (settings.preserve !== MARKER_DEFAULTS.preserve) out.push(`data-loomor-preserve="${settings.preserve ? 'true' : 'false'}"`)
  if (settings.hostOf) out.push(`data-loomor-host-of="${settings.hostOf}"`)
  return out
}

/**
 * Assign deterministic ids and collect marker metadata WITHOUT injecting SSR.
 *
 * This is the one id allocator: `renderPageHTML` runs it first so it can render
 * one body PER INSTANCE (props keyed by instance id), and `injectContentIslands`
 * re-runs it on the already-annotated HTML (idempotent: a free author id is kept).
 * The authoring `data-loomor-props` attribute is parsed here and stripped from the
 * emitted marker — the page-level props script replaces it.
 *
 * The island's SETTINGS do not come from the page: they come from `options.settings`,
 * the declaration's answer read by the scan. The marker is a name and a
 * piece of data; the settings are written here as compiler output because that is
 * what the runtime reads at hydration time.
 *
 * @param {string} html - Page HTML
 * @param {string} [page='index'] - Page name for `{name}-{page}-{ordinal}`
 * @param {object} [options]
 * @param {Object<string, IslandSettings>} [options.settings] - name → declaration settings
 * @returns {{ html: string, markers: object[] }}
 */
export function annotateMarkers(html: any, page: any = 'index', options: any = {}) {
  const settingsOf = settingsLookup(options.settings)
  const allocate = makeIdAllocator(page)
  const issued = new Set<string>()
  const markers: any[] = []
  // The loop needs a bound: a broken ordinal (one that stops advancing) makes
  // `allocate` return the same free-handle-in-waiting forever, and a synchronous
  // infinite loop inside the compiler freezes the build with no failing test and no
  // stack to read. A duplicate id is a compiler bug either way — say so and stop.
  const uniqueGeneratedId = (name: string): string => {
    for (let attempt = 0; attempt < 1000; attempt++) {
      const candidate = allocate(name)
      if (issued.has(candidate)) continue
      issued.add(candidate)
      return candidate
    }
    throw new Error(
      `[Loomor] cannot allocate a unique island id for '${name}' — the ordinal stopped ` +
      `advancing. Refusing to loop forever.`,
    )
  }

  // Quote-aware (markerAttrs.PAGE_TAG_SOURCE): a props value may legally contain `>`
  // (`</script>`, `q > 3`), and the old `[^>]*` ended the tag inside the JSON — the id
  // landed inside the attribute and the rest of the value became markup (F1).
  const tagRegex = pageTagPattern()
  const source = String(html)
  // A marker named in an HTML comment is PROSE (02 §2), not a boundary: annotating it
  // gave a phantom id, a phantom manifest entry and a props key with no element the
  // browser can find. The scan masks comments; a match inside one is left exactly as it is.
  const annotated = source.replace(tagRegex, (full: any, offset: number) => {
    if (insideHtmlComment(source, offset)) return full
    const open = full.replace(/>$/, '')
    const read = readAttributes(open)
    if (!('data-loomor-island' in read)) return full
    const name = (read['data-loomor-island'] || '').trim()
    const settings = settingsOf(name)
    const authorId = read['data-loomor-id']
    const close = /\/>$/.test(full) ? '/>' : '>'
    let id: string
    if (authorId && !issued.has(authorId)) {
      id = authorId
      issued.add(id)
    } else {
      if (authorId) {
        console.warn(`[loomor] duplicate data-loomor-id "${authorId}" on island "${name}"; "${name}" gets a unique generated id instead`)
      }
      id = uniqueGeneratedId(name)
    }

    markers.push({ name, id, props: parseMarkerProps(open), settings })

    // The author's copy of a contract attribute is dropped: the declaration is the
    // answer, and a page that repeats it is the ambiguity this contract removed.
    const bare = stripMarkerProps(open).replace(SETTING_ATTRIBUTE_RE, '')
    const attributes = [`data-loomor-id="${id}"`, ...settingAttributes(settings)]
    const withId = authorId && authorId === id
      ? bare.replace(/\bdata-loomor-id=("[^"]*"|'[^']*')/, attributes[0])
      : bare.replace(/\bdata-loomor-id=("[^"]*"|'[^']*')\s*/, '')
    const tail = authorId && authorId === id ? attributes.slice(1) : attributes
    const suffix = tail.length > 0 ? ` ${tail.join(' ')}` : ''
    return `${withId.trimEnd()}${suffix}${close}`
  })
  return { html: annotated, markers }
}

/** Insert one generated script line immediately before the page's closing tag. */
/**
 * Put a tag right after `<head>` (or at the top when the document has no head).
 * @private
 */
function insertImportMap(html: any, tag: any) {
  const source = String(html)
  const head = /<head\b[^>]*>/i.exec(source)
  if (!head) return `${tag}\n${source}`
  // Immediately after `<head …>`, never after “the head's line”: a one-line document
  // has a single newline far below, which would drop the map inside the body.
  const at = head.index + head[0].length
  return source.slice(0, at) + tag + source.slice(at)
}

/**
 * The click a page must not lose between its first paint and the runtime's wiring.
 *
 * Soft navigation is reached through a DYNAMIC import (`entryGenerator.ts` asks for
 * `/runtime/navigation.js` with top-level await), so between the moment a link is painted and the
 * moment `setupNavigation()` installs its listener there is a window in which a click has no
 * listener at all — and a browser that is not stopped navigates the only way it can: a full
 * document load, with a fresh module graph, every island remounted and the live state of the page
 * gone. Measured on the reference store: a click in that window reloaded the document with no
 * console line, and every step after it inherited the reload.
 *
 * So the page carries this classic inline script. It runs while the document is PARSED — which is
 * before any module script, deferred by definition, executes — and claims a click the runtime
 * would have claimed, applying the SAME filters its click handler applies (one case table in
 * `navigation-claim.test.js` drives both, so the two cannot drift): same-origin, plain left
 * button, no modifier, `<a href>` without `download`, `target` unset or `_self`, not a same-page
 * anchor (which the browser is right to handle), and the URL already on screen claimed and ignored
 * rather than handed to a browser that would RELOAD for it.
 *
 * The claim is HANDED OVER, never held forever: `setupNavigation()` takes the pending URL when it
 * wires (`runtime/navigation.ts`), and `NAV_CLAIM_MS` after the click the script performs the
 * browser's own navigation instead — the release valve for an entry module that never arrives (a
 * 404, a syntax error, an offline visitor). A held click must degrade to what the browser would
 * have done, never to a page that ignores it.
 * @private
 */
const NAV_CLAIM_MS = 3000
// The claim is a SAME-ORIGIN EXTERNAL classic script (`/runtime/nav-claim.js`), not an
// inline one: a strict `script-src 'self'` must allow it without `'unsafe-inline'`.
// The browser still runs it at parse time, before any deferred module entry.
const NAV_CLAIM_TAG = '<script src="/runtime/nav-claim.js"></script>'
export const NAV_CLAIM_JS =
  '(function(){' +
  'var doc=document;' +
  'if(doc.__loomorNavigationClaim||doc.__loomorNavigationSetup)return;' +
  `var HOLD_MS=${NAV_CLAIM_MS},held=null,timer=0;` +
  // The release valve: a click held past the bound is the browser's again.
  'function letGo(){var url=held;held=null;if(timer){clearTimeout(timer);timer=0}if(url)location.assign(url)}' +
  'function owned(event){' +
  'if(event.defaultPrevented||event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return null;' +
  'var el=event.target;' +
  "var a=el&&el.closest?el.closest('a[href]'):null;" +
  'if(!a||a.hasAttribute("download"))return null;' +
  "var target=a.getAttribute('target');" +
  "if(target&&target.toLowerCase()!=='_self')return null;" +
  'var url=new URL(a.href);' +
  'if(url.origin!==location.origin)return null;' +
  'if(url.pathname===location.pathname&&url.search===location.search&&url.hash)return null;' +
  'return url}' +
  'var onClick=function(event){' +
  'var url=owned(event);' +
  'if(!url)return;' +
  'event.preventDefault();' +
  // Where the visitor already is there is nothing to swap TO, and a browser told to navigate to
  // the URL it is showing reloads the document.
  'if(url.href===location.href)return;' +
  'held=url.href;' +
  'if(timer)clearTimeout(timer);' +
  'timer=setTimeout(letGo,HOLD_MS)};' +
  "doc.addEventListener('click',onClick);" +
  'doc.__loomorNavigationClaim={take:function(){' +
  "doc.removeEventListener('click',onClick);" +
  'if(timer){clearTimeout(timer);timer=0}' +
  'var url=held;held=null;return url}}' +
  '})()'

/**
 * Does this page opt into soft navigation, and does it ship the module that wires it?
 *
 * The attribute is read in the `<html>`/`<body>` OPEN TAG only — the entry itself reads it from
 * `documentElement`/`body`, and a page that merely QUOTES the attribute in prose is not a page
 * that declares it. @private
 */
function declaresSoftNavigation(html: string): boolean {
  const declaring = /<(?:html|body)[^>]*\sdata-loomor-navigation\s*=/.test(html)
  return declaring && /type=["']module["']/.test(html)
}

function insertBeforeCloser(html: any, tag: any) {
  const closer = ['</main>', '</body>'].find((candidate) => String(html).includes(candidate))
  if (!closer) return `${html}\n${tag}`
  const at = String(html).indexOf(closer)
  const lineStart = String(html).lastIndexOf('\n', at - 1) + 1
  const before = String(html).slice(lineStart, at)
  const closeIndent = /^[ \t]*$/.test(before) ? before : ''
  return String(html).slice(0, at) + `${closeIndent}  ${tag}\n` + String(html).slice(at)
}
/**
 * Inject Island content and the hydration manifest into HTML.
 * Annotates each island marker with its deterministic data-loomor-id and
 * emits the page manifest consumed by the runtime.
 * @param {string} html - Page HTML
 * @param {string[]} islandNames - Island names found on the page (document order)
 * @param {object} [manifestOptions]
 * @param {string} [manifestOptions.page='index'] - Page name (manifest `page`)
 * @param {string} [manifestOptions.mode='ssr'] - Render mode
 * @param {object} [manifestOptions.bridgeSnapshots] - Bridge snapshots
 * @param {Object<string, string>} [manifestOptions.entries] - name → module entry URL override.
 *        `ssrPage.ts :: renderPageHTML` always passes it, built from each island's OWNER in
 *        the manifest (`/islands/<feature>/<Name>.mjs` — the one URL space `dev`, `serve`
 *        and `build` agree on). A caller that does not pass it gets an EMPTY entry, not an
 *        invented path: the old default `/assets/islands/<Name>.mjs` was served by nothing
 *        on any origin, so it turned a missing manifest decision into a silent 404 (F-18,
 *        loomor-permit). An empty string satisfies the manifest contract's type and makes
 *        the runtime say which island it cannot resolve instead of fetching a dead URL.
 * @param {string} [manifestOptions.apiBase] - Backend origin a page-relative endpoint
 * resolves against; omitted → same-origin, today's behaviour
 * @param {Object<string, {origin: string, port?: number}>} [manifestOptions.fronts] - The
 *        project's front map (`compiler/fronts.ts :: frontMapOf`): where a SIBLING front lives, so a
 *        cross-front link can be absolute on every origin. Omitted (and empty) for a project with no
 *        `fronts`, whose manifest is then byte for byte what it was
 * @param {Object<string, string>} [manifestOptions.ssr] - name → rendered island HTML
 *        markers with a rendering receive it and `data-loomor-ssr="true"`
 * @returns {string} HTML with deterministic ids + the manifest script
 */
export function injectContentIslands(html: any, islandNames: any[] = [], manifestOptions: any = {}) {
  const page = manifestOptions.page || 'index'
  const settingsOf = settingsLookup(manifestOptions.islandSettings)
  const annotated = annotateMarkers(html, page, { settings: manifestOptions.islandSettings })
  let result = annotated.html
  const markers = annotated.markers

  // The CLAIM goes first, before the props and the manifest: a click can arrive as soon as a link
  // is painted, and only a page that declares soft navigation AND ships an entry module can be
  // wired later — a page with the attribute but no module would hold clicks for the whole bound
  // and then hand them back, which is strictly worse than never claiming.
  if (declaresSoftNavigation(result) && !result.includes('/runtime/nav-claim.js')) {
    result = insertBeforeCloser(result, NAV_CLAIM_TAG)
  }

  // The marker list is the manifest's island list (document order). Props are NOT
  // duplicated into the manifest: the page props script is their one home.
  const islands: any[] = markers.map((marker) => ({
    name: marker.name,
    id: marker.id,
    priority: marker.settings.priority,
    preload: marker.settings.preload,
    lazy: marker.settings.lazy,
    ssr: marker.settings.ssr,
    preserve: marker.settings.preserve,
    ...(marker.settings.hostOf ? { hostOf: marker.settings.hostOf } : {}),
    entry: (manifestOptions.entries && manifestOptions.entries[marker.name]) || '',
  }))

  // Inject pre-rendered island HTML into its marker. The wrapper is
  // emitted in the canonical order the contract and the golden fix:
  // island, id, priority, preload, lazy, ssr, preserve (author attributes that are
  // not part of the contract, e.g. style, are preserved after them). Props are not
  // an attribute anymore — they live in the page script below.
  // ANY element can be a host: the marker is a boundary, not a shape. A hard-coded
  // `<div` here meant `<main data-loomor-island="CartPage"></main>` — the natural
  // spelling for a page-level island — was annotated and then never filled: a blank
  // region, no error, SSR silently gone. The tag is captured and reused so the author's
  // element survives (a `<main>` stays a `<main>`).
  // Quote-aware for the same reason, and it matches EVERY empty element: the marker name
  // is read from the open tag rather than baked into the pattern, so a quoted `>` in an
  // author attribute cannot end the tag early.
  const emptyMarker = new RegExp('(<([a-z][\\w-]*)' + PAGE_ATTRS_SOURCE + '>[^<]*</\\2>)', 'gi')
  const openTag = new RegExp('^' + PAGE_TAG_SOURCE, 'i')
  const ssrOutputs = manifestOptions.ssr || {}
  if (Object.keys(ssrOutputs).length > 0) {
    result = result.replace(
      emptyMarker,
      (full: any, _element: any, tag: any, offset: any, whole: any) => {
        // Groups: 1 is the whole element, 2 is the tag name — the callback receives both
        // before the offset and the document.
        // Same rule as the annotation pass: a marker quoted in a comment receives no body.
        if (insideHtmlComment(whole, offset)) return full
        const open = openTag.exec(full)?.[0] ?? full
        // The annotation pass already wrote the id and the settings, so this reads
        // compiler output — never an author's copy of the contract.
        const attrs = readAttributes(open)
        const name = (attrs['data-loomor-island'] || '').trim()
        if (!name) return full
        const id = attrs['data-loomor-id']
        const settings = settingsOf(name)
        // Per-instance body first (renderPageHTML renders one per marker), then the
        // name-keyed fallback older callers (and the golden) use.
        const body = id !== undefined && ssrOutputs[id] !== undefined
          ? ssrOutputs[id]
          : ssrOutputs[name]
        if (body === undefined || body === null) return full
        if (settings.ssr === false) return full

        const indent = markerIndentAt(whole, offset)
        // The same rule the annotation pass follows: a default is
        // omitted, and only a deviation is written. `ssr` is the one exception —
        // its value here IS the table's default, but hydration reads the attribute
        // to choose adopt-over-mount for exactly this body, so it is inserted at
        // its canonical position between the scheduling keys and `preserve`.
        const declaredSettings = settingAttributes(settings)
        const preserveAt = declaredSettings.findIndex((attribute) => /^data-loomor-(preserve|host-of)=/.test(attribute))
        const beforePreserve = preserveAt === -1 ? declaredSettings : declaredSettings.slice(0, preserveAt)
        const afterPreserve = preserveAt === -1 ? [] : declaredSettings.slice(preserveAt)
        const canonical = [
          `data-loomor-island="${name}"`,
          id ? `data-loomor-id="${id}"` : null,
          ...beforePreserve,
          'data-loomor-ssr="true"',
          ...afterPreserve,
          ...extraMarkerAttrs(attrs),
        ].filter(Boolean).join(' ')

        // The source text before the match already carries the marker's own
        // indentation, so the open tag must NOT repeat it — only the inner lines
        // and the closing tag are indented explicitly. A body that starts or ends
        // with TEXT gets no break on that side either: the break would join the text
        // node (F-12 — layout never becomes content).
        const rendered = String(body)
        const lead = /^</.test(rendered) ? String.fromCharCode(10) : ''
        const tail = /<\/[^>]+>$/.test(rendered) ? String.fromCharCode(10) + indent : ''
        return '<' + tag + ' ' + canonical + '>' + lead + indentLines(body, indent + '  ') + tail + '</' + tag + '>'
      },
    )
  }

  // Host slots: a child declared `host-of="Host:slot"` is FLAT on the page
  // — that is the contract, so the two boundaries stay independent and hydration sees
  // each one on its own — and the server puts its rendered marker inside the host's
  // named region. Moving the marker (id, settings, `data-loomor-ssr` and body together)
  // rather than copying the body is what keeps the nested boundary addressable: the
  // props script and the runtime both key on `data-loomor-id`.
  const hostOf = new Map<string, { host: string; slot: string; id: string; name: string }>()
  for (const marker of markers) {
    if (!marker.settings.hostOf) continue
    const [host, slot] = String(marker.settings.hostOf).split(':')
    // The child's NAME travels with the entry: a chain is resolved by asking "what is
    // declared against C?", which is a question only the name answers.
    if (host && slot) hostOf.set(marker.id, { host, slot, id: marker.id, name: marker.name })
  }
  if (hostOf.size > 0) result = placeInHostSlots(result, hostOf)

  // Names passed without markers still get manifest entries (flat declaration)
  const seen = new Set(islands.map((i) => i.name))
  for (const name of islandNames) {
    if (!seen.has(name)) {
      const settings = settingsOf(name)
      islands.push({
        name,
        id: makeIdAllocator(page)(name),
        priority: settings.priority,
        preload: settings.preload,
        lazy: settings.lazy,
        ssr: settings.ssr,
        preserve: settings.preserve,
        ...(settings.hostOf ? { hostOf: settings.hostOf } : {}),
        entry: (manifestOptions.entries && manifestOptions.entries[name]) || '',
      })
    }
  }

  // The page's import map (compiler/importMap.ts), when its islands import an npm
  // package by name. It is placed in `<head>` — AFTER the first module script the
  // browser loaded would be too late: an import map applies only to modules that
  // have not resolved their specifiers yet.
  if (manifestOptions.importMap) {
    result = insertImportMap(result, `<script type="importmap">${JSON.stringify(manifestOptions.importMap)}</script>`)
  }

  // Emit the ONE props script (id → props) before the manifest. An explicit
  // propsById (renderPageHTML's resolved map, including route params) wins; direct
  // callers get their author-marker props without any merge step.
  const propsById: Record<string, any> = {}
  const resolved = manifestOptions.propsById
  for (const marker of markers) {
    const value = resolved ? resolved[marker.id] : marker.props
    if (value && typeof value === 'object' && Object.keys(value).length > 0) propsById[marker.id] = value
  }
  if (Object.keys(propsById).length > 0) {
    result = insertBeforeCloser(result, `<script type="application/json" data-loomor-props>${serializePropsScript(propsById)}</script>`)
  }

  // Emit the page manifest — the runtime's only source of truth
  // for mode/page/entries. Dev globals are forbidden here.
  if (islands.length > 0) {
    const manifest = {
      page,
      mode: manifestOptions.mode || 'ssr',
      ...(manifestOptions.bridgeSnapshots ? { bridgeSnapshots: manifestOptions.bridgeSnapshots } : {}),
      // A render whose snapshots were read ONCE at boot (loomor serve) says so: `mode`
      // alone claims "the server rendered these bytes for THIS request", which is what
      // lets the runtime skip the ladder's boot read — true of a server that has just
      // read the data, false of one serving a boot copy it never re-reads.
      ...(manifestOptions.bridgeSnapshotsCached === true ? { bridgeSnapshotsCached: true } : {}),
      ...(typeof manifestOptions.apiBase === 'string' && manifestOptions.apiBase ? { apiBase: manifestOptions.apiBase } : {}),
      // The project's fronts, so a page can link to a SIBLING on the origin that front publishes.
      // Only when the tree declares any: a single-front project's manifest gains no key.
      ...(manifestOptions.fronts && Object.keys(manifestOptions.fronts).length > 0 ? { fronts: manifestOptions.fronts } : {}),
      // `dev.hydrationBudget` — the project's number, published so the
      // browser's scheduler applies the same one the build read. Absent unless declared.
      ...(typeof manifestOptions.hydrationBudget === 'number' ? { hydrationBudget: manifestOptions.hydrationBudget } : {}),
      islands,
    }
    result = insertBeforeCloser(result, `<script type="loomor/manifest">${JSON.stringify(manifest)}</script>`)
  }

  // A module script whose fetch fails (a deploy changed the files while the page was open)
  // would leave every island dead with no recovery. One external guard script reloads the
  // page once; same-origin, so `script-src 'self'` allows it. Zero-script pages stay zero.
  const moduleTag = /<script\b[^>]*\btype=["']module["'][^>]*>/i.exec(result)
  if (moduleTag) result = result.slice(0, moduleTag.index) + '<script src="/runtime/boot-guard.js"></script>' + result.slice(moduleTag.index)

  return result
}

/**
 * The end index (exclusive) of the element that opens at `start`, tag-balanced.
 *
 * The markup is compiler output — every element opens and closes in order — so counting
 * `<tag` and `</tag>` is exact here and cheaper than re-parsing the page.
 * @private
 */
function elementEnd(html: string, start: number, tag: string): number {
  let depth = 1
  let cursor = start + 1
  const openNeedle = `<${tag}`
  const closeNeedle = `</${tag}`
  for (;;) {
    const nextOpen = tagNameAt(html, openNeedle, cursor)
    const nextClose = tagNameAt(html, closeNeedle, cursor)
    if (nextClose === -1) return html.length // unbalanced: the caller keeps the child in place
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth++
      cursor = nextOpen + openNeedle.length
      continue
    }
    depth--
    const gt = html.indexOf('>', nextClose)
    if (gt === -1) return html.length
    if (depth === 0) return gt + 1
    cursor = gt + 1
  }
}

/**
 * Index of `needle` at or after `from`, but only where the tag NAME ends there.
 *
 * `indexOf` alone would count `<divider>` as a `<div` and every `</divider>` as its
 * close, which unbalances the scan on the first custom element whose name starts with
 * the same letters — the one case a page can create without the compiler's help.
 * @private
 */
function tagNameAt(html: string, needle: string, from: number): number {
  let at = html.indexOf(needle, from)
  while (at !== -1) {
    const next = html.charAt(at + needle.length)
    if (!/[A-Za-z0-9-]/.test(next)) return at
    at = html.indexOf(needle, at + needle.length)
  }
  return -1
}

/**
 * The element carrying `needle`, as `{ start, end, tag }` — `null` when absent.
 * The tag is read from the open tag, because a marker (and a slot) may be ANY element.
 * @private
 */
function elementAround(html: string, needle: string, from = 0): { start: number, end: number, tag: string } | null {
  const at = html.indexOf(needle, from)
  if (at === -1) return null
  const start = html.lastIndexOf('<', at)
  if (start === -1) return null
  const tag = /^<([a-z][\w-]*)/i.exec(html.slice(start, start + 40))?.[1]
  if (!tag) return null
  const end = elementEnd(html, start, tag)
  return { start, end, tag }
}

/**
 * Put every `host-of` marker inside its host island's named region.
 *
 * The page declares both islands flat and that is where they stay in SOURCE; this pass
 * is the server-side move the spec promises. The rules it has to keep:
 *
 *   * the marker MOVES whole — its `data-loomor-id`, its settings, its `data-loomor-ssr`
 *     and its body — so the props script and the runtime still address one instance;
 *   * its original position is emptied (leaving both would hydrate the island twice);
 *   * a slot that is missing from the RENDERED host (its `<If>` arm did not run) leaves
 *     the child where the page put it — the compile-time check owns the declaration, and
 *     a render must never drop content in silence;
 *   * several children in one slot keep document order;
 *   * a CHAIN nests from the inside out. `C` may be declared against `B` while `B` is
 *     declared against `A`, and nothing caps the depth: the body this pass moves is the
 *     body the child has at that moment, so `C` has to be inside `B` BEFORE `B` moves
 *     into `A`. A single pass over the page as it was rendered moved `B` (a body that
 *     did not yet contain `C`) and then dropped `C`'s insertion, which landed inside the
 *     range it had just removed — the deepest island vanished, marker and all, in
 *     silence (measured: `{ a: 1, b: 1, c: 0 }`).
 *
 * A cycle cannot be nested at all; the scan refuses it (`E_HOST_SLOT_CYCLE`) and this
 * pass stops at the repeat instead of recursing until the build dies.
 *
 * @private
 */
function placeInHostSlots(html: string, hostOf: Map<string, { host: string; slot: string; id: string; name: string }>) {
  /** The islands declared against each host, in document order. @private */
  const hostedBy = new Map<string, Array<{ host: string; slot: string; id: string; name: string }>>()
  for (const entry of hostOf.values()) {
    const siblings = hostedBy.get(entry.host)
    if (siblings) siblings.push(entry)
    else hostedBy.set(entry.host, [entry])
  }

  let out = html
  const attempted = new Set<string>()
  /**
   * Place everything `hostName` hosts, each child after its own children.
   * `trail` is the path that led here: a name already on it closes a cycle.
   * @private
   */
  const placeHostedBy = (hostName: string, trail: string[]): void => {
    const children = hostedBy.get(hostName)
    if (!children || children.length === 0) return
    const ready: Array<{ host: string; slot: string; id: string; name: string }> = []
    for (const entry of children) {
      if (attempted.has(entry.id)) continue
      if (trail.includes(entry.name)) continue
      placeHostedBy(entry.name, [...trail, entry.name])
      attempted.add(entry.id)
      ready.push(entry)
    }
    if (ready.length > 0) out = moveIntoHostSlots(out, ready)
  }
  for (const hostName of hostedBy.keys()) placeHostedBy(hostName, [hostName])
  return out
}

/**
 * Move one host's children into its regions, in ONE pass over `html`.
 *
 * One pass is what keeps document order at a slot: both edits of a move carry the
 * coordinates of the string they were read from, and two children of one slot insert at
 * the same offset — applied one after another on a mutating string, the second would
 * land ABOVE the first. With the coordinates taken once and merged ascending, equal
 * offsets keep the order the author wrote.
 *
 * @private
 */
function moveIntoHostSlots(
  html: string,
  entries: Array<{ host: string; slot: string; id: string; name: string }>,
) {
  type Edit = { start: number; end: number; text: string; order: number }
  const edits: Edit[] = []
  let order = 0
  for (const entry of entries) {
    const child = elementAround(html, `data-loomor-id="${entry.id}"`)
    if (!child) continue
    const body = html.slice(child.start, child.end)
    // A marker with no server body has nothing to move: hydration mounts it in place.
    if (!body.includes('data-loomor-ssr="true"')) continue
    const host = elementAround(html, `data-loomor-island="${entry.host}"`)
    if (!host) continue
    const slot = elementAround(html, `data-loomor-host="${entry.slot}"`, host.start)
    if (!slot || slot.end > host.end) continue
    // Already inside the region the author named (a hand-written nested marker): moving
    // it again would duplicate the body, not nest it.
    if (child.start > slot.start && child.end <= slot.end) continue
    const openEnd = html.indexOf('>', slot.start)
    if (openEnd === -1 || openEnd > slot.end) continue
    edits.push({ start: child.start, end: child.end, text: '', order: order++ })
    edits.push({ start: openEnd + 1, end: openEnd + 1, text: body, order: order++ })
  }
  if (edits.length === 0) return html
  // One pass over the ORIGINAL coordinates: an insertion adds text at a cursor, a
  // removal advances it. Sorting ascending means no earlier edit can move a later one,
  // and equal starts keep document order (two children in one slot).
  edits.sort((a, b) => a.start - b.start || a.order - b.order)
  let out = ''
  let cursor = 0
  for (const edit of edits) {
    if (edit.start < cursor) continue // inside text an earlier edit already replaced
    out += html.slice(cursor, edit.start) + edit.text
    cursor = edit.end
  }
  return out + html.slice(cursor)
}

/**
 * Render one Island source to SSR HTML with the real compiler.
 * Expressions are evaluated against the render inputs: island state, props and
 * the bridge snapshots (`{{ bridge.cart.count }}`).
 * @param {string} source - Full .island.loomor source (or a bare template when
 *                         options.template is given)
 * @param {object} [options]
 * @param {string} [options.name] - Island name (for diagnostics)
 * @param {object} [options.state={}] - Island initial state
 * @param {object} [options.props={}] - Island props
 * @param {object} [options.bridges={}] - Bridge snapshots: { <name>: { <key>: value } }
 * @param {Object<string,string>} [options.cabins] - Cabin name → cabin source
 * @param {(name: string) => string|null} [options.cabinResolver] - Build-tool hook
 * @param {string} [options.rootDir] - Project root; with `filePath` it lets the island's
 * own sibling modules be inlined for the server
 * @returns {string} Rendered island HTML
 */
export function renderIslandSSR(source: any, options: any = {}) {
  const name = options.name || 'Island'
  // The compile (parse → cabins → lower → codegen → vm) is the STABLE half of a
  // render: its output cannot change until the island or one of its cabins does.
  // A caller that names that truth with `cacheKey` gets the compiled function from
  // the cache; the live half (state, props, bridges) still runs per call, so the
  // bytes a request gets are the bytes an uncached render would produce.
  const fileName = options.filePath
    ? resolve(options.filePath)
    : `<loomor>/islands/${name}.island.loomor`
  // An island's own sibling modules are inlined for this pass: the
  // generated function is compiled standalone, so a `./lib/format.js` helper must be
  // in the same scope as `defineIsland` or a computed value calling it throws.
  // Nothing is emitted when the island imports no sibling — the common case.
  let prelude: { code: string; files: string[]; signature: string } = { code: '', files: [], signature: '' }
  if (options.filePath) {
    prelude = ssrModulePrelude({
      source,
      filePath: options.filePath,
      rootDir: options.rootDir,
    })
  }
  const compile = () => {
    const result = compileIslandFile(source, {
      ...(options.template ? { template: options.template } : {}),
      target: 'ssr',
      name,
      filePath: options.filePath,
      cabins: options.cabins,
      cabinResolver: options.cabinResolver,
      extensions: options.extensions,
    })
    if (!result.code) throw new Error(`[Loomor SSR] '${name}': no SSR output produced`)
    // The compiler emits a module; for server-side rendering we need the function.
    // vm.compileFunction (not `new Function`) names the compiled unit: every frame
    // the render function throws carries the ISLAND'S OWN PATH and real line
    // numbers — `new Function` collapses them to `eval anonymous:N`.
    const body = result.code.replace(/export\s+default\s+renderToString\s*;?/, '')
    const unit = prelude.code ? `${prelude.code}\n\n${body}` : body
    return vm.compileFunction(`${unit}\n;return renderToString;`, [], { filename: fileName })()
  }
  // The sibling modules are part of the compiled unit, so their mtimes join the
  // cache key: editing a helper is the next render's truth, exactly like editing
  // the island itself.
  const renderKey = options.cacheKey && prelude.signature
    ? `${options.cacheKey}!${prelude.signature}`
    : options.cacheKey
  const renderToString = renderKey
    ? cachedIslandRender(renderKey, compile)
    : compile()
  try {
    return renderToString(options.state || {}, options.props || {}, options.bridges || {})
  } catch (error: any) {
    // The page-level boundary logs `SSR FAILED for <route>`; THIS is where the
    // island's own name is known, so the developer sees WHICH island threw and not
    // only an anonymous `eval … anonymous:156:240` frame. The first
    // frame belonging to the island file is appended as its location —
    // `at …/Boom.island.loomor:156:24` — so the 500 speaks in node paths (task I).
    const ownFrame = String(error.stack || '').split('\n')
      .find((line) => line.includes(fileName))
    const location = ownFrame ? ` (${ownFrame.replace(/^\s*at\s*/, '').trim()})` : ''
    const message = `[Loomor SSR] island '${name}' threw while rendering${location}: ${error.message}`
    const wrapped = new Error(message)
    wrapped.stack = `${message}\n${error.stack || ''}`
    throw wrapped
  }
}

/**
 * Author-declared marker attributes, re-emitted verbatim after the contract set.
 *
 * The contract set is `MARKER_ATTRS` in compiler/markerAttrs.ts — the one place every
 * `data-loomor-*` name is filed, so the injector cannot fall behind a new attribute the
 * validator already knows about.
 */
function extraMarkerAttrs(attrs: any) {
  return Object.entries<any>(attrs)
    .filter(([key]) => !MARKER_ATTRS.has(key))
    .map(([key, value]) => `${key}="${value}"`)
}

/** Indentation of the line the marker starts on ('' when it is not at line start). */
function markerIndentAt(source: any, offset: any) {
  const lineStart = source.lastIndexOf('\n', offset - 1) + 1
  const before = source.slice(lineStart, offset)
  return /^[ \t]*$/.test(before) ? before : ''
}

/**
 * Re-indent a rendered island body one level under its marker.
 *
 * A line whose first character is CONTENT is never prefixed. The body's first chunk
 * can be a text run (an island whose root starts with `{{ … }}`), and prefixing it
 * moved the marker's indentation INSIDE that text node — `a<b>x</b>` became
 * `"\n    a"`, which the client (which builds `"a"`) never produces. Every other
 * line begins with markup or with its own indentation, so the prefix stays layout.
 */
function indentLines(body: any, indent: any) {
  return String(body).split('\n').map((line) => (line === '' || /^[^\s<]/.test(line) ? line : indent + line)).join('\n')
}
