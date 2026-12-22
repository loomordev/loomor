// migrate.ts — `loomor migrate [dir] [--write]`.
//
// The declaration name made the root tag carry the island's name:
// `<Island name="Cart">` on the first line of `Cart.island.loomor`. A project written
// before that rule has `<Island>` and a file stem, which is now a scan error — a good
// error, but not one a reader should have to hand-fix a hundred times.
//
// This command is that hand: it walks the tree, finds island/cabin files whose root tag
// does not name itself, and (with `--write`) writes the name the stem already speaks.
// It is deliberately narrow in three ways, because a codemod that guesses is worse than
// no codemod:
//
//   1. it never renames a file and never rewrites the body of `<Script>`. A tag that
//      disagrees with its stem and a root tag of the wrong kind are REPORTED with the
//      line to change, and the command exits 1: those are two-way choices, and only the
//      author knows which side of the rename is the one that moved. The one script edit
//      it does make is a deletion with no choice in it: `defineIsland({ name })` repeats
//      the tag's name, which the scan refuses, so `--write` removes that one key.
//   2. a layout written as a bare `<Fragment>` declares no island, so it is skipped and
//      said so — not "fixed" into a root tag it never had.
//   3. running it twice writes nothing the second time.
//
// The plan is computed before a byte is written, so a dry run is the same work as a real
// one: `loomor migrate .` answers "what would change?", and `--write` applies exactly
// that plan.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { islandDeclaration } from '../../compiler/codegen-script.js'
import { scriptBlockOf } from '../../compiler/parser.js'

/** What the command found in one file. `fragment`/`kind` are refusals, not tasks. */
export type MigrateStatus = 'named' | 'unnamed' | 'mismatch' | 'script-name' | 'kind' | 'fragment'

/** One island or cabin file, as the plan sees it. */
export interface FileMigration {
  /** Project-relative path, forward slashes (the spelling the manifest uses). */
  file: string
  stem: string
  kind: 'island' | 'cabin'
  status: MigrateStatus
  /** The name the root tag declares, or null when the tag names nothing. */
  declared: string | null
  /** The name `defineIsland({ name })` repeats, or null when the script does not. */
  scriptName: string | null
  /** 1-based line of the root tag, for a reader who has to look at it. */
  line: number
  /** The line the plan wrote (or would write), or null when nothing changes. */
  rewritten: string | null
  /** True only when this run WROTE the file. */
  fixed: boolean
}

export interface MigrateReport {
  rootDir: string
  /** True when the plan was applied; false for a dry run. */
  write: boolean
  files: FileMigration[]
  counts: {
    scanned: number
    named: number
    unnamed: number
    fixed: number
    fragment: number
    mismatch: number
    scriptName: number
    kind: number
  }
  /** One sentence per file that needs a human; empty means the tree is migrated. */
  problems: string[]
  /** True when nothing is left for a human to decide. */
  healthy: boolean
}

export interface MigrateArgs {
  /** Project directory, or null when the caller should use process.cwd(). */
  dir: string | null
  write: boolean
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.loomor', 'dist'])

/**
 * Parse `migrate [dir] [--write]`.
 *
 * `--write` is the only switch, and it is a switch, not a value: `loomor migrate
 * --write dir` and `loomor migrate dir --write` are the same request. An unknown
 * `--flag` is ignored the way every other command ignores one.
 */
export function parseMigrateArgs(args: any): MigrateArgs {
  const out: MigrateArgs = { dir: null, write: false }
  for (const token of args || []) {
    if (token === '--write') { out.write = true; continue }
    if (String(token).startsWith('-')) continue
    if (out.dir === null) out.dir = token
  }
  return out
}

/** Every `.island.loomor` / `.cabin.loomor` under `dir`, in a stable order. @private */
function islandFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const file = join(dir, entry.name)
    if (entry.isDirectory()) { islandFiles(file, out); continue }
    if (/\.(island|cabin)\.loomor$/.test(entry.name)) out.push(file)
  }
  return out.sort()
}

/** The name a marker, a URL and the manifest speak: the file stem. @private */
function stemOf(file: string, kind: 'island' | 'cabin'): string {
  const suffix = kind === 'cabin' ? /\.cabin\.loomor$/ : /\.island\.loomor$/
  return file.split(/[\\/]/).pop()!.replace(suffix, '')
}

/**
 * Remove the `name: 'X'` a `<Script>` repeats from its `defineIsland({…})` call.
 *
 * The tag already names the file, so the key carries no information and
 * the scan refuses the file until it is gone. Three spellings are handled — the key on
 * its own line, the same line as the call, and the call with nothing else in it — and
 * anything else (a computed key, a template string) is left alone and reported, because
 * a codemod that guesses at JavaScript is worse than the error it was fixing.
 *
 * @param source - The whole `.island.loomor` source
 * @returns The source without the key, or null when this codemod will not touch it
 * @private
 */
function stripScriptName(source: string): string | null {
  // The LDT block tag, read exactly (`<Script>`, not markup's `<script>`): the
  // compiler's own reader decides what a script block IS, and a codemod that
  // guessed differently would edit the wrong region of the file.
  const script = scriptBlockOf(source)
  if (!script) return null
  if (!/defineIsland\s*\(/.test(script)) return null
  let next = script
  // `name: 'X',` on its own line — the spelling every island in the tree uses.
  next = next.replace(/^[ \t]*name\s*:\s*(['"])[^'"\r\n]*\1[ \t]*,?[ \t]*\r?\n/m, '')
  // `defineIsland({\n` · `defineIsland({ name: 'X', … })` · `defineIsland({ name: 'X' })`.
  if (next === script) {
    next = next.replace(/(defineIsland\(\{\s*)name\s*:\s*(['"])[^'"\r\n]*\2\s*,\s*/, '$1')
  }
  if (next === script) {
    next = next.replace(/(defineIsland\(\{\s*)name\s*:\s*(['"])[^'"\r\n]*\2\s*(\}\))/, '$1$3')
  }
  if (next === script) return null
  // `defineIsland({ })` is the hole the key left behind; close it.
  next = next.replace(/\(\{\s+\}\)/g, '({})').replace(/\(\{\s{2,}/g, '({ ')
  // A FUNCTION replacer: the script is arbitrary JavaScript, and `$&`/`$$`/`` $` `` in a
  // REPLACEMENT STRING are patterns — `$${x}` in a template literal would come back as
  // `${x}`. The codemod must not edit a byte it was not asked to delete.
  return source.replace(script, () => next)
}

/**
 * Classify one file and, when asked, write the name it is missing.
 *
 * The root tag is read from the first non-empty line — the same line the scan reads, so
 * a dry run and the build cannot disagree about which line is the declaration.
 * @private
 */
function planFile(rootDir: string, file: string, write: boolean): FileMigration {
  const rel = relative(rootDir, file).replace(/\\/g, '/')
  const kind: 'island' | 'cabin' = /\.cabin\.loomor$/.test(file) ? 'cabin' : 'island'
  const stem = stemOf(file, kind)
  const source = readFileSync(file, 'utf8')
  const lines = source.split('\n')
  const index = lines.findIndex((line) => line.trim() !== '')
  const first = index >= 0 ? lines[index] : ''
  const tag = /<\s*(Island|Cabin)\b([^>]*)>/.exec(first)

  const base: FileMigration = {
    file: rel,
    stem,
    kind,
    status: 'named',
    declared: null,
    scriptName: null,
    line: index + 1,
    rewritten: null,
    fixed: false,
  }

  if (!tag) {
    // A layout is allowed to be a bare `<Fragment>`: there is no island
    // declaration in it to name, and inventing a root tag would change what it is.
    return { ...base, status: 'fragment' }
  }
  base.declared = (/\bname\s*=\s*"([^"]*)"/.exec(tag[2]) || [])[1] ?? null
  base.scriptName = islandDeclaration(source, rel).name

  // The extension says which kind of file this is; a root of the other kind is one of
  // the two being wrong, and the codemod is not the one to pick. Report, never rewrite.
  const tagKind = tag[1] === 'Cabin' ? 'cabin' : 'island'
  if (tagKind !== kind) return { ...base, status: 'kind' }

  if (base.declared !== null && base.declared !== stem) return { ...base, status: 'mismatch' }
  // Nothing to do: the tag names the stem and the script does not repeat it.
  if (base.declared !== null && base.scriptName === null) return base

  // A file can be wrong twice at once — a tree from before the rule has no tag name AND
  // a script that repeats one — and the plan is ONE write per file, so both fixes are
  // computed together instead of leaving the second one for a second run.
  const rewrittenTag = base.declared === null
    // `<Island` → `<Island name="Cart"`, with the author's other attributes untouched.
    ? lines[index].replace(/<\s*(Island|Cabin)\b/, `<${tag[1]} name="${stem}"`)
    : null
  const tagNamed = rewrittenTag === null
    ? source
    : [...lines.slice(0, index), rewrittenTag, ...lines.slice(index + 1)].join('\n')
  const stripped = base.scriptName === null ? tagNamed : stripScriptName(tagNamed)
  const status: MigrateStatus = base.declared === null ? 'unnamed' : 'script-name'
  const plan: FileMigration = { ...base, status, rewritten: rewrittenTag }

  // The tag's name is one-way (it is the stem the tree already speaks), so it is always
  // applied; the script key is the only place this command will not guess at spelling.
  if (base.scriptName !== null && stripped === null) {
    if (write && rewrittenTag !== null) {
      writeFileSync(file, tagNamed)
      return { ...plan, fixed: true }
    }
    return plan
  }
  const next = stripped ?? tagNamed
  if (!write) return plan
  writeFileSync(file, next)
  return { ...plan, fixed: true }
}

/**
 * Plan (and with `write`, apply) the declaration-name migration for one project.
 *
 * @param {object} options
 * @param {string} options.rootDir - Project root
 * @param {boolean} [options.write=false] - Apply the plan instead of only reporting it
 * @returns {MigrateReport}
 */
export function migrateDeclarationNames({ rootDir, write = false }: { rootDir: string, write?: boolean }): MigrateReport {
  const root = resolve(rootDir)
  const files = islandFiles(root).map((file) => planFile(root, file, write))

  const counts = {
    scanned: files.length,
    named: 0,
    unnamed: 0,
    fixed: 0,
    fragment: 0,
    mismatch: 0,
    scriptName: 0,
    kind: 0,
  }
  const problems: string[] = []
  for (const entry of files) {
    if (entry.fixed) counts.fixed++
    if (entry.status === 'named') counts.named++
    if (entry.status === 'unnamed') counts.unnamed++
    if (entry.status === 'fragment') counts.fragment++
    if (entry.status === 'mismatch') {
      counts.mismatch++
      problems.push(
        `${entry.file}:${entry.line} declares name '${entry.declared}', but its file stem is '${entry.stem}' — ` +
        `rename the file to ${entry.declared}.${entry.kind}.loomor, or write <${entry.kind === 'cabin' ? 'Cabin' : 'Island'} name="${entry.stem}">`,
      )
    }
    if (entry.status === 'script-name') {
      counts.scriptName++
      // Fixed by --write; a file this codemod refused to touch is still a problem.
      if (!entry.fixed) {
        problems.push(
          `${entry.file}: defineIsland repeats name '${entry.scriptName}' — delete the key: the root ` +
          `tag already names the ${entry.kind} '${entry.stem}', and this command did ` +
          `not recognise the spelling it found`,
        )
      }
    }
    if (entry.status === 'kind') {
      counts.kind++
      problems.push(
        `${entry.file}: the root tag is <${entry.kind === 'cabin' ? 'Island' : 'Cabin'}> in a .${entry.kind}.loomor file — ` +
        `one of the two is wrong (the file is named for a ${entry.kind})`,
      )
    }
  }

  return { rootDir: root, write, files, counts, problems, healthy: problems.length === 0 }
}

/** The one-line change for a file the plan wrote (or would write). @private */
function changeOf(entry: FileMigration): string {
  const tag = entry.kind === 'cabin' ? 'Cabin' : 'Island'
  return `<${tag}> → <${tag} name="${entry.stem}">`
}

/**
 * Run the migration and print its report.
 *
 * `--write` is honest about what it did: a file is listed as `fixed` only when this run
 * wrote it, `rename` is the plan, and a refusal is never dressed up as work.
 *
 * @param {object} options
 * @param {string} options.rootDir - Project root
 * @param {boolean} [options.write=false] - Apply the plan
 * @param {boolean} [options.quiet=false] - Return the report without printing it
 * @returns {MigrateReport}
 */
export function runMigrate({ rootDir, write = false, quiet = false }: { rootDir: string, write?: boolean, quiet?: boolean }): MigrateReport {
  const say = (line: string) => { if (!quiet) console.log(line) }
  const report = migrateDeclarationNames({ rootDir, write })
  const { counts } = report

  const head = [
    `scanned=${counts.scanned}`,
    `named=${counts.named}`,
    `unnamed=${counts.unnamed}`,
    `fragment=${counts.fragment}`,
  ]
  if (counts.fixed > 0) head.push(`fixed=${counts.fixed}`)
  say(`migrate  ${head.join(' ')}`)

  for (const entry of report.files) {
    if (entry.status === 'unnamed') {
      say(`  • ${entry.fixed ? 'fixed' : 'rename'}  ${entry.file}:${entry.line}   ${changeOf(entry)}` +
        (entry.scriptName ? `  + drop \`name: '${entry.scriptName}'\` from defineIsland` : '') +
        (entry.fixed ? '' : '   (run with --write)'))
    } else if (entry.status === 'fragment') {
      say(`  • skip    ${entry.file}   no <Island>/<Cabin> root — a fragment layout declares nothing`)
    } else if (entry.status === 'script-name') {
      say(`  • ${entry.fixed ? 'fixed' : 'rename'}  ${entry.file}   defineIsland → drop \`name: '${entry.scriptName}'\` ` +
        `(the root tag names the ${entry.kind})` + (entry.fixed ? '' : '   (run with --write)'))
    } else if (entry.status === 'mismatch' || entry.status === 'kind') {
      say(`  • keep    ${entry.file}   needs a human (see below)`)
    }
  }

  for (const problem of report.problems) say(`✖ [migrate] ${problem}`)

  if (!report.healthy) {
    say(`migrate: ${report.problems.length} problem(s) this command will not decide for you`)
  } else if (counts.unnamed > 0 && !write) {
    say(`migrate: ${counts.unnamed} file(s) need a name — run \`loomor migrate . --write\` to add it`)
  } else if (counts.fixed > 0) {
    say(`migrate: named ${counts.fixed} file(s) — run \`loomor doctor .\` next`)
  } else {
    say('migrate: nothing to do — every island and cabin names itself')
  }

  return report
}
