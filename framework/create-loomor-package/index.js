#!/usr/bin/env node
/**
 * create-loomor-package — scaffold a publishable Loomor package.
 *
 * The same contract as `create-loomor`dependency-free, no prompts, and
 * nothing written until the target has passed both checks. What it writes is a
 * package that is ready to `npm publish` — the contract in `package.json#loomor`,
 * one island, one cabin, one sibling module — plus a runnable PREVIEW project, so
 * the author sees the island rendered before anything is public.
 *
 * Why the preview is a real Loomor project and not a static HTML mock: the thing
 * that can break is the contract (a declared path that does not exist, an api the
 * framework refuses, an island that cannot render on the server). A mock cannot
 * fail that way, so it would prove nothing. `npm run preview` installs the package
 * into that project from `file:..` — exactly how a consumer would get it.
 *
 * @module create-loomor-package
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url))
const TEMPLATE_DIR = join(PACKAGE_DIR, 'template')
const VERSION = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')).version

/** Extensions whose text is substituted while copying. */
const TEXT_EXTENSIONS = new Set(['.json', '.js', '.mjs', '.html', '.css', '.md', '.txt', '.loomor'])

/** The framework version a new package's preview pins when no local build is named. */
const DEFAULT_LOOMOR_SPEC = '^0.6.0'

const USAGE = `
create-loomor-package ${VERSION}

Usage:
  npm create loomor-package <dir> [--loomor <spec>] [--install]

Options:
  --loomor <spec>  the framework version the PREVIEW project depends on: a range,
                   a tarball, or a directory (written as an absolute \`file:\` spec)
                   — for testing a local build. Default: the enclosing Loomor
                   checkout when the package is created inside one, otherwise
                   ${DEFAULT_LOOMOR_SPEC}
  --install        install the preview project after scaffolding (default: off)
  --help, -h       show this help
  --version, -v    print the version

The scaffold is refused when <dir> already exists and is not empty.

What you get:
  package.json           the \`loomor\` contract (api / islands / cabins / requires)
  loomor/islands/*.island.loomor
  loomor/cabins/**/*.cabin.loomor
  loomor/lib/*.js        a sibling module the island imports (inlined for SSR)
  preview/               a runnable Loomor project that mounts your island
`

/**
 * Turn the `--loomor` argument into a dependency spec for the preview project.
 *
 * A path that exists becomes an absolute `file:` spec: a relative one would be
 * resolved against the PREVIEW directory by npm, not the directory the user ran
 * the command from. Anything else passes through as an npm spec, except a value
 * that clearly wanted to be a path and does not exist.
 *
 * @param {string | null} spec - Raw `--loomor` value
 * @returns {string} Dependency spec written to the preview's package.json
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
 * then fail when the preview runs, so the build is part of the test.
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
 * Find the Loomor checkout the new package will live inside, if any.
 *
 * A package created inside the Loomor repository should preview against the build
 * that sits next to it, not against the published range: that is the build the
 * author is working on. Walking up from the target finds that checkout with no
 * flag to remember.
 *
 * @param {string} fromDir - Directory the package is being created in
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
 * @returns {string} Package name (empty when nothing usable remains)
 */
export function packageNameFrom(raw) {
  return String(raw)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^\.+/, '')
}

/**
 * The island's name from the package name: `loomor-counter-pill` → `CounterPill`.
 *
 * Island names are global, so a name derived from the package is
 * both readable and unlikely to collide with a project's own island.
 *
 * @param {string} packageName - npm name
 * @returns {string} PascalCase island name
 */
export function islandNameFrom(packageName) {
  const stripped = String(packageName).replace(/^@[^/]+\//, '').replace(/^loomor-/, '')
  const parts = stripped.split(/[^a-zA-Z0-9]+/).filter(Boolean)
  const name = parts.map((part) => part[0].toUpperCase() + part.slice(1)).join('')
  return name || 'Greeting'
}

/**
 * Whether a directory can be used as the scaffold target: it must not exist, or
 * exist and be empty.
 *
 * @param {string} dir - Absolute target directory
 * @returns {boolean}
 */
export function isAvailable(dir) {
  if (!existsSync(dir)) return true
  if (!statSync(dir).isDirectory()) return false
  return readdirSync(dir).length === 0
}

/** Lower-case extension including the dot. @private */
function extensionOf(name) {
  const index = name.lastIndexOf('.')
  return index === -1 ? '' : name.slice(index).toLowerCase()
}

/** Apply every token substitution in one string. @private */
function substitute(text, replacements) {
  let out = text
  for (const [token, value] of Object.entries(replacements)) out = out.split(token).join(value)
  return out
}

/**
 * Copy the template tree, renaming npm's dotfile escape (`_gitignore` →
 * `.gitignore`), substituting both FILE NAMES and text contents — the island file
 * is named after the island, which is why names are templated too.
 *
 * @param {string} from - Template directory
 * @param {string} to - New package directory
 * @param {Record<string, string>} replacements - Token → value
 */
function copyTree(from, to, replacements) {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    // npm drops `.gitignore` from a published package; the template keeps it under
    // the conventional escaped name and it is restored here.
    const targetName = entry.name === '_gitignore'
      ? '.gitignore'
      : substitute(entry.name, replacements)
    const target = join(to, targetName)
    if (entry.isDirectory()) {
      copyTree(source, target, replacements)
      continue
    }
    // `LICENSE` has no extension, so it needs its own check or the placeholders
    // (`__YEAR__`, `__PACKAGE_NAME__`) would ship unchanged.
    if (entry.name !== 'LICENSE' && !TEXT_EXTENSIONS.has(extensionOf(entry.name))) {
      copyFileSync(source, target)
      continue
    }
    writeFileSync(target, substitute(readFileSync(source, 'utf8'), replacements), 'utf8')
  }
}

/**
 * Create one package. Nothing is written until the target has passed the name and
 * emptiness checks, so a refused run leaves no half-package behind.
 *
 * @param {object} options
 * @param {string} options.dir - Target directory (absolute or relative to cwd)
 * @param {boolean} [options.install=false] - Install the preview project afterwards
 * @param {string | null} [options.loomorSpec=null] - Local framework build to preview against
 * @returns {{ dir: string, name: string, island: string, cabin: string, installed: boolean,
 *   loomor: string, local: boolean, preview: string }}
 */
export function scaffoldPackage({ dir, install = false, loomorSpec = null }) {
  const target = resolve(dir)
  const name = packageNameFrom(basename(target))
  if (!name) {
    throw new Error(`'${basename(target)}' cannot be used as a package name — choose a directory with letters or digits`)
  }
  const island = islandNameFrom(name)
  const cabin = `${island}Frame`
  // An explicit --loomor always wins; otherwise a package created inside the
  // framework's own checkout previews against that checkout.
  const local = loomorSpec ? null : findLocalLoomor(dirname(target))
  const loomor = loomorDependency(loomorSpec ?? local)

  // The template itself must never be scaffolded onto.
  if (target === PACKAGE_DIR || target.startsWith(PACKAGE_DIR + (process.platform === 'win32' ? '\\' : '/'))) {
    throw new Error('the target directory is inside create-loomor-package itself')
  }
  if (!isAvailable(target)) {
    throw new Error(`'${target}' already exists and is not empty — choose a new directory (nothing was written)`)
  }

  copyTree(TEMPLATE_DIR, target, {
    __PACKAGE_NAME__: name,
    __ISLAND_NAME__: island,
    __CABIN_NAME__: cabin,
    __LOOMOR_DEP__: loomor,
    __LOOMOR_PEER__: loomor.startsWith('file:') ? '*' : loomor,
    __YEAR__: String(new Date().getFullYear()),
  })

  let installed = false
  if (install) {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    const result = spawnSync(npm, ['--prefix', 'preview', 'install', '--no-audit', '--no-fund'], {
      cwd: target,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    })
    if (result.status !== 0) {
      throw new Error(
        `files were created, but the preview's 'npm install' failed (exit ${result.status ?? 'unknown'}) — ` +
        `run it yourself with: cd ${join(target, 'preview')} && npm install`,
      )
    }
    installed = true
  }

  return { dir: target, name, island, cabin, installed, loomor, local: Boolean(local), preview: join(target, 'preview') }
}

/**
 * Parse argv. Unknown flags are errors, not ignored: a typo that silently skips
 * the install the user asked for is the surprise this command exists to avoid.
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
    console.error(`create-loomor-package: ${error.message}\n${USAGE}`)
    return 1
  }

  if (args.help) { console.log(USAGE); return 0 }
  if (args.version) { console.log(VERSION); return 0 }
  if (!args.dir) {
    console.error(`create-loomor-package: missing <dir>\n${USAGE}`)
    return 1
  }

  try {
    const created = scaffoldPackage({ dir: args.dir, install: args.install, loomorSpec: args.loomor })
    console.log(`\n✔ Created ${created.name} in ${created.dir}\n`)
    console.log(`Island:  ${created.island}  (with cabin ${created.cabin})`)
    console.log(`Preview: loomor@${created.loomor}${created.local ? ' (local build)' : ''}`)
    console.log('Next steps:')
    console.log(`  cd ${args.dir}`)
    console.log(`  ${created.installed ? 'npm run preview' : 'npm run preview   # installs the preview project first'}`)
    console.log('  # edit loomor/islands, then publish:')
    console.log('  npm publish\n')
    return 0
  } catch (error) {
    console.error(`create-loomor-package: ${error.message}`)
    return 1
  }
}

// Run only when invoked as a program (the tests import the helpers above too).
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main())
}
