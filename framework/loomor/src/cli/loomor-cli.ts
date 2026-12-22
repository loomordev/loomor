#!/usr/bin/env node

import { readFile, writeFile, mkdir } from 'fs/promises'
import { existsSync } from 'fs'
import { resolve, dirname, basename, extname } from 'path'
import { parseFileBlocks } from '../compiler/parser.js'
import { compileIslandFile, failureReport } from '../compiler/index.js'
// The banner names the version, so it READS it: a second copy of the string is the one
// thing that drifts silently (it printed `0.2.0-alpha` while the package shipped
// `0.1.0-alpha.1`). check-versions.mjs holds the line.
import { VERSION } from '../index.js'
import { generateBridge } from './commands/generate-bridge.js'


function log(msg: any, color = '') {
  const colors: Record<string, string> = { red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m', gray: '\x1b[90m', reset: '\x1b[0m' }
  const c = colors[color] || ''
  console.log(c + msg + colors.reset)
}

/**
 * What a command should print when a compiler error ends it.
 *
 * `error.message` alone is `Validation failed with 1 error(s)` — no code, no line, no
 * column — so `loomor build` and `loomor doctor` told a user their island is broken and
 * then made them call the compiler by hand (`error.formattedOutput`) to find out how
 * (report C19). The formatted block IS the message the compiler already built; it is
 * printed verbatim, with the summary line over it so the exit reason stays searchable.
 *
 * ONE implementation, in the compiler layer (`errorHandler.ts :: failureReport`), because
 * the CLI was not the only reader that lost the block: `doctor`'s render pass and `loomor
 * dev` kept only the summary line of the same error, so the same broken island printed its
 * file, line and caret in one command and a bare sentence in the other two (project 09 F3).
 * @private
 */
function failureMessage(error: any): string {
  return failureReport(error)
}

async function compileFile(inputPath: any, options = { validate: true, verbose: false }) {
  const absInput = resolve(inputPath)

  if (!existsSync(absInput)) {
    log(`❌ Error: File not found: ${inputPath}`, 'red')
    process.exit(1)
  }

  if (options.verbose) log(`📄 Reading: ${inputPath}`, 'gray')

  const source = await readFile(absInput, 'utf-8')

  if (options.verbose) log(`🔍 Parsing template...`, 'gray')

  // ONE compiler: the file goes through the same pipeline the dev server and the build
  // use, so the artifact a user compiles here is the artifact the framework compiles. The legacy coarse-grained generator
  // (`generateCode`/`codegen-nodes.js`) was removed — nothing reached it but this
  // command, and its Node path mapped bridge access to a `ctx.funcs.getBridge` that
  // the runtime never carried (docs/reviews/11 §5.3).
  const blocks = parseFileBlocks(source, inputPath)
  if (options.verbose) log(`🔍 Parsing + validating...`, 'gray')
  const result = compileIslandFile(source, {
    mode: 'csr',
    name: blocks.islandName || 'Island',
    filePath: inputPath,
    skipValidation: !options.validate,
  })
  const code = result.code

  // Write output
  const ext = extname(inputPath)
  const baseName = basename(inputPath, ext)
  const outDir = dirname(absInput)
  const outputPath = resolve(outDir, `${baseName}.render.js`)

  await mkdir(dirname(outputPath), { recursive: true })
  await writeFile(outputPath, code, 'utf-8')

  log(`✅ Compiled: ${basename(inputPath)} → ${basename(outputPath)}`, 'green')
  if (options.verbose) log(`   Size: ${code.length} bytes`, 'gray')

  return { outputPath, code }
}

// Simple CLI argument parsing (no commander dependency for core)
const args = process.argv.slice(2)

if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
  log(`
🚀 Loomor Compiler v${VERSION}

Usage:
  loomor <input.loomor> [options]
  loomor generate [bridge-name]
  loomor ai-guide [chapter] [--list] [--all]                      # Print the AI guide (default: README.md), list chapters, or print all
  loomor ai-guide --write [dir] [--force]                         # Install AGENTS.md + ai-guide/ into a project (--force replaces a different copy)
  loomor dev [dir] [--port N] [--front NAME] [--hosted-only]      # Serve the project: manifest routes, SSR, islands
  loomor serve [dir] [--port N] [--cache DIR] [--front NAME] [--hosted-only] # Production: ISR pages + feature API routes
  loomor build [dir] [--out DIR] [--front NAME] [--hosted-only]   # Prerender the manifest's static routes to HTML
  loomor snapshot [dir] [--out DIR] [--base URL] [--front NAME] [--all] [--hosted-only] [--check] [--ignore KEY,KEY]
                      [--unverified ID,ID]
                                   # Run every bridge's own sync.read against the backend and write the records as data/<id>.json
                                   # --check compares instead of writing (exit 1 on a stale/missing record): EXACT unless
                                   # --ignore names the keys the seed generates (updatedAt, a per-point t) — the summary prints them
                                   # --unverified names a home whose read answers for a reader, so its file is a seed; a
                                   # scope:'session' home is skipped without being named, and both are counted
  loomor doctor [dir] [--front NAME] [--json] [--quiet] [--no-render|--render]  # Health check: scan, fronts, wiring, compile, render, data (exit 1 on problems)
                                   # It renders every static route once through the server's own renderer;
                                   # a page whose loader cannot answer is a WARNING, and --no-render skips the pass
  loomor fronts [dir] [--front NAME] [--edge nginx|cloudflared] [--json]
                                   # List the declared fronts, what each publishes, and its commands
                                   # --edge prints a hostname → process map for the edge (nginx, cloudflared)
  loomor pack [dir] --front NAME [--out DIR] [--json]
                                   # Write one front's deployment unit: its app tree, the config verbatim,
                                   # package.json + a filtered package-lock.json for its install closure,
                                   # and pack.json. It compiles and installs nothing; boot it with
                                   #   loomor serve . --hosted-only --front NAME
  loomor migrate [dir] [--write]  # Add the missing name="…" to island/cabin root tags (--write applies it)

Options:
  --hosted-only  With --front: this checkout hosts only that front; the siblings' trees need not exist here
  --validate     Enable AST validation (default: true)
  --no-validate   Disable validation
  --verbose      Show detailed output
  --help, -h     Show this help
`, 'cyan')
  process.exit(0)
}

// `loomor dev` — the framework's own dev server (cli/dev-server.js): manifest
// routes, per-request SSR, on-demand island compile, runtime/source URLs, the
// generated entry fallback, sitemap.xml, the tree's not-found page and the
// dead-page verdict. The app's data is declared by the tree itself, not by a hooks
// module (cli/projectModel.js) — there is no `dev.server` and no `app.js`.
if (args[0] === 'dev') {
  try {
    const { startDevServer, parseDevArgs } = await import('./dev-server.js')
    // The flag grammar lives with the server so it can be tested without spawning a
    // process: a flag VALUE must never be read as the project directory (see
    // parseDevArgs — `dev --port 4396` once served an empty project under ./4396).
    const { dir, port, front, hostedOnly, open } = parseDevArgs(args.slice(1))
    await startDevServer({
      rootDir: dir ? resolve(dir) : process.cwd(),
      port,
      front: front ?? undefined,
      hostedOnly,
      open: open || undefined,
    })
  } catch (error: any) {
    log(`❌ dev server failed: ${failureMessage(error)}`, 'red')
    process.exit(1)
  }
  // The listening socket keeps the process alive; nothing below may run.
}

// `loomor serve` — the production process: the same project model and renderer as
// dev, the app's own `services/*.api` routes, and filesystem-backed ISR for pages
// that declare `<body data-loomor-ttl>`. Static assets stay the app's hosting.
if (args[0] === 'serve') {
  try {
    const { startServe, parseServeArgs } = await import('./serve.js')
    const { dir, port, cacheDir, host, front, hostedOnly, watch } = parseServeArgs(args.slice(1))
    const serve = await startServe({
      rootDir: dir ? resolve(dir) : process.cwd(),
      port: port ?? undefined,
      cacheDir: cacheDir ?? undefined,
      host: host ?? undefined,
      front: front ?? undefined,
      hostedOnly,
      // `--watch` is the served origin's opt-in to "an edit is the next request's truth"
      // Dropping it here would leave the flag parsing green and the server
      // frozen — the exact silent no-op the flag exists to remove.
      watch,
    })
    // A deploy stops the old process with SIGTERM while requests are still in flight:
    // close the listener, let them finish, then exit 0. A second signal, or a request
    // that never settles, force-exits after ten seconds instead of holding the port.
    let closing = false
    const shutdown = async (signal: string) => {
      if (closing) { process.exit(1); return }
      closing = true
      log(`[loomor] ${signal} received — finishing in-flight requests`)
      const force = setTimeout(() => process.exit(1), 10_000)
      force.unref?.()
      try {
        await serve.close()
        process.exit(0)
      } catch {
        process.exit(1)
      }
    }
    process.once('SIGTERM', () => { void shutdown('SIGTERM') })
    process.once('SIGINT', () => { void shutdown('SIGINT') })
  } catch (error: any) {
    log(`❌ serve failed: ${failureMessage(error)}`, 'red')
    process.exit(1)
  }
}

// `loomor ai-guide [chapter] [--list] [--all]` / `--write [dir] [--force]` — the guide
// ships in the package (`ai-guide/`); this command prints a chapter or installs
// `AGENTS.md` + `ai-guide/` into a project. It never reads the network.
if (args[0] === 'ai-guide') {
  try {
    const { runAiGuide, parseAiGuideArgs } = await import('./commands/aiGuide.js')
    const parsed = parseAiGuideArgs(args.slice(1))
    const report = runAiGuide(parsed)
    process.exit(report.healthy ? 0 : 1)
  } catch (error: any) {
    log(`❌ ai-guide failed: ${failureMessage(error)}`, 'red')
    process.exit(1)
  }
}

// `loomor doctor [dir] [--json]` — the boot verdict WITHOUT a server (task L): the manifest scan, the DEAD-PAGE wiring sweep (with the Remix
// generated-entry fallback), a compile pass over every island, and a bridge-registry
// alignment. Exit 0 healthy / 1 problems, so CI can gate on it without parsing output.
if (args[0] === 'doctor') {
  try {
    const { runDoctor, parseDoctorArgs } = await import('./commands/doctor.js')
    const { dir, json, quiet, front, hostedOnly, artifact, artifactDir, render } = parseDoctorArgs(args.slice(1))
    const report = await runDoctor({
      rootDir: dir ? resolve(dir) : process.cwd(),
      quiet: quiet || json,
      front: front ?? undefined,
      hostedOnly,
      artifact,
      artifactDir: artifactDir || undefined,
      render,
    })
    if (json) console.log(JSON.stringify(report, null, 2))
    process.exit(report.healthy ? 0 : 1)
  } catch (error: any) {
    log(`❌ doctor failed: ${failureMessage(error)}`, 'red')
    process.exit(1)
  }
}

// `loomor fronts [dir] [--front NAME] [--json]` — the topology without a server:
// every declared front, what it publishes (pages/islands/bridges), and the three
// commands that build or serve it. Same resolver as dev/serve/build, same exit rule
// as doctor, so a pipeline can gate on the declarations before deploying anything.
if (args[0] === 'fronts') {
  try {
    const { runFronts, parseFrontsArgs } = await import('./commands/fronts.js')
    const { dir, front, edge, hostedOnly, json } = parseFrontsArgs(args.slice(1))
    // `--edge` asked for (even with a bad target) keeps stdout clean for a redirect.
    const edgeGiven = edge !== null && edge !== undefined
    const report = await runFronts({
      rootDir: dir ? resolve(dir) : process.cwd(),
      front: front ?? undefined,
      edge: edge ?? undefined,
      hostedOnly,
      quiet: json || edgeGiven,
    })
    if (json) console.log(JSON.stringify(report, null, 2))
    // `--edge` is redirectable: stdout carries the config and nothing else; a problem
    // goes to stderr so `loomor fronts --edge nginx > fronts.conf` never writes a
    // half-map that nginx would refuse.
    else if (report.edge) console.log(report.edge.text)
    // Only the quiet shapes need this second channel: the human listing already printed
    // each problem once, and printing it again to stderr would show every problem twice
    // (for `--json` the problems are IN the document, so they are not repeated either).
    else if (edgeGiven && !report.healthy) {
      for (const problem of report.problems) console.error(`✖ [fronts] ${problem}`)
    }
    process.exit(report.healthy ? 0 : 1)
  } catch (error: any) {
    log(`❌ fronts failed: ${failureMessage(error)}`, 'red')
    process.exit(1)
  }
}

// `loomor pack [dir] --front NAME [--out DIR]` — one front's DEPLOYMENT UNIT: the app
// tree it publishes, `loomor.config.js` verbatim, a standalone `package.json` with the
// production install closure, the project lockfile filtered to that closure, and
// `pack.json` describing what was packed. It is the server-side half of what `build`
// writes (`dist/<front>/` is a static freeze); the artifact boots with `--hosted-only
// --front NAME`, because the config inside it still declares the siblings and that flag
// is what says which one this checkout hosts. The command never installs and never writes
// a second config, and an unresolved specifier is a refusal rather than a dropped package.
if (args[0] === 'pack') {
  try {
    const { runPack, parsePackArgs } = await import('./commands/pack.js')
    const { dir, front, outDir, json } = parsePackArgs(args.slice(1))
    const report = await runPack({
      rootDir: dir ? resolve(dir) : process.cwd(),
      front: front ?? undefined,
      outDir: outDir || undefined,
      quiet: json,
    })
    // The human mode already printed each refusal; there the exit code is the verdict.
    if (json) console.log(JSON.stringify(report, null, 2))
    process.exit(report.healthy ? 0 : 1)
  } catch (error: any) {
    log(`❌ pack failed: ${failureMessage(error)}`, 'red')
    process.exit(1)
  }
}

// `loomor migrate [dir] [--write]` — the declaration-name migration:
// files written before the root tag carried the island's name get it added, from the
// stem the markers already speak. A dry run is the default and prints the same plan
// `--write` applies; a disagreement that has two answers is reported, never guessed.
if (args[0] === 'migrate') {
  try {
    const { runMigrate, parseMigrateArgs } = await import('./commands/migrate.js')
    const { dir, write } = parseMigrateArgs(args.slice(1))
    const report = runMigrate({ rootDir: dir ? resolve(dir) : process.cwd(), write })
    process.exit(report.healthy ? 0 : 1)
  } catch (error: any) {
    log(`❌ migrate failed: ${failureMessage(error)}`, 'red')
    process.exit(1)
  }
}

// `loomor build` — the project, prerendered (cli/build.js): the SAME project model
// and the SAME renderer `loomor dev` uses, written to files instead of served. A
// route with a dynamic segment has no single output, so it is reported as skipped
// rather than guessed at.
if (args[0] === 'build') {
  try {
    const { startBuild, parseBuildArgs } = await import('./build.js')
    const { dir, outDir, front, keep, assets, gate, hostedOnly } = parseBuildArgs(args.slice(1))
    await startBuild({
      rootDir: dir ? resolve(dir) : process.cwd(),
      outDir: outDir || undefined,
      front: front ?? undefined,
      hostedOnly,
      keep,
      assets,
      gate,
    })
  } catch (error: any) {
    log(`❌ build failed: ${failureMessage(error)}`, 'red')
    process.exit(1)
  }
  process.exit(0)
}

// `loomor snapshot` — the project's records, taken from its OWN reads. A bridge's
// read transport is a page declaration (`/api/catalog` against `backend.origin`), so
// nothing on the server runs it; this command is the one place it runs outside a page,
// and its output is `apps/<app>/__data` — the very folder `build` and `serve` boot
// from. A
// project with a backend therefore ships real content, and a project without one is
// not forced to hand-write it.
if (args[0] === 'snapshot') {
  try {
    const { runSnapshot, parseSnapshotArgs } = await import('./commands/snapshot.js')
    const { dir, outDir, base, front, all, hostedOnly, json, check, ignore, unverified } = parseSnapshotArgs(args.slice(1))
    const report = await runSnapshot({
      rootDir: dir ? resolve(dir) : process.cwd(),
      outDir: outDir || undefined,
      base: base || undefined,
      front: front || undefined,
      all,
      hostedOnly,
      check,
      ignore,
      unverified,
    })
    if (json) console.log(JSON.stringify(report, null, 2))
    // `exitCode`, not `process.exit()`: the reads just finished over `fetch`, and
    // tearing the process down inside a socket's close callback aborts libuv on Windows
    // (`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`), which turned a
    // successful snapshot into exit 127. The loop drains on its own.
    process.exitCode = report.healthy ? 0 : 1
  } catch (error: any) {
    log(`❌ snapshot failed: ${failureMessage(error)}`, 'red')
    process.exit(1)
  }
}

if (args[0] === 'generate') {
  const bridgeName = args[1]
  // The scaffold is written asynchronously; without `await` the process exited
  // BEFORE the write landed (and an existing file's refusal exited 0). Await the
  // result so the exit code is the command's own verdict.
  if (!bridgeName) {
    log('❌ Error: loomor generate <bridge-id>', 'red')
    process.exit(1)
  }
  try {
    const result = await generateBridge(bridgeName)
    process.exit(result.success ? 0 : 1)
  } catch (error: any) {
    log(`❌ generate failed: ${failureMessage(error)}`, 'red')
    process.exit(1)
  }
}

const inputFile = args[0]
const options = {
  validate: !args.includes('--no-validate'),
  verbose: args.includes('--verbose')
}

// `loomor dev`/`serve`/`build`/`snapshot`/`doctor`/`fronts`/`pack`/`migrate`/`ai-guide`
// are not compile-a-file invocations.
if (inputFile !== 'dev' && inputFile !== 'serve' && inputFile !== 'build' && inputFile !== 'snapshot' && inputFile !== 'doctor' && inputFile !== 'fronts' && inputFile !== 'pack' && inputFile !== 'migrate' && inputFile !== 'ai-guide') {
  compileFile(inputFile, options).catch(error => {
    log(`\n❌ Fatal Error: ${failureMessage(error)}`, 'red')
    process.exit(1)
  })
}
