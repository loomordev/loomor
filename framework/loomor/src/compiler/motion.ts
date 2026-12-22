/**
 * Motion IR — phase 1 (grammar + data).
 *
 * Status note (audit "Motion phase 1 only" is OUT OF DATE): the "phase 1" label marks what
 * THIS module does — build pure IR. The rest of the system is implemented too:
 * runtime/motion/MotionEngine.ts executes the IR via WAAPI (phase 2: execution,
 * interruption, teardown) with reactive state/bridge triggers (phase 3), locked by the
 * five motion conformance suites. Only phase 4 is still open
 * (`scope="global"`, cross-island choreography, `<delay>`/`<stagger>`/`<keyframes>`,
 * `strategy="resume"`).
 *
 * The Motion DSL is *motion as data the compiler can understand*: `<Motion>` owns a
 * timeline, resolves it to absolute times at compile time, and serializes the
 * result as pure data. Nothing here runs an animation — phase 1 has no runtime
 * consumer by design; the IR rides in `data-motion` on the target element so
 * hydration (phase 2) reads the same data SSR produced (dual delivery
 * of the manifest pattern).
 *
 * Wiring: `buildMotionIR` runs after cabin expansion, tag lowering,
 * loop-root wrapping and optimization, and before either generator — so the target
 * element is a node BOTH emitters will walk, and no later tree rewrite can drop an
 * embedded IR. It removes the four tags from the tree: they are compile-time
 * markers, not elements, and leaving one behind would print `<motion>` in SSR or
 * create it in `mount()` (the element-leak class the §3.2 matrix measures).
 *
 * Decisions the spec left open are recorded in the Motion review note §4 and repeated
 * at the point they matter below.
 *
 * @module compiler/motion
 */

import { extractDepsFromExpr } from './parser-reactive.js'
import { lineOf, columnOf } from './parser.js'
import { codedMessage } from './codedError.js'

/** `<Motion>` and its three step tags — compile-time only, never elements. */
export const MOTION_TAGS = new Set(['Motion', 'Animate', 'Sequence', 'Parallel'])

/** Allowed `mode` values. */
export const MOTION_MODES = new Set(['sequence', 'parallel'])
/** Allowed `scope` values; `global` is authored here but only executes in phase 4. */
export const MOTION_SCOPES = new Set(['island', 'global'])
/** Allowed hydration strategies. */
export const MOTION_STRATEGIES = new Set(['run', 'skip'])

/** The `Easing` grammar. @private */
const EASINGS = new Set(['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out'])

/**
 * The closed property list. The grammar states `css-property` without enumerating it, so
 * the whitelist is the list the compiler accepts (a superset of the transform paths it
 * names) plus CSS custom properties, which the same source allowed and WAAPI animates.
 * @private
 */
const PROPERTIES = new Set([
  'opacity',
  'transform.x', 'transform.y', 'transform.z',
  'transform.scale', 'transform.scaleX', 'transform.scaleY',
  'transform.rotate', 'transform.rotateX', 'transform.rotateY', 'transform.rotateZ',
  'transform.skew', 'transform.skewX', 'transform.skewY',
  'width', 'height',
  'background-color', 'color', 'border-color',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
])

/** Tags that never produce an element of their own; a `target` cannot be one. @private */
const NON_ELEMENT_TAGS = new Set([
  'Island', 'Cabin', 'Template', 'Slot', 'Fragment',
  'For', 'If', 'Show', 'Switch', 'Case', 'Default', 'Await',
  'Portal', 'ClientOnly', 'Html', 'ErrorBoundary', 'Text',
])

/** The IR contract between compiler and (future) runtime — pure, serializable data. */
export interface MotionStepIR {
  /** Absolute start, ms from the motion's start (delay already folded in). */
  at: number
  duration: number
  property: string
  /** `null` = the element's current computed value. */
  from: string | null
  to: string
  easing: string
}

export interface MotionTriggerIR {
  /** Authored condition, or `null` = run once, at mount. */
  when: string | null
  /** `state.<path>` | `bridge:<name>:<key>` — the qualified key form. */
  deps: string[]
}

export interface MotionTeardownIR {
  /** Running steps are cancelled on re-run and on island destroy. */
  cancel: true
}

export interface MotionIR {
  id: string
  scope: 'island' | 'global'
  target: string
  strategy: 'run' | 'skip'
  triggers: MotionTriggerIR[]
  timeline: MotionStepIR[]
  teardown: MotionTeardownIR
}

/** One validation-shaped error (the same record every compiler check produces). */
export interface MotionError {
  code: string
  legacyCode: null
  message: string
  file: null
  line: number
  column: number
  loc: any
}

const EMPTY_LOC = { start: { line: 0, column: 0, offset: 0 }, end: { line: 0, column: 0, offset: 0 }, source: '' }

/** @private */
function error(code: string, message: string, loc: any): MotionError {
  return {
    code,
    legacyCode: null,
    message,
    file: null,
    // A node's own position or a range — the same two shapes `parser.ts :: lineOf` reads.
    line: lineOf(loc),
    column: columnOf(loc),
    loc: loc || EMPTY_LOC,
  }
}

/** Attribute value accessor (plain string or the parser's `{ value }`). @private */
function attrOf(node: any, key: string): string | null {
  const raw = node?.attrs?.[key]
  if (raw === undefined || raw === null) return null
  return String(typeof raw === 'object' ? (raw.value ?? '') : raw)
}

/**
 * Parse the `Time` grammar: `Number ms` | `Number s`, finite and
 * non-negative. A bare number is NOT a time — it is the ambiguity `E_MOTION_BAD_TIME`
 * exists for.
 *
 * @param value - Authored duration/delay
 * @returns Milliseconds, or null when the value is outside the grammar
 */
export function parseMotionTime(value: any): number | null {
  if (value === undefined || value === null) return null
  const text = String(value).trim()
  const match = /^(\d+(?:\.\d+)?|\.\d+)(ms|s)$/.exec(text)
  if (!match) return null
  const amount = Number(match[1]) * (match[2] === 's' ? 1000 : 1)
  return Number.isFinite(amount) && amount >= 0 ? amount : null
}

/** Is this one of the `Easing` productions (named or `cubic-bezier(a,b,c,d)`)? */
export function isMotionEasing(value: any): boolean {
  const text = String(value ?? '').trim()
  if (EASINGS.has(text)) return true
  return /^cubic-bezier\(\s*-?\d*\.?\d+\s*,\s*-?\d*\.?\d+\s*,\s*-?\d*\.?\d+\s*,\s*-?\d*\.?\d+\s*\)$/.test(text)
}

/** Is this a property the WAAPI adapter can animate (closed list + `--custom`)? */
export function isMotionProperty(value: any): boolean {
  const text = String(value ?? '').trim()
  return PROPERTIES.has(text) || text.startsWith('--')
}

/**
 * Whether a `when` expression is statically analyzable.
 *
 * Accepted roots are `state.*` and `bridge.<name>.<key>` only — the two TriggerSpec
 * sources of §6. Function calls, dynamic key access, `props`/`computed` roots and
 * free identifiers are rejected: the compiler cannot turn them into dependencies,
 * and the DSL's lock is "if it cannot be analyzed at compile time, it has no place
 * in Motion DSL". (`bridge('nav')` is a CALL — the spec's own example; see the
 * review's C-04.)
 *
 * @param value - Authored `when` value (may be empty)
 * @returns `{ deps }` when analyzable, `{ reason }` otherwise
 */
export function analyzeMotionWhen(value: any): { deps: string[] } | { reason: string } {
  const expression = String(value ?? '').trim()
  if (!expression) return { deps: [] }

  // String literals are data, not code: `state.label == '('` must not look like a call.
  const code = expression.replace(/'[^']*'|"[^"]*"|`[^`]*`/g, "''")

  if (/[A-Za-z_$][\w$]*\s*\(/.test(code)) {
    return { reason: `'${expression}' calls a function; Motion DSL expressions are static` }
  }
  if (/(?:state|bridge|props|computed)\s*\[/.test(code)) {
    return { reason: `'${expression}' uses dynamic key access; the compiler cannot derive its dependencies` }
  }

  const refs = extractDepsFromExpr(expression)
  // Everything that is not a state/bridge reference and not a literal is a free
  // identifier — `props.*` (not a trigger source), `computed.*` (not expanded here)
  // and bare names all land here.
  const withoutRefs = code
    .replace(/\bstate\.[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g, ' ')
    .replace(/\bbridge\.[A-Za-z_$][\w$-]*(?:\.[A-Za-z_$][\w$-]*)+/g, ' ')
    .replace(/\b(?:true|false|null|undefined|typeof|instanceof|void|NaN|Infinity|in)\b/g, ' ')
  const stray = withoutRefs.match(/[A-Za-z_$][\w$]*/g)
  if (stray && stray.length > 0) {
    return { reason: `'${expression}' reads '${stray[0]}', which is not a state or bridge reference` }
  }

  return { deps: motionDeps(refs) }
}

/**
 * Dependency keys for one `when` expression, in the runtime registries' spelling:
 * `state.open` stays a state key, `bridge.cart.items` becomes the
 * qualified `bridge:cart:items`.
 * @private
 */
function motionDeps(refs: string[]): string[] {
  const out: string[] = []
  for (const ref of refs) {
    if (!ref.startsWith('bridge.')) {
      if (!out.includes(ref)) out.push(ref)
      continue
    }
    const [name, key] = ref.slice('bridge.'.length).split('.')
    const qualified = key ? `bridge:${name}:${key}` : `bridge:${name}`
    if (!out.includes(qualified)) out.push(qualified)
  }
  // `when="true"` parses without references; it is a mount-time trigger, not an error.
  return out
}

/** Is this node the `<Motion>` marker? @private */
const isMotionTag = (node: any) => !!node && node.type === 'element' && node.tag === 'Motion'

/**
 * Build the Motion IR for one compiled unit, stamping every target element with the
 * IR and removing the four tags from the tree.
 *
 * @param ast - The template AST (post-expansion/lowering/optimization)
 * @returns The IRs it embedded plus every error that must stop the compile
 */
export function buildMotionIR(ast: any): { motions: MotionIR[]; errors: MotionError[] } {
  const errors: MotionError[] = []
  const blocks: any[] = []
  if (ast && typeof ast === 'object') pruneMotionTags(ast, blocks)

  const elements: any[] = []
  if (ast && typeof ast === 'object') indexElements(ast, elements, false)

  const motions: MotionIR[] = []
  const seenIds = new Map<string, any>()

  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index]
    const id = attrOf(block, 'id') || `motion-${index}`
    if (seenIds.has(id)) {
      errors.push(error('E_MOTION_DUPLICATE_ID',
        codedMessage('E_MOTION_DUPLICATE_ID', { id }),
        block.loc))
      continue
    }
    seenIds.set(id, block)

    const target = attrOf(block, 'target')
    if (!target) {
      // The validator reports the missing attribute; this guard keeps a direct
      // buildMotionIR caller from embedding a timeline with no addressee.
      errors.push(error('E_MOTION_NO_TARGET', '<Motion> requires a target selector.', block.loc))
      continue
    }

    const scope = attrOf(block, 'scope') ?? 'island'
    const strategy = attrOf(block, 'strategy') ?? 'run'
    if (!MOTION_SCOPES.has(scope)) {
      errors.push(error('E_MOTION_BAD_ATTRIBUTE',
        `<Motion scope="${scope}"> is outside the grammar; allowed: ${[...MOTION_SCOPES].join(', ')}.`,
        block.loc))
      continue
    }
    if (!MOTION_STRATEGIES.has(strategy)) {
      errors.push(error('E_MOTION_BAD_ATTRIBUTE',
        `<Motion strategy="${strategy}"> is outside the grammar; allowed: ${[...MOTION_STRATEGIES].join(', ')}.`,
        block.loc))
      continue
    }

    const motionEasing = attrOf(block, 'easing')
    if (motionEasing !== null && !isMotionEasing(motionEasing)) {
      errors.push(error('E_MOTION_BAD_ATTRIBUTE',
        `<Motion easing="${motionEasing}"> is not an Easing production.`,
        block.loc))
      continue
    }

    const when = attrOf(block, 'when')
    const trigger = analyzeMotionWhen(when)
    if ('reason' in trigger) {
      errors.push(error('E_MOTION_UNANALYZABLE_WHEN', trigger.reason, block.loc))
      continue
    }

    const modeAttr = attrOf(block, 'mode') ?? 'sequence'
    if (!MOTION_MODES.has(modeAttr)) {
      errors.push(error('E_MOTION_BAD_ATTRIBUTE',
        `<Motion mode="${modeAttr}"> is outside the grammar; allowed: ${[...MOTION_MODES].join(', ')}.`,
        block.loc))
      continue
    }

    const beforeSteps = errors.length
    const timeline = buildTimeline(block.children || [], modeAttr, motionEasing ?? 'ease', errors)
    if (errors.length > beforeSteps) continue

    // Simple compound selectors only: a combinator, pseudo or `*` would need a DOM
    // that does not exist at compile time (the review's H-03 / decision table).
    const matches = resolveTarget(target, elements)
    if (matches === null) {
      errors.push(error('E_MOTION_TARGET_NOT_FOUND',
        `Motion target '${target}' is not a supported simple selector; use tag, #id, .class, [attr] or [attr="value"].`,
        block.loc))
      continue
    }
    if (matches.length === 0) {
      errors.push(error('E_MOTION_TARGET_NOT_FOUND',
        `Motion target '${target}' matches no element in this island; the marker would have nowhere to live.`,
        block.loc))
      continue
    }

    const ir: MotionIR = {
      id,
      scope: scope as 'island' | 'global',
      target,
      strategy: strategy as 'run' | 'skip',
      triggers: [{ when: when ? String(when).trim() : null, deps: trigger.deps }],
      timeline,
      teardown: { cancel: true },
    }
    for (const element of matches) {
      if (!Array.isArray(element._motions)) element._motions = []
      element._motions.push(ir)
    }
    motions.push(ir)
  }

  return { motions, errors }
}

/**
 * Remove every `<Motion>` marker (and with it its step tags) from the tree, in
 * document order. A marker is a declaration, not markup: neither generator may see
 * it, or SSR would print `<motion>` and `mount()` would build the element.
 * @private
 */
function pruneMotionTags(node: any, blocks: any[]): void {
  if (!node || !Array.isArray(node.children)) return
  const kept: any[] = []
  for (const child of node.children) {
    if (isMotionTag(child)) {
      blocks.push(child)
      continue
    }
    pruneMotionTags(child, blocks)
    kept.push(child)
  }
  node.children = kept
}

/**
 * Every element a selector may address. `<ClientOnly>` is excluded on purpose: SSR
 * emits none of its content, so a marker there would silently never reach the page.
 * @private
 */
function indexElements(node: any, out: any[], insideClientOnly: boolean): void {
  if (!node || typeof node !== 'object') return
  const clientOnly = insideClientOnly || (node.type === 'element' && node.tag === 'ClientOnly')
  if (node.type === 'element' && !clientOnly && isAddressable(node.tag)) out.push(node)
  for (const child of node.children || []) {
    indexElements(child, out, clientOnly)
  }
}

/** @private */
function isAddressable(tag: any): boolean {
  if (MOTION_TAGS.has(tag) || NON_ELEMENT_TAGS.has(tag)) return false
  return true
}

interface SelectorPart { kind: 'tag' | 'id' | 'class' | 'attr'; name: string; value?: string }

/**
 * Parse one simple compound selector. Returns null for anything the compiler cannot
 * resolve against the template tree (combinators, pseudo-classes, `*`, commas).
 * @private
 */
function parseSelector(selector: string): SelectorPart[] | null {
  const text = String(selector ?? '').trim()
  if (!text || /[\s>+~,:*()]/.test(text)) return null
  const re = /([A-Za-z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\]/g
  const parts: SelectorPart[] = []
  let last = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    if (match.index !== last) return null // unparsed gap: an unsupported character
    last = match.index + match[0].length
    if (match[1]) parts.push({ kind: 'tag', name: match[1] })
    else if (match[2]) parts.push({ kind: 'id', name: match[2] })
    else if (match[3]) parts.push({ kind: 'class', name: match[3] })
    else if (match[4]) parts.push({ kind: 'attr', name: match[4], value: match[5] ?? match[6] ?? match[7] })
  }
  if (last !== text.length || parts.length === 0) return null
  return parts
}

/**
 * Resolve one selector against the indexed elements. `null` = unsupported selector;
 * `[]` = supported but no match.
 * @private
 */
function resolveTarget(selector: string, elements: any[]): any[] | null {
  const parts = parseSelector(selector)
  if (!parts) return null
  return elements.filter((element) => parts.every((part) => matchesPart(element, part)))
}

/** @private */
function matchesPart(element: any, part: SelectorPart): boolean {
  if (part.kind === 'tag') return element.tag === part.name
  if (part.kind === 'id') return attrOf(element, 'id') === part.name
  if (part.kind === 'class') {
    const classes = (attrOf(element, 'class') ?? '').split(/\s+/).filter(Boolean)
    return classes.includes(part.name)
  }
  const value = attrOf(element, part.name)
  if (value === null) return false
  return part.value === undefined || value === part.value
}

/**
 * Resolve one `<Motion>` body into absolute-time steps.
 *
 * `sequence` advances the cursor by each child's duration; `parallel` starts every
 * child at the cursor. A group owns its own inner cursor, so the same rules apply
 * recursively. `delay` is folded into `at` — the IR has no delay field, and a second
 * delay in the runtime would double it.
 * @private
 */
function buildTimeline(children: any[], mode: string, defaultEasing: string, errors: MotionError[]): MotionStepIR[] {
  const timeline: MotionStepIR[] = []
  const nodes = (children || []).filter((child: any) => child && child.type === 'element')
  let cursor = 0

  for (const node of nodes) {
    const end = buildStep(node, cursor, defaultEasing, timeline, errors)
    if (end === null) return timeline
    // `parallel` keeps the base cursor (every step starts together); `sequence`
    // advances to the end of the step just placed.
    if (mode === 'sequence') cursor = end
  }
  return timeline
}

/**
 * Append one step (or one nested group) at `base`; returns its end time.
 * @private
 */
function buildStep(node: any, base: number, defaultEasing: string, timeline: MotionStepIR[], errors: MotionError[]): number | null {
  if (node.tag === 'Animate') {
    const property = attrOf(node, 'property')
    if (!property || !isMotionProperty(property)) {
      errors.push(error('E_MOTION_UNKNOWN_PROPERTY',
        `<Animate property="${property ?? ''}"> is not in the property grammar; custom properties need a '--' prefix.`,
        node.loc))
      return null
    }
    const to = attrOf(node, 'to')
    if (to === null) {
      errors.push(error('E_MOTION_MISSING_TO', `<Animate property="${property}"> requires a 'to' value.`, node.loc))
      return null
    }
    const duration = parseMotionTime(attrOf(node, 'duration'))
    if (duration === null) {
      const raw = attrOf(node, 'duration')
      errors.push(raw === null
        ? error('E_MOTION_MISSING_DURATION', `<Animate property="${property}"> requires a duration.`, node.loc)
        : error('E_MOTION_BAD_TIME', `<Animate duration="${raw}"> is outside the Time grammar (Number ms | Number s).`, node.loc))
      return null
    }
    const delay = parseMotionTime(attrOf(node, 'delay') ?? '0ms')
    if (delay === null) {
      errors.push(error('E_MOTION_BAD_TIME',
        `<Animate delay="${attrOf(node, 'delay')}"> is outside the Time grammar (Number ms | Number s).`,
        node.loc))
      return null
    }
    const easing = attrOf(node, 'easing') ?? defaultEasing
    if (!isMotionEasing(easing)) {
      errors.push(error('E_MOTION_BAD_ATTRIBUTE',
        `<Animate easing="${easing}"> is not an Easing production.`, node.loc))
      return null
    }
    for (const [name, raw] of Object.entries<any>(node.attrs || {})) {
      if (typeof raw === 'string' && raw.includes('{{')) {
        errors.push(error('E_MOTION_BAD_ATTRIBUTE',
          `<Animate ${name}="${raw}"> is a runtime expression; Motion IR is compile-time data (No-Escape).`,
          node.loc))
        return null
      }
    }

    const at = base + delay
    timeline.push({
      at,
      duration,
      property,
      from: attrOf(node, 'from'),
      to,
      easing,
    })
    return at + duration
  }

  if (node.tag === 'Sequence' || node.tag === 'Parallel') {
    const nested = buildTimeline(node.children || [], node.tag === 'Sequence' ? 'sequence' : 'parallel', defaultEasing, errors)
    // Re-base the group's own absolute times onto the parent cursor.
    for (const step of nested) {
      step.at += base
      timeline.push(step)
    }
    if (nested.length === 0) return base
    return Math.max(...nested.map((step) => step.at + step.duration))
  }

  // Anything other than a step or a group is placement the validator rejects; the
  // IR pass reports it too so a skipValidation caller cannot smuggle markup into a
  // timeline.
  errors.push(error('E_COMPILE_MISPLACED_TAG',
    `Tag '<${node.tag}>' cannot be a child of <Motion>; the body is Animate/Sequence/Parallel only.`,
    node.loc))
  return null
}
