/**
 * Static-shell pass — precompute the markup of fully static subtrees.
 *
 * A template subtree with no binding, event, ref, loop or region is the same
 * markup on every render. Two things follow:
 *
 *  - the CLIENT mount/branch/loop builders need not emit `createElement` +
 *    `setAttribute` + `appendChild` per node: one `<template>` parse of the
 *    precomputed HTML builds the subtree in a single step and the browser's
 *    parser does the work in C++;
 *  - the SSR emitter needs no `html.push('…')` per node: one constant.
 *
 * More important than either is what makes the pass worth having for CABINS. A
 * cabin is a compile-time include, so a cabin used N times in a
 * module repeats its render code N times. When the expanded subtree is static,
 * all N uses serialize to the SAME string; the module-level shell table keeps
 * one copy and every use points at it. The dedupe is by content, not by name:
 * two different cabins that happen to render the same markup share it too.
 *
 * The pass never changes markup. It only replaces *how* identical markup is
 * produced, so the SSR/HTML contract and the hydration contract
 * are untouched.
 *
 * Scope, stated rather than implied:
 *  - a subtree inside a `<For>` is NOT shelled: the item builder stamps
 *    `data-loomor-item`/`data-loomor-iref` and re-renders per item, so the
 *    markup is not the same on every render and the shell would be wrong;
 *  - control-flow tags (`If`/`For`/`Show`/`Portal`/`ClientOnly`/`Html`/arms)
 *    are boundaries: the collector never descends into them, so a shell always
 *    describes one ordinary element subtree;
 *  - a `<Sandbox>` capsule host is a boundary too: its identity is the
 *    element the capsule attaches to and the island queries for, so it is always
 *    BUILT by the mount path rather than hidden inside an opaque markup literal;
 *  - roots whose HTML parsing context differs from a plain container
 *    (`table`/`tr`/`td`, `select`/`option`, `template`, `script`, …) are not
 *    shelled on the client — `<template>.innerHTML` normalizes them differently;
 *  - a FOREIGN subtree (SVG, MathML) is shelled only when its ROOT is the element that
 *    supplies the parse context (`NAMESPACE_ROOT_TAGS`): `<template>.innerHTML =
 *    '<svg>…</svg>'` yields the SVG namespace, while a bare `<g>`/`<circle>`/`<mi>`
 *    yields HTML unknown elements — a
 *    shell would then build a second, wrong copy of markup SSR wrote correctly (both
 *    are only strings, so the parity guard sees nothing). Every other node in that
 *    namespace is built explicitly with `createElementNS` (compiler/dom-props ::
 *    elementCreationExpression);
 *  - tiny subtrees stay explicit: below `MIN_SHELL_LENGTH` the shell string plus
 *    a helper call costs more than the two or three statements it replaces.
 *
 * @module compiler/static-shell
 */

import { NAMESPACE_ROOT_TAGS } from './dom-props.js'

/** Tags that are control flow / wrappers, never a static element subtree. */
const CONTROL_TAGS = new Set([
  'If', 'For', 'Show', 'Portal', 'ClientOnly', 'Html',
  'Await', 'Switch', 'Case', 'Default', 'Template', 'Slot', 'Fragment',
  'ErrorBoundary',
])

/** Void elements: a client `createElement('br')` has no closing tag. @private */
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link',
  'meta', 'source', 'track', 'wbr',
])

/**
 * Elements whose descendants' whitespace IS content: the UA stylesheet overrides the
 * CSS `white-space` initial value (`pre`, `textarea`, `xmp`, `listing`) or the content
 * is raw/RCDATA (`script`, `style`, `title`, `textarea`). A pretty layout newline
 * inside one of these is a character the author never typed, so both serializers
 * (the live emitter's `ctx.preserve` and this file) switch layout off for the whole
 * subtree and keep text verbatim.
 * @private
 */
export const WHITESPACE_PRESERVING = new Set(['pre', 'textarea', 'title', 'script', 'style', 'xmp', 'listing', 'plaintext'])

/**
 * Root tags whose `<template>.innerHTML` parsing context is NOT a plain
 * container. A `<tr>` parsed on its own is dropped (or kept as text) by the HTML
 * parser, so the shell would not produce the element the mount path builds.
 * Subtrees NESTED under `<table>` are fine and stay eligible.
 * @private
 */
const UNSAFE_SHELL_ROOTS = new Set([
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'colgroup',
  'col', 'select', 'option', 'optgroup', 'textarea', 'title', 'script',
  'style', 'template', 'html', 'head', 'body', 'frameset',
])

/**
 * Shortest compact markup worth replacing with a template parse.
 *
 * Below this a leaf element (`<img src alt width height>`) costs more as literal +
 * helper call than as one `createElement` + a few `setAttribute`s, and it would make
 * the template-parse path responsible for markup that never carried render code
 * worth removing.
 * @private
 */
const MIN_SHELL_LENGTH = 64

/** One precomputed shell: its stable id and the compact client markup. */
export interface StaticShellEntry {
  id: number
  html: string
  /** How many subtrees in this module resolved to this string (cabin dedupe). */
  uses: number
}

/** The pass result: one lookup for codegen, one table for the prelude. */
export interface StaticShellSet {
  /** The shell id for this exact AST node, or undefined when it is not static. */
  idOf: Map<any, number>
  entries: StaticShellEntry[]
  /** Subtrees that were eligible but collapsed into an existing entry. */
  deduped: number
}

/** Attribute value accessor (plain string or the parser's `{ value }`). @private */
function attrValue(raw: any): string {
  if (raw && typeof raw === 'object') return String((raw as any).value ?? (raw as any).handler ?? '')
  return String(raw ?? '')
}

/** Text content of a text node. @private */
function textOf(node: any): string {
  return String(node?.value ?? node?.content ?? '')
}

/** Whitespace-only text is layout, not content (SSR drops it). @private */
function isWhitespaceText(node: any): boolean {
  return !!node && node.type === 'text' && textOf(node).trim() === ''
}

/**
 * Whether one node is a fully static element subtree: no dynamic attribute, event,
 * directive, binding text, control tag or slot template anywhere inside.
 *
 * @param node - AST node
 * @returns true when the node renders the same markup on every render
 */
export function isStaticSubtree(node: any): boolean {
  if (!node || typeof node !== 'object') return false
  // A motion target carries compiler-embedded data. A shell is
  // rebuilt from `attrs` alone, so hoisting the subtree would silently drop
  // `data-motion` and the motion would exist only on pages where the shell pass
  // did not fire. The check is per-node, so an ancestor of a target is static too.
  if (Array.isArray(node._motions) && node._motions.length > 0) return false
  if (node.type === 'text') return !textOf(node).includes('{{')
  if (node.type !== 'element') return false
  if (CONTROL_TAGS.has(node.tag)) return false
  // A capsule host is never shelled: the tag's lowered record is what
  // the client attaches a capsule to, and it must stay a built element.
  if (node._loomor === 'sandbox') return false
  if (UNSAFE_SHELL_ROOTS.has(node.tag)) return false
  for (const [key, raw] of Object.entries<any>(node.attrs || {})) {
    if (key.startsWith(':') || key.startsWith('@') || key.startsWith('#') || key.startsWith('v-')) return false
    if (key === 'each' || key === ':each') return false
    if (attrValue(raw).includes('{{')) return false
  }
  return (node.children || []).every((child: any) => isStaticSubtree(child))
}

/** Escape text content for compact HTML (the parser decodes it back). @private */
function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Escape an attribute value for compact HTML. @private */
function escapeAttribute(value: string): string {
  return escapeText(value).replace(/"/g, '&quot;')
}

/**
 * Compact HTML for one fully static subtree — the exact DOM the client mount
 * builder creates today, without SSR's layout indentation and without any node
 * it does not create (the parser in `dom-double` reads it back the same way a
 * browser's `<template>` does).
 *
 * @param node - A static element node
 * @returns Compact markup, or null when the node is not serializable as a shell
 */
function compactStaticMarkup(node: any): string | null {
  if (!node || node.type !== 'element' || !isStaticSubtree(node)) return null
  const parts: string[] = []
  const write = (current: any) => {
    if (current.type === 'text') {
      parts.push(escapeText(textOf(current)))
      return
    }
    if (current.type !== 'element' || CONTROL_TAGS.has(current.tag) || UNSAFE_SHELL_ROOTS.has(current.tag)
      || current._loomor === 'sandbox') {
      throw new Error(`[Loomor] static shell contains a non-static node <${current.tag || current.type}>`)
    }
    parts.push(`<${current.tag}`)
    for (const [key, raw] of Object.entries<any>(current.attrs || {})) {
      // The client mount path sets every non-binding attribute, exactly these.
      if (key.startsWith(':') || key.startsWith('@')) continue
      parts.push(` ${key}="${escapeAttribute(attrValue(raw))}"`)
    }
    parts.push('>')
    if (VOID_TAGS.has(current.tag)) return
    for (const child of current.children || []) write(child)
    parts.push(`</${current.tag}>`)
  }
  write(node)
  return parts.join('')
}

/**
 * SSR markup for one fully static subtree at a given template depth.
 *
 * This mirrors `codegen-ssr`'s element emitter: a nested element is
 * one line per tag, a text-only element stays inline, void and empty elements are
 * one line, whitespace-only text is dropped, and block text runs are collapsed
 * and escape `&`, `<` and `>`. It exists here (rather than calling the emitter)
 * so the shell table can be built once, before either generator emits statements.
 *
 * @param node - A static element node
 * @param depth - Template depth (0 = island root children)
 * @param indentFirst - Indent the FIRST line too. False for the entry call only: the
 *   SSR emitter puts this literal in a chunk of its own, and `chunkPrefix` decides
 *   its layout. Every nested line carries its own indentation.
 * @returns Markup lines, already indented, exactly as the SSR emitter writes them
 */
export function ssrStaticMarkup(node: any, depth: number, indentFirst = false): string[] {
  const indent = '  '.repeat(depth)
  const all = node.children || []
  const entries: any[] = []
  for (let index = 0; index < all.length; index++) {
    const child = all[index]
    if (isWhitespaceText(child)) continue
    const last = entries[entries.length - 1]
    if (child.type === 'text') {
      if (last && last.kind === 'text' && last.lastIndex === index - 1) {
        last.nodes.push(child)
        last.lastIndex = index
        continue
      }
      entries.push({ kind: 'text', nodes: [child], lastIndex: index })
      continue
    }
    entries.push({ kind: 'node', node: child })
  }

  const isVoid = VOID_TAGS.has(node.tag)
  // A whitespace-preserving element and everything inside it is ONE line: no indent
  // between its children, and text exactly as authored (F-12's second shape — a
  // `<pre>` was serialized with layout newlines between its children).
  if (WHITESPACE_PRESERVING.has(node.tag)) return [(indentFirst ? indent : '') + preservedMarkup(node)]
  const inline = !isVoid && entries.length > 0
    && entries.every((entry) => entry.kind === 'text')
    && all.every((child: any) => !textOf(child).includes('\n'))
  // No leading indent on the FIRST line of the entry call: the caller prefixes the
  // whole literal with its chunk's own layout (F-12). Any other line keeps its
  // absolute depth indentation, like the live emitter's chunks do.
  const open = (indentFirst ? indent : '') + ssrOpenTag(node)

  if (isVoid) return [open]
  if (all.length === 0 || entries.length === 0) return [`${open}</${node.tag}>`]
  if (inline) {
    // Inline text keeps its exact spacing (`Tasks ({{ count }})`): the SSR emitter
    // does not collapse it, so a shell must not either.
    const value = entries[0].nodes.map(textOf).join('')
    return [`${open}${escapeText(value)}</${node.tag}>`]
  }

  const lines = [open]
  for (const entry of entries) {
    if (entry.kind === 'text') {
      const value = entry.nodes.map(textOf).join('')
      const collapsed = collapseText(value)
      // NO layout indent, exactly like the live emitter's text run (F-12): the lines
      // are joined with `\n`, so an indent here lands inside the text node. A shell
      // is markup the client parses too, so indentation would be padding no author
      // wrote — and visible in a `white-space: pre` subtree.
      if (collapsed !== '') lines.push(collapsed)
      continue
    }
    lines.push(...ssrStaticMarkup(entry.node, depth + 1, true))
  }
  lines.push(`${indent}</${node.tag}>`)
  return lines
}

/**
 * Compact markup for a whitespace-preserving subtree: the open tag the live emitter
 * uses (deferred `class`/`style` order), text escaped and NOT collapsed, and nothing
 * between children — the same characters the client's mount path builds.
 * @private
 */
function preservedMarkup(node: any): string {
  if (!node || typeof node !== 'object') return ''
  if (node.type === 'text') return escapeText(textOf(node))
  if (node.type !== 'element') return ''
  const open = ssrOpenTag(node)
  if (VOID_TAGS.has(node.tag)) return open
  return `${open}${(node.children || []).map(preservedMarkup).join('')}</${node.tag}>`
}

/** The static open tag, including the deferred class/style order SSR uses. @private */
function ssrOpenTag(node: any): string {
  let out = `<${node.tag}`
  let classValue: string | null = null
  let styleValue: string | null = null
  for (const [key, raw] of Object.entries<any>(node.attrs || {})) {
    // `as` is an ordinary attribute for a real element (`<link as="font">`); only
    // `<For as>` owns it, and that tag never emits an element.
    if (key.startsWith('@') || key === 'each' || key === ':each' || key === 'key') continue
    const value = attrValue(raw)
    if (key === 'class') { classValue = value; continue }
    if (key === 'style') { styleValue = value; continue }
    out += ` ${key}="${escapeAttribute(value)}"`
  }
  // `combineClass`/`combineStyle` append these AFTER the source-order attributes.
  if (classValue !== null) out += ` class="${escapeAttribute(classValue)}"`
  if (styleValue !== null && styleValue !== '') out += ` style="${escapeAttribute(styleValue)}"`
  return `${out}>`
}

/**
 * Collapse a block text run the way the SSR emitter does for a fully static run:
 * whitespace runs become one space, edges are kept (the emitter's `first`/`last`
 * trimming only applies to fragments AROUND an interpolation, and a shell has none).
 * @private
 */
function collapseText(value: string): string {
  return escapeText(value).replace(/\s+/g, ' ')
}

/**
 * Count the elements and text a static subtree carries — the shape test that
 * keeps a one-element leaf out of the shell table even when its attribute list is
 * long (an `<img srcset …>` is one `createElement`, not render code worth hoisting).
 * @private
 */
function staticShape(node: any): { elements: number; text: number } {
  if (!node || typeof node !== 'object') return { elements: 0, text: 0 }
  if (node.type === 'text') return { elements: 0, text: textOf(node).length }
  const own = node.type === 'element' ? 1 : 0
  let elements = own
  let text = 0
  for (const child of node.children || []) {
    const shape = staticShape(child)
    elements += shape.elements
    text += shape.text
  }
  return { elements, text }
}

/**
 * Walk the template once and collect every eligible static subtree, outermost
 * first. Identical markup is interned into ONE entry (this is where a repeated
 * cabin becomes one shell), so a module never ships the same literal twice.
 *
 * @param ast - The template AST (after cabin expansion and tag lowering)
 * @returns Lookup by node plus the ordered table the generators emit
 */
export function collectStaticShells(ast: any): StaticShellSet {
  const idOf = new Map<any, number>()
  const entries: StaticShellEntry[] = []
  const byHtml = new Map<string, StaticShellEntry>()
  let deduped = 0

  const visit = (node: any, inLoop: boolean) => {
    if (!node || typeof node !== 'object') return
    if (node.type !== 'element') return
    // A FOREIGN subtree (SVG, MathML) rides a shell only when its ROOT is the element that gives
    // the parse its context (`NAMESPACE_ROOT_TAGS`): the parser reads `<svg>…</svg>`/
    // `<math>…</math>` into the right namespace, a bare `<g>`/`<mi>` into HTML, and anything
    // else in that namespace would silently build HTML unknown elements where SSR wrote real
    // foreign elements (two strings, one wrong DOM — see the module header).
    const shellEligible = node.ns == null || NAMESPACE_ROOT_TAGS[node.ns] === node.tag
    if (!inLoop && shellEligible && isStaticSubtree(node)) {
      const html = compactStaticMarkup(node)
      const shape = staticShape(node)
      const worthwhile = shape.elements > 1 || (shape.elements === 1 && shape.text >= 20)
      if (html !== null && html.length >= MIN_SHELL_LENGTH && worthwhile) {
        const existing = byHtml.get(html)
        if (existing) {
          existing.uses++
          deduped++
          idOf.set(node, existing.id)
        } else {
          const entry: StaticShellEntry = { id: entries.length, html, uses: 1 }
          entries.push(entry)
          byHtml.set(html, entry)
          idOf.set(node, entry.id)
        }
        return // outermost only: the subtree is already precomputed
      }
    }
    // Control-flow bodies are separate builders; loop bodies re-render per item and
    // must never be shelled (the item stamps are per item).
    const loop = inLoop || node.tag === 'For'
    for (const child of node.children || []) visit(child, loop)
  }

  for (const child of ast?.children || []) visit(child, false)
  return { idOf, entries, deduped }
}
