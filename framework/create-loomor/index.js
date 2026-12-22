#!/usr/bin/env node
/**
 * create-loomor — scaffold a runnable Loomor project.
 *
 * The contract is deliberately tiny and dependency-free: `npx create-loomor <dir>`
 * must work on a machine that has never installed Loomor, so this file may not
 * import anything outside Node's standard library and may not prompt.
 *
 * What it writes is the smallest tree `loomor doctor` / `dev` / `build` run:
 * a page, an island, a config and the scripts. Everything else the framework
 * generates (entries, `.loomor/` artifacts, SSR markup) is NOT in the template —
 * a scaffold that ships its own manifest would be a second source of truth.
 *
 * @module create-loomor
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  copyFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url))
const TEMPLATE_DIR = join(PACKAGE_DIR, 'template')
const VERSION = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')).version

/** Extensions whose placeholder tokens are substituted while copying. */
const TEXT_EXTENSIONS = new Set(['.json', '.js', '.mjs', '.html', '.css', '.md', '.svg', '.txt', '.loomor'])

/** The framework version a new project pins when no local build is named. */
const DEFAULT_LOOMOR_SPEC = '^0.5.0'

const USAGE = `
create-loomor ${VERSION}

Usage:
  npx create-loomor <dir> [--loomor <spec>] [--install]

Options:
  --loomor <spec>  the framework dependency: a version/range, a tarball, or a
                   directory (written as an absolute \`file:\` spec) — for testing
                   a local build. Default: the enclosing Loomor checkout when the
                   project is created inside one, otherwise
                   ${DEFAULT_LOOMOR_SPEC}
  --install        run \`npm install\` in the new project (default: off)
  --help, -h       show this help
  --version, -v    print the version

The scaffold is refused when <dir> already exists and is not empty.
`

/**
 * Turn the `--loomor` argument into a dependency spec for the new project.
 *
 * A path that exists becomes an absolute `file:` spec — relative paths would be
 * resolved against the NEW project directory by npm, not the directory the user
 * ran the command from. Anything else is passed through as an npm spec, but a
 * value that clearly wanted to be a path and does not exist is an error instead
 * of an install that fails minutes later.
 *
 * @param {string | null} spec - Raw `--loomor` value
 * @returns {string} Dependency spec written to the project's package.json
 */
export function loomorDependency(spec) {
  if (!spec) return DEFAULT_LOOMOR_SPEC
  const maybePath = resolve(spec)
  if (existsSync(maybePath)) return 'file:' + maybePath.replace(/\\/g, '/')
  const pathLike = spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('\\') || /^[a-zA-Z]:[\\/]/.test(spec)
  if (pathLike) throw new Error(`--loomor '${spec}' was not found`)
  return spec
}

/**
 * Whether a directory is a usable Loomor checkout: its manifest says `loomor` and
 * its CLI is built. A source-only tree would satisfy npm's `file:` install and
 * then fail at `loomor dev`, so the build is part of the test.
 *
 * @param {string} dir - Candidate package directory
 * @returns {boolean}
 */
function isLoomorCheckout(dir) {
  const manifest = join(dir, 'package.json')
  if (!existsSync(manifest) || !existsSync(join(dir, 'dist', 'cli', 'loomor-cli.js'))) return false
  try {
    return JSON.parse(readFileSync(manifest, 'utf8')).name === 'loomor'
  } catch {
    return false
  }
}

/**
 * Find the Loomor checkout the new project will live inside, if any.
 *
 * A project created inside the Loomor repository should depend on the build that
 * sits next to it, not on the published range: that is the build the person
 * running the command is working on. Walking up from the target finds that
 * checkout with no flag to remember.
 *
 * @param {string} fromDir - Directory the project is being created in
 * @returns {string | null} Absolute path to a local `framework/loomor`, if found
 */
export function findLocalLoomor(fromDir) {
  let dir = resolve(fromDir)
  for (;;) {
    const candidate = join(dir, 'framework', 'loomor')
    if (isLoomorCheckout(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/**
 * Turn a directory name into a valid npm package name: lower-case, and every run
 * of characters npm rejects becomes a single dash.
 *
 * @param {string} raw - Directory name the user asked for
 * @returns {string} Package name (may be empty when nothing usable remains)
 */
export function packageNameFrom(raw) {
  const name = String(raw)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^\.+/, '')
  return name
}

/**
 * Whether a directory can be used as the scaffold target: it must not exist, or
 * exist and be empty. Anything else is refused before a single file is written.
 *
 * @param {string} dir - Absolute target directory
 * @returns {boolean} True when the directory is absent or empty
 */
export function isAvailable(dir) {
  if (!existsSync(dir)) return true
  if (!statSync(dir).isDirectory()) return false
  return readdirSync(dir).length === 0
}

/**
 * Copy the template tree, renaming npm's dotfile escape (`_gitignore` →
 * `.gitignore`) and substituting the project name in text files.
 *
 * @param {string} from - Template directory
 * @param {string} to - New project directory
 * @param {Record<string, string>} replacements - Token → value
 */
function copyTree(from, to, replacements) {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    // npm drops `.gitignore` from a published package; the template keeps it under
    // the conventional escaped name and it is restored here.
    const targetName = entry.name === '_gitignore' ? '.gitignore' : entry.name
    const target = join(to, targetName)
    if (entry.isDirectory()) {
      copyTree(source, target, replacements)
      continue
    }
    if (!TEXT_EXTENSIONS.has(extensionOf(entry.name))) {
      copyFileSync(source, target)
      continue
    }
    let text = readFileSync(source, 'utf8')
    for (const [token, value] of Object.entries(replacements)) {
      text = text.split(token).join(value)
    }
    writeFileSync(target, text, 'utf8')
  }
}

/** Lower-case extension including the dot (`.loomor` for `x.island.loomor`). @private */
function extensionOf(name) {
  const index = name.lastIndexOf('.')
  return index === -1 ? '' : name.slice(index).toLowerCase()
}

/**
 * Create one project. Nothing is written until the target has passed both checks
 * (name and emptiness), so a refused run leaves no half-project behind.
 *
 * @param {object} options
 * @param {string} options.dir - Target directory (absolute or relative to cwd)
 * @param {boolean} [options.install=false] - Run `npm install` afterwards
 * @param {string | null} [options.loomorSpec=null] - Local framework build to depend on
 * @returns {{ dir: string, name: string, installed: boolean, loomor: string, local: boolean }}
 */
export function scaffoldProject({ dir, install = false, loomorSpec = null }) {
  const target = resolve(dir)
  const name = packageNameFrom(basename(target))
  // An explicit --loomor always wins. Otherwise, a project created inside the
  // framework's own checkout pins that checkout instead of the published range.
  const local = loomorSpec ? null : findLocalLoomor(dirname(target))
  const loomor = loomorDependency(loomorSpec ?? local)
  if (!name) throw new Error(`'${basename(target)}' cannot be used as a package name — choose a directory with letters or digits`)

  // The template itself must never be scaffolded onto: a resolved path could
  // otherwise copy the source over the package.
  if (target === PACKAGE_DIR || target.startsWith(PACKAGE_DIR + (process.platform === 'win32' ? '\\' : '/'))) {
    throw new Error('the target directory is inside create-loomor itself')
  }
  if (!isAvailable(target)) {
    throw new Error(`'${target}' already exists and is not empty — choose a new directory (nothing was written)`)
  }

  copyTree(TEMPLATE_DIR, target, { __PROJECT_NAME__: name, __LOOMOR_DEP__: loomor })

  let installed = false
  if (install) {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    const result = spawnSync(npm, ['install'], {
      cwd: target,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    })
    if (result.status !== 0) {
      throw new Error(
        `files were created, but 'npm install' failed (exit ${result.status ?? 'unknown'}) — run it yourself in ${target}` +
        '\nTo use a local framework build instead: npm install loomor@file:<path>, or re-run the scaffold with --loomor <path>.'
      )
    }
    installed = true
  }

  return { dir: target, name, installed, loomor, local: Boolean(local) }
}

/**
 * Parse argv into the command's inputs. Unknown flags are errors, not ignored:
 * a typo that silently scaffolds without the install the user asked for is the
 * class of surprise this command exists to avoid.
 *
 * @param {string[]} argv - Arguments after the bin name
 * @returns {{ dir: string | null, install: boolean, help: boolean, version: boolean, loomor: string | null }}
 */
export function parseArgs(argv) {
  const out = { dir: null, install: false, help: false, version: false, loomor: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--install') { out.install = true; continue }
    if (arg === '--help' || arg === '-h') { out.help = true; continue }
    if (arg === '--version' || arg === '-v') { out.version = true; continue }
    const inline = /^--loomor=(.*)$/.exec(arg)
    if (inline) {
      if (!inline[1]) throw new Error('--loomor expects a spec')
      out.loomor = inline[1]
      continue
    }
    if (arg === '--loomor') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) throw new Error('--loomor expects a spec')
      out.loomor = value
      i++
      continue
    }
    if (arg.startsWith('-')) throw new Error(`unknown option '${arg}'`)
    if (out.dir !== null) throw new Error(`unexpected extra argument '${arg}'`)
    out.dir = arg
  }
  return out
}

/** CLI entry point; returns the process exit code. */
export function main(argv = process.argv.slice(2)) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    console.error(`create-loomor: ${error.message}\n${USAGE}`)
    return 1
  }

  if (args.help) { console.log(USAGE); return 0 }
  if (args.version) { console.log(VERSION); return 0 }
  if (!args.dir) {
    console.error(`create-loomor: missing <dir>\n${USAGE}`)
    return 1
  }

  try {
    const { dir, name, installed, loomor, local } = scaffoldProject({ dir: args.dir, install: args.install, loomorSpec: args.loomor })
    console.log(`\n✔ Created ${name} in ${dir}\n`)
    console.log(`Framework: loomor@${loomor}${local ? ' (local build)' : ''}`)
    console.log('Next steps:')
    console.log(`  cd ${args.dir}`)
    if (!installed) console.log('  npm install')
    console.log('  npm run dev\n')
    return 0
  } catch (error) {
    console.error(`create-loomor: ${error.message}`)
    return 1
  }
}

// Run only when invoked as a program (the tests import the helpers above too).
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main())
}
