/**
 * `loomor ai-guide` — read or install the Loomor AI guide.
 *
 * The guide ships inside the framework package (`ai-guide/`): an entry chapter
 * (`README.md`), twelve numbered chapters, and an `AGENTS.md` entry file for a
 * project root. This command is the one way a reader reaches those files:
 *
 *   loomor ai-guide                 print the entry chapter
 *   loomor ai-guide 03              print one chapter (number, name or file name)
 *   loomor ai-guide --list          list the chapters with their titles
 *   loomor ai-guide --all           print every chapter in order
 *   loomor ai-guide --write [dir]   install `AGENTS.md` + `ai-guide/` into a project
 *
 * `--write` refuses to replace a file whose content differs unless `--force` is
 * given, and writes nothing when any conflict exists. A second run with the same
 * guide is a no-op: the scaffold and this command must not fight over the copy.
 *
 * The command never reads the network and never scans a project: the files it
 * serves are the files that shipped in the package.
 *
 * @module cli/commands/aiGuide
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The installed package root: `dist/cli/commands/` → package root. */
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

/** Folder in the package that carries the guide chapters and `AGENTS.md`. */
export const GUIDE_DIR = join(PACKAGE_DIR, 'ai-guide')

/** Parsed arguments for `loomor ai-guide`. */
export interface AiGuideArgs {
  /** Chapter to print (number, short name or file name); null = README.md. */
  chapter: string | null
  /** Print the chapter list instead of a chapter. */
  list: boolean
  /** Print every chapter in order. */
  all: boolean
  /** Install `AGENTS.md` + `ai-guide/` into a project. */
  write: boolean
  /** With `--write`: replace an existing file whose content differs. */
  force: boolean
  /** Target directory for `--write`; null = process.cwd(). */
  dir: string | null
}

/** What one run did; returned so tests and callers can read the verdict. */
export interface AiGuideReport {
  mode: 'print' | 'list' | 'write'
  /** The chapter file printed, or null for list/write/all. */
  chapter: string | null
  /** Every chapter file the package carries, in reading order. */
  files: string[]
  /** Project-relative paths this run wrote (write mode only). */
  written: string[]
  /** Files already equal to the package copy (write mode only). */
  unchanged: string[]
  /** Files that differ and blocked the write (write mode only). */
  conflicts: string[]
  /** Absolute target directory (write mode only). */
  dir: string | null
  /** True when the command did what was asked. */
  healthy: boolean
}

/**
 * The chapter files in reading order: `README.md` first, then the numbered
 * chapters. `AGENTS.md` is the project entry file, not a chapter.
 * @private
 */
function chapterFiles(): string[] {
  if (!existsSync(GUIDE_DIR)) {
    throw new Error(`the AI guide is missing from this package (expected ${GUIDE_DIR})`)
  }
  return readdirSync(GUIDE_DIR)
    .filter((name) => name.endsWith('.md') && name !== 'AGENTS.md')
    .sort((a, b) => (a === 'README.md' ? -1 : b === 'README.md' ? 1 : a.localeCompare(b)))
}

/** First heading of a chapter, for `--list`. @private */
function titleOf(file: string): string {
  const match = /^#\s+(.+)$/m.exec(readFileSync(join(GUIDE_DIR, file), 'utf8'))
  return match ? match[1].trim() : file
}

/**
 * Resolve a chapter argument: `03`, `contract`, `01-contract` or
 * `01-contract.md` all name `01-contract.md`.
 *
 * @param argument - What the reader typed
 * @returns The chapter file name
 */
export function resolveChapter(argument: string): string {
  const files = chapterFiles()
  const raw = String(argument ?? '').trim().toLowerCase().replace(/\.md$/, '')
  if (!raw) throw new Error('chapter name is empty')
  if (/^\d{1,2}$/.test(raw)) {
    const prefix = `${raw.padStart(2, '0')}-`
    const byNumber = files.find((file) => file.startsWith(prefix))
    if (byNumber) return byNumber
  }
  const found = files.find((file) => {
    const stem = file.replace(/\.md$/, '').toLowerCase()
    const short = stem.replace(/^\d{2}-/, '')
    return stem === raw || short === raw
  })
  if (!found) throw new Error(`unknown chapter '${argument}' — run 'loomor ai-guide --list'`)
  return found
}

/**
 * Parse `ai-guide [chapter] [--list] [--all]` and `ai-guide --write [dir] [--force]`.
 * Unknown flags are errors, never ignored.
 *
 * @param args - Arguments after `ai-guide`
 * @returns The parsed command input
 */
export function parseAiGuideArgs(args: string[]): AiGuideArgs {
  const out: AiGuideArgs = { chapter: null, list: false, all: false, write: false, force: false, dir: null }
  const positional: string[] = []
  for (let index = 0; index < (args || []).length; index += 1) {
    const arg = args[index]
    if (arg === '--list') { out.list = true; continue }
    if (arg === '--all') { out.all = true; continue }
    if (arg === '--write') { out.write = true; continue }
    if (arg === '--force') { out.force = true; continue }
    if (arg === '--dir') {
      const value = args[index + 1]
      if (!value || value.startsWith('--')) throw new Error('--dir expects a path')
      out.dir = value
      index += 1
      continue
    }
    const inline = /^--dir=(.*)$/.exec(arg)
    if (inline) {
      if (!inline[1]) throw new Error('--dir expects a path')
      out.dir = inline[1]
      continue
    }
    if (arg.startsWith('-')) throw new Error(`unknown option '${arg}'`)
    positional.push(arg)
  }
  if (out.force && !out.write) throw new Error('--force is only valid with --write')
  if ([out.list, out.all, out.write].filter(Boolean).length > 1) {
    throw new Error('choose one of --list, --all or --write')
  }
  if (out.write) {
    if (out.dir && positional.length > 0) throw new Error('give the target directory once')
    if (positional.length > 1) throw new Error(`unexpected extra argument '${positional[1]}'`)
    if (!out.dir && positional.length === 1) out.dir = positional[0]
    return out
  }
  if (out.dir) throw new Error('--dir is only valid with --write')
  if (positional.length > 1) throw new Error(`unexpected extra argument '${positional[1]}'`)
  if (out.list || out.all) {
    if (positional.length > 0) throw new Error(`unexpected argument '${positional[0]}'`)
  } else if (positional.length === 1) {
    out.chapter = positional[0]
  }
  return out
}

/**
 * Print a chapter/list, or install the guide into a project.
 *
 * @param options - Parsed input (all keys optional)
 * @returns The report for this run
 */
export function runAiGuide(options: Partial<AiGuideArgs> = {}): AiGuideReport {
  const chapter = options.chapter ?? null
  const list = options.list ?? false
  const all = options.all ?? false
  const write = options.write ?? false
  const force = options.force ?? false
  const dir = options.dir ?? null
  const files = chapterFiles()

  if (write) {
    const target = resolve(dir || process.cwd())
    const entries = [
      { source: join(GUIDE_DIR, 'AGENTS.md'), target: join(target, 'AGENTS.md'), label: 'AGENTS.md' },
      ...files.map((file) => ({
        source: join(GUIDE_DIR, file),
        target: join(target, 'ai-guide', file),
        label: `ai-guide/${file}`,
      })),
    ]
    if (!existsSync(entries[0].source)) {
      throw new Error(`the guide package has no AGENTS.md entry file (expected ${entries[0].source})`)
    }

    const conflicts: string[] = []
    const unchanged: string[] = []
    const pending: typeof entries = []
    for (const entry of entries) {
      if (!existsSync(entry.target)) { pending.push(entry); continue }
      const same = readFileSync(entry.target, 'utf8') === readFileSync(entry.source, 'utf8')
      if (same) unchanged.push(entry.label)
      else if (force) pending.push(entry)
      else conflicts.push(entry.label)
    }

    if (conflicts.length > 0) {
      for (const label of conflicts) {
        console.log(`✖ [ai-guide] ${label} already exists with different content`)
      }
      console.log('ai-guide: nothing written — run `loomor ai-guide --write --force` to replace the installed copy')
      return { mode: 'write', chapter: null, files, written: [], unchanged, conflicts, dir: target, healthy: false }
    }

    const written: string[] = []
    for (const entry of pending) {
      mkdirSync(dirname(entry.target), { recursive: true })
      writeFileSync(entry.target, readFileSync(entry.source))
      written.push(entry.label)
    }

    console.log(`ai-guide  ${written.length > 0 ? `installed in ${target}` : `already up to date in ${target}`}`)
    console.log(`  files=${files.length + 1} written=${written.length} unchanged=${unchanged.length}`)
    if (written.length > 0) console.log('  next: read AGENTS.md, then ai-guide/README.md')
    return { mode: 'write', chapter: null, files, written, unchanged, conflicts: [], dir: target, healthy: true }
  }

  if (list) {
    for (const file of files) console.log(`${file} — ${titleOf(file)}`)
    return { mode: 'list', chapter: null, files, written: [], unchanged: [], conflicts: [], dir: null, healthy: true }
  }

  if (all) {
    const text = files
      .map((file) => readFileSync(join(GUIDE_DIR, file), 'utf8').trimEnd())
      .join('\n\n---\n\n') + '\n'
    process.stdout.write(text)
    return { mode: 'print', chapter: null, files, written: [], unchanged: [], conflicts: [], dir: null, healthy: true }
  }

  const selected = chapter ? resolveChapter(chapter) : 'README.md'
  if (!files.includes(selected)) {
    throw new Error(`the guide package has no ${selected} chapter`)
  }
  process.stdout.write(readFileSync(join(GUIDE_DIR, selected), 'utf8'))
  return { mode: 'print', chapter: selected, files, written: [], unchanged: [], conflicts: [], dir: null, healthy: true }
}
