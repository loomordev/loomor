// layouts.ts — shared page layout: the head/header/footer a project states once.
//
// A page names a layout on the element it wants filled:
//
//   <head   data-loomor-head="siteHead">       ← the layout's entries are MERGED in
//   <header data-loomor-header="siteHeader">   ← the layout's markup replaces it
//   <footer data-loomor-footer="siteFooter">   ← the layout's markup replaces it
//
// The files live in `<tree>/shared/layout/<name>.island.loomor` — an app's own shell,
// or a mounted package's `loomor.layout` folder — and are compiled like islands:
// `<Fragment>` markup, `<Script>` props, `<Cabin>` inlining. The markup may be written bare
// (a top-level `<Fragment>`, or plain markup) as well as inside an `<Island>`/`<Cabin>`
// root: a shell file is not a registered island, and `layoutSource` below accepts both.
//
// The layout's ROOT is never a hydration marker. It is server-rendered with the props the
// page passes on the region tag, and what hydrates is every island marker the layout
// CONTAINS — the page pipeline renders and adopts those like any other marker. That is the
// point: a shared header is declared once and still carries its live islands. The
// consequence is worth stating, because it is silent: a `<Script>` on the layout root runs
// on the SERVER and never in the browser, so anything a shared shell must do at runtime
// belongs to one of those markers (project 09 F2).
//
// Props are the author's, through the attribute a marker already uses:
//
//   <footer data-loomor-footer="siteFooter" data-loomor-props='{"year": 2026}'>
//
// The directive attributes are authoring input and do not survive into the output.
//
// `head` is a MERGE, not a replacement: the page keeps its own title/meta/link and
// the layout only contributes what the page does not already state. A shared head
// is therefore "site defaults", not "the whole head", and per-page metadata still
// wins without any opt-out.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderIslandSSR } from './islandInjector.js'
import { maskHtmlComments } from './parser.js'
import { islandPropsSchema } from './codegen-script.js'
import { parseMarkerProps } from './propsTransport.js'
import { applyPropDefaults } from '../utils/props.js'

/**
 * The REMOVED project-wide shell folder (`apps/__shared/`).
 *
 * The scan refuses it: a root every front must copy is exactly what a
 * separate deployment cannot keep in agreement. The name survives here only so the
 * error can spell the folder it refuses.
 */
export const SHARED_DIR = '__shared'

/** The removed shell as an error message spells it. */
export const REMOVED_SHELL_ROOT = `apps/${SHARED_DIR}`

/**
 * The OWNER word a reserved island keeps (`shared`).
 *
 * Deliberately not a folder name: it is the word a manifest and a marker may use for a
 * tree-less island, and the scan refuses a tree that tries to take it. Two different
 * questions — "where does this live?" and "who owns it?" — two names.
 */
export const SHARED_APP = 'shared'

/**
 * Where one tree keeps its named layouts.
 *
 * An app keeps them in its own shell (`apps/admin/shared/layout`); a mounted package
 * declares its own folder (`loomor.layout`). There is no project-wide shell to fall
 * back to.
 *
 * @param {string} appRoot - The tree's root, relative to the project
 * @returns {string} Its layout folder, relative to the project
 */
const layoutDir = (appRoot: string) => `${appRoot}/shared/layout`

/** The attribute each layout region declares, by tag. */
export const LAYOUT_ATTRS: Record<string, string> = {
  head: 'data-loomor-head',
  header: 'data-loomor-header',
  footer: 'data-loomor-footer',
}

export interface LayoutOptions {
  /** Project root (the folder holding `apps/`). */
  rootDir: string
  /**
   * The tree a page came from (`apps/<app>`) — the one tree whose shell is searched.
   * With no `layoutDirs` this is the only layout root.
   */
  appRoot?: string
  /**
   * Render the layout through the island compiler (default). `false` inserts the
   * layout's raw `<Fragment>` markup instead — what marker discovery needs, and it
   * needs no bridge snapshots or cabins to answer.
   */
  render?: boolean
  /**
   * Layout roots, tried in order — the app's own shell first, the mounted packages' after.
   *
   * A page in `apps/admin` that names `siteHeader` gets the admin header when the app
   * ships one and a package's header otherwise: a fallback chain, not a mode. Absent →
   * only the tree's own `<appRoot>/shared/layout`.
   */
  layoutDirs?: string[]
  /** Bridge snapshots for a layout whose template reads them (`{{ bridge.cart.count }}`). */
  bridges?: Record<string, any>
  /** Cabin sources, so a layout can use `<Cabin>` like any island. */
  cabins?: Record<string, string>
  /** Compiler extensions (same host as the page's islands). */
  extensions?: any
  /** Called when a page's own region content is replaced (it is not a slot). */
  onWarn?: (message: string) => void
  /**
   * The page's route params, merged into the layout root's props.
   *
   * A layout root is SERVER-RENDERED and never hydrates, so this is the one
   * channel a page with no marker has for a value only the server knows: a
   * `[...rest]` page can print the rest of its own path without shipping a
   * module. Precedence is the island rule — params < page data < the props the
   * page writes on the region tag — so an author prop still wins.
   */
  params?: Record<string, unknown>
  /** The page's `*.page.data.ts` output, merged below the author's region props. */
  pageData?: Record<string, unknown>
}

/**
 * The layout roots a PAGE reads: its own app's shell, then the project's shared root.
 *
 * One function for every caller (scan, SSR, build, wiring, entry generation) because a
 * page that renders with one chain and is checked against another is a bug that only
 * shows up on the deployed page.
 *
 * Two steps, never three: an app's own layouts win and every app falls through to the
 * shared root, which is where the chrome the store, the admin and the seller panel share
 * lives. There is no third, project-wide tree to fall back to.
 *
 * @param {object} page - A manifest page (`root` is the tree it came from)
 * @returns {string[]} Roots, in the order a name is looked up
 */
export function layoutDirsFor(page: any): string[] {
  // A page's chain is resolved ONCE, at scan time, because only the scan sees the
  // mounted packages: an app's own shell first, then the packages' layout folders in
  // declaration order (`loomor.layout`). Every caller reads the recorded chain, so a
  // renderer and a wiring check cannot walk two chains.
  if (Array.isArray(page?.layoutDirs) && page.layoutDirs.length > 0) return page.layoutDirs
  // NO project-wide second step: a page falls through to its app's shell
  // and the packages it mounted. A project that wants shared chrome mounts a package.
  if (!page?.root) {
    throw new Error('[Loomor layout] this page records no `root`, so there is no shell to resolve a layout in')
  }
  return [layoutDir(page.root)]
}

/** A layout name is a file name: letters, digits, dot, dash, underscore. @private */
const LAYOUT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * The file for a layout name, or a throw that names the path it looked for.
 * A missing layout is an authoring error, never a silently empty region.
 */
export function layoutFile(rootDir: string, name: string, appRoot?: string, layoutDirs?: string[]): string {
  if (!LAYOUT_NAME.test(String(name))) {
    throw new Error(`[Loomor layout] '${name}' is not a layout name (letters, digits, dot, dash, underscore)`)
  }
  if ((!layoutDirs || layoutDirs.length === 0) && !appRoot) {
    throw new Error(`[Loomor layout] '${name}' has no layout root — pass the page's \`root\` or its recorded \`layoutDirs\``)
  }
  const dirs = layoutDirs && layoutDirs.length > 0 ? layoutDirs : [layoutDir(appRoot as string)]
  for (const dir of dirs) {
    const file = join(rootDir, dir, `${name}.island.loomor`)
    if (existsSync(file)) return file
  }
  // A missing layout is an authoring error, never a silently empty region — and the
  // message names every root it looked in, because a per-app shell makes "not found"
  // ambiguous between the app and the shared one.
  throw new Error(`[Loomor layout] '${name}' not found — looked for ${dirs.map((dir) => `${dir}/${name}.island.loomor`).join(', ')}`)
}

/**
 * The `<Fragment>` body of a layout file (the whole file when it has none).
 *
 * The boundaries are found in a COMMENT-BLANKED copy (`maskHtmlComments` — an HTML comment
 * is prose, 02 §2) and the body is sliced out of the ORIGINAL bytes, because the mask is
 * only the scan's copy. This used to read the raw file: a shell comment saying “an
 * `<Fragment>` holds the body and `</Fragment>` ends it” made the fragment start and end
 * inside the comment, so the markup a DISCOVERY pass reads (`render: false` — the page's
 * marker list, `entryGenerator`, `serve`'s source stamp) lost every marker the shell
 * mounts, and the page's manifest island list came out empty. An island-rooted layout never
 * reaches the block split, which is why 1.113's half did not cover this one.
 * @private
 */
function fragmentOf(source: string): string {
  const scan = maskHtmlComments(source)
  const match = /<Fragment\b[^>]*>([\s\S]*?)<\/Fragment>/.exec(scan)
  if (!match) return source
  const innerStart = match.index + match[0].length - match[1].length - '</Fragment>'.length
  return source.slice(innerStart, innerStart + match[1].length)
}

/**
 * The tag a layout file's first element uses (comments and blank lines skipped).
 *
 * The comment half is the PARSER's rule (`maskHtmlComments`), not a second regex: an HTML
 * comment is prose (02 §2), and a file-local copy of that rule is how this file's block
 * split read a comment as markup (the failure `splitLayoutBlocks` documents).
 * @private
 */
function rootTagOf(source: string): string | null {
  const withoutComments = maskHtmlComments(source)
  return /^\s*<([A-Za-z][\w-]*)\b/.exec(withoutComments)?.[1] ?? null
}

/** The LDT config blocks a layout keeps BESIDE its markup (`<Script>`, `<Style>`). @private */
const LAYOUT_BLOCK = /<(Script|Style)\b[^>]*>[\s\S]*?<\/\1\s*>/g

/**
 * A bare layout's markup with its config blocks REMOVED, and those blocks in order.
 *
 * The scan runs over a copy whose CLOSED comments are blanked (`maskHtmlComments` — the
 * parser's own rule, same length and newlines), because a comment is prose and a block
 * tag NAMED in one is not the block. This split used to read the raw bytes, so a bare
 * layout's top comment saying “its `<Script>` block runs on the server only” opened a
 * block that ran to the REAL `</Script>`: the body lost everything between them, the
 * wrapper closed the `<Fragment>` and `</Island>` INSIDE the still-unterminated comment,
 * and `/b/[id]/export` answered **500** `Invalid end tag. (line 159) </Island>` on a file
 * whose markup is balanced — measured on a field project's `graphSheet.island.loomor`, and
 * removing only the mention answered 200 with the sheet and its nodes. An island-rooted
 * layout never reached this split, which is why the parser's half of the fix did not cover
 * it and why a parser test alone could not catch it: the file the parser is handed is the
 * already-broken wrapper.
 *
 * The text kept is sliced out of the ORIGINAL source at the scan's indices, so a comment
 * written INSIDE a real `<Script>` block stays code instead of becoming blanks.
 * @private
 */
function splitLayoutBlocks(raw: string): { body: string, blocks: string[] } {
  const scan = maskHtmlComments(raw)
  const scanRe = new RegExp(LAYOUT_BLOCK.source, 'g')
  const blocks: string[] = []
  let body = ''
  let from = 0
  let match: RegExpExecArray | null
  while ((match = scanRe.exec(scan)) !== null) {
    body += raw.slice(from, match.index)
    blocks.push(raw.slice(match.index, match.index + match[0].length).trim())
    from = match.index + match[0].length
  }
  return { body: (body + raw.slice(from)).trim(), blocks }
}

/**
 * A layout file's source as the ISLAND source the renderer compiles, plus the markup a
 * discovery pass inserts.
 *
 * A layout is a shell file, not a registered island, and it may be written either way:
 *
 *   <Island><Template><Fragment>…</Fragment></Template><Script>…</Script></Island>
 *   <Fragment>…</Fragment>       ← the shell's markup, with no declaration around it
 *   <header>…</header>           ← plain markup
 *
 * The second and third are WRAPPED here rather than refused: a reader of "a layout's
 * markup is a `<Fragment>`" writes exactly that, and the parser's answer — `Missing
 * <Island> or <Cabin> root element` — reads like a template problem while costing the
 * whole front (every page naming that layout answers 500). The fixture the layout tests
 * use has always written the island shape, so the second was the one shape nothing
 * covered (project 09 F1).
 *
 * A file that already starts with `<Island>`/`<Cabin>` is returned untouched — including
 * its blocks, exactly as before.
 *
 * @param {string} source - The layout file's bytes
 * @returns {{ island: string, markup: string }} The compilable source, and its markup
 */
function layoutSource(source: string): { island: string, markup: string } {
  const raw = String(source)
  const tag = rootTagOf(raw)
  if (tag === 'Island' || tag === 'Cabin') return { island: raw, markup: fragmentOf(raw) }
  const { body, blocks } = splitLayoutBlocks(raw)
  return {
    island: `<Island>\n<Template>\n<Fragment>\n${body}\n</Fragment>\n</Template>\n${blocks.join('\n')}\n</Island>`,
    markup: body,
  }
}

/** Render (or, for discovery, expose) one layout's markup. @private */
function layoutMarkup(name: string, props: Record<string, any>, options: LayoutOptions): string {
  const file = layoutFile(options.rootDir, name, options.appRoot, options.layoutDirs)
  const source = layoutSource(readFileSync(file, 'utf8'))
  if (options.render === false) return source.markup
  // A layout is compiled as an island, so its `<Script>` props defaults apply exactly as
  // they do for a marker: a header that renders `props.links` gets `[]` when the page
  // names none, instead of an undefined value the loop cannot walk. Its ROOT is not a
  // marker, though — only the island markers the layout contains hydrate (11 §2.1).
  const schema = islandPropsSchema(source.island).schema
  return renderIslandSSR(source.island, {
    name: `layout:${name}`,
    // A layout is an island: the same sibling-module rule applies to its script.
    filePath: file,
    rootDir: options.rootDir,
    props: applyPropDefaults(schema, props),
    bridges: options.bridges || {},
    cabins: options.cabins,
    extensions: options.extensions,
  })
}

/**
 * The element between its open tag and its matching close (nested same-tag aware).
 *
 * Located in a COMMENT-BLANKED copy and read out of the original: a page whose own note
 * says “the `<header data-loomor-header="siteHeader">` region is filled by the layout” used
 * to have that note taken as the region — the open tag sat inside the comment, the depth
 * scan then counted the REAL `<header>` and ran off the end of the document, and the page
 * answered `[Loomor layout] <header data-loomor-header="..."> is never closed` (a 500 in
 * dev, serve and build) on a page whose markup is balanced. A comment is prose (02 §2).
 * @private
 */
function region(html: string, tag: string, attr: string) {
  const scan = maskHtmlComments(html)
  const open = new RegExp(`<${tag}\\b[^>]*\\b${attr}\\s*=\\s*(?:"([^"]+)"|'([^']+)')[^>]*>`, 'i').exec(scan)
  if (!open) return null
  const openStart = open.index
  const innerStart = open.index + open[0].length
  const scanner = new RegExp(`<${tag}\\b|</${tag}>`, 'gi')
  scanner.lastIndex = innerStart
  let depth = 1
  let match: RegExpExecArray | null
  while ((match = scanner.exec(scan)) !== null) {
    if (match[0][1] === '/') {
      depth -= 1
      if (depth === 0) {
        return {
          name: open[1] ?? open[2],
          openTag: html.slice(openStart, innerStart),
          openStart,
          innerStart,
          innerEnd: match.index,
          closeEnd: match.index + match[0].length,
          inner: html.slice(innerStart, match.index),
        }
      }
    } else {
      depth += 1
    }
  }
  throw new Error(`[Loomor layout] <${tag} ${attr}="…"> is never closed`)
}

/** One attribute value off an open tag, or null. @private */
function attrOf(tag: string, name: string): string | null {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag)
  return match ? match[1] ?? match[2] ?? '' : null
}

/**
 * Authoring input does not belong in the output: the directive and the props
 * attribute go, everything the page put on the tag (class, id, aria-*) stays.
 * @private
 */
function cleanOpenTag(openTag: string, attr: string): string {
  return openTag
    .replace(new RegExp(`\\s+${attr}\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'i'), '')
    .replace(/\s+data-loomor-props\s*=\s*(?:"[^"]*"|'[^']*')/i, '')
}

/** Head elements, in source order. @private */
const HEAD_ITEM = /<(title|style|script|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>|<(meta|link|base)\b[^>]*?\/?>/gi

/**
 * Head elements, in source order — a comment's mention is not one.
 *
 * The merge below asks two questions of these entries (what the page already states, and
 * what the layout adds). Read raw, a comment in the LAYOUT that quotes `<meta name="x">`
 * was written into the page's `<head>` as a real tag, and a page with no `<title>` lost the
 * layout's title because its comment had named one. Read through `maskHtmlComments` and
 * sliced from the original, the comment stays prose and a real entry keeps its bytes (02 §2).
 * @private
 */
function headItems(html: string): string[] {
  const source = String(html ?? '')
  const scan = maskHtmlComments(source)
  return [...scan.matchAll(HEAD_ITEM)].map((match) => source.slice(match.index, match.index + match[0].length))
}

/**
 * What makes two head entries "the same entry": a page's own tag wins over the
 * layout's for that identity, and everything else is additive.
 * @private
 */
function headKey(tag: string): string {
  const name = (/^<([a-z0-9]+)/i.exec(tag)?.[1] || '').toLowerCase()
  const normalized = tag.replace(/\s+/g, ' ').trim()
  if (name === 'title') return 'title'
  if (name === 'style') return `style:${normalized}`
  if (name === 'script') {
    const src = attrOf(tag, 'src')
    return src ? `script:src:${src}` : `script:${normalized}`
  }
  if (name === 'link') {
    return `link:${(attrOf(tag, 'rel') || '').toLowerCase()}:${attrOf(tag, 'href') || ''}`
  }
  if (name === 'meta') {
    if (attrOf(tag, 'charset')) return 'meta:charset'
    const httpEquiv = attrOf(tag, 'http-equiv')
    if (httpEquiv) return `meta:http-equiv:${httpEquiv.toLowerCase()}`
    const metaName = attrOf(tag, 'name')
    if (metaName) return `meta:name:${metaName.toLowerCase()}`
    const property = attrOf(tag, 'property')
    if (property) return `meta:property:${property.toLowerCase()}`
  }
  return `tag:${normalized}`
}

/** Merge a layout's head entries into the page's, page first, one per identity. */
function mergeHead(pageInner: string, layoutHead: string): string {
  const seen = new Set(headItems(pageInner).map(headKey))
  const additions: string[] = []
  for (const item of headItems(layoutHead)) {
    const key = headKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    additions.push(item)
  }
  if (additions.length === 0) return pageInner
  // Prepended: the layout states the site-wide entries (charset first), the page
  // keeps its own after them. Merge order never decides which title wins — the
  // page's entry always won at the key step above.
  return '\n  ' + additions.join('\n  ') + '\n' + pageInner.replace(/^\s*/, '')
}

/**
 * Expand every named layout region in one page.
 *
 * Idempotent by construction: the directive attributes do not survive the first
 * pass, so a second call finds nothing to do.
 *
 * @param {string} html - The page's source HTML
 * @param {LayoutOptions} options
 * @returns {string} The page with each region filled from its layout file
 */
export function applyLayouts(html: string, options: LayoutOptions): string {
  if (!html || typeof html !== 'string') return html
  let out = html

  for (const [tag, attr] of Object.entries(LAYOUT_ATTRS)) {
    const found = region(out, tag, attr)
    if (!found) continue
    // The island merge order, for the same reason: what the server knows about
    // THIS url is a default, and what the author wrote on the tag is the answer.
    const props = {
      ...(options.params || {}),
      ...(options.pageData || {}),
      ...parseMarkerProps(found.openTag),
    }
    const markup = layoutMarkup(found.name, props, options)

    if (tag === 'head') {
      // The tag stays (it holds the merge result), only the directive leaves it.
      const merged = mergeHead(found.inner, markup)
      out = out.slice(0, found.openStart) + cleanOpenTag(found.openTag, attr) + merged + out.slice(found.innerEnd)
      continue
    }

    if (options.onWarn && found.inner.replace(/<!--[\s\S]*?-->/g, '').trim()) {
      options.onWarn(
        `<${tag} ${attr}="${found.name}"> carries its own content; the layout replaces it ` +
        `(pass data-loomor-props instead of writing markup per page)`,
      )
    }

    const openText = cleanOpenTag(found.openTag, attr)
    out = out.slice(0, found.openStart) + openText + markup + out.slice(found.innerEnd)
  }

  return out
}
