// fronts-command.ts — `loomor fronts [dir] [--front NAME] [--json]`.
//
// `fronts` is the project's topology: which deployable sites the one tree produces.
// The three commands that USE a front (`dev`, `serve`, `build`) each take `--front`,
// which leaves the reader with two questions a command can answer without a server:
// which fronts exist, and what exactly does one publish? This command is that answer,
// and it is built only on `compiler/fronts.ts` — the resolver the servers select with —
// so it can never describe a front differently from the process that serves it.
//
// It reads like `doctor` on purpose: same config loading, same scan, same exit rule
// (0 = the declarations resolve, 1 = they do not), so a CI step can gate on either.
//
// `--edge nginx|cloudflared` turns the same resolution into an EDGE MAP: the hostname →
// upstream table an nginx server block or a Cloudflare Tunnel ingress needs. The
// topology already exists in one place, so writing that table by hand is a second
// source of truth that drifts with the first deployment.
import { resolveFronts } from '../../compiler/fronts.js'
import { deferredRouteRules, scanProject } from '../../compiler/scan.js'
import type { DeferredRouteRule } from '../../compiler/scan.js'
import { loadProjectConfig } from '../dev-server.js'

/**
 * One row of the listing: the front's declaration plus what it actually publishes.
 * `commands` are the exact invocations, named `dev`/`serve`/`build` so a package.json
 * script is a copy and not a translation.
 */
export interface FrontRow {
  name: string
  default: boolean
  root: string | null
  app: string | null
  /** False for a declared front another deployment hosts (no pages in this checkout). */
  hosted: boolean
  origin: string | null
  port: number | null
  outDir: string
  pages: number
  islands: number
  bridges: number
  commands: { dev: string, serve: string, build: string }
}

export interface FrontsReport {
  rootDir: string
  /** False when the config has no `fronts` object: one front serves every page. */
  declared: boolean
  /** The front a bare `dev`/`serve`/`build` answers, or null (no default declared). */
  defaultFront: string | null
  /** The row the default (or `--front`) selects — null when nothing is selected. */
  selected: FrontRow | null
  /** The generated edge map, when `--edge` asked for one and it could be built. */
  edge: { target: EdgeTarget, text: string } | null
  fronts: FrontRow[]
  /**
   * `routing` entries this checkout could not resolve: their pages live in another front's tree
   * (`--hosted-only`; see `compiler/scan.ts :: deferredRouteRules`).
   *
   * NOT problems — a scoped deployment is exactly the shape these project-level declarations
   * describe — but not invisible either: the listing names them, and the full checkout still
   * checks every one of them.
   */
  deferred: DeferredRouteRule[]
  /** Declaration and selection problems; empty means the topology resolves. */
  problems: string[]
  healthy: boolean
}

/** Parse `fronts [dir] [--front NAME] [--json]` — the same value/flag grammar as dev. */
export interface FrontsArgs {
  /** Project directory, or null when the caller should use process.cwd(). */
  dir: string | null
  /** `--front NAME` (or `--front=NAME`); null = not given, `''` = given with no name. */
  front: string | null
  /** `--edge nginx|cloudflared`; null = not given, `''` = given with no target. */
  edge: string | null
  /** `--hosted-only`: list this checkout's one hosted front; siblings need no tree. */
  hostedOnly: boolean
  json: boolean
}

/** The edge formats this command can emit. `cloudflare` is accepted as an alias. */
export type EdgeTarget = 'nginx' | 'cloudflared'

const EDGE_TARGETS: EdgeTarget[] = ['nginx', 'cloudflared']

/** `cloudflare` → `cloudflared`; anything else is returned as written, to be refused. */
function edgeTarget(name: string): EdgeTarget | string {
  const normal = String(name || '').trim().toLowerCase()
  if (normal === 'cloudflare') return 'cloudflared'
  return EDGE_TARGETS.includes(normal as EdgeTarget) ? (normal as EdgeTarget) : normal
}

/** The token after `--flag`, or `''` when it is missing or is itself a flag. @private */
function takeValue(rest: string[], at: number): string {
  const next = rest[at + 1]
  return next === undefined || String(next).startsWith('--') ? '' : next
}

/**
 * Parse the command line.
 *
 * A flag's VALUE is never the directory: `fronts --front admin` must not scan `./admin`
 * — the same rule the dev/build/serve parsers follow, and the reason every command has
 * its own parser instead of sharing a positional sweep.
 */
export function parseFrontsArgs(args: any): FrontsArgs {
  const out: FrontsArgs = { dir: null, front: null, edge: null, hostedOnly: false, json: false }
  const rest: string[] = args || []
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]
    if (token === '--hosted-only') { out.hostedOnly = true; continue }
    const inlineFront = /^--front=(.*)$/.exec(token)
    if (inlineFront) { out.front = inlineFront[1]; continue }
    const inlineEdge = /^--edge=(.*)$/.exec(token)
    if (inlineEdge) { out.edge = inlineEdge[1]; continue }
    // A flag's value is never another flag — `--front --json` is a missing name, not a
    // front called `--json` (and `--json` still does its job).
    if (token === '--front') { out.front = takeValue(rest, i); if (out.front !== '') i++; continue }
    if (token === '--edge') { out.edge = takeValue(rest, i); if (out.edge !== '') i++; continue }
    if (token === '--json') { out.json = true; continue }
    if (!token.startsWith('--') && out.dir === null) out.dir = token
  }
  // A flag with no value keeps its empty string: "`--edge` was given" and "`--edge` was
  // not given" are different requests, and only the report can refuse the first.
  return out
}

/**
 * An invalid topology is refused by `scanProject` itself (it writes the artifact, so it
 * cannot half-resolve one). The scanner's message is a header plus `- ` bullets; this
 * turns it into the problem list the report already speaks, so `--json` stays usable
 * instead of the command dying on a stack trace.
 */
function scanProblems(error: any): string[] {
  const message = String(error?.message || error).replace(/^\[loomor\s+scan\]\s*/, '')
  const lines = message.split(/\r?\n/).map((line) => line.replace(/^\s*-\s*/, '').trim()).filter(Boolean)
  return lines.length > 1 ? lines.slice(1) : lines
}

/** The three commands one front answers, in the order a reader needs them. */
function commandsOf(name: string): FrontRow['commands'] {
  return {
    dev: `loomor dev . --front ${name}`,
    serve: `loomor serve . --front ${name}`,
    build: `loomor build . --front ${name}`,
  }
}

/** One hostname → local process rule in the generated map. */
export interface EdgeRoute {
  name: string
  /** The hostname the front answers (from its `origin`). */
  host: string
  /** The local `serve` port the edge forwards to. */
  port: number
}

/** The hostname a front answers, from its declared origin. @private */
function hostOf(row: FrontRow): string {
  return new URL(row.origin as string).hostname
}

/**
 * nginx: one `server` block per front, keyed by `server_name`, proxying to that front's
 * own process.
 *
 * TLS is deliberately not emitted: certificates are the deployment's (certbot, a
 * terminating load balancer, Cloudflare itself) and a guessed `ssl_certificate` path
 * is a configuration that only works on the machine it was written on. `proxy_buffering
 * off` is not optional here — the bridge event stream is an event stream.
 */
function nginxMap(routes: EdgeRoute[]): string {
  const out: string[] = []
  out.push('# Generated by `loomor fronts --edge nginx` — change loomor.config.js, not this file.')
  out.push('# Upstream is each front\'s own `port` (what `loomor serve --front <name>` listens on).')
  out.push('# TLS (listen 443 / certificates) belongs to the host: certbot, an LB, or Cloudflare.')
  out.push('')
  out.push('map $http_upgrade $connection_upgrade {')
  out.push('    default upgrade;')
  out.push("    ''      close;")
  out.push('}')
  for (const route of routes) {
    out.push('')
    out.push('server {')
    out.push('    listen 80;')
    out.push(`    server_name ${route.host};`)
    out.push('')
    out.push('    location / {')
    out.push(`        proxy_pass http://127.0.0.1:${route.port};`)
    out.push('        proxy_http_version 1.1;')
    out.push('        proxy_set_header Host $host;')
    out.push('        proxy_set_header X-Real-IP $remote_addr;')
    out.push('        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;')
    out.push('        proxy_set_header X-Forwarded-Proto $scheme;')
    out.push('        proxy_set_header Upgrade $http_upgrade;')
    out.push('        proxy_set_header Connection $connection_upgrade;')
    out.push('        # Bridge events are a server-sent stream: buffering would hold the frames.')
    out.push('        proxy_buffering off;')
    out.push('    }')
    out.push('}')
  }
  return `${out.join('\n')}\n`
}

/**
 * Cloudflare Tunnel: one ingress rule per front, in the file `cloudflared` reads.
 *
 * A tunnel is the Cloudflare shape of "several local Node servers, one edge": TLS and
 * DNS terminate at Cloudflare, each hostname forwards to its front's port, and the
 * final rule refuses anything the config does not declare. The tunnel id and
 * credentials path are the operator's, so they are placeholders rather than guesses.
 */
function cloudflaredMap(routes: EdgeRoute[]): string {
  const out: string[] = []
  out.push('# Generated by `loomor fronts --edge cloudflared` — change loomor.config.js, not this file.')
  out.push('# Replace <tunnel-id> with the tunnel this host runs; the rules below need no edit.')
  out.push('tunnel: <tunnel-id>')
  out.push('credentials-file: /etc/cloudflared/<tunnel-id>.json')
  out.push('')
  out.push('ingress:')
  for (const route of routes) {
    out.push(`  - hostname: ${route.host}`)
    out.push(`    service: http://127.0.0.1:${route.port}`)
  }
  out.push('  # Anything the topology does not name is refused, not forwarded to a default.')
  out.push('  - service: http_status:404')
  return `${out.join('\n')}\n`
}

/**
 * List the project's fronts, with the pages, islands and bridges each one publishes.
 *
 * @param {object} spec
 * @param {string} spec.rootDir - Project root
 * @param {object} [spec.config] - Pre-loaded config (otherwise read from rootDir)
 * @param {string|null} [spec.front] - The front `--front` asked about
 * @param {boolean} [spec.quiet] - Suppress the printed report
 * @returns {Promise<FrontsReport>}
 */
export async function runFronts({ rootDir, config: givenConfig, front = null, edge = null, hostedOnly = false, quiet = false }: any = {}): Promise<FrontsReport> {
  // An edge map IS the output: printing the human listing next to it would make the
  // file this command is redirected into a file nginx cannot read. A refused `--edge`
  // (`''`) counts as asked-for too, so nothing lands on stdout that a redirect would keep.
  const edgeGiven = edge !== null && edge !== undefined
  const say = (line: any) => { if (!quiet && !edgeGiven) console.log(line) }
  // The project's config IS part of the topology (`default`, origins, ports), so the
  // listing scans with it — a listing that ignored the config would describe a
  // one-front project every time.
  const config = givenConfig || await loadProjectConfig(rootDir)
  let manifest: any
  try {
    manifest = scanProject({ rootDir, config, hostedOnly: hostedOnly ? front : null })
  } catch (error: any) {
    const problems = scanProblems(error)
    if (!quiet) {
      say('fronts   scan failed — nothing to list')
      for (const problem of problems) say(`✖ [fronts] ${problem}`)
    }
    return {
      rootDir,
      declared: Boolean(config?.fronts),
      defaultFront: null,
      selected: null,
      edge: null,
      fronts: [],
      deferred: [],
      problems,
      healthy: false,
    }
  }
  const resolved = resolveFronts({ manifest, config, only: hostedOnly ? front : null })
  const problems: string[] = [...resolved.problems]
  if (hostedOnly && (front === null || front === undefined || String(front).trim() === '')) {
    problems.push('--hosted-only needs --front <name> — it names the front this checkout hosts')
  }
  // The route table is project-level, so a scoped checkout can carry entries whose pages live on
  // another server. `scanProject` DEFERRED them rather than refusing the deployment; naming them
  // here is the difference between "the scope relaxed this" and a silent drop.
  const deferred = deferredRouteRules({ pages: manifest.pages, config, hostedOnly: hostedOnly ? front : null })

  const fronts: FrontRow[] = [...resolved.fronts.values()].map((entry: any) => ({
    name: entry.name,
    default: resolved.defaultFront === entry.name,
    root: entry.root,
    app: entry.app,
    hosted: entry.hosted !== false,
    origin: entry.origin || null,
    port: entry.port ?? null,
    outDir: entry.outDir,
    pages: entry.pages.length,
    islands: Object.keys(entry.islands).length,
    bridges: entry.bridges.length,
    commands: commandsOf(entry.name),
  }))

  // Selection: `--front` when given, else the declared default. A typo is reported in
  // the same words `selectFront` uses, because it is the same question — the reader
  // should not learn two spellings of "unknown front". A bare `--front` is refused for
  // the same reason: silently listing the default answers a question nobody asked.
  const frontGiven = front !== null && front !== undefined
  const frontName = frontGiven ? String(front).trim() : null
  const declaredNames = fronts.map((entry: FrontRow) => entry.name).join(', ') || 'none'
  const wanted = frontName || resolved.defaultFront
  let selected: FrontRow | null = null
  if (frontGiven && frontName === '') {
    problems.push(`--front needs a name (declared: ${declaredNames})`)
  } else if (wanted !== null && wanted !== undefined) {
    const row = fronts.find((entry: FrontRow) => entry.name === wanted)
    if (row) selected = row
    else if (frontGiven) {
      problems.push(`unknown front '${wanted}' (declared: ${declaredNames})`)
    }
  }

  if (!resolved.declared) {
    say('fronts   none declared — one front serves every page (no --front needed)')
  } else if (fronts.length === 0) {
    say('fronts   declared, but no front resolved — see the problems below')
  } else {
    say(`fronts   declared=${fronts.length} default=${resolved.defaultFront ?? 'none'}`)
    for (const row of fronts) {
      say(`  • ${row.name}${row.default ? ' (default)' : ''}` +
        `  ${row.pages} page(s), ${row.islands} island(s), ${row.bridges} bridge(s)`)
      say(`      root    ${row.root ?? '— (core pages only)'}`)
      say(`      origin  ${row.origin ?? '— (not declared)'}   port ${row.port ?? '—'}   out ${row.outDir}`)
      // A front this checkout does not host is a LINK TARGET, not an upstream: its
      // commands would scan a tree that is not here, so the line says where it lives.
      if (!row.hosted) say('      hosted  no — another deployment hosts this front')
      else {
        say(`      dev     ${row.commands.dev}`)
        say(`      serve   ${row.commands.serve}`)
        say(`      build   ${row.commands.build}`)
      }
    }
    if (deferred.length > 0) {
      const count = `${deferred.length} entr${deferred.length === 1 ? 'y' : 'ies'}`
      say(`routing  ${count} deferred to the deployment that hosts them (this checkout carries one front):`)
      for (const entry of deferred) say(`  • ${entry.entry}  (routing.${entry.kind})`)
    }
    if (!selected) {
      // Three different reasons for "nothing selected", and they must not share one
      // sentence: `--front` with no name, a name that is not declared, and a project
      // with no default are three different fixes. (Saying "no `fronts.default`
      // declared" to a project that declares one sends the reader to the wrong line.)
      const reason = frontGiven
        ? (frontName === '' ? '--front needs a name' : `'${frontName}' is not a declared front`)
        : resolved.defaultFront
          ? `the default front '${resolved.defaultFront}' did not resolve`
          : 'every command needs --front <name> (no `fronts.default` declared)'
      say(`selection none — ${reason}`)
    } else {
      say(`selection ${selected.name}${selected.default && !front ? ' (default)' : ''}`)
    }
  }

  // ── Edge map (`--edge nginx|cloudflared`)
  // Keyed by hostname, so every front must declare an `origin`: a router with a
  // missing host silently 404s that site, which is exactly the failure the front
  // ledger exists to prevent. An invalid topology emits nothing.
  let map: FrontsReport['edge'] = null
  if (edgeGiven) {
    const target = edgeTarget(edge)
    // One front may fall back to `serve.port` / `dev.port` / 3000 — that is what a sole
    // `serve` listens on. Two fronts may not share a port (one process, one front), so
    // each must declare its own.
    const sharedPort = config.serve?.port ?? config.dev?.port ?? 3000
    if (String(edge).trim() === '') {
      problems.push(`--edge needs a target (allowed: ${EDGE_TARGETS.join(', ')})`)
    } else if (!EDGE_TARGETS.includes(target as EdgeTarget)) {
      problems.push(`--edge '${edge}' is not a target (allowed: ${EDGE_TARGETS.join(', ')})`)
    } else if (!resolved.declared || fronts.length === 0) {
      problems.push('--edge needs declared fronts: this project has none (one front serves every page)')
    } else {
      const routes: EdgeRoute[] = []
      for (const row of fronts) {
        // The edge map is the LOCAL upstream table: a front hosted by another deployment
        // has its own nginx/tunnel and must not appear as a 127.0.0.1 target here.
        if (!row.hosted) continue
        if (row.origin === null) {
          problems.push(`front '${row.name}' declares no origin — an edge map is keyed by hostname`)
          continue
        }
        const port = row.port ?? (fronts.length === 1 ? sharedPort : null)
        if (port === null) {
          problems.push(`front '${row.name}' declares no port — the edge map needs one per front`)
          continue
        }
        routes.push({ name: row.name, host: hostOf(row), port })
      }
      if (problems.length === 0) {
        map = {
          target: target as EdgeTarget,
          text: target === 'nginx' ? nginxMap(routes) : cloudflaredMap(routes),
        }
      }
    }
  }

  for (const problem of problems) say(`✖ [fronts] ${problem}`)
  return {
    rootDir,
    declared: resolved.declared,
    defaultFront: resolved.defaultFront,
    selected,
    edge: map,
    fronts,
    deferred,
    problems,
    healthy: problems.length === 0,
  }
}
