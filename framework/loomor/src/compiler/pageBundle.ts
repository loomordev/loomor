// pageBundle.js — one module per PAGE instead of one per island.
//
// The build ships what the dev server serves: one `.mjs` per island, addressed by
// `/islands/<feature>/<Name>.mjs`. That URL space is what the entry's dynamic import
// names, what `preload` schedules, and what `priority` weighs, so it stays. But a page
// that mounts eight islands pays eight module fetches, and the compiled modules repeat
// the same generated scaffolding (the `hydrate` wrapper, the dev-flag reader) in every
// one of them: measured on the reference store, `/cart` ships 74.6 KB gz of island JS,
// of which 17.4 KB is that duplication plus per-file gzip overhead.
//
// So the build ALSO emits `/islands/bundles/<page>.mjs`: the same modules, wrapped so
// their top-level names cannot collide, imports hoisted and de-duplicated, and the whole
// thing compacted. The entry prefers it and falls back to the per-island URL, so:
//   - the island boundary, the scheduler and byte-parity keep their contract;
//   - a page downloads ONE module for its islands;
//   - the per-island files remain, because a soft navigation can mount an island the
//     destination page's bundle does not carry.
//
// Nothing here decides what is CORRECT — the per-island modules are the source of truth
// and are still emitted. This is packaging.
import { readFileSync, statSync } from 'node:fs'
import { parse } from '@babel/parser'
import generateModule from '@babel/generator'

// Babel ships CommonJS; this package is ESM, so Node hands back the module.exports
// object and the callable lives on `.default` (the same narrowing codegen-script.ts
// does, for the same reason).
const generate = (generateModule as any).default ?? generateModule

const PARSE_OPTIONS = {
  sourceType: 'module',
  plugins: ['dynamicImport', 'importMeta', 'topLevelAwait'],
  errorRecovery: false,
}

/**
 * Compact one module without changing what it does.
 *
 * `comments: false` drops the generated watermark and the author's comments;
 * `compact: true` removes the whitespace a compiled template is full of. Identifier
 * mangling is deliberately NOT done: these modules are read in a browser's debugger and
 * named stacks are part of the error contract. This is the cheap half of a
 * minifier, and on the reference store it is the half that pays (74.6 → 50.2 KB gz on
 * `/cart`).
 *
 * @param {string} code - Emitted island module
 * @returns {string} The same module, compacted
 */
export function compactModule(code: any): string {
  try {
    const ast = parse(code, PARSE_OPTIONS as any)
    return generate(ast as any, { comments: false, compact: true, minified: true, retainLines: false }).code
  } catch {
    // A module that will not re-parse is not made worse by shipping it as emitted.
    return String(code)
  }
}

/**
 * Compact one FRAMEWORK module the browser fetches (`/runtime/*`, `/utils/*`), cached by
 * path and stamp.
 *
 * F28, from the desk report. The island modules were shipped compacted and the runtime
 * was not: `tsc` writes it comment-for-comment, and a JSDoc-heavy runtime is mostly
 * comments — measured over the framework's own 23 modules, **487.4 KB raw / 153.6 KB
 * gzip as authored against 173.8 KB / 55.5 KB compacted** (64% off both ways; `/runtime/
 * Bridge.js` alone is 99.0 KB → 33.1 KB raw, 29.2 → 9.4 KB gzip). Every route pays that
 * graph on its first load, which is what pushed 14 of the desk's 16 routes past a 200 KB
 * gzip budget at 225–272 KB; it is the SAME bytes on every route, so one fix is one
 * saving everywhere. Nothing is mangled and nothing is reformatted beyond comments and
 * whitespace, exactly like `compactModule` — the names the error contract promises are
 * the names that stay.
 *
 * The cache is keyed by path with the file's `<mtime>-<size>` stamp, so a long-running
 * server pays the parse once per file per edit rather than once per request, and a dev
 * server that rewrites nothing pays it once.
 *
 * @param {string} file - Absolute path of the runtime or util module
 * @param {string} [code] - Its source, when the caller already read it (it was rewritten)
 * @returns {string} The same module, compacted
 */
export function compactRuntimeModule(file: string, code?: string): string {
  const stats = statSync(file)
  const stamp = `${stats.mtimeMs}-${stats.size}`
  const cached = compactedRuntime.get(file)
  if (cached && cached.stamp === stamp) return cached.code
  const compactedCode = compactModule(code === undefined ? readFileSync(file, 'utf8') : code)
  compactedRuntime.set(file, { stamp, code: compactedCode })
  return compactedCode
}

/** The compacted form of one runtime module, per path and stamp. @private */
const compactedRuntime = new Map<string, { stamp: string, code: string }>()

interface ImportBinding {
  /** `default`, `*`, or the imported name (`{ a as b }` → `a`). */
  imported: string
  /** The name the module's own code refers to. */
  local: string
}

/** One `import … from '<source>'` statement, as the pieces a merge needs. */
interface ImportRecord {
  source: string
  bindings: ImportBinding[]
  /** True for a bare `import '<source>'` (no bindings, kept for its side effect). */
  sideEffect: boolean
}

interface SplitModule {
  imports: ImportRecord[]
  body: string
  exports: Record<string, string>
}

/**
 * One module's import statements, parsed into bindings instead of kept as text.
 *
 * Kept as text, two islands that import the SAME name from the SAME module were two
 * statements — the old de-dupe compared statement text, so `import { labelTable } from
 * '/x.js'` and `import { labelTable, t } from '/x.js'` both survived and the bundle
 * stopped parsing with `Identifier 'labelTable' has already been declared`. Every page
 * bundle the reference project built was rejected that way, the entry swallowed it
 * (`bundleFor(...).catch(() => null)`) and fell back to one fetch per island, so the page
 * paid for the bundle AND for the islands it contained (measured: 37.0 KB of dead bytes
 * on `/`, 19.5 on `/docs`). A binding is the unit that collides; a statement is not.
 * @private
 */
function importRecords(node: any): ImportRecord | null {
  if (node.type !== 'ImportDeclaration' || typeof node.source?.value !== 'string') return null
  const bindings: ImportBinding[] = []
  for (const specifier of node.specifiers || []) {
    if (specifier.type === 'ImportDefaultSpecifier') {
      bindings.push({ imported: 'default', local: specifier.local?.name })
    } else if (specifier.type === 'ImportNamespaceSpecifier') {
      bindings.push({ imported: '*', local: specifier.local?.name })
    } else if (specifier.type === 'ImportSpecifier') {
      const imported = specifier.imported?.type === 'StringLiteral'
        ? specifier.imported.value
        : specifier.imported?.name
      if (imported && specifier.local?.name) bindings.push({ imported, local: specifier.local.name })
    }
  }
  return { source: node.source.value, bindings, sideEffect: bindings.length === 0 }
}

/** Whether a name can be written bare in an import specifier (`'a-b'` cannot). @private */
function bareName(name: string): boolean {
  return /^[A-Za-z_$][\w$]*$/.test(name)
}

/**
 * The statements of one module, split into what the bundle must hoist and what it wraps.
 *
 * Text surgery on the AST's own ranges rather than a re-print of a mutated tree: the
 * module's bytes outside the `import`/`export` keywords are exactly what the island
 * compiler emitted (and what its source map describes), so they are not reformatted here.
 *
 * @param {string} code
 * @returns {{imports: string[], body: string, exports: Record<string, string>}}
 * @private
 */
function splitModule(code: string): SplitModule {
  const ast: any = parse(code, PARSE_OPTIONS as any)
  const imports: ImportRecord[] = []
  const exports: Record<string, string> = {}
  const edits: { start: number, end: number, text: string }[] = []

  for (const node of ast.program.body as any[]) {
    const start = Number(node.start)
    const end = Number(node.end)
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue

    const record = importRecords(node)
    if (record) {
      imports.push(record)
      edits.push({ start, end, text: '' })
      continue
    }
    if (node.type === 'ExportNamedDeclaration') {
      if (node.declaration) {
        // `export function hydrate(…)` → `function hydrate(…)`; the name stays declared
        // inside the wrapper, which is what the registry below reads.
        edits.push({ start, end: Number(node.declaration.start), text: '' })
        const declaration: any = node.declaration
        if (declaration.type === 'FunctionDeclaration' || declaration.type === 'ClassDeclaration') {
          if (declaration.id?.name) exports[declaration.id.name] = declaration.id.name
        } else {
          for (const declarator of declaration.declarations || []) {
            if (declarator.id?.type === 'Identifier') exports[declarator.id.name] = declarator.id.name
          }
        }
      } else {
        for (const specifier of node.specifiers || []) {
          if (specifier.type !== 'ExportSpecifier') continue
          const exported = specifier.exported?.type === 'StringLiteral'
            ? specifier.exported.value
            : specifier.exported?.name
          const local = specifier.local?.name
          if (exported && local) exports[exported] = local
        }
        edits.push({ start, end, text: '' })
      }
      continue
    }
    if (node.type === 'ExportDefaultDeclaration') {
      if (node.declaration?.type === 'Identifier') exports.default = node.declaration.name
      edits.push({ start, end, text: '' })
    }
  }

  // Back-to-front, so an earlier edit cannot shift a later range.
  edits.sort((a, b) => b.start - a.start)
  let body = code
  for (const edit of edits) body = body.slice(0, edit.start) + edit.text + body.slice(edit.end)

  return { imports, body, exports }
}

/**
 * One page's islands as a single module.
 *
 * Shape: hoisted imports, then one IIFE per island, then the registry the entry reads:
 *
 * ```js
 * export const islands = { MiniCart: { hydrate, config }, CartPage: { … } }
 * export default islands
 * ```
 *
 * The IIFE is what makes concatenation safe: every compiled module declares `mount`,
 * `refs`, `ctx`, `hydrate` and `config` at top level, and function scope isolates them.
 *
 * IMPORTS ARE MERGED BY BINDING, not by statement. Two islands importing `labelTable`
 * from one module is one module-level binding: it is hoisted once, and BOTH closures read
 * it. Two islands importing the same NAME from DIFFERENT modules is two bindings, so the
 * second is aliased (`__1_labelTable`) and re-declared inside its own closure. Comparing
 * statements — the shape this shipped with — kept both and produced a bundle whose first
 * duplicate declaration was a `SyntaxError` the entry silently fell back from.
 *
 * @param {{name: string, code: string}[]} islands - Island modules, in page order
 * @returns {{code: string, names: string[], bytes: number}}
 */
export function bundleIslandModules(islands: { name: string, code: string }[]) {
  const parts: string[] = []
  const registry: string[] = []
  const names: string[] = []
  /** One entry per source URL, in first-seen order: the module's hoisted import set. */
  const groups = new Map<string, { source: string, defaults: string | null, namespace: string | null, named: { imported: string, alias: string }[], sideEffect: boolean }>()
  /** Every module-level name already taken, so an alias can never shadow one. */
  const taken = new Set<string>()

  const groupFor = (source: string) => {
    let group = groups.get(source)
    if (!group) {
      group = { source, defaults: null, namespace: null, named: [], sideEffect: false }
      groups.set(source, group)
    }
    return group
  }
  /** The module-level name for one binding: its own when free, an island-scoped alias otherwise. */
  const aliasFor = (local: string, index: number) => {
    let alias = taken.has(local) ? `__${index}_${local}` : local
    for (let n = 2; taken.has(alias); n += 1) alias = `__${index}_${local}_${n}`
    taken.add(alias)
    return alias
  }

  islands.forEach((island, index) => {
    const { imports, body, exports } = splitModule(island.code)
    const aliases: string[] = []
    for (const record of imports) {
      const group = groupFor(record.source)
      if (record.sideEffect) {
        group.sideEffect = true
        continue
      }
      for (const binding of record.bindings) {
        let alias: string
        if (binding.imported === 'default') {
          if (group.defaults === null) group.defaults = aliasFor(binding.local, index)
          alias = group.defaults
        } else if (binding.imported === '*') {
          if (group.namespace === null) group.namespace = aliasFor(binding.local, index)
          alias = group.namespace
        } else {
          let held = group.named.find((entry) => entry.imported === binding.imported)
          if (!held) {
            held = { imported: binding.imported, alias: aliasFor(binding.local, index) }
            group.named.push(held)
          }
          alias = held.alias
        }
        if (alias !== binding.local) aliases.push(`${binding.local} = ${alias}`)
      }
    }
    const returned = Object.entries(exports).map(([exported, local]) => `${JSON.stringify(exported)}: ${local}`)
    const binding = `__island${index}`
    names.push(island.name)
    registry.push(`${JSON.stringify(island.name)}: ${binding}`)
    // A directive prologue only works while it is FIRST in the function body, and the
    // aliases are declarations — so the directive (if the module has one) leads.
    const directive = /^\s*(['"])use strict\1;?\s*/.exec(body)
    const prologue = aliases.length > 0 ? `const ${aliases.join(', ')}\n` : ''
    const scoped = directive
      ? `${directive[0]}${prologue}${body.slice(directive[0].length)}`
      : `${prologue}${body}`
    parts.push(`const ${binding} = (function () {\n${scoped}\nreturn { ${returned.join(', ')} }\n})()`)
  })

  const imports: string[] = []
  for (const group of groups.values()) {
    const source = JSON.stringify(group.source)
    if (group.defaults !== null) imports.push(`import ${group.defaults} from ${source}`)
    if (group.namespace !== null) imports.push(`import * as ${group.namespace} from ${source}`)
    if (group.named.length > 0) {
      const specifiers = group.named.map((entry) => {
        const imported = bareName(entry.imported) ? entry.imported : JSON.stringify(entry.imported)
        return imported === entry.alias ? imported : `${imported} as ${entry.alias}`
      })
      imports.push(`import { ${specifiers.join(', ')} } from ${source}`)
    }
    // A bare import is only needed when the statement carried no bindings: a statement
    // with bindings already evaluates the module.
    if (group.sideEffect && group.defaults === null && group.namespace === null && group.named.length === 0) {
      imports.push(`import ${source}`)
    }
  }

  const tail = `export const islands = { ${registry.join(', ')} }\nexport default islands\n`
  const code = compactModule(`${imports.join('\n')}\n${parts.join('\n')}\n${tail}`)
  // The bundle is shipped to a browser as ONE module: a declaration that collides makes
  // the whole page fall back, and the fallback's only symptom is bytes. Refuse here, so
  // the failure names the islands instead of arriving as `SyntaxError` at import time.
  try {
    parse(code, PARSE_OPTIONS as any)
  } catch (error: any) {
    throw new Error(`[loomor] page bundle does not parse (islands: ${names.join(', ')}): ${error?.message || error}`)
  }
  return { code, names, bytes: Buffer.byteLength(code) }
}

/**
 * One route segment's spelling inside a bundle's filename.
 *
 * A dynamic segment is written with the characters a literal segment cannot use, so
 * the mapping stays injective: `:id` → `$id`, `...slug` → `$$slug`. `$` is legal in a
 * URL path AND in a filename, which `:` is not — `/products/:id` used to mint
 * `products.:id.mjs`, a name Windows reads as an alternate stream, so a param route
 * got no bundle file at all and its page fell back to one fetch per island (measured
 * on the reference store: `/products/p1` paid 8 module fetches for one page).
 * @private
 */
function segmentSlug(segment: string): string {
  if (segment.startsWith('...')) return `$$${segment.slice(3)}`
  if (segment.startsWith(':')) return `$${segment.slice(1)}`
  return segment
}

/**
 * The bundle's URL for a route — the one convention the entry and the build share.
 *
 * `/` → `/islands/bundles/index.mjs`, `/cart` → `/islands/bundles/cart.mjs`,
 * `/products/list` → `/islands/bundles/products.list.mjs`, `/products/:id` →
 * `/islands/bundles/products.$id.mjs`. A dot is legal in a segment and unambiguous,
 * because a route segment cannot contain one.
 *
 * @param {string} route - Page route (`/`, `/cart`, `/products/:id`, …)
 * @returns {string} Bundle URL
 */
export function bundleUrlFor(route: any): string {
  const slug = String(route || '/')
    .split('/')
    .filter(Boolean)
    .map(segmentSlug)
    .join('.') || 'index'
  return `/islands/bundles/${slug}.mjs`
}
