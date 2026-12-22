// snapshot.ts — `loomor snapshot`: write the project's records from its OWN reads.
//
// The problem this command exists for: a Loomor page's first paint is rendered on the
// server, from the bridge snapshots — but a bridge's read transport is a PAGE
// declaration (`/api/catalog`, resolved against `backend.origin`), so nothing on the
// server ever runs it. Without a snapshot the first paint has no record, and the only
// way to get one was to type it by hand into the record folder — a fixture that then
// ships as if it were content.
//
// So the command does the one honest thing: it imports the project's bridges, and for
// every home that declares `sync.read`, it RUNS that read against `backend.origin` and
// writes the record as `apps/<app>/__data/<bridgeId>.json`. A home whose record folder
// THIS run is not responsible for (`--front X`'s siblings) is left alone: reading it
// would ask X's server for a bridge its own tree does not declare, and the 404 that
// answers would read as a failure about a record. A bridge that
// declares `record: 'none'` is skipped before the read: its value is the caller's.
// One declaration, one reader:
// the record `serve` boots with is the record the app's own transport returns, not a
// second HTTP convention written in the CLI.
//
// `--check` is the same run with the files left alone: it reports the records that no
// longer match what the backend returns. A snapshot is content, so the only thing that
// can go wrong with it is going STALE — and inside `dev` a mock hides exactly that.
// It compares only what CAN be compared: a home whose read answers per reader (declared
// `scope: 'session'`, or named with `--unverified`) ships a SEED, and the file is not a
// claim about what that backend returns to whoever asks.
//
// What it deliberately does NOT do:
//   - it does not invent a record for a home whose read returned nothing (404): that
//     is reported as `empty`, because an empty snapshot is a decision, not an answer;
//   - it does not read `mocks` (a fixture must never become the shipped record) and it
//     does not render a page, so it cannot fail for a reason that is not a read;
//   - it does not fall back to a default origin: a relative read with no
//     `backend.origin` is a snapshot that would hit nothing, so it is refused up front.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { scanProject } from '../../compiler/scan.js'
import { apiBaseOf, resolveFronts } from '../../compiler/fronts.js'
import { loadProjectConfig } from '../dev-server.js'
import { dataDirFor, loadProjectBridges, loadProjectEnv, wrapRecord } from '../projectModel.js'

/** The token after `--flag`, or `''` when it is missing or is itself a flag. @private */
function takeValue(rest: any[], at: number): string {
  const next = rest[at + 1]
  return next === undefined || String(next).startsWith('-') ? '' : String(next)
}

/**
 * Parse the arguments of `loomor snapshot`.
 *
 * Same rule as `parseDevArgs`/`parseBuildArgs`: a flag's VALUE is never read as the
 * project directory (`snapshot --out data` must not snapshot `./data`).
 *
 * @param {string[]} rest - argv after `snapshot`
 * @returns {{ dir: string|null, outDir: string|null, base: string|null, front: string|null,
 *   all: boolean, hostedOnly: boolean, json: boolean, check: boolean, ignore: string[],
 *   unverified: string[] }}
 */
export function parseSnapshotArgs(rest: any[] = []) {
  let dir: any = null
  let outDir: any = null
  let base: any = null
  let front: any = null
  let all = false
  let hostedOnly = false
  let json = false
  let check = false
  const ignore: string[] = []
  const unverified: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]
    // `--ignore a,b` / `--ignore=a,b`, repeatable: the KEY NAMES a project declares
    // generated (see `withoutIgnored`). Only `--check` reads them.
    const ignoreInline = /^--ignore=(.*)$/.exec(token)
    if (ignoreInline) {
      const names = splitKeyNames(ignoreInline[1])
      if (names.length === 0) throw new Error('--ignore expects at least one key name, e.g. --ignore updatedAt,updatedLabel')
      ignore.push(...names)
      continue
    }
    if (token === '--ignore') {
      const value = takeValue(rest, i)
      if (value === '') throw new Error('--ignore expects at least one key name, e.g. --ignore updatedAt,updatedLabel')
      i++
      ignore.push(...splitKeyNames(value))
      continue
    }
    // `--unverified a,b` / `--unverified=a,b`, repeatable: the HOME IDS whose read answers
    // for a reader, so `--check` cannot compare them (see `unverifiableWhy`). Only
    // `--check` reads them.
    const unverifiedInline = /^--unverified=(.*)$/.exec(token)
    if (unverifiedInline) {
      const ids = splitKeyNames(unverifiedInline[1])
      if (ids.length === 0) throw new Error('--unverified expects at least one bridge id, e.g. --unverified custody')
      unverified.push(...ids)
      continue
    }
    if (token === '--unverified') {
      const value = takeValue(rest, i)
      if (value === '') throw new Error('--unverified expects at least one bridge id, e.g. --unverified custody')
      i++
      unverified.push(...splitKeyNames(value))
      continue
    }
    const out = /^--out=(.*)$/.exec(token)
    if (out) { outDir = out[1]; continue }
    if (token === '--out' || token === '-o') {
      outDir = takeValue(rest, i)
      if (outDir !== '') i++
      continue
    }
    const frontInline = /^--front=(.*)$/.exec(token)
    if (frontInline) { front = frontInline[1]; continue }
    if (token === '--front') {
      front = takeValue(rest, i)
      if (front !== '') i++
      continue
    }
    if (token === '--all') { all = true; continue }
    // `--hosted-only`: this checkout hosts `--front`, so the scan validates only its
    // selection and the siblings' trees need not exist here.
    if (token === '--hosted-only') { hostedOnly = true; continue }
    const baseInline = /^--base=(.*)$/.exec(token)
    if (baseInline) { base = baseInline[1]; continue }
    if (token === '--base') {
      base = takeValue(rest, i)
      if (base !== '') i++
      continue
    }
    if (token === '--json') { json = true; continue }
    if (token === '--check') { check = true; continue }
    if (token.startsWith('-')) continue // some other flag; not a directory
    if (dir === null) dir = token
  }
  if (outDir === '') throw new Error('--out expects a directory')
  if (base === '') throw new Error('--base expects an origin, e.g. https://api.example.com')
  if (front === '') throw new Error('--front expects a front name')
  if (hostedOnly && (front === null || front === undefined)) {
    throw new Error('--hosted-only needs --front <name> — it names the front this checkout hosts')
  }
  return {
    dir, outDir, base, front, all, hostedOnly, json, check,
    ignore: [...new Set(ignore)],
    unverified: [...new Set(unverified)],
  }
}

/**
 * `--ignore a, b` → `['a', 'b']`: one declaration, however it was spelled.
 *
 * A name is a KEY NAME, not a path: `t` ignores `t` at every depth, because a record's
 * generated stamps are not always at its top level (a telemetry record stamps every
 * point). A path syntax would have to be taught before it could be used, and the
 * summary prints what was ignored so nothing is silent.
 * @private
 */
function splitKeyNames(value: any): string[] {
  return String(value || '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '')
}

/**
 * Why `--check` cannot compare this home, or `null` when it can.
 *
 * The promise of `--check` is one sentence — the file on disk is the claim, the backend
 * is the truth — and it only holds when the read answers the same for EVERY reader. A
 * home declared `scope: 'session'` answers per visitor: the file it ships is a SEED (the
 * first paint of a visitor who has no session yet), so comparing it with a guest's answer
 * calls a record stale that was never the guest's. That is a seed doing its job, not
 * drift, and a gate that fails it is a gate nobody keeps.
 *
 * A `scope: 'page'` read can also answer per ROLE (a queue one role may see, empty for
 * everyone else) and no declaration says so — that shape is the project's to name, with
 * `--unverified <id>`. Both are reported and COUNTED, never silent: a green that skipped
 * a record must not read as an exact green.
 *
 * @param {string} id - Bridge id
 * @param {Map<string, any>} declared - The manifest's registry, by id (`scope` lives here)
 * @param {Set<string>} named - Ids the project declared with `--unverified`
 * @returns {string|null} The reason it was skipped, or `null` to compare it
 * @private
 */
function unverifiableWhy(id: string, declared: Map<string, any>, named: Set<string>): string | null {
  if (named.has(id)) return 'declared with --unverified'
  if (declared.get(id)?.scope === 'session') return "scope 'session' — the read answers per visitor"
  return null
}

/**
 * The record with the declared-generated key names removed, at every depth.
 *
 * `--check` is EXACT by default, and that is the right default: a record is content,
 * and content drifting is exactly what this command exists to catch. But a record whose
 * own seed stamps the moment it was built (`updatedAt`/`updatedLabel`, an expiry, one
 * timestamp per telemetry point) can NEVER match a backend that answered later, however
 * fresh the file is — a gate that is red on a just-seeded project is a gate nobody
 * keeps, and the honest fix is for the project to NAME those keys rather than for the
 * framework to guess which keys look like times. Arrays keep their length and order: a
 * pruned array is still that array.
 * @private
 */
function withoutIgnored(value: any, ignored: Set<string>): any {
  if (Array.isArray(value)) return value.map((entry) => withoutIgnored(entry, ignored))
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {}
    for (const [key, entry] of Object.entries<any>(value)) {
      if (ignored.has(key)) continue
      out[key] = withoutIgnored(entry, ignored)
    }
    return out
  }
  return value
}

/**
 * A record with its object keys in a fixed order, so two equal records compare equal.
 *
 * The comparison is SEMANTIC on purpose: a backend may return the same record with a
 * different key order (`{items, categories}` vs `{categories, items}`), and a gate that
 * fails on that would be turned off within a week. Arrays keep their order — an array
 * IS an order.
 * @private
 */
function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {}
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key])
    return out
  }
  return value
}

/**
 * Do two records carry the same content?
 *
 * Both sides go through `wrapRecord` first, because the file and the wire spell the same
 * record differently: an ARRAY file IS that home's `items` (the rule `readProjectData`
 * applies), so `[a, b]` on disk and `{ items: [a, b] }` from the backend are one record —
 * a gate that called that drift would be wrong on every array home in every project.
 *
 * `ignored` is the caller's declaration of key names their seed GENERATES (`--ignore`),
 * pruned from both sides before the comparison; empty means an exact comparison.
 * @private
 */
function sameRecord(left: any, right: any, ignored: Set<string> = new Set()) {
  const shape = (value: any) => JSON.stringify(canonical(withoutIgnored(wrapRecord(value), ignored)))
  return shape(left) === shape(right)
}

/**
 * Every absolute URL a read may ask for, resolved against one origin.
 *
 * A bridge read is written for the BROWSER (`fetch('/api/catalog')` — the page's
 * origin). Node has no page, so the two conventions are bridged here, in the one place
 * a snapshot runs: set `__LOOMOR_PAGE_MANIFEST__.apiBase` (which `createServerSync`
 * already resolves against) and give `fetch` the same rule for a read an app wrote by
 * hand. Every request is recorded when it fails, because a transport that swallows its
 * own errors would otherwise make a broken backend look like an empty record.
 *
 * @param {string} origin - `backend.origin` (no trailing slash)
 * @returns {{ drain: () => {url: string, status?: number, message?: string}[], restore: () => void }}
 * @private
 */
function withBackendOrigin(origin: string) {
  const original = globalThis.fetch
  const failures: { url: string, status?: number, message?: string }[] = []
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' && input.startsWith('/') ? `${origin}${input}` : input
    try {
      const response = await original(url, init)
      if (response && response.status >= 400) failures.push({ url: String(url), status: response.status })
      return response
    } catch (error: any) {
      failures.push({ url: String(url), message: String(error?.message || error) })
      throw error
    }
  }) as typeof fetch
  return {
    drain: () => failures.splice(0, failures.length),
    restore: () => { globalThis.fetch = original },
  }
}

/**
 * Where a snapshot run writes, and which bridges each folder is responsible for.
 *
 * A record folder belongs to exactly one app tree (`apps/<app>/__data`), so the unit
 * of a snapshot is the front and its folder together. Writing a bridge into a folder
 * whose process does not boot it would manufacture drift, so `ids` is the exact
 * registry of that folder.
 *
 * `null` ids means "the whole tree" — a project with no `fronts` (one app), or `--out`
 * naming one explicit folder.
 * @private
 */
function snapshotTargets({ manifest, config, outDir, front, all, hostedOnly = false }: any) {
  const tidy = (value: any) => String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (outDir) return [{ front: null, dir: tidy(outDir), ids: null }]
  const resolved = resolveFronts({ manifest, config, only: hostedOnly ? front : null })
  if (!resolved.declared) {
    if (front !== null && front !== undefined) {
      throw new Error(`[loomor snapshot] --front ${front}: this project declares no fronts (add a \`fronts\` object to loomor.config.js)`)
    }
    return [{ front: null, dir: tidy(dataDirFor(null, manifest)), ids: null }]
  }
  if (resolved.problems.length > 0) {
    throw new Error(`[loomor] front declarations are invalid:\n  - ${resolved.problems.join('\n  - ')}`)
  }
  if (front !== null && front !== undefined) {
    const chosen = resolved.fronts.get(String(front))
    if (!chosen) {
      throw new Error(`[loomor snapshot] unknown front '${front}' (declared: ${[...resolved.fronts.keys()].join(', ')})`)
    }
    return [{ front: chosen.name, dir: tidy(dataDirFor(chosen, manifest)), ids: new Set<string>(chosen.bridges.map((bridge: any) => String(bridge.id))) }]
  }
  // Every folder has an owner now, so a run that names neither a front nor `--all`
  // would have to guess which one to write. Guessing is how one front goes stale.
  if (!all) {
    throw new Error(`[loomor snapshot] this project declares ${resolved.fronts.size} fronts — pass ` +
      `--front <name> for one, or --all to write every apps/<app>/__data`)
  }
  return [...resolved.fronts.values()].map((entry: any) => ({
    front: entry.name,
    dir: tidy(dataDirFor(entry, manifest)),
    ids: new Set<string>(entry.bridges.map((bridge: any) => String(bridge.id))),
  }))
}

/**
 * Write the project's records from the bridges' own reads — or, with `check`, say
 * whether the files on disk still match them.
 *
 * @param {object} [spec]
 * @param {string} spec.rootDir - Project root
 * @param {object} [spec.config] - Pre-loaded config
 * @param {string} [spec.outDir] - Where the records go (default `apps/<app>/__data`)
 * @param {string} [spec.base] - Backend origin (default `config.backend.origin`)
 * @param {boolean} [spec.check=false] - Compare instead of writing: a stale or missing
 *   record is a problem, and no file is touched
 * @param {string[]} [spec.ignore=[]] - Key names `--check` must not compare: the ones the
 *   project's own seed GENERATES, so a just-seeded record cannot be red by construction
 * @param {string[]} [spec.unverified=[]] - Home ids `--check` must not compare: their read
 *   answers for a reader, so the file is a seed (a `scope: 'session'` home is skipped
 *   without being named — see `unverifiableWhy`)
 * @param {object} [spec.log] - Console replacement
 * @returns {Promise<{healthy: boolean, checked: boolean, origin: string, outDir: string,
 *   written: {id: string, file: string, keys: number}[],
 *   stale: {id: string, file: string}[], missing: string[],
 *   empty: string[], failed: {id: string, message: string}[], skipped: string[],
 *   unverified: {id: string, reason: string}[]}>}
 */
export async function runSnapshot({ rootDir, config: givenConfig, outDir, base, check = false, front = null, all = false, hostedOnly = false, ignore = [], unverified = [], log = console }: any = {}) {
  const verifying = check === true
  // The declared-generated key names, as the one set every comparison reads.
  const ignored = new Set<string>((Array.isArray(ignore) ? ignore : []).map((name: any) => String(name).trim()).filter((name: string) => name !== ''))
  // The homes the project named as reader-dependent, as the one set `unverifiableWhy` reads.
  const namedUnverified = new Set<string>((Array.isArray(unverified) ? unverified : []).map((id: any) => String(id).trim()).filter((id: string) => id !== ''))
  const root = resolve(rootDir || process.cwd())
  // `.env` first: the config module may read the environment, and the base this command
  // resolves (`backend.origin`) is exactly that kind of address.
  loadProjectEnv(root)
  const config = givenConfig || await loadProjectConfig(root)
  const origin = String(base || apiBaseOf(config) || '').replace(/\/$/, '')
  const dataDir = outDir || null
  // No origin, no snapshot: a read is page-relative, and a page is what this process
  // does not have. Refused here rather than at the first bridge, so the message names
  // the fix instead of a URL that failed to parse.
  const manifest = scanProject({ rootDir: root, config, write: false, hostedOnly: hostedOnly ? front : null })
  // An id is unique per app, so the same id may appear once per front. The
  // READ is the same contract; doing it once and writing each front's folder is the
  // one-writer rule this command exists for.
  const readers = [...new Set<string>((manifest.bridges || []).map((bridge: any) => String(bridge.id)))]
  // What each id DECLARED, by id. `scope` is read from the manifest rather than from the
  // loaded module because the module answers durability and record; the scope a read was
  // declared with is a fact of the tree, and it is the one `unverifiableWhy` needs.
  const declared = new Map<string, any>((manifest.bridges || []).map((bridge: any) => [String(bridge.id), bridge]))
  // Every folder this run is responsible for, and the exact registry each one boots —
  // so a bridge is written where it is read, and nowhere else.
  const targets = snapshotTargets({ manifest, config, outDir, front, all, hostedOnly })

  // The bridge modules are imported twice-nested on purpose: `loadProjectBridges` marks
  // the process as a SERVER (the ladder's step 3 is a client duty), so a read only runs
  // because THIS command asks for it.
  const bridges = await loadProjectBridges({ rootDir: root, manifest, snapshots: {} })
  const declaring = [...bridges.entries()].filter(([, api]: any) => typeof api?.transport?.()?.read === 'function')
  if (declaring.length > 0 && origin === '') {
    throw new Error(
      '[loomor snapshot] no backend origin: a bridge read is page-relative, so this command needs one — ' +
      'set `backend: { origin }` in loomor.config.js or pass `--base https://api.example.com`.')
  }
  // The origin is published the way a page publishes it, so `createServerSync` resolves
  // its own endpoint (`${apiBase}/api/bridges`) with no special case here.
  globalThis.__LOOMOR_PAGE_MANIFEST__ = { ...((globalThis as any).__LOOMOR_PAGE_MANIFEST__ || {}), apiBase: origin }
  const backend = origin ? withBackendOrigin(origin) : null
  const drainFailures = backend?.drain || (() => [])

  let checked = 0
  const written: { id: string, file: string, keys: number }[] = []
  const stale: { id: string, file: string }[] = []
  const missing: string[] = []
  const empty: string[] = []
  const failed: { id: string, message: string }[] = []
  const skipped: string[] = []
  // Homes `--check` could not compare, and why. Reported per id and counted in the
  // summary: what a run did NOT check is part of its result.
  const notCompared: { id: string, reason: string }[] = []

  try {
    for (const id of readers) {
      const api: any = bridges.get(id)
      // A bridge no folder THIS RUN is responsible for boots: nothing here has a first
      // paint that needs it, so its read is not this run's to run. Running it anyway asks
      // a front's server for a bridge its own tree never declared — and a front serves
      // only its own — so the 404 that answers is not a finding about a record. The skip
      // is BEFORE the read for that reason: a `snapshot` bridge that fetches `/api/<id>`
      // by hand (`sync: { read }`) throws on that 404, and the throw was reported as a
      // FAILED record for a folder nothing had asked to hold one.
      const copies = targets.filter((entry: any) => entry.ids === null || entry.ids.has(id))
      if (copies.length === 0) continue
      // `record: 'none'` — the record is the CALLER's, so writing it would publish one
      // visitor's state as everybody's first paint. Refused for the read that
      // produces it, not merely for the file: the value must not travel.
      if (api?.record?.() === 'none') { skipped.push(id); continue }
      const read = api?.transport?.()?.read
      if (typeof read !== 'function') { skipped.push(id); continue }
      drainFailures()
      let stored: any
      try {
        stored = await read()
      } catch (error: any) {
        // A read that throws usually threw while PARSING what the backend sent, so the
        // HTTP status is the useful half of the story (`HTTP 500` beats `not valid
        // JSON` — the body was never the question).
        const brokenInCatch = drainFailures().find((entry) => entry.status !== 404)
        failed.push({
          id,
          message: brokenInCatch
            ? (brokenInCatch.message || `${brokenInCatch.url} → HTTP ${brokenInCatch.status}`)
            : String(error?.message || error),
        })
        continue
      }
      const requests = drainFailures()
      const broken = requests.find((entry) => entry.status !== 404)
      if (broken) {
        failed.push({ id, message: broken.message || `${broken.url} → HTTP ${broken.status}` })
        continue
      }
      // `createServerSync` answers a 404 with null: the backend holds no record yet. That
      // is a fact about the backend, not a failure — reported, never written as a file
      // that would then look like content.
      const record = stored?.data ?? stored
      if (record === null || record === undefined || typeof record !== 'object') {
        empty.push(id)
        continue
      }
      if (verifying) {
        // A read that answers per reader has no single truth to compare a file against,
        // so it is not compared — and it is not FAILED either: the seed is doing its
        // job. Printed and counted, so the green says what it did not check.
        const why = unverifiableWhy(id, declared, namedUnverified)
        if (why !== null) {
          notCompared.push({ id, reason: why })
          log.log?.(`[loomor] snapshot --check ${id}: not compared (${why}) — the file is a seed, not this read's answer`)
          continue
        }
        checked++
        // `--check`: the file on disk is the claim, the backend is the truth. A missing
        // file is only a finding when the record is SERVER-OWNED content (`snapshot`
        // durability): a `synced` home is the visitor's session, and "no seed" is its
        // normal state — failing a project for not seeding a cart is a gate nobody keeps.
        // ONE finding per id is the contract (`missing` is a list of ids), however many
        // folders were asked; the per-file detail is in `stale` and in the log.
        for (const copy of copies as any[]) {
          const file = join(resolve(root, copy.dir), `${id}.json`)
          const rel = `${copy.dir}/${id}.json`
          if (!existsSync(file)) {
            if (api?.durability?.() !== 'snapshot') {
              log.log?.(`[loomor] snapshot ${id}: no ${rel} and durability '${api?.durability?.() ?? 'session'}' — a session record needs no snapshot`)
              continue
            }
            if (!missing.includes(id)) missing.push(id)
            log.log?.(`[loomor] snapshot ${id}: ${rel} is MISSING — the backend has a record`)
            continue
          }
          let current: any
          try {
            current = JSON.parse(readFileSync(file, 'utf8'))
          } catch (error: any) {
            stale.push({ id, file })
            log.error?.(`[loomor] snapshot ${id}: ${rel} is not readable JSON (${error.message})`)
            continue
          }
          if (sameRecord(current, record, ignored)) continue
          stale.push({ id, file })
          log.error?.(`[loomor] snapshot ${id}: ${rel} is STALE — the backend returned something else`)
        }
        continue
      }
      const keys = Array.isArray(record) ? record.length : Object.keys(record).length
      for (const copy of copies as any[]) {
        const file = join(resolve(root, copy.dir), `${id}.json`)
        const rel = `${copy.dir}/${id}.json`
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, JSON.stringify(record, null, 2) + '\n')
        written.push({ id, file, keys })
        log.log?.(`[loomor] snapshot ${id} → ${rel} (${keys} key(s))`)
      }
    }
  } finally {
    // The process may keep going (a test, an embedder): the fetch that only this command
    // had a right to rewrite must not outlive it.
    backend?.restore()
  }

  // "Nothing to do" is about the TREE, not about this run: `--check` writes nothing by
  // definition, so counting `written` would print the message on every clean check.
  if (declaring.length === 0) {
    log.log?.('[loomor] no bridge declares `sync.read` — nothing to snapshot')
  }
  for (const id of empty) log.log?.(`[loomor] snapshot ${id}: the backend has no record (404) — left as it was`)
  for (const failure of failed) log.error?.(`[loomor] snapshot ${failure.id} FAILED: ${failure.message}`)

  if (verifying) {
    const folders = targets.length > 1 ? ` across ${targets.length} folder(s)` : ''
    // What was NOT compared is part of the result: a green that ignored a key must say
    // so, or a project reads "in sync" where it means "in sync except the keys I named".
    const ignoredNote = ignored.size > 0 ? ` (ignoring ${ignored.size} generated key name(s): ${[...ignored].join(', ')})` : ''
    // Same rule for a home that was not compared at all: `checked` counts what WAS
    // compared, so the count and the names of the rest travel with it.
    const unverifiedNote = notCompared.length > 0
      ? `, ${notCompared.length} unverified (${notCompared.map((entry) => entry.id).join(', ')})`
      : ''
    const summary = `[loomor] snapshot --check: ${checked} record(s) checked${folders}, ` +
      `${stale.length} stale, ${missing.length} missing, ${empty.length} empty${unverifiedNote}${ignoredNote}`
    if (stale.length === 0 && missing.length === 0) log.log?.(summary)
    else log.error?.(summary)
  }

  // `--check` adds two ways to FAIL without a read failing: a record the backend no
  // longer returns (`stale`) and one it returns while the project has no file
  // (`missing`). Empty is not one of them: a 404 is the backend's answer.
  return {
    healthy: failed.length === 0 && (!verifying || (stale.length === 0 && missing.length === 0)),
    checked: verifying,
    // The key names the comparison was told to skip, for a caller that reports the run.
    ignored: [...ignored],
    // And the homes it could not compare, with the reason each was skipped.
    unverified: notCompared,
    origin,
    outDir: dataDir,
    // Every folder this run wrote or checked, in the order it resolved them. A caller
    // that wants to know "did the per-front copies all get refreshed" reads this.
    dirs: targets.map((entry: any) => entry.dir),
    written,
    stale,
    missing,
    empty,
    failed,
    skipped,
  }
}
