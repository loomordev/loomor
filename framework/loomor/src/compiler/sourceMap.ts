// Loomor Source Maps — the compiler's own v3 map generator.
//
// Row 61 (old helper 10 §61): `build.sourcemap` had no consumer and
// `runtime/SourceMaps.ts` was a class-based mapper that produced no `.map`. What a
// browser or `node --enable-source-maps` reads is the standard v3 JSON
// (`sources` + `sourcesContent` + VLQ `mappings`); producing that from the REAL
// positions the parser recorded is the contract here. Nothing in this file guesses
// a position: a mapping exists only where codegen knew the source node.
//
// Dependency-free on purpose: the core already emits code without a map library,
// and a 40-line VLQ writer is smaller than a new runtime dependency.

/** A v3 source map, exactly as the spec spells it. */
export interface SourceMapV3 {
  version: 3
  file?: string
  sources: string[]
  sourcesContent: (string | null)[]
  names: string[]
  mappings: string
}

/** One `generated line → source line` pair, as codegen records it. */
export interface LineMapping {
  /** 1-based line in the GENERATED module. */
  line: number
  /** 1-based line in the source file. */
  sourceLine: number
  /** 0-based column in the source file. */
  sourceColumn?: number
}

/**
 * One recorded entry: the position AND the authored spelling it claims to describe.
 *
 * `evidence` is what makes the map checkable: the line an entry names must literally
 * contain this text, so a mapping derived from the WRONG node (a `<For>` line for a
 * tag inside one of its items, an unshifted script line) fails the self-check
 * instead of misleading an editor.
 */
export interface RecordedMapping extends LineMapping {
  evidence?: string | null
}

/**
 * The authored spelling a mapping of `node` must find on the line it claims.
 *
 * Only provable text becomes evidence — an element's own tag, the expression a text
 * run interpolates, the first word of a static run. A node with nothing testable
 * yields null, and its mappings are checked for bounds only rather than guessed.
 * @param node An AST node the parser recorded a position for
 * @returns The text that must appear on the authored line, or null
 */
export function authoredEvidence(node: any): string | null {
  if (!node) return null
  if (node.type === 'text') {
    const source = String(node.value ?? node.content ?? '')
    const interpolation = /\{\{([^}]+)\}\}/.exec(source)
    if (interpolation) return interpolation[1].trim() || null
    const word = source.trim().split(/\s+/)[0]
    return word || null
  }
  if (typeof node.tag === 'string' && node.tag) return `<${node.tag}`
  return null
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/**
 * Base64 VLQ, the only encoding a v3 map uses for mapping segments.
 * @param value A signed integer delta
 * @returns The VLQ digits for it
 */
function encodeVLQ(value: number): string {
  // The low bit is the sign; the rest is the magnitude shifted left by one.
  let vlq = value < 0 ? ((-value) << 1) | 1 : value << 1
  let out = ''
  do {
    let digit = vlq & 0b11111
    vlq >>>= 5
    if (vlq > 0) digit |= 0b100000 // continuation bit
    out += BASE64[digit]
  } while (vlq > 0)
  return out
}

/**
 * Collect mappings and serialize them as a standard v3 source map.
 *
 * One source file per builder (a `.loomor` island file). Lines with no mapping are
 * left empty in the `mappings` string, which is how consumers read "generated code
 * with no authored origin" — not a lie pointing at line 1.
 */
/**
 * Decode one VLQ segment back into the signed integers it encodes — the reader side
 * of `encodeVLQ`, used by `decodeMappings`.
 * @param segment A VLQ segment (one mapping's fields, comma-free)
 * @returns The signed values, in order
 */
function decodeVLQ(segment: string): number[] {
  const values: number[] = []
  let shift = 0
  let value = 0
  for (const char of segment) {
    const digit = BASE64.indexOf(char)
    if (digit === -1) return values
    const last = (digit & 32) === 0
    value += (digit & 31) << shift
    shift += 5
    if (last) {
      const negative = value & 1
      value >>>= 1
      values.push(negative ? -value : value)
      value = 0
      shift = 0
    }
  }
  return values
}

export class SourceMapBuilder {
  private entries = new Map<number, { sourceLine: number, sourceColumn: number }>()
  private readonly sourceName: string
  private readonly sourceText: string | null
  private readonly fileName?: string

  constructor(options: { sourceName: string, sourceText?: string | null, file?: string }) {
    this.sourceName = options.sourceName
    this.sourceText = options.sourceText ?? null
    this.fileName = options.file
  }

  /** How many generated lines carry a mapping. */
  get size(): number {
    return this.entries.size
  }

  /**
   * Map one generated line to a source position.
   * A later mapping for the same generated line wins (codegen is sequential, so the
   * last write is the statement that actually produced that line).
   * @param generatedLine 1-based generated line
   * @param sourceLine 1-based source line
   * @param sourceColumn 0-based source column
   */
  addMapping(generatedLine: number, sourceLine: number, sourceColumn = 0): this {
    if (!Number.isFinite(generatedLine) || generatedLine < 1) return this
    if (!Number.isFinite(sourceLine) || sourceLine < 1) return this
    this.entries.set(generatedLine, {
      sourceLine,
      sourceColumn: Number.isFinite(sourceColumn) && sourceColumn >= 0 ? sourceColumn : 0,
    })
    return this
  }

  /** Map a batch of generated-line entries, as codegen recorded them. */
  addMappings(mappings: LineMapping[]): this {
    for (const mapping of mappings) {
      this.addMapping(mapping.line, mapping.sourceLine, mapping.sourceColumn)
    }
    return this
  }

  /** The map as the v3 JSON object every tool consumes. */
  toJSON(): SourceMapV3 {
    const lines = [...this.entries.keys()]
    const maxLine = lines.length > 0 ? Math.max(...lines) : 0
    const segments: string[] = new Array(maxLine)

    // Deltas are relative to the PREVIOUS segment (v3): generated column, source
    // index, source line, source column. One segment per line, always column 0.
    let previousSourceLine = 0
    let previousSourceColumn = 0
    for (let line = 1; line <= maxLine; line++) {
      const entry = this.entries.get(line)
      if (!entry) {
        segments[line - 1] = ''
        continue
      }
      const sourceLine = entry.sourceLine - 1 // v3 is 0-based on the source side
      const sourceColumn = entry.sourceColumn
      segments[line - 1] =
        encodeVLQ(0) + // generated column 0
        encodeVLQ(0) + // source index 0 (one source per builder)
        encodeVLQ(sourceLine - previousSourceLine) +
        encodeVLQ(sourceColumn - previousSourceColumn)
      previousSourceLine = sourceLine
      previousSourceColumn = sourceColumn
    }

    const map: SourceMapV3 = {
      version: 3,
      sources: [this.sourceName],
      sourcesContent: [this.sourceText],
      names: [],
      mappings: segments.join(';'),
    }
    if (this.fileName) map.file = this.fileName
    return map
  }

  toString(): string {
    return JSON.stringify(this.toJSON())
  }
}

/**
 * The trailing comment that attaches a map to a served module — an inline data URL,
 * because the dev server hands modules out over URLs it owns and a separate `.map`
 * request would need its own route.
 * @param map The v3 map object
 */
export function inlineSourceMapComment(map: SourceMapV3): string {
  const base64 = Buffer.from(JSON.stringify(map), 'utf8').toString('base64')
  return `//# sourceMappingURL=data:application/json;charset=utf-8;base64,${base64}`
}

/**
 * Shift recorded generated lines by a fixed offset — used when a generated chunk
 * (the mount function) is spliced into the module at a known line.
 * @param mappings Entries relative to the chunk's first line
 * @param offset 0-based lines that precede the chunk in the final module
 */
/**
 * Read a v3 map's `mappings` back into `generated line → authored position`.
 *
 * The inverse of what `SourceMapBuilder` writes (and the only way a SERVER can answer
 * "which authored line is this crash in?" — a browser reports the generated position
 * of an uncaught error, and only the map knows where it was written).
 *
 * @param map A v3 map
 * @returns One entry per generated line that carries a mapping
 */
function decodeMappings(map: SourceMapV3 | null): Map<number, { sourceLine: number, sourceColumn: number }> {
  const decoded = new Map<number, { sourceLine: number, sourceColumn: number }>()
  if (!map || typeof map.mappings !== 'string') return decoded
  let sourceLine = 0
  let sourceColumn = 0
  let sourceIndex = 0
  for (const [index, row] of map.mappings.split(';').entries()) {
    if (!row) continue
    let generatedColumn = 0
    for (const segment of row.split(',')) {
      if (!segment) continue
      const fields = decodeVLQ(segment)
      generatedColumn += fields[0] ?? 0
      if (fields.length < 4) continue
      sourceIndex += fields[1]
      sourceLine += fields[2]
      sourceColumn += fields[3]
      // A v3 map encodes the source LINE 0-based and the column 0-based; the
      // generated line is 1-based by definition. Report the line the way every other
      // consumer here spells it (LineMapping), so callers never guess which base
      // they are holding.
      if (!decoded.has(index + 1)) decoded.set(index + 1, { sourceLine: sourceLine + 1, sourceColumn })
      break // one segment per generated line is what this compiler writes
    }
  }
  return decoded
}

/**
 * Where an UNCAUGHT error at one generated position was written.
 *
 * `fallback` walks back at most that many generated lines to the nearest mapping: the
 * runtime's own glue (the handler wrapper, an `__apply` closure) has no authored origin
 * by design, and a crash there is still about the construct that called it — the caller
 * reports it as approximate rather than pretending it is exact.
 *
 * @param map The island module's map
 * @param line 1-based line in the generated module
 * @param options.fallback [options.fallback=0] How far back to look for a mapping
 * @returns The authored position, or null when nothing maps and nothing is near
 */
export function resolveGeneratedPosition(
  map: SourceMapV3 | null,
  line: number,
  options: { fallback?: number } = {},
): { file: string | null, line: number, column: number, source: string | null, approximate: boolean } | null {
  if (!map || !Number.isFinite(line) || line < 1) return null
  const decoded = decodeMappings(map)
  const fallback = Number.isFinite(options.fallback) ? Math.max(0, Number(options.fallback)) : 0
  let at = decoded.get(line)
  let approximate = false
  if (!at) {
    for (let back = 1; back <= fallback; back++) {
      at = decoded.get(line - back)
      if (at) { approximate = true; break }
    }
  }
  if (!at) return null
  const text = Array.isArray(map.sourcesContent) ? map.sourcesContent[0] : null
  const authoredLines = typeof text === 'string' ? text.split('\n') : []
  return {
    file: map.sources?.[0] ?? null,
    line: at.sourceLine,
    // A stack spells a position 1-based, so the column is reported that way too.
    column: at.sourceColumn + 1,
    source: authoredLines[at.sourceLine - 1] ?? null,
    approximate,
  }
}

/**
 * Check a recorded line map against the authored text it claims to describe.
 *
 * The map is only as good as the positions codegen handed it, and a wrong one is
 * silent by construction: the editor opens a plausible-looking line in the wrong
 * place. This pass turns that into a compile error (row 61). Four things are
 * checked, all of them decidable from the file itself:
 *
 *  - the generated line exists in the emitted module;
 *  - the authored line exists in `sourcesContent`;
 *  - the authored line is not blank (a mapping into whitespace is never right), and
 *    the recorded column is not past the end of it;
 *  - the entry's `evidence` — the tag or expression that produced it — is present on
 *    that authored line.
 *
 * @param entries Recorded entries, in generated-line coordinates
 * @param options.code The emitted module
 * @param options.authoredText The file text the entries point into (the map's `sourcesContent`)
 * @param options.offset [options.offset=0] Lines to add to `sourceLine` to reach `authoredText`
 * @param options.limit [options.limit=5] Maximum problems to report
 * @returns Human-readable problems, empty when the map is consistent
 */
export function verifyLineMap(
  entries: RecordedMapping[],
  options: { code: string, authoredText: string, offset?: number, limit?: number },
): string[] {
  const offset = Number.isFinite(options.offset) ? Number(options.offset) : 0
  const limit = Number.isFinite(options.limit) ? Number(options.limit) : 5
  const generated = String(options.code ?? '').split('\n')
  const authored = String(options.authoredText ?? '').split('\n')
  const problems: string[] = []
  const seen = new Set<string>()

  /** Record one problem line, without repeating the same complaint. @private */
  const fail = (message: string) => {
    if (problems.length >= limit || seen.has(message)) return
    seen.add(message)
    problems.push(message)
  }

  for (const entry of entries || []) {
    if (!entry || !Number.isFinite(entry.line) || entry.line < 1) {
      fail(`an entry has no generated line (${JSON.stringify(entry)})`)
      continue
    }
    if (entry.line > generated.length) {
      fail(`generated line ${entry.line} does not exist (the module has ${generated.length} lines)`)
      continue
    }
    const line = entry.sourceLine + offset
    if (!Number.isFinite(entry.sourceLine) || line < 1 || line > authored.length) {
      fail(`generated line ${entry.line} maps to authored line ${line}, outside the ${authored.length}-line source`)
      continue
    }
    const text = authored[line - 1]
    if (!text.trim()) {
      fail(`generated line ${entry.line} maps to blank authored line ${line}`)
      continue
    }
    // The column is checked only for an entry that CARRIES evidence: that entry was
    // already verified against the line's text, so a column past the end of it is a
    // real inconsistency. An entry with no evidence is a whitespace-only run (dropped
    // by the renderers, kept as an empty text node), and Vue places its offset on the
    // newline that ends the line — one past the last character. Its LINE is still
    // checked above; claiming a column would be the guess this pass exists to avoid.
    const column = Number.isFinite(entry.sourceColumn) ? Number(entry.sourceColumn) : 0
    if (entry.evidence && column > text.length) {
      fail(`generated line ${entry.line} maps to column ${column} of authored line ${line}, which is ${text.length} characters long`)
    }
    if (entry.evidence && text.trim() && !text.includes(entry.evidence)) {
      fail(`generated line ${entry.line} claims authored line ${line} ("${text.trim().slice(0, 60)}") but that line does not contain "${entry.evidence}"`)
    }
  }

  return problems
}
