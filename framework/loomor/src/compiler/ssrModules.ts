// ssrModules.ts — an island's sibling modules, for the SSR pass.
//
// The renderer runs the `defineIsland` block, not the whole module: the generated
// function is compiled with `vm.compileFunction`, which has no module loader, so an
// `import { formatMoney } from './lib/format.js'` produced `ReferenceError` the
// moment a computed value (or a handler-free template expression) called it. A
// package's helpers are exactly the code that lives next door to the island, so
// "sibling modules work in the browser but not on the server" was a hole in the
// contract, not a rule of the design.
//
// What is inlined here:
//
//   - RELATIVE specifiers (`./x.js`, `../lib/y.js`), followed recursively, because
//     they are the island's own code.
//   - A module that is plain ESM: `export function`, `export const|let|var|class`,
//     `export { ... }` and top-level statements. `export default` and
//     `export { ... } from ...` are refused with a named error — inlining half a
//     module would produce a runtime failure far from the cause.
//
// HOW a module is inlined: as its own closure, not as loose statements. Each sibling
// becomes `const __loomorSsrN = (() => { …body…; return { exportedName } })()`, and the
// importer binds exactly the names it asked for (`const { labels: labelTable } =
// __loomorSsr0`). Two modules exporting the same top-level name therefore never meet
// in one scope, and an aliased import binds the alias — both were real failures when
// the prelude spliced every body into the island's scope (report R-01/R-06: `labelTable
// is not defined`, `Identifier 'STATUSES' has already been declared`).
//
// Imports are READ by the same parser the compiler uses (@babel/parser), not by a
// line regex: a multi-line `import { a, b } from './x.js'` is one statement, and a
// regex anchored to one line sees none of it (the prelude then inlined nothing at all
// and the island threw `visibleOrders is not defined`).
//
// What is NOT inlined: bare specifiers (`chart.js`). Those are the browser's import
// map (compiler/importMap.ts), and a computed value must stay plain JavaScript —
// the same rule the docs state for islands.
import { parse } from '@babel/parser'
import { readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { scriptBlockOf } from './parser.js'
import { isStackOverflow, nestingDetail, nestingFailure } from './errorHandler.js'

/** The module extensions a relative import may name. @private */
const MODULE_EXTENSIONS = ['.js', '.mjs'] as const

/** How deep the sibling graph is followed before it is refused. @private */
const MAX_DEPTH = 8

/**
 * The plugin sets the reader tries, in order: plain ESM first (the common case, and
 * the shape the compiler itself parses `<Script>` with), then TypeScript for a
 * `<Script lang="ts">` or a `.ts`-flavoured sibling. A parse that succeeds is the
 * authority; nothing here transforms the text, so node positions stay authored ones.
 * @private
 */
const PARSER_PLUGINS: any[][] = [['jsx'], ['typescript']]

/** `import { a, b as c }` — what a statement asks for. @private */
interface ImportBinding {
  /** The name the source module exports (`default` for a default import). */
  imported: string
  /** The name the importing module binds it to. */
  local: string
}

/** One `import` statement of a module (or of an island's `<Script>`). @private */
interface ImportRecord {
  specifier: string
  bindings: ImportBinding[]
  /** `import * as ns` — the whole module object, when the author asked for it. */
  namespace: string | null
}

/** A module's import/export shape, plus the ranges an inliner must cut. @private */
interface ModuleShape {
  imports: ImportRecord[]
  /** exported name → the local name that holds it inside the module body */
  exports: Map<string, string>
  cut: Array<{ start: number; end: number }>
}

/** A module already emitted into the prelude. @private */
interface EmittedModule {
  /** The `const` name holding the module object. */
  ref: string
  exports: Map<string, string>
}

/**
 * Parse module text, without transforming it.
 *
 * @param text - ES module source
 * @returns The Babel AST
 * @throws {Error} When neither plugin set reads it
 * @private
 */
function parseModule(text: string): any {
  const source = String(text)
  let firstError: any = null
  for (const plugins of PARSER_PLUGINS) {
    try {
      return parse(source, { sourceType: 'module', plugins: plugins as any })
    } catch (error) {
      firstError ??= error
    }
  }
  throw firstError
}

/** An identifier's name, or a string export's value. @private */
function nameOf(node: any): string {
  return String(node?.name ?? node?.value ?? '')
}

/** The `import` statements of a parsed module, in source order. @private */
function importRecordsOf(ast: any): ImportRecord[] {
  const records: ImportRecord[] = []
  for (const node of ast.program?.body || []) {
    if (node.type !== 'ImportDeclaration' || !node.source) continue
    const record: ImportRecord = { specifier: String(node.source.value), bindings: [], namespace: null }
    for (const spec of node.specifiers || []) {
      if (spec.type === 'ImportSpecifier') {
        record.bindings.push({ imported: nameOf(spec.imported), local: nameOf(spec.local) })
      } else if (spec.type === 'ImportDefaultSpecifier') {
        record.bindings.push({ imported: 'default', local: nameOf(spec.local) })
      } else if (spec.type === 'ImportNamespaceSpecifier') {
        record.namespace = nameOf(spec.local)
      }
    }
    records.push(record)
  }
  return records
}

/** Every specifier a parsed module names — imports, side effects and re-exports. @private */
function specifiersOf(ast: any): string[] {
  const specifiers: string[] = []
  for (const node of ast.program?.body || []) {
    if (node.source && /^(ImportDeclaration|ExportNamedDeclaration|ExportAllDeclaration)$/.test(node.type)) {
      specifiers.push(String(node.source.value))
    }
  }
  return specifiers
}

/** Every binding a destructuring/declaration pattern introduces. @private */
function patternNames(pattern: any, out: string[] = []): string[] {
  if (!pattern) return out
  switch (pattern.type) {
    case 'Identifier': out.push(pattern.name); break
    case 'ObjectPattern': for (const prop of pattern.properties) patternNames(prop.value ?? prop.argument, out); break
    case 'ArrayPattern': for (const element of pattern.elements) patternNames(element, out); break
    case 'AssignmentPattern': patternNames(pattern.left, out); break
    case 'RestElement': patternNames(pattern.argument, out); break
  }
  return out
}

/** The names one `export`ed declaration makes public. @private */
function declaredNames(declaration: any): string[] {
  if (!declaration) return []
  if (declaration.type === 'FunctionDeclaration' || declaration.type === 'ClassDeclaration') {
    return declaration.id ? [String(declaration.id.name)] : []
  }
  if (declaration.type === 'VariableDeclaration') {
    return declaration.declarations.flatMap((declarator: any) => patternNames(declarator.id, []))
  }
  return []
}

/** `bridges: ['cart', 'catalog']` — the block an island's `<Script>` declares. @private */
const BRIDGE_DECLARATION = /bridges:\s*\[([^\]]*)\]/

/**
 * The part of an island's source the config's own `bridges:` lives in.
 *
 * The declaration is read from TEXT (the runtime cannot re-parse an island, and the SSR
 * passes hold source, not an AST), so WHERE the text starts decides what it means. Read
 * from the first byte, the first `bridges: [...]` anywhere in the file won — including one
 * written in a helper object above `defineIsland`, while the compiled island's own
 * `config.bridges` (read from the AST) is empty or different. One declaration then had two
 * answers: the page seeded and imported one id, and `ctx.bridge()` refused it in dev. The
 * config is the call (`defineIsland(...)`, or the legacy `export default {...}`), so the
 * scan starts there; a source with neither keeps the whole-text read.
 * @private
 */
function bridgeDeclarationScope(source: string): string {
  const call = source.search(/\b(?:defineIsland|export\s+default)\b/)
  return call === -1 ? source : source.slice(call)
}

/**
 * The bridges an island's own source declares — the homes it reads/writes.
 *
 * Lives with the other grammar readers so its two callers cannot drift: the entry
 * generator decides which bridge modules a page must import from it (`entryGenerator.ts`,
 * which re-exports it), and the page renderer decides which records the page's manifest
 * may carry (`ssrPage.ts` — a manifest that ships every record of the front was measured
 * at 396 KB for one page: F-19, loomor-permit).
 *
 * @param {string} source - `.island.loomor`/`.cabin.loomor` source
 * @returns {string[]}
 */
export function declaredBridges(source: any) {
  const text = String(source)
  const match = BRIDGE_DECLARATION.exec(bridgeDeclarationScope(text))
  if (!match) return []
  // BOTH spellings: the compiler accepts a quoted list element as a string literal, and
  // a reader that only saw `'id'` dropped a `"id"` silently — for `bridges` that is the
  // page's manifest, its imports and the compiled guard's own list.
  return [...match[1].matchAll(/(['"])([^'"]+)\1/g)].map((m) => m[2])
}

/** `bridge.<id>.<path>` — the declarative read an island binds with. @private */
const BRIDGE_PATH = /\bbridge\.([A-Za-z_$][\w$-]*)/g

/**
 * The bridge ids an island's source READS through the `bridge.<id>.<path>` sugar.
 *
 * Declaring is the contract (the compiled accessor throws
 * `E_BRIDGE_SUGAR_UNDECLARED` in dev when the id is missing from the island's
 * `bridges: [...]`), and a page normally declares exactly what it reads. This reader
 * exists for the READ side of that contract: a page's manifest must carry the records
 * its markup actually loads, so an island that reads a bridge it forgot to declare gets
 * its record seeded instead of painting from the bridge's defaults — the failure mode
 * the declaration rule warns about rather than prevents.
 *
 * A name that is not a bridge id costs nothing: the caller only filters records it
 * already has, so a false positive selects nothing.
 *
 * @param {string} source - `.island.loomor` source
 * @returns {string[]} Ids in source order
 */
export function referencedBridges(source: any) {
  const ids: string[] = []
  for (const match of String(source).matchAll(BRIDGE_PATH)) {
    if (!ids.includes(match[1])) ids.push(match[1])
  }
  return ids
}

/**
 * `import ... from '...'` / `export ... from '...'` — the reader used ONLY when the
 * module does not parse. A module that parses is read from its AST; this is the
 * fallback that keeps one unparseable file from hiding every specifier it names.
 * @private
 */
const LEGACY_MODULE_IMPORT_LINE = /\b(?:import|export)\s+(?:[^'";\r\n]*?\s+from\s+)?(['"])([^'"\r\n]+)\1/g

/**
 * The import specifiers a plain module names — a `.bridge.js` or a `logic/` file.
 *
 * The island reader above answers for `<Script>` text only; a bridge has no block, so
 * the scan needs the same grammar for a whole module. Both live here so the two readers
 * cannot drift, and the caller decides which specifiers are legal in its own layer.
 *
 * @param source - The module source
 * @returns {string[]} Every specifier, in source order (relative, absolute and bare)
 */
export function moduleImportSpecifiers(source: string): string[] {
  const text = String(source)
  try {
    return specifiersOf(parseModule(text))
  } catch {
    // Not readable as one module: answer with the old line reader rather than
    // pretending the file names nothing. The caller's own rule still applies.
    const specifiers: string[] = []
    for (const match of text.matchAll(LEGACY_MODULE_IMPORT_LINE)) {
      if (match[2]) specifiers.push(match[2])
    }
    return specifiers
  }
}

/**
 * The import statements an island's `<Script>` declares.
 *
 * Read from the AST, so an aliased or multi-line import is one statement and a name
 * mentioned in a comment is not one. `[]` when the island has no script.
 *
 * @param source - The `.island.loomor` text
 * @param [file] - The island's path, for the failure that names it
 * @returns The records, in source order
 * @throws {Error} When the script is not readable as an ES module
 * @private
 */
function islandImports(source: string, file?: string): ImportRecord[] {
  const script = scriptBlockOf(source)
  if (!script.trim()) return []
  try {
    return importRecordsOf(parseModule(script))
  } catch (error: any) {
    // A stack overflow is a DEPTH limit, not a module-format mistake — and this sentence
    // told an author their plain JavaScript was "not an ES module ... must be JavaScript,
    // or TypeScript" for a 300-deep literal (project F35, the worse message).
    if (isStackOverflow(error)) {
      throw nestingFailure(error, { file, detail: nestingDetail('', script) })
    }
    throw new Error(
      `[Loomor SSR] the island's <Script> could not be read as an ES module ` +
      `(${String(error?.message || error).split('\n')[0]}). The server runs the island's own ` +
      `scope, so the script must be JavaScript, or TypeScript with lang="ts".`,
    )
  }
}

/**
 * The relative specifiers an island's `<Script>` imports, in source order.
 *
 * The one reader of the sibling-import grammar: `ssrModulePrelude` inlines these, and
 * the scan uses the same list to refuse an import that leaves the island's owner
 * Bare specifiers are not here — they are the browser's import map.
 *
 * `[]` when the script cannot be parsed: this reader makes no claim about a file the
 * compiler will refuse on its own account, and a scan must not report a grammar
 * problem under a rule about home folders.
 *
 * @param source - The `.island.loomor` text
 * @returns {string[]} Specifiers that start with `.`
 */
export function relativeImportSpecifiers(source: string): string[] {
  let records: ImportRecord[]
  try {
    records = islandImports(String(source))
  } catch {
    return []
  }
  const specifiers: string[] = []
  for (const record of records) {
    if (!record.specifier.startsWith('.')) continue
    if (!specifiers.includes(record.specifier)) specifiers.push(record.specifier)
  }
  return specifiers
}

/** Escape a path for a message, never for code. @private */
function show(file: string): string {
  return file.replace(/\\/g, '/')
}

/**
 * Read one module into its import/export shape and the ranges that must be cut from
 * its text: the `import` statements (the caller rebinds them) and the `export`
 * keywords (the closure returns the names instead).
 *
 * @throws {Error} For a form the inliner cannot run — `export default`, a re-export
 * @private
 */
function readModule(file: string, source: string): ModuleShape {
  let ast: any
  try {
    ast = parseModule(source)
  } catch (error: any) {
    // Same rule as the island's own `<Script>`: a depth limit is not a grammar verdict.
    if (isStackOverflow(error)) {
      throw nestingFailure(error, { file, detail: nestingDetail('', source) })
    }
    throw new Error(
      `[Loomor SSR] ${show(file)} is not ES module code the server can inline ` +
      `(${String(error?.message || error).split('\n')[0]}). A sibling module the server runs ` +
      `must be plain ES module code — named exports and top-level statements.`,
    )
  }
  const imports: ImportRecord[] = []
  const exports = new Map<string, string>()
  const cut: Array<{ start: number; end: number }> = []
  for (const node of ast.program?.body || []) {
    if (node.type === 'ImportDeclaration') {
      imports.push(...importRecordsOf({ program: { body: [node] } }))
      cut.push({ start: node.start, end: node.end })
      continue
    }
    if (node.type === 'ExportDefaultDeclaration') {
      throw new Error(
        `[Loomor SSR] ${show(file)} uses 'export default'. A sibling module the server runs is inlined ` +
        `into the island's scope, so it must export NAMED values.`,
      )
    }
    if (node.type === 'ExportAllDeclaration' || (node.type === 'ExportNamedDeclaration' && node.source)) {
      throw new Error(
        `[Loomor SSR] ${show(file)} re-exports ('export ... from ...'). Inline the module it points at ` +
        `with a direct import instead.`,
      )
    }
    if (node.type === 'ExportNamedDeclaration') {
      if (node.declaration) {
        // `export function f` → keep the declaration, drop the keyword.
        cut.push({ start: node.start, end: node.declaration.start })
        for (const name of declaredNames(node.declaration)) exports.set(name, name)
      } else {
        // `export { a, b as c }` → the bindings already exist in the body.
        cut.push({ start: node.start, end: node.end })
        for (const spec of node.specifiers || []) exports.set(nameOf(spec.exported), nameOf(spec.local))
      }
    }
  }
  return { imports, exports, cut }
}

/**
 * The module text with its import statements and `export` keywords removed — and its
 * line count intact, so a stack frame in an inlined module still points at the line
 * the author wrote.
 * @private
 */
function exciseBody(source: string, cut: Array<{ start: number; end: number }>): string {
  let body = source
  for (const range of [...cut].sort((a, b) => b.start - a.start)) {
    const blanked = body.slice(range.start, range.end).replace(/[^\n]/g, '')
    body = body.slice(0, range.start) + blanked + body.slice(range.end)
  }
  return body
}

/** A stable signature of the files this island's SSR render depends on. @private */
function signatureOf(files: string[]): string {
  return files
    .map((file) => {
      try {
        return `${file}:${statSync(file).mtimeMs}`
      } catch {
        return `${file}:0`
      }
    })
    .join('|')
}

/**
 * The binding statements that give an importer the names it asked a module for.
 *
 * The module object's keys are EXPORTED names, so an alias is a destructuring rename
 * (`const { labels: labelTable } = __loomorSsr0`) — the island writes `labelTable`
 * and never has to know what the module called it.
 *
 * @throws {Error} When the module does not export a name it is imported for
 * @private
 */
function bindingLines(fromFile: string, record: ImportRecord, module: EmittedModule): string[] {
  if (record.namespace) return [`const ${record.namespace} = ${module.ref}`]
  const pairs: string[] = []
  for (const binding of record.bindings) {
    const local = module.exports.get(binding.imported)
    if (!local) {
      throw new Error(
        `[Loomor SSR] ${show(fromFile)} imports '${binding.imported}' from '${record.specifier}', which does ` +
        `not export it. A sibling module the server inlines must export every name it is imported for, ` +
        `and 'export default' is not supported there.`,
      )
    }
    pairs.push(binding.imported === binding.local ? binding.imported : `${binding.imported}: ${binding.local}`)
  }
  return pairs.length > 0 ? [`const { ${pairs.join(', ')} } = ${module.ref}`] : []
}

/**
 * The modules an island's script imports relatively, inlined as a prelude.
 *
 * The prelude is prepended to the generated SSR body, so every name the island
 * imported exists in the same scope as the `defineIsland` block — which is what
 * makes `computed` and template expressions see them on the server, exactly like
 * they see them in the browser. Each module keeps its own closure, so two siblings
 * may export the same name.
 *
 * @param {object} spec
 * @param {string} spec.source - The island source (`.island.loomor`)
 * @param {string} spec.filePath - Island path, absolute or relative to `rootDir`
 * @param {string} [spec.rootDir] - Project root; a resolved module must stay inside it
 * @returns {{ code: string, files: string[], signature: string }} Empty `code` when
 *   the island imports no sibling module (the common case: nothing is emitted)
 * @throws {Error} When a sibling is missing, leaves the project, is not plain ESM,
 *   imports a name it does not export, or the siblings import each other in a cycle
 */
export function ssrModulePrelude(spec: { source: string; filePath: string; rootDir?: string }) {
  const empty = { code: '', files: [] as string[], signature: '' }
  const relativeImports = islandImports(spec.source, spec.filePath).filter((record) => record.specifier.startsWith('.'))
  if (relativeImports.length === 0) return empty

  const islandFile = isAbsolute(spec.filePath)
    ? spec.filePath
    : spec.rootDir
      ? join(spec.rootDir, spec.filePath)
      : spec.filePath
  const rootDir = spec.rootDir ? resolve(spec.rootDir) : null
  const files: string[] = []
  const chunks: string[] = []
  const emitted = new Map<string, EmittedModule>()
  const inFlight = new Set<string>()
  let nextId = 0

  /** Resolve one module, inline its own relatives first, then its closure. @private */
  const inline = (fromFile: string, specifier: string, depth: number): EmittedModule => {
    if (depth > MAX_DEPTH) {
      throw new Error(
        `[Loomor SSR] ${show(fromFile)} imports '${specifier}', nested deeper than ${MAX_DEPTH} sibling ` +
        `modules. Flatten the helpers the island needs.`,
      )
    }
    const base = resolve(dirname(fromFile), specifier)
    const found = [base, ...MODULE_EXTENSIONS.map((extension) => base + extension)]
      .find((candidate) => {
        try {
          return statSync(candidate).isFile()
        } catch {
          return false
        }
      })
    if (!found) {
      throw new Error(
        `[Loomor SSR] ${show(fromFile)} imports '${specifier}', which does not exist. ` +
        `A sibling module is resolved next to the importing file.`,
      )
    }
    if (rootDir) {
      const inside = relative(rootDir, found)
      if (inside.startsWith('..') || isAbsolute(inside)) {
        throw new Error(
          `[Loomor SSR] ${show(fromFile)} imports '${specifier}', which resolves outside the project ` +
          `(${show(found)}). A sibling module must live in the project.`,
        )
      }
    }
    const cached = emitted.get(found)
    if (cached) return cached // a diamond, not a cycle: already in scope
    if (inFlight.has(found)) {
      throw new Error(
        `[Loomor SSR] ${show(fromFile)} imports '${specifier}', which closes a cycle with ${show(found)}. ` +
        `Sibling modules the server inlines are read outermost-first, so two files that import each other ` +
        `cannot be inlined — move the shared names into a third module.`,
      )
    }
    inFlight.add(found)
    const source = readFileSync(found, 'utf8')
    const shape = readModule(found, source)
    const lines: string[] = []
    for (const record of shape.imports) {
      if (!record.specifier.startsWith('.')) {
        throw new Error(
          `[Loomor SSR] ${show(found)} imports '${record.specifier}' by package name. A sibling module the ` +
          `server runs must be plain ES module code — a bare npm import is resolved in the browser only ` +
          `. If this file is a BRIDGE (.bridge.js), an island's <Script> may not import it: ` +
          `a bridge declares a record for the browser and imports 'loomor/...' by package name itself. ` +
          `Move the pure helper it exports into a plain module beside the island and import that instead.`,
        )
      }
      lines.push(...bindingLines(found, record, inline(found, record.specifier, depth + 1)))
    }
    const body = exciseBody(source, shape.cut).trim()
    const ref = `__loomorSsr${nextId++}`
    const returned = [...shape.exports.entries()]
      .map(([exported, local]) => (exported === local ? exported : `${exported}: ${local}`))
      .join(', ')
    chunks.push([
      `// —— ${show(found)} (inlined for SSR)`,
      `const ${ref} = (() => {`,
      ...lines.map((line) => `  ${line}`),
      body
        .split('\n')
        .map((line) => (line.trim() ? `  ${line}` : line))
        .join('\n'),
      `  return { ${returned} }`,
      '})()',
    ].join('\n'))
    files.push(found)
    inFlight.delete(found)
    const entry = { ref, exports: shape.exports }
    emitted.set(found, entry)
    return entry
  }

  // npm imports are the browser's import map; only the island's own code is inlined.
  const islandLines: string[] = []
  for (const record of relativeImports) {
    islandLines.push(...bindingLines(islandFile, record, inline(islandFile, record.specifier, 1)))
  }
  if (chunks.length === 0) return empty
  const code = [chunks.join('\n\n'), islandLines.join('\n')].filter(Boolean).join('\n\n')
  return { code, files, signature: signatureOf(files) }
}