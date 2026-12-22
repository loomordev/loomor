// serviceWorker.ts — the offline shell as a DECLARATION, not a hand-written file.
//
// A project's service worker is the one file that can make every other file wrong: it
// answers from a cache, so a worker that serves `/runtime/*.js` or `/islands/*.mjs`
// cache-first keeps a CLIENT on last week's runtime, and the island then fails to mount
// with `does not provide an export named …` — an error that names the island, not the
// worker (measured in the field: one hand-written 3 249 B `public/sw.js`, one island that
// never mounted again until the browser's storage was cleared).
//
// `public/` was the only place it could live, and `public/` is copied as-is: nothing scans
// it, nothing stamps it, and `build` re-copies it verbatim, so the cache name a worker
// hard-codes is a name no deploy ever changes. The field's own `dist/` kept a 2 530 B
// worker two revisions behind the source, because the only thing that "shipped" it was
// `cpSync`.
//
// So the declaration is here, and it is deliberately small: an ENTRY the author writes, a
// cache name, a scope and a URL. `build`, `dev` and `serve` emit the same bytes from the
// same source, and the version is derived from the source + the front's static folder, so
// the cache name cannot survive a change to either. The one thing the author must do is
// LEAVE A TOKEN where the version goes: a worker whose cache name is a constant is the
// bug this module exists to prevent, so an unstamped entry is a build ERROR, not a quiet
// copy (the same rule as a route nothing serves).
//
// The tokens are ordinary strings, so the file stays a real script that lints and reads
// like the worker it is:
//
//   const CACHE = '__LOOMOR_SW_CACHE__'     // e.g. app-shell-1f3c9a2b
//   const SCOPE = '__LOOMOR_SW_SCOPE__'     // e.g. /
//   const VERSION = '__LOOMOR_SW_VERSION__' // e.g. 1f3c9a2b
//
// A `.loomor` entry is a first-class source too: the worker's body is its `<Script>` block,
// exactly as an island's is. A worker has no document, so the entry is that one block and
// nothing else — a `<Template>` in it is refused rather than shipped as markup inside a
// script. A plain `.js` entry (the earlier shape) is still its own bytes, unchanged.
import { createHash } from 'node:crypto'
import { scriptBlockOf } from './parser.js'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

/** The build id: changes whenever the entry or the static folder changes. */
export const SW_VERSION_TOKEN = '__LOOMOR_SW_VERSION__'
/** The stamped cache name (`<cacheName>-<version>`). */
export const SW_CACHE_TOKEN = '__LOOMOR_SW_CACHE__'
/** The registration scope, echoed so worker and app cannot disagree. */
export const SW_SCOPE_TOKEN = '__LOOMOR_SW_SCOPE__'

/** A Loomor source: the worker is its `<Script>` block, not the file's raw bytes. */
const LOOMOR_ENTRY = /\.loomor$/i
/** Blocks that mean the file is markup — and a worker has no document to put it in. */
const MARKUP_BLOCK = /<\s*(Template|Style|Island|Cabin)\b/

/** A declaration after defaults — every field the three commands need. */
export interface ResolvedServiceWorker {
  entry: string
  cacheName: string
  scope: string
  url: string
  /** Where it was declared (`serviceWorker` or `fronts.<name>.serviceWorker`). */
  declaredBy: string
}

/** Always POSIX, always relative to the project root (the tree's own spelling). */
function treePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

/** The optional fields, checked one at a time so the message names the one that is wrong. */
function checkedOptional(
  declaration: any,
  key: 'cacheName' | 'scope' | 'url',
  where: string,
  problems: string[],
  fallback: string,
): string {
  const value = declaration?.[key]
  if (value === undefined) return fallback
  if (typeof value !== 'string' || value.trim() === '') {
    problems.push(`${where}.${key} must be a non-empty string (got '${String(value)}')`)
    return fallback
  }
  if (key === 'scope' && !value.startsWith('/')) {
    problems.push(`${where}.scope must start with '/' — a worker's scope is a URL path, got '${value}'`)
    return fallback
  }
  if (key === 'url' && (!value.startsWith('/') || !/\.[cm]?js$/.test(value))) {
    problems.push(`${where}.url must be a served path ending in '.js' (like '/sw.js'), got '${value}'`)
    return fallback
  }
  return value
}

/**
 * The service worker THIS front declares, with defaults filled in.
 *
 * One declaration, two places: `fronts.<name>.serviceWorker` for a front with its own
 * shell, `serviceWorker` for a project with one tree (there is no front object to hang it
 * on then). A front declaration WINS, because it is the more specific statement.
 *
 * @returns {{ worker: ResolvedServiceWorker|null, problems: string[] }}
 */
export function resolveServiceWorker({ config = {}, front = null }: any): {
  worker: ResolvedServiceWorker | null
  problems: string[]
} {
  const problems: string[] = []
  const frontDeclaration = front?.serviceWorker
  const declaration = frontDeclaration !== undefined && frontDeclaration !== null
    ? frontDeclaration
    : config?.serviceWorker
  if (declaration === undefined || declaration === null) return { worker: null, problems }
  const where = frontDeclaration ? `fronts.${front?.name}.serviceWorker` : 'serviceWorker'
  if (typeof declaration !== 'object' || Array.isArray(declaration)) {
    problems.push(`${where} must be an object: { entry, cacheName?, scope?, url? }`)
    return { worker: null, problems }
  }
  const entry = typeof declaration.entry === 'string' ? treePath(declaration.entry) : ''
  if (entry === '') {
    problems.push(`${where}.entry must be a worker source, relative to the project root — a ` +
      '`.loomor` entry whose <Script> is the worker, or a plain `.js` script. The file itself ' +
      'is copied nowhere and read only here')
    return { worker: null, problems }
  }
  // The default name is the front's, not the project's: two fronts of one tree are two
  // origins, and a shared name would make a stale cache on one look like the other's.
  const fallbackCache = `${front?.app || 'loomor'}-shell`
  const worker: ResolvedServiceWorker = {
    entry,
    cacheName: checkedOptional(declaration, 'cacheName', where, problems, fallbackCache),
    scope: checkedOptional(declaration, 'scope', where, problems, '/'),
    url: checkedOptional(declaration, 'url', where, problems, '/sw.js'),
    declaredBy: where,
  }
  return { worker: problems.length > 0 ? null : worker, problems }
}

/** Every file under `dir`, as `relative/path:sha1`, sorted — the cache's real content. */
function publicStamp(rootDir: string, dir: string | null): string {
  if (!dir) return ''
  const abs = resolve(rootDir, dir)
  if (!existsSync(abs)) return ''
  const files: string[] = []
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) { walk(path); continue }
      if (!entry.isFile()) continue
      files.push(path)
    }
  }
  walk(abs)
  files.sort()
  return files
    .map((file) => `${relative(abs, file).replace(/\\/g, '/')}:` +
      createHash('sha1').update(readFileSync(file)).digest('hex'))
    .join('\n')
}

/**
 * What an entry SHIPS, and what a Loomor entry is allowed to contain.
 *
 * A plain `.js` entry is its own bytes. A `.loomor` entry is the project's code format, so
 * the worker lives in its `<Script>` block (the LDT spelling: a lowercase `<script>` is
 * markup and is not the worker). Markup blocks are refused, not ignored: a worker runs with
 * no `document`, so a `<Template>` there is two halves that disagree, and shipping the tags
 * would make every browser parse them as a syntax error under a cache the build stamped.
 */
function entrySource(rootDir: string, entry: string): { source: string | null; problems: string[] } {
  const file = resolve(rootDir, entry)
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return {
      source: null,
      problems: [`'${entry}' does not exist — the worker is read when the front is built or ` +
        'served, so an absent source is a missing offline shell, not an empty one'],
    }
  }
  if (!LOOMOR_ENTRY.test(entry)) return { source: raw, problems: [] }
  const markup = MARKUP_BLOCK.exec(raw)
  if (markup) {
    return {
      source: null,
      problems: [`'${entry}' declares <${markup[1]}>, but a service worker has no document: ` +
        'a .loomor worker entry is one <Script> block and nothing else (markup belongs in an island)'],
    }
  }
  const source = scriptBlockOf(raw)
  if (source.trim() === '') {
    return {
      source: null,
      problems: [`'${entry}' has no <Script> block: a .loomor worker entry carries the worker ` +
        'in the LDT <Script> block (a lowercase <script> is markup, not the worker)'],
    }
  }
  return { source, problems: [] }
}

/**
 * The build id a worker is stamped with.
 *
 * Both halves matter: the worker's own bytes (a changed `precache` list is a change) and
 * the front's static folder (a changed icon or stylesheet is a cached byte too). It is a
 * CONTENT hash, so two builds of the same tree ship the same cache name and a browser
 * keeps its cache across them — a timestamp would invalidate the shell on every deploy.
 */
export function serviceWorkerVersion({ rootDir, entry, publicDir = null, source }: any): string {
  const body = typeof source === 'string' ? source : readFileSync(join(rootDir, entry), 'utf8')
  return createHash('sha1')
    .update(body)
    .update('\u0000')
    .update(publicStamp(rootDir, publicDir))
    .digest('hex')
    .slice(0, 8)
}

/** Whether the entry leaves room for the stamp. @private */
function stamped(source: string): boolean {
  return source.includes(SW_VERSION_TOKEN) || source.includes(SW_CACHE_TOKEN)
}

/**
 * Read the declared entry and stamp it.
 *
 * @returns {{ code: string, version: string|null, problems: string[] }} `code` is null
 *   when the entry cannot be read; `version` is null when the entry is not stamped (a
 *   worker whose cache name never changes is the defect, so the caller refuses it).
 */
export function buildServiceWorker({ rootDir, worker, publicDir = null }: any): {
  code: string | null
  version: string | null
  problems: string[]
} {
  const problems: string[] = []
  const read = entrySource(rootDir, worker.entry)
  if (read.source === null) {
    return {
      code: null,
      version: null,
      problems: read.problems.map((problem) => `${worker.declaredBy}.entry ${problem}`),
    }
  }
  const source = read.source
  const version = serviceWorkerVersion({ rootDir, entry: worker.entry, publicDir, source })
  if (!stamped(source)) {
    problems.push(`${worker.declaredBy}.entry '${worker.entry}' names no build id: write ` +
      `${SW_VERSION_TOKEN} (or ${SW_CACHE_TOKEN}) where the cache name goes, or delete the declaration and ` +
      'ship the worker as a static file. A cache name the build cannot change is a client kept on ' +
      'last release\'s runtime (the failure: "does not provide an export named …")')
    return { code: null, version, problems }
  }
  const code = source
    .split(SW_VERSION_TOKEN).join(version)
    .split(SW_CACHE_TOKEN).join(`${worker.cacheName}-${version}`)
    .split(SW_SCOPE_TOKEN).join(worker.scope)
  return { code, version, problems }
}

/**
 * Every problem this declaration has, asked by `build`, `dev`, `serve` and `doctor`.
 *
 * One list, so a worker that boots in dev cannot be the one a build refuses: the commands
 * disagree about nothing except WHERE the bytes are written.
 */
export function serviceWorkerProblems({ rootDir, config = {}, front = null, publicDir = null }: any): {
  worker: ResolvedServiceWorker | null
  problems: string[]
  warnings: string[]
} {
  const { worker, problems } = resolveServiceWorker({ config, front })
  const warnings: string[] = []
  // A worker in the static folder is the shape this primitive replaces: `public/` is copied
  // verbatim, so nothing versions it and no build changes its cache name. It is a WARNING,
  // not a problem — a correctly written network-first worker is a working worker, and the
  // tree cannot tell the two apart. What it CAN say is that the one file that can pin a
  // client to last release's runtime is the one file nothing checks.
  const handWritten = resolve(rootDir, publicDir || '.', 'sw.js')
  const handWrittenRel = relative(rootDir, handWritten).replace(/\\/g, '/') || 'sw.js'
  if (!worker) {
    if (existsSync(handWritten)) {
      warnings.push(`'${handWrittenRel}' is a hand-written service worker: the static folder is ` +
        'copied verbatim, so its cache name is a name no deploy ever changes. Declare ' +
        '`serviceWorker: { entry, cacheName }` so `build`, `dev` and `serve` emit it with a build id ' +
        '(compiler/serviceWorker.ts), or keep it network-first for `/runtime/*`, `/islands/*` and `*.mjs`')
    }
    return { worker: null, problems, warnings }
  }
  const built = buildServiceWorker({ rootDir, worker, publicDir })
  const all = [...problems, ...built.problems]
  if (existsSync(handWritten) && resolve(rootDir, worker.entry) !== handWritten) {
    warnings.push(`two workers: the ${worker.declaredBy} entry '${worker.entry}' and '${handWrittenRel}'. ` +
      'The emitted worker answers first on every command, so the static copy is dead bytes a reader ' +
      'will still find and edit — keep one')
  }
  return { worker, problems: all, warnings }
}
