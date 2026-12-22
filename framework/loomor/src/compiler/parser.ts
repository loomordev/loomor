// Loomor Template Parser — LDT → AST
// Uses @vue/compiler-dom for accurate template parsing
// Parses .loomor file blocks (Template/Script/Style) and template syntax

import { parse as vueParseTemplate } from '@vue/compiler-dom'
import { NS_MATHML, NS_SVG } from './dom-props.js'

/** One parsed `<Template>`/`<Script>`/`<Style>`/root block of a .loomor file. */
export interface SourceBlock {
  /** Raw text between the block's tags. */
  content: string
  /**
   * The block's OPENING tag, attributes included (`<Island name="Cart">`). A
   * block's attributes live here, never in `content`: the body of an island
   * routinely contains `<Cabin name="Badge">`, and reading `name` from the body
   * named the island after its first cabin usage instead of after itself.
   */
  opening: string
  /** 1-based line the block OPENS on, for diagnostics. */
  line: number
  /**
   * 1-based line the block's trimmed CONTENT starts on. `line` is the `<Tag>`
   * itself; a source map must point at the template text, not at the wrapper.
   */
  contentLine: number
}

/** The blocks of a .loomor file, as `parseFileBlocks` returns them. */
export interface FileBlocks {
  /** The root element — `<Island>` or `<Cabin>` — with its raw attributes. */
  island: SourceBlock | null
  template: SourceBlock | null
  script: SourceBlock | null
  style: SourceBlock | null
  /** True when the root element was `<Cabin>`. */
  isCabin: boolean
  /**
   * True when the file declares BOTH roots (`<Island>` and a sibling `<Cabin>`).
   * A cabin USED inside the island's template is the normal case; a second root is
   * an authoring error (`E_COMPILE_DUAL_ROOT`) instead of a silent Island verdict.
   */
  rootConflict?: boolean
  /** The root element's `name` attribute. */
  islandName?: string
}

/**
 * Parse a .loomor file into blocks: Template, Script, Style.
 * FIXED: now accepts <Cabin> as root element (in addition to <Island>).
 * @param {string} source - Full .loomor file content
 * @param {string} [filePath] - File path for error reporting
 * @returns {FileBlocks} Parsed blocks
 */
/** The file's blocks and roots, by LOWERCASE spelling: the map a case-only miss is read from (F19). @private */
const BLOCK_BY_LOWER = new Map(
  ['Island', 'Cabin', 'Template', 'Script', 'Style'].map((tag) => [tag.toLowerCase(), tag] as [string, string]),
)

/**
 * The file's own blocks, and the tag names a case-only miss turned into MARKUP (F19).
 *
 * A `.loomor` file reads five block/root names — `Island`, `Cabin`, `Template`, `Script`,
 * `Style` — and until this pass three of the readers matched them case-INSENSITIVELY while
 * `<Script>`/`<Style>` were exact: `<island>` and `<template>` were accepted as the file's
 * blocks, and a lowercase `<script>` was not a block at all, so an island lost its whole
 * config in silence (the module defaulted instead, and no command said anything).
 *
 * One rule now: the blocks are EXACT. This reader reports the miss so the author is told
 * which spelling the block is, instead of getting "Missing <Script>" — or nothing. An
 * element's BODY is blanked before the scan (an author's `<script>` inside the template, a
 * comment, a string in the island's code): only a tag that SITS in a block position counts.
 *
 * @param source - A `.island.loomor`/`.cabin.loomor` source
 * @returns One finding per case-only spelling, in document order
 * @public
 */
export function blockCaseFindings(source: any): Array<{ found: string; expected: string; line: number; column: number }> {
  const blank = (text: string) => text.replace(/[^\n]/g, ' ')
  // Keep each element's OPEN tag and blank its body: the open tag is what the author wrote,
  // the body is markup/JS/CSS that mentions tag names freely.
  const keepOpen = (element: string) => element.replace(/(<[A-Za-z][^>]*>)[\s\S]*$/, '$1')
  const markup = String(source ?? '')
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/<(template|script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, keepOpen)

  const findings: Array<{ found: string; expected: string; line: number; column: number }> = []
  for (const match of markup.matchAll(/<\s*\/?\s*([A-Za-z][\w.-]*)/g)) {
    const expected = BLOCK_BY_LOWER.get(match[1].toLowerCase())
    if (!expected || match[1] === expected) continue
    if (findings.some((entry) => entry.found === match[1])) continue
    const before = markup.slice(0, match.index)
    findings.push({
      found: match[1],
      expected,
      line: before.split('\n').length,
      column: match.index - before.lastIndexOf('\n'),
    })
  }
  return findings
}

export function parseFileBlocks(source: any, filePath = 'unknown'): FileBlocks {
  // The blocks are spelled EXACTLY (F19): a case-only spelling is markup — `<template>` used
  // to be read as the block, and a lowercase `<script>` used to be dropped, taking the
  // island's config with it. Reported before the missing-root error, so the author is told
  // the spelling rather than what the file is missing.
  const missed = blockCaseFindings(source)
  if (missed.length > 0) {
    const consequence = (expected: string) => expected === 'Script' || expected === 'Style'
      ? "the island's config would never run"
      : expected === 'Template' ? 'the file would have no template' : 'the file would have no root'
    const messageOf = (entry: { found: string; expected: string }) =>
      `<${entry.found}> is not one of the file's blocks: they are spelled EXACTLY, and this one is ` +
      `<${entry.expected}> — a tag that starts with a lowercase letter is AUTHOR HTML, and nothing ` +
      `here compiles it as a block (${consequence(entry.expected)}).`
    const error: any = new Error(`[Loomor:${filePath}] ${missed.map(messageOf).join(' ')}`)
    error.code = 'E_COMPILE_UNKNOWN_TAG'
    error.file = filePath
    error.validationErrors = missed.map((entry) => ({
      code: 'E_COMPILE_UNKNOWN_TAG',
      message: messageOf(entry),
      file: filePath,
      line: entry.line,
      column: entry.column,
    }))
    throw error
  }

  // The ROOT block decides the file kind: an Island template may freely contain
  // <Cabin> usages, so "is this a cabin file?" cannot be answered by searching
  // the source for the tag name.
  //
  // Prose is not markup: an HTML comment is read as text (02 §2), so the tags are
  // located in a copy whose comments are blanked. A comment that NAMED the root used to
  // be read AS the root (the comment-blanking half of `blockCaseFindings`, and F25's
  // `<Script>`-in-a-comment failure).
  const scan = maskHtmlComments(source)
  const islandOpen = /<Island(?:\s[^>]*)?>/.exec(scan)
  const cabinOpen = /<Cabin(?:\s[^>]*)?>/.exec(scan)
  const islandBlock = islandOpen ? extractTag(source, 'Island', true) : null
  const cabinBlock = cabinOpen ? extractTag(source, 'Cabin', true) : null

  // A `<Cabin>` USED inside the island's template is legal and common; a second
  // ROOT is not. "Inside" means the cabin opens after the island opens and before
  // that island closes.
  const islandClose = islandOpen ? scan.indexOf('</Island>', islandOpen.index) : -1
  const cabinClose = cabinOpen ? scan.indexOf('</Cabin>', cabinOpen.index) : -1
  // Which tag OPENS the file decides the root — not which tags appear in it. A
  // `<Cabin>` that contains `<Island>` used to make the inner island the root, so the
  // name check reported "declares name 'Inner', but its file stem is 'Card'" instead of
  // the rule the author broke (a declaration inside a declaration). With the cabin as
  // the root, the nested `<Island>` is body markup and the validator refuses it as
  // `E_COMPILE_NESTED_ISLAND` (C23 §5.2).
  const cabinFirst = !!cabinOpen && (!islandOpen || cabinOpen.index < islandOpen.index)
  const rootConflict = !!islandOpen && !!cabinOpen &&
    (cabinFirst
      // A nested `<Island>` is the body of this cabin, not a second root.
      ? !(islandOpen.index > cabinOpen.index && cabinClose > islandOpen.index)
      : !(cabinOpen.index > islandOpen.index && islandClose > cabinOpen.index))

  const blocks: FileBlocks = {
    island: cabinFirst ? cabinBlock : (islandBlock || cabinBlock),
    template: extractTag(source, 'Template', true),
    // The block tags are the LDT spelling, read EXACTLY: `<Script>` is the config
    // block, and a lowercase `<script>` is HTML markup. Reading the two as one tag is
    // how a page's `<script type="importmap">` became an island config — the JSON was
    // parsed as JavaScript, the real `<Script>` was never seen, and the page failed at
    // request time only (report R-03).
    script: extractTag(source, 'Script', true),
    style: extractTag(source, 'Style', true),
    isCabin: cabinFirst || (!islandBlock && !!cabinBlock),
    rootConflict
  }

  // Validate
  if (!blocks.island) {
    throw new Error(`[Loomor:${filePath}] Missing <Island> or <Cabin> root element`)
  }
  if (!blocks.template) {
    throw new Error(`[Loomor:${filePath}] Missing <Template> block`)
  }

  // Parse root element attributes — from the ROOT TAG, not from the body.
  blocks.islandName = extractAttribute(blocks.island.opening, 'name') || null

  return blocks
}

/**
 * The text of a file's `<Script>` block, or '' when it has none.
 *
 * ONE reader for every caller that needs the island's script (the SSR sibling
 * inliner, the scan's URL/props/external-import readers, the migration tool): the
 * block tag is the LDT spelling, so a lowercase `<script>` in the markup is not it.
 *
 * @param source - A `.island.loomor`/`.cabin.loomor`/layout source
 * @returns The block's content, untrimmed
 */
export function scriptBlockOf(source: any): string {
  return extractTag(String(source ?? ''), 'Script', true)?.content || ''
}

/**
 * The slot names a template declares: every `data-loomor-host="…"` on an element.
 *
 * The host-slot relation is verified at COMPILE time, and the check reads
 * the HOST island's template while validating the CHILD island's `host-of` — two
 * different files. The names therefore have to come out of the parsed template rather
 * than a regex over the file: an occurrence inside a comment or a string literal is not
 * a slot, and a check that believed one would accept a typo it exists to refuse.
 *
 * Control-flow tags (If/For/Show/Switch/Await) hold their subtrees as `children`, so one
 * walk reaches a slot wherever the author put it.
 *
 * @param {string} template - `<Template>` body
 * @returns {string[]} Slot names, in document order, deduplicated
 */
/**
 * The PAGE markers written inside one island's (or cabin's) template.
 *
 * A `data-loomor-island` names a boundary of the PAGE shell: the page
 * renderer reads the markers of the page (and of its layouts), assigns each an id,
 * renders its SSR body and writes its manifest entry. A marker inside an island's
 * template is written after all of that, so nothing in the pipeline sees it — no id,
 * no SSR, no manifest entry, no error — and the client schedules an island the build
 * never published. This helper is what lets the scan refuse that form instead
 * (C23): the same walk as `hostSlotNames`, over the same parsed template, so a marker
 * in a comment or a string is not mistaken for one.
 *
 * @param {string} template - `<Template>` body
 * @returns {Array<{name: string, node: any}>} Markers in document order
 */
export function islandMarkersInTemplate(template: any): Array<{ name: string, node: any }> {
  const markers: Array<{ name: string, node: any }> = []
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return
    const declared = node.attrs && node.attrs['data-loomor-island']
    if (typeof declared === 'string' && declared.trim() !== '') {
      markers.push({ name: declared.trim(), node })
    }
    for (const child of node.children || []) walk(child)
  }
  const root = probeTemplate(template)
  if (!root) return markers
  walk(root)
  return markers
}

/**
 * The `<Island>` declarations written inside one template — the markup spelling of a
 * declaration inside a declaration.
 *
 * The compiler refuses this form in an island's own template
 * (`E_COMPILE_NESTED_ISLAND`, `checkDeclarationSiteNesting`). A CABIN's body is not
 * compiled on its own, though: validation runs on the author's island tree and the
 * cabin is inlined afterwards, so an `<Island>` written inside a `.cabin.loomor` file
 * was never judged by any layer. The scan reads it here and refuses it for the same
 * reason, before a page can render (C23 §5.2).
 *
 * @param {string} template - `<Template>` body
 * @returns {Array<{name: string, node: any}>} Nested declarations in document order
 */
export function islandTagsInTemplate(template: any): Array<{ name: string, node: any }> {
  const found: Array<{ name: string, node: any }> = []
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return
    if (node.tag === 'Island') {
      const name = node.attrs && typeof node.attrs.name === 'string' ? node.attrs.name : 'Island'
      found.push({ name, node })
    }
    for (const child of node.children || []) walk(child)
  }
  const root = probeTemplate(template)
  if (!root) return found
  walk(root)
  return found
}

export function hostSlotNames(template: any): string[] {
  const slots: string[] = []
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return
    const declared = node.attrs && node.attrs['data-loomor-host']
    if (typeof declared === 'string' && declared.trim() !== '') slots.push(declared.trim())
    for (const child of node.children || []) walk(child)
  }
  const root = probeTemplate(template)
  if (!root) return []
  walk(root)
  return [...new Set(slots)]
}

/**
 * The slots a template declares that a render can produce MORE THAN ONCE.
 *
 * A host slot is an address, and a nested island is one instance at one address: the
 * injector moves the child's marker (one `data-loomor-id`, one props entry, one
 * hydration) into the region it names. A region a `<For>` repeats has as many
 * addresses as the list has rows, and a child declared against it could land in any
 * of them — the injector took the first, so every other row kept an empty slot and
 * nothing said why. Two literal elements carrying the same name are the same
 * ambiguity without a loop.
 *
 * The scan refuses the declaration (`E_HOST_SLOT_REPEATED`) rather than letting a
 * render pick a row, because there is no answer it could pick that the author meant:
 * per-row islands are refused for the same reason (`E_COMPILE_ISLAND_IN_CONTROL_FLOW`).
 *
 * @param {string} template - `<Template>` body of the host island
 * @returns {string[]} Slot names a single render can repeat, in document order
 */
export function repeatedHostSlots(template: any): string[] {
  const seen = new Map<string, number>()
  const repeated = new Set<string>()
  const walk = (node: any, inRepeat: boolean) => {
    if (!node || typeof node !== 'object') return
    const declared = node.attrs && node.attrs['data-loomor-host']
    if (typeof declared === 'string' && declared.trim() !== '') {
      const name = declared.trim()
      if (inRepeat) repeated.add(name)
      const count = (seen.get(name) || 0) + 1
      seen.set(name, count)
      if (count > 1) repeated.add(name)
    }
    // `<For>` is the only tag whose arm is built once per item.
    const repeatsHere = inRepeat || node.tag === 'For'
    for (const child of node.children || []) walk(child, repeatsHere)
  }
  const root = probeTemplate(template)
  if (!root) return []
  walk(root, false)
  return [...repeated]
}

/**
 * Parse a template for a PROBE, where a malformed template has no answer.
 *
 * `parseTemplate` refuses a template Vue cannot read — a syntax error is a compile
 * failure now, not a legacy-parser success (see its comment). The four helpers above are
 * read by the SCAN, before any compile, to answer questions ABOUT a template that parses
 * (which slots it offers, which declarations it writes, which markers it carries). On a
 * broken file they answer nothing, and the COMPILE pass is where the syntax error is
 * named once — with its line and column — instead of the scan dying on the way in.
 * @private
 */
function probeTemplate(template: any): any | null {
  try {
    return parseTemplate(template)
  } catch {
    return null
  }
}

/**
 * Parse template HTML into AST nodes.
 * Uses Vue compiler for accurate parsing with proper interpolation support.
 * LDT-specific tags: If, For, Switch/Case/Default, Fragment, Slot, Show, Await, Portal, ClientOnly, Image
 * @param {string} template - Template HTML string
 * @returns {ASTNode} Root AST node
 */
export function parseTemplate(template: any, options: any = {}) {
  // A MALFORMED template is refused here, and that is a change with a measurement behind
  // it. Vue reports one through `onError` — an unclosed tag, an unexpected EOF, a stray
  // end tag — and the old single try/catch fed that throw to the LEGACY parser, which
  // tolerates exactly the same text. A half-written island therefore compiled `✅ Compiled`
  // and threw at RENDER time, in a project whose health gate is `doctor` (loomor-omnibid
  // B8: a file cut mid-tag, one `[Loomor Parser] Vue parsing failed...` line and a 500
  // nobody could trace to the tag). The fallback stays for what it was written for — an
  // AST-shape difference between the two parsers — and only for that.
  const syntaxErrors: any[] = []
  let vueAst: any
  try {
    // Parse with Vue compiler
    // `decodeEntities` is deliberately NOT passed: it is a browser-build option and
    // `@vue/compiler-core` prints "decodeEntities option is passed but will be ignored
    // in non-browser builds" for EVERY call — one line per page render, from a
    // renderer nobody suspects. The compiler only ever runs in Node, where the option
    // was ignored anyway, so dropping it changes no parse.
    vueAst = vueParseTemplate(template, {
      isNativeTag: () => true,
      isCustomElement: () => false,
      // Collected, not thrown: the error carries the line and column the author needs,
      // and one refusal is better than the first of them ending the parse.
      onError: (error: any) => { syntaxErrors.push(error) },
    })
  } catch (error: any) {
    // `onError` covers every template error Vue recovers from, so a throw here is the
    // parser itself failing (a pathological input, an internal invariant).
    console.error('[Loomor Parser] Vue parsing failed, falling back to legacy parser:', error.message)
    return parseTemplateLegacy(template)
  }
  if (syntaxErrors.length > 0) throw templateSyntaxError(syntaxErrors[0], template, options.file)
  try {
    // Convert Vue AST to Loomor AST
    return convertVueToLoomorAST(vueAst)
  } catch (error: any) {
    console.error('[Loomor Parser] Vue AST conversion failed, falling back to legacy parser:', error.message)
    // Fallback to old parser if Vue fails to hand over an AST this compiler reads
    return parseTemplateLegacy(template)
  }
}

/**
 * What an author reads when their template cannot be parsed: the parser's own sentence,
 * WHERE it happened (1-based line, 1-based column — Vue counts a column from 0, so the
 * number printed is the one an editor shows), the offending line, and the reason this is
 * a compile error rather than a render-time surprise.
 * @private
 */
function templateSyntaxError(error: any, template: any, file?: any): Error {
  const line = error?.loc?.start?.line
  const column = error?.loc?.start?.column
  const where = typeof line === 'number'
    ? ` (line ${line}${typeof column === 'number' ? `, column ${column + 1}` : ''} of the <Template> block)`
    : ''
  const prefix = file ? `${String(file)}: ` : ''
  const offending = typeof line === 'number' ? String(template).split('\n')[line - 1] : undefined
  const frame = offending ? `\n  ${offending.trim().slice(0, 200)}` : ''
  return new Error(
    `[Loomor Parser] ${prefix}the template is not valid HTML: ${error?.message || String(error)}${where}.${frame}\n` +
    'Fix the markup — an unclosed tag is the usual cause. A template the parser cannot read is ' +
    'refused at compile time on purpose: the tolerant parser used to accept it, so the failure ' +
    'surfaced later as a render error with nothing pointing at the tag.',
  )
}

/**
 * Extract dependencies from template expressions.
 * @param {string} text - Text containing {{ expr }}
 * @returns {string[]} Array of dependency paths
 */
function extractDeps(text: any) {
  const deps: any[] = []
  const regex = /\{\{\s*([^}]+)\s*\}\}/g
  let match
  while ((match = regex.exec(text)) !== null) {
    const expr = match[1].trim()
    // Extract state.xxx, props.xxx, bridge.xxx.yyy
    const refs = expr.match(/(state|props|bridge)\.[a-zA-Z_$][\w.]*/g)
    if (refs) deps.push(...refs)
  }
  return deps
}

/**
 * The authored position of a node, in Loomor terms: `line` is 1-based inside the
 * TEMPLATE string and `column` is 0-based (Vue's own convention). Codegen copies
 * them onto the lines it emits, and that is all a source map needs; a node the
 * parser could not place carries none, so it simply stays unmapped.
 * @private
 */
function nodePosition(vueNode: any) {
  const start = vueNode?.loc?.start
  if (!start || typeof start.line !== 'number') return {}
  const column = typeof start.column === 'number' ? start.column : 0
  // BOTH spellings are needed, and both are read. Codegen and the source map take the
  // flat `line`/`column` pair; every ERROR site passes `node.loc` (`validator.ts`,
  // `const-tags.ts`, `motion.ts`, `scan.ts`), which stayed `undefined` while the parser
  // wrote only the flat pair — so every author error reported line 0, and the formatted
  // block the CLI printed could name the code and the file and never WHERE the tag was.
  // The 2026-11-18 field report found it through a page whose layout validation failed:
  // the message was a bare `Validation failed with 1 error(s)` (project 09 F3).
  return { line: start.line, column, loc: { line: start.line, column } }
}

/**
 * The 1-based line a recorded position names, or 0 when the record carries none.
 *
 * TWO shapes reach a validator and both are called "loc": the parser's own position
 * (`{ line, column }`, what `nodePosition` records and every Loomor node carries) and a
 * full RANGE (`{ start, end }`, what Vue hands back and what a hand-written error uses).
 * Every reader read `loc.start.line`, so an author error from the parser's own tree
 * reported line 0 — the formatted block named the code and the file and could not say
 * WHERE, which is the whole point of the block (project 09 F3).
 *
 * @param loc - A position or a range
 * @returns The line, 0 when unknown
 * @public
 */
export function lineOf(loc: any): number {
  const line = loc?.start?.line ?? loc?.line
  return typeof line === 'number' && line > 0 ? line : 0
}

/**
 * The column a recorded position names, 0 when the record carries none.
 * The companion of `lineOf`, and read for the same reason.
 *
 * @param loc - A position or a range
 * @returns The column
 * @public
 */
export function columnOf(loc: any): number {
  const column = loc?.start?.column ?? loc?.column
  return typeof column === 'number' ? column : 0
}

/**
 * Convert Vue AST to Loomor AST format.
 * @private
 */
function convertVueToLoomorAST(vueNode: any) {
  if (!vueNode) return null
  
  // Root node (type 0)
  if (vueNode.type === 0) {
    const root = {
      type: 'root',
      children: [] as any[],
      deps: [] as any[],
      ...nodePosition(vueNode)
    }
    
    if (vueNode.children && vueNode.children.length > 0) {
      for (const child of vueNode.children) {
        const converted = convertVueToLoomorAST(child)
        if (converted) {
          root.children.push(converted)
          if (converted.deps) {
            root.deps.push(...converted.deps)
          }
        }
      }
    }
    
    return root
  }
  
  // Element node (type 1)
  if (vueNode.type === 1) {
    const element = {
      type: vueNode.tag === 'Cabin' ? 'cabin' : 'element',
      tag: vueNode.tag,
      attrs: {} as Record<string, any>,
      children: [] as any[],
      deps: [] as any[],
      ...nodePosition(vueNode)
    } as Record<string, any>

    // The element's NAMESPACE, which only the parser can decide: 0 is HTML, `NS_SVG`
    // is 1, `NS_MATHML` is 2. It is ancestor-based, not tag-based — `<a>`, `<title>` and
    // `<script>` mean different things in each — so it is carried rather than
    // re-derived, and it is carried WHOLE. HTML is the only value that needs no flag:
    // `createElement` already means it and no name there is attribute-only. A boolean
    // (the `svg` flag this replaces) answered "is this MathML?" with `false` and built
    // MathML elements in the HTML namespace — the same silent, unpainted DOM the flag
    // exists to prevent, one namespace over.
    //
    // Both readers consult it (`compiler/dom-props` is where the two answers live): the
    // CREATION of every element the client builds, and every `:binding` — on a foreign
    // element each one is written as an ATTRIBUTE, because `cx`, `cy`, `d`, `r`, ... are
    // read-only IDL accessors, so `el.cx = 4` throws and the binding never paints.
    if (vueNode.ns === NS_SVG || vueNode.ns === NS_MATHML) element.ns = vueNode.ns
    
    // Convert props/attributes
    if (vueNode.props && vueNode.props.length > 0) {
      for (const prop of vueNode.props) {
        // Regular attribute (type 6)
        if (prop.type === 6) {
          element.attrs[prop.name] = prop.value?.content || ''
        }
        
        // Directive (type 7)
        if (prop.type === 7) {
          const { attrName, attrValue, deps } = convertVueDirective(prop)
          if (attrName) {
            element.attrs[attrName] = attrValue
            if (deps) element.deps.push(...deps)
          }
        }
      }
    }
    
    // Convert children
    if (vueNode.children && vueNode.children.length > 0) {
      for (const child of vueNode.children) {
        const converted = convertVueToLoomorAST(child)
        if (converted) {
          element.children.push(converted)
          if (converted.deps) {
            element.deps.push(...converted.deps)
          }
        }
      }
    }
    
    return element
  }
  
  // Text node (type 2)
  if (vueNode.type === 2) {
    const textNode = {
      type: 'text',
      value: vueNode.content,
      children: [] as any[],
      deps: extractDeps(vueNode.content),
      ...nodePosition(vueNode)
    }
    return textNode
  }
  
  // Interpolation node (type 5) - {{ expression }}
  if (vueNode.type === 5) {
    const content = extractVueInterpolationContent(vueNode)
    const textValue = `{{ ${content} }}`
    const textNode = {
      type: 'text',
      value: textValue,
      children: [] as any[],
      deps: extractDeps(textValue),
      ...nodePosition(vueNode)
    }
    return textNode
  }
  
  // Compound expression (type 8) - mixed text + interpolations
  if (vueNode.type === 8) {
    let reconstructed = ''
    
    for (const child of vueNode.children) {
      if (typeof child === 'string') {
        reconstructed += child
      } else if (child.type === 5) { // INTERPOLATION
        const content = extractVueInterpolationContent(child)
        reconstructed += `{{ ${content} }}`
      } else if (child.type === 4) { // SIMPLE_EXPRESSION
        reconstructed += child.content
      }
    }
    
    const textNode = {
      type: 'text',
      value: reconstructed,
      children: [] as any[],
      deps: extractDeps(reconstructed),
      ...nodePosition(vueNode)
    }
    return textNode
  }
  
  // Comment node (type 3) - skip
  if (vueNode.type === 3) {
    return null
  }
  
  // Other node types - skip
  return null
}

/**
 * The modifiers Vue parsed off a directive (`@click.stop` → `['stop']`).
 *
 * They belong to the BINDING, not to the event name: `@click.stop` fires on
 * `click`. Dropping them is what made the modifier silently do nothing — and a
 * modifier-only binding (`@click.stop`, no expression) compile to an empty
 * listener, invalid JS that failed the whole island at mount.
 * @private
 */
function directiveModifiers(directive: any): string[] {
  return (directive?.modifiers || [])
    .map((modifier: any) => String(modifier?.content ?? modifier))
    .filter(Boolean)
}

/**
 * Split an authored event attribute name into its event and its modifiers.
 *   @click        → { event: 'click', modifiers: [] }
 *   @click.stop   → { event: 'click', modifiers: ['stop'] }
 *   @submit.prevent.stop → { event: 'submit', modifiers: ['prevent','stop'] }
 * @private
 */
function splitEventAttr(name: string): { event: string, modifiers: string[] } {
  const [event, ...modifiers] = String(name).split('.')
  return { event, modifiers: modifiers.filter(Boolean) }
}

/**
 * Convert Vue directive to Loomor attribute.
 * @private
 */
function convertVueDirective(directive: any) {
  const name = directive.name
  const arg = directive.arg?.content
  
  let attrName: any = null
  let attrValue: any = ''
  const deps: any[] = []
  
  // v-bind:attr or :attr
  if (name === 'bind') {
    attrName = arg ? `:${arg}` : null
    attrValue = { dynamic: true, value: extractVueExpression(directive.exp) }
    if (directive.exp) {
      deps.push(...extractDepsFromVueExpr(directive.exp))
    }
  }
  // v-on:event or @event — `.stop`/`.prevent` ride along in `modifiers` so the
  // emit sites can apply them (`compileEventListener`).
  else if (name === 'on') {
    attrName = arg ? `@${arg}` : null
    attrValue = {
      event: true,
      handler: extractVueExpression(directive.exp),
      modifiers: directiveModifiers(directive),
    }
  }
  // v-slot / #name — the AUTHORED form is `#name`, and the name is data the
  // compiler needs (`#pending`/`#fulfilled`/`#rejected` belong to `<Await>`, `#fallback` to `<ErrorBoundary>`). Vue hands the name in `arg`, so
  // it is preserved as `#name`; dropping it made every named Template look alike.
  else if (name === 'slot') {
    attrName = arg ? `#${arg}` : 'v-slot'
    attrValue = ''
  }
  // v-model
  else if (name === 'model') {
    attrName = ':value'
    attrValue = { dynamic: true, value: extractVueExpression(directive.exp) }
    if (directive.exp) {
      deps.push(...extractDepsFromVueExpr(directive.exp))
    }
  }
  // Other directives (v-if, v-for, etc.)
  else {
    attrName = `v-${name}`
    attrValue = extractVueExpression(directive.exp)
    if (directive.exp) {
      deps.push(...extractDepsFromVueExpr(directive.exp))
    }
  }
  
  return { attrName, attrValue, deps }
}

/**
 * Extract expression content from Vue expression node.
 * @private
 */
function extractVueExpression(exp: any) {
  if (!exp) return ''
  
  // Simple expression (type 4)
  if (exp.type === 4) {
    return exp.content
  }
  
  // Compound expression (type 8)
  if (exp.type === 8) {
    return exp.children
      .map((child: any) => {
        if (typeof child === 'string') return child
        if (child.content) return child.content
        return ''
      })
      .join('')
  }
  
  return String(exp)
}

/**
 * Extract interpolation content from Vue interpolation node.
 * @private
 */
function extractVueInterpolationContent(interpolation: any) {
  if (!interpolation.content) return ''
  
  // Simple expression (type 4)
  if (interpolation.content.type === 4) {
    return interpolation.content.content
  }
  
  // Compound expression (type 8)
  if (interpolation.content.type === 8) {
    return interpolation.content.children
      .map((child: any) => {
        if (typeof child === 'string') return child
        if (child.content) return child.content
        return ''
      })
      .join('')
  }
  
  return String(interpolation.content)
}

/**
 * Extract dependencies from Vue expression node.
 * @private
 */
function extractDepsFromVueExpr(exp: any) {
  const exprStr = extractVueExpression(exp)
  const refs = exprStr.match(/(state|props|bridge)\.[a-zA-Z_$][\w.]*/g)
  return refs || []
}

/**
 * Legacy parser (fallback when Vue parser fails).
 * @private
 */
function parseTemplateLegacy(template: any) {
  const root = { type: 'root', children: [] as any[], deps: [] as any[] }
  const stack = [root]
  let i = 0

  while (i < template.length) {
    // Text content
    if (template[i] !== '<') {
      let end = template.indexOf('<', i)
      if (end === -1) end = template.length
      const text = template.slice(i, end).trim()
      if (text) {
        const node = createTextNode(text)
        stack[stack.length - 1].children.push(node)
        node.deps = extractDeps(text)
      }
      i = end
      continue
    }

    // Comment
    if (template.startsWith('<!--', i)) {
      const end = template.indexOf('-->', i + 4)
      i = end !== -1 ? end + 3 : template.length
      continue
    }

    // Closing tag
    if (template[i + 1] === '/') {
      const end = template.indexOf('>', i)
      if (end === -1) break
      stack.pop()
      i = end + 1
      continue
    }

    // Opening tag
    const end = findTagEnd(template, i)
    const tagStr = template.slice(i + 1, end)
    const selfClosing = tagStr.endsWith('/')

    const [tagInfo, attrsStr] = splitTagAndAttrs(tagStr)
    const tagName = tagInfo.replace('/', '').trim().split(/\s/)[0]

    const attrs = parseAttributes(attrsStr)
    
    // Cabin: create special AST node for component embedding
    let node
    if (tagName === 'Cabin') {
      node = { type: 'cabin', tag: 'Cabin', attrs, children: [] as any[], deps: [] as any[] }
    } else {
      node = createElementNode(tagName, attrs)
    }

    // Add to parent
    stack[stack.length - 1].children.push(node)

    if (!selfClosing && !isSelfClosing(tagName)) {
      stack.push(node)
    }

    i = end + 1
  }

  return root
}

/**
 * Normalize attribute bindings.
 * FIXED: regex now includes @ for event bindings (@click, @input, etc.)
 * @param {string} raw - Raw attribute string
 * @returns {object} Parsed attributes
 */
function parseAttributes(raw: any) {
  const attrs: Record<string, any> = {}
  if (!raw) return attrs

  // Fixed regex: now includes @ for event handlers like @click, and `.` so a
  // modifier (`@click.stop`) stays one attribute name instead of being split
  // into two (the second of which carried no value).
  const regex = /(@?[\w:.-]+)(?:="([^"]*)"|='([^']*)'|="([^"]*))/g
  let match
  while ((match = regex.exec(raw)) !== null) {
    const authored = match[1]
    const value = match[2] || match[3] || match[4] || true
    if (authored === ':class' || authored.startsWith(':')) {
      attrs[authored] = { dynamic: true, value }
    } else if (authored.startsWith('@')) {
      // `@click.stop` with no value has no handler; the modifier still runs.
      const { event, modifiers } = splitEventAttr(authored.slice(1))
      attrs[`@${event}`] = { event: true, handler: value === true ? '' : value, modifiers }
    } else {
      attrs[authored] = value
    }
  }
  return attrs
}

/**
 * Parse page metadata from <body> attributes.
 * @param {string} html - Full page HTML
 * @returns {{ mode: string, ttl: number|null }}
 */
export function parsePageMetadata(html: any) {
  // Comments first (02 §2): a document whose note quotes `<body data-loomor-mode="isr">`
  // declares nothing, and this reader is what hands the page its delivery policy.
  const scan = maskHtmlComments(html)
  const modeMatch = scan.match(/<body[^>]*data-loomor-mode="([^"]+)"/)
  const ttlMatch = scan.match(/<body[^>]*data-loomor-ttl="([^"]+)"/)

  return {
    mode: modeMatch ? modeMatch[1] : 'ssr',
    ttl: ttlMatch ? parseInt(ttlMatch[1], 10) : null
  }
}

// ──────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────

/**
 * The half-open ranges `[from, to)` of every CLOSED HTML comment in `source`.
 *
 * One scan for every reader that has to know whether a match is prose or markup: a
 * comment is TEXT (02 §2), so a tag written inside one is not a tag, and a reader that
 * takes it as one turns an author's note into a region, a block, a marker or a cache
 * policy. An UNCLOSED `<!--` closes at the first `-->` it can find (or is left alone when
 * there is none), which is the browser's own answer.
 * @private
 */
export function commentSpans(source: any): Array<[number, number]> {
  const text = String(source ?? '')
  const spans: Array<[number, number]> = []
  let from = text.indexOf('<!--')
  while (from !== -1) {
    const to = text.indexOf('-->', from + 4)
    if (to === -1) break
    spans.push([from, to + 3])
    from = text.indexOf('<!--', to + 3)
  }
  return spans
}

/**
 * True when `index` lies inside a CLOSED HTML comment — the predicate a reader uses when
 * it must KEEP the bytes it matched (a `replace`, a slice): masking hides the comment from
 * the scan, and this says whether the match the scan found was prose.
 * @private
 */
export function insideHtmlComment(source: any, index: number): boolean {
  for (const [from, to] of commentSpans(source)) {
    if (index >= from && index < to) return true
  }
  return false
}

/**
 * A copy of `source` whose CLOSED HTML comments are blanked — same length, newlines kept,
 * so every index and line number still points at the original string.
 *
 * An HTML comment is prose (02 §2) and every TAG rule already reads it as text
 * (`blockCaseFindings`, `scan.ts :: pageTagFindings`). The block READERS have to share
 * that rule: a comment that NAMES a block tag used to be taken as the tag itself.
 *
 * An UNCLOSED `<!--` is left alone: with no `-->` there is no comment to blank, and
 * masking the rest of the file would hide the very tags the caller is looking for.
 *
 * Exported because the rule belongs to the FORMAT, not to this READER: the layout splitter
 * and the layout composer read a shell's bytes beside the page's, and every page marker
 * reader reads a document the browser will parse with the same rule — a name, a region or
 * a block tag written in a comment is prose everywhere (see `layouts.ts`, `ssrPage.ts ::
 * pageMarkers`, `islandInjector.ts :: annotateMarkers`, 09 row 213).
 * @private
 */
export function maskHtmlComments(source: any): string {
  const text = String(source ?? '')
  const spans = commentSpans(text)
  if (spans.length === 0) return text
  let masked = ''
  let at = 0
  for (const [from, to] of spans) {
    masked += text.slice(at, from) + text.slice(from, to).replace(/[^\n]/g, ' ')
    at = to
  }
  return masked + text.slice(at)
}

function extractTag(source: any, tag: any, exactCase = false) {
  // Match the opening tag, then scan for the MATCHING closing tag: block tags may
  // nest the same tag name (e.g. <Template #fallback> inside a Template block), so a non-greedy regex would cut the block at the inner close.
  //
  // Both scans run over a copy whose CLOSED HTML comments are blanked (same length,
  // newlines kept, so every index and line still points at the original): a comment is
  // prose (02 §2), so a `<Script>` (or `</Script>`) written inside one is not the block.
  // Measured on a field project's layout: a comment saying “... its `<Script>` runs on the
  // server only ...” made the block START in the comment, so the "script" was the prose
  // plus the real code, the real `<Script>` was never read, and the page answered 500 at
  // request time with the JavaScript's own parse error (`Missing semicolon`) instead of
  // anything the author could act on. The tag rules already read comments as text
  // (`blockCaseFindings` blanks them the same way); the block reader now shares that rule.
  const scan = maskHtmlComments(source)
  const flags = exactCase ? '' : 'i'
  const openRe = new RegExp(`<${tag}(?:\\s[^>]*)?>`, flags)
  const open = openRe.exec(scan)
  if (!open) return null

  const contentStart = open.index + open[0].length
  const scanRe = new RegExp(`<${tag}(?:\\s[^>]*)?(/?)>|</${tag}\\s*>`, `${flags}g`)
  scanRe.lastIndex = contentStart

  let depth = 1
  let hit
  while ((hit = scanRe.exec(scan)) !== null) {
    const isClosing = /^<\//.test(hit[0])
    if (isClosing) {
      depth--
      if (depth === 0) {
        return block(source, contentStart, hit.index, open.index, open[0])
      }
    } else if (!hit[1]) {
      depth++
    }
  }

  // Unclosed block: keep the remainder (validation reports the missing close).
  return block(source, contentStart, source.length, open.index, open[0])
}

/**
 * Build one block record: the raw content plus the two lines that matter — the
 * wrapper tag (`line`) and the first authored character (`contentLine`).
 * @private
 */
function block(source: any, contentStart: number, contentEnd: number, openIndex: number, opening: string): SourceBlock {
  const raw = source.slice(contentStart, contentEnd)
  const trimmed = raw.trim()
  // The content is trimmed, so its first line is not necessarily the line right
  // after `<Template>`: an opening tag alone on its line would otherwise map every
  // template node one line above where the author wrote it.
  const leading = trimmed ? raw.indexOf(trimmed) : 0
  return {
    content: trimmed,
    opening,
    line: getLineNumber(source, openIndex),
    contentLine: getLineNumber(source, contentStart + Math.max(0, leading)),
  }
}

function extractAttribute(content: any, attr: any) {
  const regex = new RegExp(`${attr}="([^"]+)"`)
  const match = content.match(regex)
  return match ? match[1] : null
}

function findTagEnd(source: any, start: any) {
  let i = start + 1
  let depth = 0
  while (i < source.length) {
    if (source[i] === '"') { i = skipString(source, i) + 1; continue }
    if (source[i] === '<' && source[i + 1] !== '/' && source[i + 1] !== '!') depth++
    if (source[i] === '>' && depth === 0) return i
    if (source[i] === '/' && source[i - 1] === '<') depth--
    i++
  }
  return source.length
}

function skipString(source: any, start: any) {
  let i = start + 1
  while (i < source.length && source[i] !== '"') i++
  return i
}

function splitTagAndAttrs(str: any) {
  const parts = str.trim().split(/\s+/)
  return [parts[0], parts.slice(1).join(' ')]
}

function createTextNode(text: any) {
  return { type: 'text', value: text, children: [] as any[], deps: [] as any[] }
}

function createElementNode(tag: any, attrs: any) {
  return { type: 'element', tag, attrs, children: [] as any[], deps: [] as any[] }
}

function isSelfClosing(tag: any) {
  return ['input', 'br', 'hr', 'img', 'link', 'meta', 'Slot', 'Fragment', 'Cabin'].includes(tag)
}

function getLineNumber(source: any, index: any) {
  return source.slice(0, index).split('\n').length
}

/**
 * @typedef {object} FileBlocks
 * @property {object|null} island - Island or Cabin block
 * @property {object|null} template - Template block
 * @property {object|null} script - Script block
 * @property {object|null} style - Style block
 * @property {string} islandName - Island or Cabin name attribute
 * @property {boolean} isCabin - True if this is a Cabin, false if Island
 */

/**
 * @typedef {object} ASTNode
 * @property {'root'|'element'|'text'} type
 * @property {string} [tag] - Element tag name
 * @property {string} [value] - Text value
 * @property {object} [attrs] - Element attributes
 * @property {ASTNode[]} children
 * @property {string[]} deps - Extracted dependencies
 */
