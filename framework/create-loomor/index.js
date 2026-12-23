#!/usr/bin/env node
/**
 * create-loomor — scaffold a runnable Loomor project.
 *
 * The contract is deliberately tiny and dependency-free: `npx create-loomor <dir>`
 * must work on a machine that has never installed Loomor, so this file may not
 * import anything outside Node's standard library. In a terminal it asks for the
 * project name, the app folder, the dev port and whether to install; without a
 * terminal it uses the defaults, so scripts and CI never hang.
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
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'

const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url))
const TEMPLATE_DIR = join(PACKAGE_DIR, 'template')
const VERSION = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')).version

/** Extensions whose placeholder tokens are substituted while copying. */
const TEXT_EXTENSIONS = new Set(['.json', '.js', '.mjs', '.html', '.css', '.md', '.svg', '.txt', '.loomor'])

/** The framework version a new project pins when no local build is named. */
const DEFAULT_LOOMOR_SPEC = '^0.6.0'

/** Default dev server port written to a new project's config. */
const DEFAULT_PORT = 4400

/** Default app folder under `apps/` in the template. */
const DEFAULT_APP = 'app'

const USAGE = `
create-loomor ${VERSION}

Usage:
  npx create-loomor <dir> [--loomor <spec>] [--install]

Arguments:
  <dir>            target folder; use '.' to scaffold into the current empty folder

In a terminal, the command asks for the project name, the app folder under apps/
(default ${DEFAULT_APP}), the dev port (default ${DEFAULT_PORT}) and whether to run
\`npm install\`. Press Enter to accept a default. Without a terminal it uses the
defaults and does not install.

Options:
  --loomor <spec>  the framework dependency: a version/range, a tarball, or a
                   directory (written as an absolute \`file:\` spec) — for testing
                   a local build. Default: the enclosing Loomor checkout when the
                   project is created inside one, otherwise
                   ${DEFAULT_LOOMOR_SPEC}
  --install        run \`npm install\` without asking (default: off)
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
 * Validate a dev port answer: a whole number a server can listen on.
 *
 * @param {string} raw - The answer as typed
 * @returns {number} The port number
 */
export function portNumber(raw) {
  const text = String(raw).trim()
  const value = Number(text)
  if (!/^\d+$/.test(text) || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`expected a port number between 1 and 65535, got '${raw}'`)
  }
  return value
}

/**
 * Validate an app folder answer: one folder name directly under `apps/`.
 *
 * @param {string} raw - The answer as typed
 * @returns {string} The folder name
 */
export function appFolderName(raw) {
  const name = String(raw).trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name === '__shared') {
    throw new Error(
      `'${raw}' is not a usable app folder name — use letters, digits, '.', '_' or '-', starting with a letter or digit`,
    )
  }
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
 * @param {string} [appFolder='app'] - Target name for the template's `apps/app` folder
 * @param {string} [rel=''] - Source-relative path of `from` (used to rename `apps/app`)
 */
function copyTree(from, to, replacements, appFolder = DEFAULT_APP, rel = '') {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const entryRel = rel ? `${rel}/${entry.name}` : entry.name
    // npm drops `.gitignore` from a published package; the template keeps it under
    // the conventional escaped name and it is restored here.
    let targetName = entry.name === '_gitignore' ? '.gitignore' : entry.name
    // The app folder is a user choice: the template's `apps/app` becomes `apps/<folder>`.
    if (entryRel === `apps/${DEFAULT_APP}` && appFolder !== DEFAULT_APP) targetName = appFolder
    const target = join(to, targetName)
    if (entry.isDirectory()) {
      copyTree(source, target, replacements, appFolder, entryRel)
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
 * @param {string | null} [options.name=null] - Project name (default: the folder name)
 * @param {string | null} [options.port=null] - Dev server port (default: 4400)
 * @param {string | null} [options.app=null] - App folder under `apps/` (default: `app`)
 * @returns {{ dir: string, name: string, installed: boolean, loomor: string, local: boolean, port: number, app: string }}
 */
export function scaffoldProject({ dir, install = false, loomorSpec = null, name: askedName = null, port = null, app = null }) {
  const target = resolve(dir)
  const name = packageNameFrom(askedName ?? basename(target))
  const devPort = port === null ? DEFAULT_PORT : portNumber(port)
  const appFolder = app === null ? DEFAULT_APP : appFolderName(app)
  // An explicit --loomor always wins. Otherwise, a project created inside the
  // framework's own checkout pins that checkout instead of the published range.
  const local = loomorSpec ? null : findLocalLoomor(dirname(target))
  const loomor = loomorDependency(loomorSpec ?? local)
  if (!name) {
    throw new Error(`'${askedName ?? basename(target)}' cannot be used as a package name — use letters or digits`)
  }

  // The template itself must never be scaffolded onto: a resolved path could
  // otherwise copy the source over the package.
  if (target === PACKAGE_DIR || target.startsWith(PACKAGE_DIR + (process.platform === 'win32' ? '\\' : '/'))) {
    throw new Error('the target directory is inside create-loomor itself')
  }
  if (!isAvailable(target)) {
    throw new Error(`'${target}' already exists and is not empty — choose a new directory (nothing was written)`)
  }

  copyTree(
    TEMPLATE_DIR,
    target,
    {
      __PROJECT_NAME__: name,
      __LOOMOR_DEP__: loomor,
      __PORT__: String(devPort),
      __APP_FOLDER__: appFolder,
      'apps/app': `apps/${appFolder}`,
    },
    appFolder,
  )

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

  return { dir: target, name, installed, loomor, local: Boolean(local), port: devPort, app: appFolder }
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

/**
 * Ask one question until the answer passes validation. An empty answer takes the
 * default; an invalid answer prints the reason and asks again.
 *
 * @param {import('node:readline/promises').Interface} rl - Open prompt interface
 * @param {string} label - Question text
 * @param {string} fallback - Value used when the answer is empty
 * @param {(value: string) => any} accept - Turns an answer into a value, or throws
 * @returns {Promise<any>} The accepted value
 */
async function askUntilValid(rl, label, fallback, accept) {
  for (;;) {
    const answer = (await rl.question(label)).trim()
    try {
      return accept(answer === '' ? fallback : answer)
    } catch (error) {
      console.log(`  ${error.message}`)
    }
  }
}

/**
 * Ask the interactive questions a terminal run answers before writing files.
 *
 * @param {object} options
 * @param {string} options.defaultName - Project name suggested from the target folder
 * @param {boolean} [options.askInstall=true] - Whether to ask about `npm install`
 * @param {NodeJS.ReadableStream} [options.input=process.stdin] - Stream the answers come from
 * @param {NodeJS.WritableStream} [options.output=process.stdout] - Stream the questions go to
 * @returns {Promise<{ name: string, app: string, port: number, install: boolean }>}
 */
export async function askOptions({ defaultName, askInstall = true, input = process.stdin, output = process.stdout }) {
  const rl = createInterface({ input, output })
  rl.on('SIGINT', () => rl.close())
  try {
    const name = await askUntilValid(
      rl,
      `Project name${defaultName ? ` (${defaultName})` : ''}: `,
      defaultName,
      (value) => {
        const name = packageNameFrom(value)
        if (!name) throw new Error('use a name with letters or digits, for example my-app')
        return name
      },
    )
    const app = await askUntilValid(
      rl,
      `App folder under apps/ (${DEFAULT_APP}): `,
      DEFAULT_APP,
      appFolderName,
    )
    const port = await askUntilValid(
      rl,
      `Dev server port (${DEFAULT_PORT}): `,
      String(DEFAULT_PORT),
      portNumber,
    )
    let install = true
    if (askInstall) {
      install = await askUntilValid(
        rl,
        'Install dependencies now? (Y/n): ',
        'y',
        (value) => {
          if (/^y(es)?$/i.test(value)) return true
          if (/^n(o)?$/i.test(value)) return false
          throw new Error('answer y or n')
        },
      )
    }
    return { name, app, port, install }
  } finally {
    rl.close()
  }
}

/** CLI entry point; returns the process exit code. */
export async function main(argv = process.argv.slice(2)) {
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
    const target = resolve(args.dir)
    const choices = { name: null, app: null, port: null, install: args.install }
    if (process.stdin.isTTY && process.stdout.isTTY) {
      if (!isAvailable(target)) {
        console.error(`create-loomor: '${target}' already exists and is not empty — choose a new directory (nothing was written)`)
        return 1
      }
      console.log(`\nCreate a Loomor project in ${target === resolve('.') ? 'the current folder' : args.dir}\n`)
      const answers = await askOptions({ defaultName: packageNameFrom(basename(target)), askInstall: !args.install })
      choices.name = answers.name
      choices.app = answers.app
      choices.port = answers.port
      choices.install = args.install || answers.install
    }
    const { dir, name, installed, loomor, local, port } = scaffoldProject({
      dir: args.dir,
      install: choices.install,
      loomorSpec: args.loomor,
      name: choices.name,
      port: choices.port,
      app: choices.app,
    })
    const inPlace = target === resolve('.')
    console.log(`\n✔ Created ${name} in ${inPlace ? '.' : dir}\n`)
    console.log(`Framework: loomor@${loomor}${local ? ' (local build)' : ''}`)
    console.log('Next steps:')
    if (!inPlace) console.log(`  cd ${args.dir}`)
    if (!installed) console.log('  npm install')
    console.log(`  npm run dev      # http://localhost:${port}\n`)
    return 0
  } catch (error) {
    if (error?.code === 'ABORT_ERR' || error?.name === 'AbortError') {
      console.error('\ncreate-loomor: cancelled (nothing was written)')
      return 1
    }
    console.error(`create-loomor: ${error.message}`)
    return 1
  }
}

// Run only when invoked as a program (the tests import the helpers above too).
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main())
}
