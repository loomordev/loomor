// doctor.js — `loomor doctor [dir]`: one command that tells the truth about a
// project, using the SAME machinery the dev server trusts at boot.
//
// What it checks, in the order a failure hurts most:
//   1. SCAN      — the manifest itself (pages, islands, bridges). A project with
//                  no pages is a project pointed at the wrong directory.
//   2. FRONTS    — resolveFronts: does every page belong to exactly one front, and
//                  does every route a front names actually exist? With `--front`
//                  the report is scoped to that front, the same narrowing
//                  `loomor build --front` uses.
//   3. WIRING    — checkProjectWiring with the Remix fallback: is there ANY entry
//                  (hand-written or compiler-generated) that hydrates every
//                  marker of every page? This is the DEAD-PAGE detector the dev
//                  server runs at boot, reported here without booting a server.
//   4. COMPILE   — every island in the manifest compiles (a broken island fails
//                  at request time, on the route that mounts it — doctor names
//                  the island BEFORE the first user does).
//   5. DATA      — every bridge the islands declare has a definition the scanner
//                  found (the manifest's bridge registry vs the islands' reads).
//
// Exit code: 0 healthy, 1 problems found — so CI can run `loomor doctor` as a
// gate without parsing output. A WARNING (a fact whose consequence depends on the
// deployment, e.g. synced bridges with no `backend.origin`) is not a problem: it
// leaves the exit code alone and rides in `--json`'s `warnings` for a gate that
// knows the target is served.
import { dirname, join, relative, resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { deferredRouteRules, scanProject } from '../../compiler/scan.js'
import { loadProjectConfig, localOverlayOf } from '../dev-server.js'
import { checkProjectWiring, logWiringProblems, declaredBridges } from '../../compiler/wiringCheck.js'
import { compileIslandFile, failureReport } from '../../compiler/index.js'
import { cabinsForApp } from '../../compiler/ssrPage.js'
import { matchRoute, routeIsDynamic, routeRulesOf, sampleURLFor } from '../../compiler/route-map.js'
import { apiBaseOf, frontMapOf, resolveFronts, selectFront } from '../../compiler/fronts.js'
import {
  dataDirFor, loadProjectModel, mocksDirFor, publicDirFor, readProjectMocks, recordCoverage, recordDrift,
  registeredBridgeIds, renderRouteHTML, serviceBridgeFindings, serviceFileRels,
} from '../projectModel.js'
import { runPageLoader } from '../pageData.js'
import { resolveSessionOptions } from '../cookies.js'
import { createExtensionHost } from '../../compiler/extensions.js'
import { serviceWorkerProblems } from '../../compiler/serviceWorker.js'
import { applyLayouts, layoutDirsFor } from '../../compiler/layouts.js'
import { checkArtifact } from '../build.js'

/**
 * The per-frame hydration budget a page is measured against: the runtime's own default
 * (`runtime/IslandLoader.ts :: DEFAULT_HYDRATION_BUDGET`), raised or lowered per project by
 * `dev.hydrationBudget`. The page manifest carries the project's number, so this constant is
 * only the fallback for a tree that declares none — and `hydration-budget-doctor.test.js`
 * fails if the two numbers ever drift apart.
 * @private
 */
const DEFAULT_HYDRATION_BUDGET = 400

/** Elements that never open a scope — no closing tag to wait for. @private */
const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])

/**
 * The key names a bridge record must not carry (F39).
 *
 * `GET /api/bridges/<namespace>` and `GET /api/<bridgeId>` are answered by the framework
 * for every caller, so a password hash, a client secret or a private key stored in a home
 * is a PUBLISHED credential — with no auth library anywhere in the loop. This list is
 * deliberately narrow: `token`, `key`, `hash`, `auth` and `session` are ordinary app data
 * (a pagination token, a URL fragment), and a false positive trains readers to ignore the
 * channel. `salt`/`hash` count only beside a password-shaped key, where they mean what
 * they look like.
 * @private
 */
const CREDENTIAL_KEYS = new Set(['password', 'passwd', 'passwordhash', 'passphrase', 'secret', 'clientsecret', 'apikey', 'api_key', 'privatekey', 'private_key'])
const PASSWORD_KEYS = new Set(['password', 'passwd', 'passwordhash', 'passphrase'])
const SALT_KEYS = new Set(['salt', 'hash'])

/**
 * The credential-shaped keys one bridge exposes, split by where they were read (F39).
 *
 * Both halves are checked because a credential needs to be stated NOWHERE to ship: the
 * declaration is the schema, the `__data/<id>.json` is the file every reader receives, and
 * either can name a key the other never mentions. `doctor.allowPublic` removes a key AFTER
 * the match, so the opt-out is a documented answer to a false positive rather than a
 * disabled warning — and the surviving keys are still reported.
 *
 * @param {object} entry - One manifest bridge
 * @returns {{keys: {key: string, declared: boolean, shipped: boolean}[], allowed: string[]}}
 * @private
 */
function credentialKeysIn(entry: any) {
  const declared: string[] = [
    ...(Array.isArray(entry?.stateKeys) ? entry.stateKeys : []),
    ...(Array.isArray(entry?.projectionKeys) ? entry.projectionKeys : []),
  ]
  const shipped: string[] = Array.isArray(entry?.recordKeys) ? entry.recordKeys : []
  const allowed: string[] = Array.isArray(entry?.allowPublic) ? entry.allowPublic.map(String) : []
  const optOut = new Set(allowed.map((key) => key.toLowerCase()))
  const hasPassword = [...declared, ...shipped].some((key) => PASSWORD_KEYS.has(String(key).toLowerCase()))
  const hit = (key: string) => CREDENTIAL_KEYS.has(key) || (hasPassword && SALT_KEYS.has(key))
  const found = new Map<string, { key: string, declared: boolean, shipped: boolean }>()
  for (const key of declared) {
    const name = String(key)
    if (!hit(name.toLowerCase()) || optOut.has(name.toLowerCase())) continue
    found.set(name, { key: name, declared: true, shipped: found.get(name)?.shipped || false })
  }
  for (const key of shipped) {
    const name = String(key)
    if (!hit(name.toLowerCase()) || optOut.has(name.toLowerCase())) continue
    found.set(name, { key: name, declared: found.get(name)?.declared || false, shipped: true })
  }
  return { keys: [...found.values()], allowed }
}

/**
 * The rendered weight of every island marker in a page's SSR markup.
 *
 * The budget is measured at hydration time by the runtime, which is why it used to surface
 * only in a browser console — on the page a model is least likely to open, long after the
 * markup was written. A marker's weight is its own element plus every element inside it,
 * MINUS any element that sits inside a nested island boundary (that one is charged to the
 * nested island when it hydrates), which is the same count `IslandLoader.hydrationWeight`
 * makes in the browser.
 *
 * THE UNIT, stated because a project's own DOM probe reads one less (09 row 165): the weight
 * is `1` (the marker element itself) plus one per element strictly INSIDE it, skipping a
 * nested island's subtree. A probe that counts `marker.querySelectorAll('*').length` counts
 * the CHILDREN only, so `doctor` = probe + 1 — a stable, defined difference, not an off-by-one
 * in either instrument. The boundary is deliberate: the runtime charges the marker's own
 * element to the island's hydration task, so the number a browser warns about and the number
 * this pass reports are the same number.
 *
 * @param html - The rendered page
 * @returns one `{ name, weight }` per marker, in document order
 * @private
 */
function renderedIslandWeights(html: string): { name: string, weight: number }[] {
  const found: { name: string, weight: number }[] = []
  const markers: { name: string, weight: number }[] = []
  const open: { tag: string, marker: any }[] = []
  const tagPattern = /<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g
  let match: RegExpExecArray | null
  while ((match = tagPattern.exec(html))) {
    const [, closing, rawTag, attrs] = match
    const tag = rawTag.toLowerCase()
    // A `<script>`/`<style>` body is TEXT: a `<` inside it is not an element, and the
    // page manifest script alone would otherwise be counted as hundreds of nodes.
    if (!closing && (tag === 'script' || tag === 'style')) {
      const close = html.toLowerCase().indexOf(`</${tag}`, tagPattern.lastIndex)
      if (close !== -1) tagPattern.lastIndex = close + 2 + tag.length
      continue
    }
    if (closing) {
      for (let index = open.length - 1; index >= 0; index--) {
        if (open[index].tag !== tag) continue
        for (const frame of open.splice(index)) if (frame.marker) markers.pop()
        break
      }
      continue
    }
    const declared = /data-loomor-island\s*=\s*["']([^"']*)["']/.exec(attrs)
    if (declared) {
      // The nested marker's own element belongs to this island; its children do not.
      if (markers.length) markers[markers.length - 1].weight++
      const marker = { name: declared[1] || '(unnamed)', weight: 1 }
      markers.push(marker)
      found.push(marker)
      if (!VOID_ELEMENTS.has(tag) && !/\/\s*$/.test(attrs)) open.push({ tag, marker })
      continue
    }
    if (markers.length) markers[markers.length - 1].weight++
    if (!VOID_ELEMENTS.has(tag) && !/\/\s*$/.test(attrs)) open.push({ tag, marker: null })
  }
  return found
}

/**
 * Run the doctor against one project tree.
 *
 * @param {object} spec
 * @param {string} spec.rootDir - Project root
 * @param {object} [spec.config] - Pre-loaded config (otherwise read from rootDir)
 * @param {boolean} [spec.quiet] - Suppress the per-section report lines
 * @param {string} [spec.front] - Check one front's selection only (default: the tree)
 * @param {boolean} [spec.hostedOnly] - This checkout hosts only `front`; the sibling
 *   declarations are link targets and claim no pages (`--hosted-only`)
 * @returns {{ healthy: boolean, warnings: object[], sections: object[], problems: object[] }}
 */
export async function runDoctor({ rootDir, config: givenConfig, quiet = false, front = null, hostedOnly = false, artifact = false, artifactDir = null, render = true }: any) {
  const sections: any[] = []
  const problems: any[] = []
  // A WARNING is a fact with a consequence that the tree cannot settle by itself: the
  // same declaration is right in one deployment and wrong in another (same-origin behind
  // a reverse proxy, versus nothing proxying). It never touches `healthy` or the exit
  // code — a project that works must not be failed for a topology only a deploy knows —
  // and `--json` carries it, so a pipeline that DOES know the target is served can gate
  // on it without parsing prose.
  const warnings: any[] = []
  const say = (line: any) => { if (!quiet) console.log(line) }

  // ── 1. SCAN ─────────────────────────────────────────────────────────────
  // The project's config is part of the tree's meaning (`routing.base`, `cabins`,
  // `thirdParty`), so the doctor scans with the same config the dev server does.
  // Without it, a project that mounts `home` at `/` and moves its shared cabins
  // would be diagnosed against a tree it does not have.
  const config = givenConfig || await loadProjectConfig(rootDir)
  // A local overlay is REPORTED, in the human report and in `--json`: the merge happens inside
  // `loadProjectConfig`, before this run reads a single key, so a tree with a machine-local port or
  // backend origin would otherwise be diagnosed as if the committed file were the whole truth.
  const overlay = localOverlayOf(config)
  if (overlay) {
    sections.push({ section: 'config', overlay: overlay.overlay, base: overlay.base })
    say(`config   ${overlay.overlay} over ${overlay.base ?? 'the defaults'} (machine-local, not committed)`)
  }
  // The scan answers for the TREE; `--front` narrows what is checked, exactly as
  // `loomor build --front` narrows what is published. Keeping both
  // is what lets the default run be the whole project and the flag be one site.
  // A scan that throws is a REPORT, not a crash: `--json` consumers get a verdict with
  // the scanner's own words instead of an empty stdout and a ❌ on stderr.
  let tree: any
  try {
    tree = scanProject({ rootDir, config, hostedOnly: hostedOnly ? front : null })
  } catch (error: any) {
    const message = String(error?.message || error).replace(/^\[loomor\s+scan\]\s*/, '')
    say(`scan     failed: ${message.split(/\r?\n/)[0]}`)
    say(`✖ [scan] ${message}`)
    say('✖ doctor: 1 problem(s)')
    // The overlay row goes out with the failure: the run read a config refined by a local file, and a
    // report that ended here without saying so would leave the port or origin it was reading
    // unexplained.
    return {
      healthy: false,
      sections: [
        ...(overlay ? [{ section: 'config', overlay: overlay.overlay, base: overlay.base }] : []),
        { section: 'scan', ok: false },
      ],
      problems: [{ section: 'scan', kind: 'scan-error', message }],
    }
  }
  // A `routing` entry this checkout cannot resolve is the SCOPE's doing, not the tree's: the page
  // it names belongs to a front another deployment hosts, which is why the scan deferred it
  // instead of refusing the project. Published as a WARNING — the same declaration is right in
  // this deployment and wrong in the next, so it must never fail the tree — and the line names
  // the entry, so the relaxation `--hosted-only` granted is visible rather than a silent drop.
  for (const entry of deferredRouteRules({ pages: tree.pages, config, hostedOnly: hostedOnly ? front : null })) {
    warnings.push({
      section: 'scan',
      kind: 'deferred-route-rule',
      rule: `routing.${entry.kind}`,
      entry: entry.entry,
      message: `${entry.message.replace(/^\[loomor\s+scan\]\s*/i, '')} ` +
        '— deferred: this checkout hosts one front, so the page it names is served by the deployment that hosts it.',
    })
  }
  const fronts = resolveFronts({ manifest: tree, config, only: hostedOnly ? front : null })
  const frontProblems: string[] = [...fronts.problems]
  let manifest: any = tree
  let selectedFront: any = null
  // `--front` GIVEN with no name is a mistake, not "no flag": the reader asked a question
  // and would otherwise get the whole tree back with exit 0. The empty string survives the
  // parser for exactly this check.
  const frontGiven = front !== null && front !== undefined
  const frontName = frontGiven ? String(front).trim() : ''
  if (frontGiven && frontName === '') {
    frontProblems.push(`--front needs a name (declared: ${[...fronts.fronts.keys()].join(', ') || 'none'})`)
  } else if (frontGiven) {
    if (fronts.problems.length === 0) {
      try {
        const selection = selectFront({ manifest: tree, config, front: frontName, hostedOnly })
        manifest = selection.manifest
        selectedFront = selection.front
      } catch (error: any) {
        frontProblems.push(String(error?.message || error).replace(/^\[loomor\]\s*/, ''))
      }
    } else {
      frontProblems.push(`cannot check front '${frontName}' until the declarations above are fixed`)
    }
  }
  // Cabins resolve from the manifest's own registry: the dev server
  // compiles islands with these sources, so the doctor's compile pass must too —
  // otherwise every cabin-using island would "fail" with a missing-source error
  // that no real request ever hits.
  //
  // Per TREE, because two apps may each ship a `Button` and each front compiles its
  // own (the island rule). Memoized by app: one map per tree, so a
  // project with three apps still reads each cabin once.
  const cabinCache = new Map<string, Record<string, any>>()
  const cabinsFor = (app: any) => {
    const owner = typeof app === 'string' && app !== '' ? app : null
    const key = owner ?? '\u0000core'
    const held = cabinCache.get(key)
    if (held) return held
    const built: Record<string, any> = {}
    for (const [name, cabin] of Object.entries<any>(cabinsForApp(manifest, owner))) {
      try { built[name] = readFileSync(join(rootDir, cabin.file), 'utf8') } catch { /* unreadable: the compile pass reports it */ }
    }
    cabinCache.set(key, built)
    return built
  }
  const pages: any[] = manifest.pages || []
  const islands = Object.entries<any>(manifest.islands || {})
  const bridges: any[] = manifest.bridges || []
  // One read per island FILE, shared by the ownership rows and the compile pass below:
  // ownership asks every front what its islands boot, and asking twice would double the
  // IO for the answer the compile pass already needs.
  const islandSources = new Map<string, string>()
  const islandSource = (file: string): string | undefined => {
    if (!islandSources.has(file)) {
      try { islandSources.set(file, readFileSync(join(rootDir, file), 'utf8')) } catch { /* the compile pass reports it */ }
    }
    return islandSources.get(file)
  }
  // `requires.bridges` is the SAME declaration the entry generator boots,
  // so "read" here means "something in the browser mounts it" — not a guess from how a
  // page happens to use the state.
  //
  // A WRITE is a call on the bridge a ctx hands back: `c.bridge('cart').set(...)`, or the
  // same through a local (`const w = c.bridge('wallet'); w.set(...)`). Only ISLAND sources
  // are read for it, because the validator puts the write in the host island by rule (a
  // sandbox factory may not reach ctx.bridge), so that is where the framework's own
  // grammar puts it. One level of aliasing is followed because authored code does it, and
  // the verbs are the runtime's own mutable ones — `.get()` is a read, not a write.
  const WRITE_VERBS = 'set|update|patch'
  // A TRANSACTION writes more than the bridge it is called on: `c.bridge('drafts').commit({
  // drafts, published })` touches both homes in one frame. Counting only the receiver made
  // every atomic two-home write look like a record nothing writes — the island did declare
  // and write `published`, just not through that receiver. The payload's TOP-LEVEL keys are
  // the bridge ids of the transaction (nested objects are record data, not further homes),
  // so they are read as writes here. The payload is walked CHARACTER BY CHARACTER rather than
  // pattern-matched: a string literal may hold a `,`, a `:` or a brace, and a comment may hold
  // a quote (prose does), so slicing between the first `{` and the first `}` is not
  // parsing. Strings and nested groups are skipped, which is exactly the level the bridge ids
  // live at — `published: { items: [...] }` is ONE home, not several.
  const commitPayloadKeys = (source: string) => {
    const keys = new Set<string>()
    const skipString = (from: number) => {
      const quote = source[from]
      let at = from + 1
      while (at < source.length) {
        if (source[at] === '\\') { at += 2; continue }
        if (source[at] === quote) return at + 1
        at++
      }
      return at
    }
    const skipGroup = (from: number) => {
      let at = from
      let depth = 0
      while (at < source.length) {
        const ch = source[at]
        if (ch === '"' || ch === "'" || ch === '`') { at = skipString(at); continue }
        if (ch === '{' || ch === '[' || ch === '(') depth++
        else if (ch === '}' || ch === ']' || ch === ')') {
          depth--
          if (depth === 0) return at + 1
        }
        at++
      }
      return at
    }
    for (const call of source.matchAll(/\bcommit\s*\(\s*\{/g)) {
      let at = (call.index ?? 0) + call[0].length
      while (at < source.length) {
        while (at < source.length && /\s/.test(source[at])) at++
        const ch = source[at]
        if (ch === undefined || ch === '}') break
        if (ch === ',') { at++; continue }
        const pair = /^([A-Za-z_$][\w$]*)\s*:/.exec(source.slice(at, at + 200))
        if (pair) { keys.add(pair[1]); at += pair[0].length }
        // The value is skipped whole: a nested object is record data, not another home.
        while (at < source.length) {
          const next = source[at]
          if (next === '"' || next === "'" || next === '`') { at = skipString(at); continue }
          if (next === '{' || next === '[' || next === '(') { at = skipGroup(at); continue }
          if (next === ',' || next === '}') break
          at++
        }
      }
    }
    return keys
  }
  const bridgeWrittenIn = (source: string, id: string, committed: Set<string>) => {
    if (committed.has(id)) return true
    if (new RegExp(`bridge\\(\\s*['"\`]${id}['"\`]\\s*\\)\\s*\\.\\s*(?:${WRITE_VERBS})\\b`).test(source)) return true
    const alias = new RegExp(`(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*[\\w$.]*bridge\\(\\s*['"\`]${id}['"\`]\\s*\\)`, 'g')
    for (const match of source.matchAll(alias)) {
      if (new RegExp(`\\b${match[1]}\\s*\\.\\s*(?:${WRITE_VERBS}|commit)\\b`).test(source)) return true
    }
    return false
  }
  const bridgeUsage = (islandsOf: Record<string, any>) => {
    const readers = new Map<string, string[]>()
    const writers = new Map<string, string[]>()
    for (const [key, island] of Object.entries<any>(islandsOf || {})) {
      const source = islandSource(island.file)
      if (source === undefined) continue
      const name = island.name || key
      const committed = commitPayloadKeys(source)
      for (const id of declaredBridges(source)) {
        if (!readers.has(id)) readers.set(id, [])
        readers.get(id)!.push(name)
        // A write presupposes the mount, so only a declared id can have one.
        if (!bridgeWrittenIn(source, id, committed)) continue
        if (!writers.has(id)) writers.set(id, [])
        writers.get(id)!.push(name)
      }
    }
    return { readers, writers }
  }
  const brief = (ids: string[], max = 6) =>
    ids.length <= max ? ids.join(', ') : `${ids.slice(0, max).join(', ')} +${ids.length - max} more`
  // A written record's SIZE is the cost of every change (01 §6 rule 13): a write sends the
  // WHOLE record and each announcement makes every reader re-read it whole, so a record
  // that grows with the data pays that many bytes per gesture, per open tab. The gate is
  // measured on the record the tree SHIPS rather than guessed from a declaration —
  // `items: []` is a cart and a board, and only the bytes tell them apart — and it stays a
  // WARNING: single-digit KB is the guide's ceiling for a record a user writes, not a
  // limit the runtime enforces.
  const LARGE_RECORD_BYTES = 16 * 1024
  const largeWrittenRecords = ({ dir, records, homes, skip }: any) => {
    const byId = new Map<string, any>(homes.map((bridge: any) => [String(bridge.id), bridge]))
    const found: { bridge: string; file: string; bytes: number; key: string | null; rows: number }[] = []
    for (const id of records) {
      if (skip.has(id)) continue
      const home = byId.get(id)
      // A `snapshot` record belongs to the OWNER: the page only reads it, and a catalogue
      // is bigger than a gesture on purpose. The write path is what this measures.
      if (!home || home.derived || home.durability !== 'synced') continue
      const file = `${dir}/${id}.json`
      let text: string
      try { text = readFileSync(join(rootDir, file), 'utf8') } catch { continue }
      const bytes = Buffer.byteLength(text)
      if (bytes < LARGE_RECORD_BYTES) continue
      // Which key carries the growth — only for the message, so a malformed record (the
      // model's own loud failure) still reports the size instead of being skipped.
      let key: string | null = null
      let rows = 0
      try {
        for (const [name, value] of Object.entries<any>(JSON.parse(text) ?? {})) {
          if (!Array.isArray(value) || value.length <= rows) continue
          if (!value.every((row: any) => row && typeof row === 'object' && !Array.isArray(row))) continue
          key = name
          rows = value.length
        }
      } catch { /* keep the size */ }
      found.push({ bridge: id, file, bytes, key, rows })
    }
    return found
  }
  const scope = selectedFront ? ` (front ${selectedFront.name})` : ''
  sections.push({ section: 'scan', pages: pages.length, islands: islands.length, bridges: bridges.length, front: selectedFront?.name ?? null })
  say(`scan     pages=${pages.length} islands=${islands.length} bridges=${bridges.length}${scope}`)

  // ── 1a. FRONTS — who publishes which page
  // The declaration is checked on the TREE even when `--front` scopes the rest: a
  // selection is only meaningful inside a topology, and a page no front owns is a
  // defect of the project, not of the front being checked.
  sections.push({
    section: 'fronts',
    declared: fronts.declared,
    default: fronts.defaultFront,
    selected: selectedFront?.name ?? null,
    fronts: [...fronts.fronts.values()].map((entry: any) => ({
      name: entry.name,
      default: fronts.defaultFront === entry.name,
      root: entry.root,
      origin: entry.origin || null,
      port: entry.port ?? null,
      outDir: entry.outDir,
      pages: entry.pages.length,
      islands: Object.keys(entry.islands).length,
      bridges: entry.bridges.length,
    })),
  })
  if (!fronts.declared) say('fronts   none declared — one front serves every page')
  else {
    const declared = [...fronts.fronts.values()]
    say(`fronts   declared=${declared.length} default=${fronts.defaultFront ?? 'none'}` +
      (selectedFront ? ` selected=${selectedFront.name}${selectedFront.pages.length > 0 ? ` pages=${selectedFront.pages.length}` : ''}` : ''))
    for (const entry of declared) {
      const mark = entry.name === fronts.defaultFront ? '*' : ' '
      say(`  ${mark} ${entry.name.padEnd(10)} pages=${entry.pages.length} islands=${Object.keys(entry.islands).length}` +
        ` bridges=${entry.bridges.length} out=${entry.outDir}`)
    }
  }
  for (const message of frontProblems) problems.push({ section: 'fronts', kind: 'front-declaration', message })
  if (pages.length === 0) {
    problems.push({ section: 'scan', kind: 'no-pages',
      message: 'no pages found — every *.html under features/*/pages/ counts; is this the project root?' })
  }

  // ── 1a-ter. SERVICE WORKER (compiler/serviceWorker.ts) — the offline shell as a declaration
  // `public/` is copied verbatim, so a worker dropped there is a cache name no deploy ever
  // changes; the declaration is what makes the version derivable from the tree. Both halves
  // are world-readable facts — a declared entry that is missing, and an entry that leaves no
  // room for the build id — so they are PROBLEMS, not warnings: `build`, `dev` and `serve`
  // all refuse them, and a doctor that accepted them would disagree with every command.
  // `--front` checks the selected front; a bare run checks every hosted front, because a
  // front nobody selected is still a worker someone will deploy.
  const workerFronts: any[] = selectedFront
    ? [selectedFront]
    : [...fronts.fronts.values()].filter((entry: any) => entry.hosted)
  if (workerFronts.length === 0) workerFronts.push(null)
  const workers: any[] = []
  for (const entry of workerFronts) {
    const check = serviceWorkerProblems({
      rootDir,
      config,
      front: entry,
      publicDir: publicDirFor(entry, config, tree),
    })
    for (const message of check.problems) {
      problems.push({
        section: 'serviceWorker',
        kind: 'service-worker',
        front: entry?.name ?? null,
        message,
      })
    }
    for (const message of check.warnings) {
      warnings.push({ section: 'serviceWorker', kind: 'service-worker', front: entry?.name ?? null, message })
    }
    if (check.worker) {
      workers.push({ front: entry?.name ?? null, url: check.worker.url, entry: check.worker.entry })
    }
  }
  sections.push({ section: 'serviceWorker', workers })
  say(workers.length === 0
    ? 'worker   none declared'
    : `worker   ${workers.map((entry: any) => `${entry.front ?? 'project'}=${entry.url}`).join(' ')}`)

  // ── 1a-bis. BRIDGES — the registry, with each bridge's OWNER
  // A bridge belongs either to the project (`shared`, readable from every feature)
  // or to one feature (its islands are the ones written to read it). The doctor
  // says which, because "shared" and "owned" are different permissions and the
  // manifest is the only place that records the difference.
  const owned = bridges.filter((bridge: any) => bridge.owner && bridge.owner !== 'shared')
  sections.push({
    section: 'bridges',
    total: bridges.length,
    shared: bridges.length - owned.length,
    bridges: bridges.map((bridge: any) => ({
      id: bridge.id,
      owner: bridge.owner || 'shared',
      file: bridge.file,
    })),
  })
  say(`bridges  total=${bridges.length} shared=${bridges.length - owned.length}` +
    ` feature-owned=${owned.length}` +
    (owned.length > 0 ? ` (${[...new Set<any>(owned.map((bridge: any) => bridge.owner))].sort().join(', ')})` : ''))

  // ── 1a-bis-1b. BRIDGE CONTENT (F39) — the record is READABLE, so a credential in it is PUBLIC
  // The framework owns the read URL and mounts it for every caller, so "this home holds a
  // password hash" is a framework fact, not an app one. One warning per bridge (the keys
  // travel together), a WARNING rather than a problem — the health flag stays about
  // problems, exactly as `bridge-ownership` does, and a CI gate escalates through
  // `--json` (`warnings.find(w => w.kind === 'credential-in-record')`). `build` is never
  // refused: a heuristic must not break a working tree.
  const contentRows: any[] = []
  let credentialHits = 0
  for (const bridge of bridges) {
    const seen = credentialKeysIn(bridge)
    contentRows.push({
      id: bridge.id,
      file: bridge.file,
      read: bridge.read || 'same-origin',
      keys: [...new Set([
        ...(Array.isArray(bridge.stateKeys) ? bridge.stateKeys : []),
        ...(Array.isArray(bridge.projectionKeys) ? bridge.projectionKeys : []),
        ...(Array.isArray(bridge.recordKeys) ? bridge.recordKeys : []),
      ])],
      allowed: seen.allowed,
    })
    if (seen.keys.length === 0) continue
    credentialHits++
    const names = seen.keys.map((entry) => entry.key)
    // "declares" when the declaration states it, "ships" when only the record file does:
    // the fix differs (delete the key, or delete the file) and so does the place to look.
    const shippedOnly = seen.keys.every((entry) => entry.shipped && !entry.declared)
    warnings.push({
      section: 'bridge-content',
      kind: 'credential-in-record',
      bridge: bridge.id,
      file: bridge.file,
      keys: names,
      allowed: seen.allowed,
      message: `bridge '${bridge.id}' ${shippedOnly ? 'ships' : 'declares'} ` +
        `${names.map((name) => `'${name}'`).join(', ')} — a bridge is READABLE by every caller of ` +
        `GET /api/bridges/<namespace> and GET /api/<bridgeId> (the origin allowlist covers ` +
        `writes, not reads), so a credential stored here is public. Keep credentials in the ` +
        `app's own backend, not a home.`,
    })
  }
  sections.push({
    section: 'bridge-content',
    readable: ['GET /api/bridges/<namespace>', 'GET /api/<bridgeId>'],
    bridges: contentRows,
  })
  say(`content  bridges=${contentRows.length} credential-shaped=${credentialHits}` +
    (credentialHits > 0 ? ' — a record is readable; see the bridge-content warning(s)' : ''))

  // ── 1a-bis-2. BRIDGE OWNERSHIP — where a write lands
  // A `synced` bridge is the one level that leaves the browser, so its record needs an
  // OWNER. The static half of that is `durability` + `sync` (read from the declaration
  // by the scan); the other half is `apiBase`, and it is same-origin unless the project
  // declares `backend.origin`. Neither half is a failure: `loomor dev` mounts
  // `/api/bridges`, and a deployment may put the app's backend behind the page's own
  // origin. What a reader of the tree cannot see is that `loomor serve` mounts the
  // READ only — so this is a reported fact with the consequence spelled out, never a
  // verdict that would fail a project that works.
  const synced = bridges.filter((bridge: any) => bridge.durability === 'synced')
  // Which islands write which bridge — filled here and read by the DATA pass below, which
  // asks the other half of the same question. Tree-wide even under `--front`, because a
  // shared bridge written by another front is written.
  let treeWriters = new Map<string, string[]>()
  if (synced.length > 0) {
    const apiBase = apiBaseOf(config)
    const transports = synced.filter((bridge: any) => bridge.sync).length
    // WHICH FIX FITS is not one answer for every bridge, so it is not asked of the tree as
    // a whole. A bridge is READ BACK when an island boots it (`requires.bridges`); such a
    // record loses a reload without a server, so `backend.origin` is the ONLY fix. A
    // bridge no island boots is written and never mounted, so `ephemeral` is complete
    // rather than a compromise. The reader map is TREE-wide even when `--front` narrows
    // the report: `durability` is a property of the declaration, so calling a bridge
    // `ephemeral` on one front's word alone would silently drop another front's records.
    // The ROWS are per front because the registry is — that is the scope a
    // deploy, and a CI gate, actually has.
    const usage = bridgeUsage(tree.islands || {})
    const readers = usage.readers
    treeWriters = usage.writers
    const scopes = selectedFront
      ? [{ name: selectedFront.name, bridges }]
      : fronts.declared
        ? [...fronts.fronts.values()].map((entry: any) => ({ name: entry.name, bridges: entry.bridges }))
        : [{ name: null, bridges }]
    const ownership = scopes.map((row: any) => {
      const end = row.bridges.filter((bridge: any) => bridge.durability === 'synced')
      return {
        name: row.name,
        synced: end.length,
        // `origin` = ids whose record something reads, so only a server keeps it;
        // `ephemeral` = ids nothing boots, where dropping the write at unload is the fix.
        needsOrigin: end.filter((bridge: any) => readers.has(bridge.id)).map((bridge: any) => bridge.id),
        ephemeral: end.filter((bridge: any) => !readers.has(bridge.id)).map((bridge: any) => bridge.id),
      }
    }).filter((row: any) => row.synced > 0)
    sections.push({
      section: 'bridge-ownership',
      synced: synced.length,
      transports,
      apiBase,
      bridges: synced.map((bridge: any) => bridge.id),
      fronts: ownership,
    })
    say(`sync     synced=${synced.length}/${bridges.length} transport=${transports} api-base=${apiBase || '— (same-origin)'}` +
      (apiBase ? ' — writes and the record stream go to that origin' : ''))
    // The reader's next question, answered without leaving the terminal: which fix, and
    // for whom. Rows are grouped by their ANSWER, not their name: `backend.origin` is one
    // project-wide key, so a registry every front boots in full is ONE fix named once,
    // while a feature-owned bridge splits the groups exactly where the fronts differ.
    // Ids are trimmed here and complete in `--json`, so a long registry cannot wrap it.
    const byAnswer = new Map<string, any>()
    for (const row of ownership) {
      const key = `${row.needsOrigin.join(',')}|${row.ephemeral.join(',')}`
      if (!byAnswer.has(key)) byAnswer.set(key, { ...row, fronts: [] })
      byAnswer.get(key).fronts.push(row.name)
    }
    for (const group of byAnswer.values()) {
      const named = group.fronts.every((name: any) => name)
      const label = named ? group.fronts.join(', ') : 'the front'
      const parts: string[] = []
      if (group.needsOrigin.length > 0) parts.push(`needs backend.origin: ${brief(group.needsOrigin)}`)
      if (group.ephemeral.length > 0) parts.push(`ephemeral is enough: ${brief(group.ephemeral)}`)
      say(`  ${label}: synced=${group.synced} — ${parts.join('; ')}`)
      if (apiBase) continue
      // One voice per fact: the consequence lives in the warning (and in the JSON), so the
      // line above stays a reading of the declaration. Grouped for the same reason the
      // line is: three identical warnings for one global fix would teach the reader to
      // skim the channel that matters.
      const detail: string[] = []
      if (group.needsOrigin.length > 0) {
        detail.push(`${group.needsOrigin.length} read back by an island, so only backend.origin keeps them (${brief(group.needsOrigin)})`)
      }
      if (group.ephemeral.length > 0) {
        detail.push(`${group.ephemeral.length} booted by no island, so \`ephemeral\` is the whole fix (${brief(group.ephemeral)})`)
      }
      warnings.push({
        section: 'bridge-ownership',
        kind: 'no-backend-origin',
        ...(named ? { fronts: group.fronts } : {}),
        bridges: [...group.needsOrigin, ...group.ephemeral],
        message: `${named
          ? (group.fronts.length === 1 ? `front '${group.fronts[0]}': ` : `fronts ${group.fronts.join(', ')}: `)
          : ''}${group.synced} synced bridge(s) ` +
          'leave the browser but declare no backend.origin, so `loomor serve` answers their ' +
          `writes with 404 — ${detail.join('; ')}`,
      })
    }
  }

  // ── 1a-bis-2b. NAMESPACES — the address must name a front
  // A bridge's `namespace` is the backend's record key, and its PREFIX is the front whose
  // backend space holds that key: `store:orders` is the shop's record, which the admin reads
  // too — that is the design, and the scan refuses only two SPELLINGS for one id. What the
  // scan cannot see is a prefix naming nothing: when every front writes the same typo
  // (`str:orders`), the spellings agree and the write lands on a key no front or backend
  // serves. Doctor reads the address from the manifest (the scan records it), so the verdict
  // costs no import and no server — the whole point of a gate.
  if (fronts.declared) {
    const declaredNames = new Set<string>([...fronts.fronts.keys()])
    const namespaceRows: any[] = []
    const reported = new Set<string>()
    let unknown = 0
    for (const entry of fronts.fronts.values()) {
      if (!entry.hosted) continue
      const addresses = (entry.bridges || [])
        .filter((bridge: any) => typeof bridge.namespace === 'string' && bridge.namespace.includes(':'))
        .map((bridge: any) => ({ id: bridge.id, namespace: bridge.namespace, file: bridge.file }))
      namespaceRows.push({ front: entry.name, addresses })
      for (const address of addresses) {
        const owner = address.namespace.slice(0, address.namespace.indexOf(':'))
        if (declaredNames.has(owner)) continue
        const key = `${address.file}\u0000${address.namespace}`
        if (reported.has(key)) continue
        reported.add(key)
        unknown += 1
        problems.push({
          section: 'namespaces', kind: 'bridge-namespace-unknown',
          front: entry.name, file: address.file, bridge: address.id, namespace: address.namespace,
          message: `bridge '${address.id}' (${address.file}) declares namespace '${address.namespace}', but no front ` +
            `named '${owner}' is declared. The prefix is the front whose backend holds the record, so every front ` +
            `booting this bridge writes a key nothing serves — fix the prefix, or declare fronts.${owner}`,
        })
      }
    }
    sections.push({ section: 'namespaces', fronts: namespaceRows })
    const total = namespaceRows.reduce((count, row) => count + row.addresses.length, 0)
    say(`namespace ${total} declared address(es) across ${namespaceRows.length} front(s)` +
      (unknown > 0 ? ` — ${unknown} naming no front` : ''))
  }

  // ── 1a-bis-3. DERIVED SOURCES — what a projection is built from
  // `createDerivedBridge` takes INSTANCES, so its sources resolve the way the module graph
  // resolves them: a local `createBridge('x')` in the same file, or an import from a
  // sibling `.bridge.js`. Three things can be stated without guessing, and all three fail
  // in the browser today: an empty `sources` (throws E_BRIDGE_SUGAR_UNDECLARED at creation),
  // an import naming a file that declares no single bridge (the home does not exist), and a
  // CYCLE — which the runtime only cuts with E_UPDATE_LOOP once a recompute happens, so the
  // page can show a stale record until the user clicks. A source that IS derived is NOT a
  // finding: chains are part of the model (`BridgeSource.derived` exists for them, and
  // §6.6 bans the cycle, not the chain).
  // Resolution is tree-wide even under `--front`: a shared projection may legitimately read
  // a bridge another front owns, and the front's own registry would call that missing.
  const derived = bridges.filter((bridge: any) => bridge.derived)
  if (derived.length > 0) {
    const idsByFile = new Map<string, string[]>()
    for (const bridge of (tree.bridges || []) as any[]) {
      const key = String(bridge.file || '').replace(/\\/g, '/')
      if (!idsByFile.has(key)) idsByFile.set(key, [])
      idsByFile.get(key)!.push(bridge.id)
    }
    // What a bridge file exports, by the binding name an importer would use. Cached because
    // two projections usually read the same home, and the file is small but not free.
    const exportCache = new Map<string, Map<string, string[]>>()
    const idsOfExport = (target: string, name: string): string[] => {
      let exports = exportCache.get(target)
      if (!exports) {
        exports = new Map<string, string[]>()
        let text = ''
        try { text = readFileSync(join(rootDir, target), 'utf8') } catch { text = '' }
        const add = (binding: string, id: string) => {
          if (!exports!.has(binding)) exports!.set(binding, [])
          exports!.get(binding)!.push(id)
        }
        for (const m of text.matchAll(/(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*create(?:Derived)?Bridge\(\s*['"]([\w-]+)['"]/g)) {
          add(m[1], m[2])
        }
        // `export { a, b as c }` keeps the binding the importer writes, so a project that
        // renames on the way out is still resolvable without a module graph.
        for (const m of text.matchAll(/export\s*\{([^}]*)\}/g)) {
          for (const part of m[1].split(',')) {
            const [what, alias] = part.trim().split(/\s+as\s+/)
            if (!what) continue
            const ids = exports.get(what.trim()) || []
            for (const id of ids) add((alias || what).trim(), id)
          }
        }
        exportCache.set(target, exports)
      }
      return exports.get(name) || []
    }
    const edges = new Map<string, string[]>()
    const findings: any[] = []
    // A declared scope that cannot hold is a fact about intent, not a broken tree — the page
    // still works, it just outlives what its own declaration says.
    const scopeFindings: any[] = []
    const SCOPE_RANK: Record<string, number> = { session: 2, page: 1, ephemeral: 0 }
    const sourcesRead = new Map<string, string>()
    for (const bridge of derived) {
      const file = String(bridge.file || '')
      let source = sourcesRead.get(file)
      if (source === undefined) {
        try {
          source = readFileSync(join(rootDir, file), 'utf8')
          sourcesRead.set(file, source)
        } catch { continue } // an unreadable bridge file is the scan's finding, not this pass's
      }
      // One window per declaration (the same rule the scan uses): a file that holds a home
      // and a projection must not lend its `sources` to its neighbour.
      const call = source.search(new RegExp(`createDerivedBridge\\(\\s*['"\`]${bridge.id}['"\`]`))
      const body = call < 0 ? '' : source.slice(call, (() => {
        const next = source!.slice(call + 1).search(/create(?:Derived)?Bridge\(/)
        return next < 0 ? source!.length : call + 1 + next
      })())
      const list = /sources\s*:\s*\[([^\]]*)\]/.exec(body)
      if (!list || !list[1].trim()) {
        findings.push({ kind: 'derived-sources-empty', bridge: bridge.id, file,
          message: `derived bridge '${bridge.id}' declares no sources — createDerivedBridge requires a ` +
            'non-empty `sources` array and throws E_BRIDGE_SUGAR_UNDECLARED with it' })
        continue
      }
      const imports = new Map<string, { spec: string; imported: string }>()
      for (const m of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
        for (const part of m[1].split(',')) {
          const [what, alias] = part.trim().split(/\s+as\s+/)
          if (what) imports.set((alias || what).trim(), { spec: m[2], imported: what.trim() })
        }
      }
      const localIds = new Map<string, string>()
      for (const m of source.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*create(?:Derived)?Bridge\(\s*['"]([\w-]+)['"]/g)) {
        localIds.set(m[1], m[2])
      }
      const resolved: string[] = []
      for (const raw of list[1].split(',')) {
        const ident = raw.trim()
        if (!/^[A-Za-z_$][\w$]*$/.test(ident)) continue
        if (localIds.has(ident)) { resolved.push(localIds.get(ident)!); continue }
        const imported = imports.get(ident)
        // Only a relative import is statable. A factory call, a parameter, or a binding from
        // an npm package is left alone rather than guessed into a false finding.
        if (!imported || !imported.spec.startsWith('.')) continue
        const absolute = resolve(rootDir, dirname(file), imported.spec)
        const candidate = relative(rootDir, absolute).replace(/\\/g, '/')
        const target = idsByFile.has(candidate) ? candidate
          : (idsByFile.has(`${candidate}.js`) ? `${candidate}.js` : null)
        if (!target) {
          findings.push({ kind: 'derived-source-missing', bridge: bridge.id, file, source: candidate,
            message: `derived bridge '${bridge.id}' reads '${ident}' from '${imported.spec}', but ` +
              `${candidate} is not a scanned bridge file — the home it projects does not exist` })
          continue
        }
        // By EXPORTED NAME, not "the file's only bridge": a file may hold more than one home,
        // and a rename would otherwise be read as a different source. A name that cannot be
        // traced (a re-export through a barrel, a factory) is skipped, never guessed; a file
        // with exactly one bridge is still unambiguous enough to fall back to.
        const exported = idsOfExport(target, imported.imported)
        const fileIds = idsByFile.get(target) || []
        if (exported.length === 1) { resolved.push(exported[0]); continue }
        if (exported.length === 0 && fileIds.length === 1) { resolved.push(fileIds[0]); continue }
      }
      edges.set(bridge.id, resolved)
      // A projection has NO record of its own: its lifetime IS its sources', so
      // `scope: 'page'` over a `session` source cannot end with the page — the declaration and
      // the behaviour disagree, and one of them should move. `session` (the runtime default)
      // is the widest level, so only a narrower declaration can be unreachable.
      const declaredScope = /scope\s*:\s*['"`]([\w-]+)['"`]/.exec(body)?.[1] || 'session'
      const wider = resolved.filter((id) => {
        const record = ((tree.bridges || []) as any[]).find((entry) => entry.id === id)
        const sourceScope = record?.scope || 'session'
        return (SCOPE_RANK[sourceScope] ?? 2) > (SCOPE_RANK[declaredScope] ?? 2)
      })
      if (wider.length > 0) {
        scopeFindings.push({ kind: 'derived-scope-wider', bridge: bridge.id, scope: declaredScope, sources: wider,
          message: `derived bridge '${bridge.id}' declares scope '${declaredScope}' but reads ` +
            `${wider.join(', ')}, which live longer — a projection owns no record, so it ends when its ` +
            'SOURCES end and the narrower declaration cannot cut it short' })
      }
    }
    // A cycle is reported once per set of bridges involved, on the bridge the walk started
    // from; handling every start would report the same loop once per member.
    const reported = new Set<string>()
    for (const bridge of derived) {
      const seen = new Set<string>()
      const walk = (id: string, path: string[]): string[] | null => {
        for (const next of edges.get(id) || []) {
          if (next === bridge.id) return [...path, id, next]
          if (seen.has(next)) continue
          seen.add(next)
          const found = walk(next, [...path, id])
          if (found) return found
        }
        return null
      }
      const cycle = walk(bridge.id, [])
      if (!cycle) continue
      const signature = [...new Set(cycle)].sort().join('|')
      if (reported.has(signature)) continue
      reported.add(signature)
      findings.push({ kind: 'derived-cycle', bridge: bridge.id, cycle,
        message: `derived bridges ${cycle.join(' → ')} form a cycle — the runtime cuts it with ` +
          'E_UPDATE_LOOP only when a recompute happens, so a page can show a stale record until then' })
    }
    for (const finding of findings) problems.push({ section: 'derived', ...finding })
    for (const finding of scopeFindings) warnings.push({ section: 'derived', ...finding })
    const sourceCount = [...edges.values()].reduce((total, ids) => total + ids.length, 0)
    const cycleCount = findings.filter((finding) => finding.kind === 'derived-cycle').length
    sections.push({ section: 'derived', total: derived.length, sources: sourceCount,
      cycles: cycleCount, wider: scopeFindings.length })
    say(`derived  n=${derived.length} sources=${sourceCount} cycles=${cycleCount} wider=${scopeFindings.length}`)
  }

  // ── 1a-bis-4. SCOPE × DURABILITY — one record, described twice
  // `scope` and `durability` are SEPARATE fields on purpose (§5.3 replaced the derived
  // bridge's old durability-as-scope variable), but both describe the life of the SAME
  // record, so a pair that disagrees is a declaration that cannot be kept. Two pairs
  // disagree, and each one loses something different:
  //
  //  - `page` + `synced`: a soft navigation re-bases every page-scoped home onto the
  //    destination's snapshot or its declared defaults (`syncPageBridgeScope`), and a
  //    synced home never reads again after that — `sync.read` is climbed once, at
  //    creation, which a boundary does not repeat. So the boundary's reset is the last
  //    word and the record the server holds stops being what the page shows.
  //  - `ephemeral` + `synced`/`snapshot`: §5.3 reads `ephemeral` as "deleted at reload",
  //    but the ladder re-applies the SSR snapshot and `sync.read` at creation, so the
  //    record comes back — and nothing in the runtime ever clears the `ephemeral` bucket
  //    on its own (it exists for page memory's `page` bucket and for an explicit
  //    `clearScope`). The scope promises a life the durability has already extended.
  //
  // `page` + `snapshot` is NOT a finding: that pair is supported, and the boundary is the
  // revalidation it needs (see `syncPageBridgeScope`). `session` + `ephemeral` is not one
  // either: "memory only" IS a session-long record, so the two agree. Projections are
  // skipped — they own no record, and §6's rule (`derived-scope-wider`) already covers
  // the scope they can hold.
  const scopeClashes: any[] = []
  for (const bridge of bridges) {
    if (bridge.derived) continue
    const scope = bridge.scope
    const durability = bridge.durability
    if (durability === 'synced' && scope === 'page') {
      scopeClashes.push({
        section: 'bridge-scope', kind: 'page-scope-drops-synced', bridge: bridge.id, scope, durability,
        message: `bridge '${bridge.id}' is synced but scoped to 'page' — a page boundary re-bases it to ` +
          "the destination's snapshot or its declared defaults, and a synced home never re-reads after " +
          'that, so the record the server holds stops being what the page shows. Give it ' +
          "`scope: 'session'` if it should outlive the page, or `durability: 'snapshot'` if the " +
          'server owns it',
      })
      continue
    }
    if (scope === 'ephemeral' && durability && durability !== 'ephemeral') {
      scopeClashes.push({
        section: 'bridge-scope', kind: 'ephemeral-scope-inert', bridge: bridge.id, scope, durability,
        message: `bridge '${bridge.id}' declares scope 'ephemeral' — gone at reload — with durability ` +
          `'${durability}': the ladder re-applies the SSR snapshot and sync.read at creation, so the ` +
          "record comes back and the scope decides nothing. Drop the scope, or declare `'page'` when " +
          "the page really owns the record",
      })
    }
  }
  for (const clash of scopeClashes) warnings.push(clash)
  sections.push({ section: 'bridge-scope', homes: bridges.filter((bridge: any) => !bridge.derived).length,
    clashes: scopeClashes.length })
  // Printed only when it has something to say: a clean pair is not news, and the store's
  // five `page` + `snapshot` bridges are a supported shape, not a compromise to explain.
  if (scopeClashes.length > 0) {
    say(`scope    homes=${bridges.filter((bridge: any) => !bridge.derived).length} clashes=${scopeClashes.length}` +
      ` (${scopeClashes.map((clash) => clash.bridge).join(', ')})`)
  }

  // ── 1a-ter. MOCKS (dev only) and 1a-quater. RECORDS — one folder per app ─────
  // A mock has a LIFETIME, not just a folder: `dev` reads it and `build`/`serve` never
  // do, so the doctor names the ones a dev session is actually rendering (a developer
  // who forgets they exist reads production records and calls them fake) and fails a
  // mock that names no bridge — that fixture is read by nothing at all.
  //
  // Both folders belong to ONE app, and an app belongs to a front. A tree-wide report
  // therefore reads EVERY declared front's folder — one row and one line each — instead
  // of naming a default: two sites' records are two answers, and a default hid the
  // sibling's. A project with no `fronts` is one implicit front, so it keeps exactly one
  // folder and the single-folder shape it always had.
  const recordTargets = (selectedFront
    ? [selectedFront]
    : fronts.declared
      ? [...fronts.fronts.values()]
      : [null]).map((front: any) => {
    // The folder is derived from THIS front's pages: a front declared by `routes` alone
    // owns no app, and naming another app's folder would be the guess this rule forbids.
    const scope = front ? { ...tree, pages: front.pages || [] } : tree
    try {
      return {
        name: front?.name ?? null,
        dirs: { data: dataDirFor(front, scope), mocks: mocksDirFor(front, scope) },
        registry: registeredBridgeIds({ manifest: tree, front }),
        // The folder is checked against THIS front's registry: a record for a sibling's
        // bridge is not "missing" here, it is another app's home.
        bridges: front && Array.isArray(front.bridges) ? front.bridges : (tree.bridges || []),
        error: null as string | null
      }
    } catch (error: any) {
      return { name: front?.name ?? null, dirs: null, registry: new Set<string>(), bridges: [], error: String(error?.message || error) }
    }
  })
  // Two fronts publishing one app share one folder: one row, both names, one registry.
  const folderRows = new Map<string, any>()
  for (const target of recordTargets) {
    if (!target.dirs) {
      warnings.push({
        section: 'records',
        kind: 'records-per-front',
        fronts: [target.name].filter(Boolean),
        message: `${String(target.error).replace(/^\[loomor\]\s*/, '')} — that front's records and fixtures ` +
          'have no folder to read, so its records were not checked',
      })
      continue
    }
    const key = `${target.dirs.data}|${target.dirs.mocks}`
    const row = folderRows.get(key)
    if (row) {
      if (target.name) row.fronts.push(target.name)
      for (const id of target.registry) row.registry.add(id)
      for (const bridge of target.bridges) {
        if (!row.bridges.some((existing: any) => existing.id === bridge.id)) row.bridges.push(bridge)
      }
      continue
    }
    folderRows.set(key, { ...target, fronts: target.name ? [target.name] : [] })
  }
  // A record whose bridge declares `record: 'none'` is not a record at all: the value is
  // the CALLER's (a visitor's session), so a file is one person's state published to
  // everyone. The model refuses to read it and `snapshot` refuses to write it, which
  // leaves this file doing nothing but looking authoritative — so `doctor` names it.
  const recordless = new Set<string>((manifest.bridges || [])
    .filter((bridge: any) => bridge.record === 'none')
    .map((bridge: any) => String(bridge.id)))
  const mockRows: any[] = []
  const recordRows: any[] = []
  for (const row of folderRows.values()) {
    const label = row.fronts.length > 0 ? `front '${row.fronts.join("', '")}'` : 'the project'
    // `__mocks` is an app's own folder, so every fixture in it must name a bridge the
    // front(s) publishing that app boot; a sibling's fixture cannot be in it.
    const mocks = readProjectMocks(rootDir, row.dirs.mocks)
    const unknownMocks = mocks.filter((mock: any) => !row.registry.has(mock.id))
    mockRows.push({
      fronts: row.fronts,
      dir: row.dirs.mocks,
      mocks: mocks.map((mock: any) => ({ id: mock.id, file: mock.rel })),
      skipped: [],
    })
    say(`mocks    ${label}: dev-only=${mocks.length}` +
      (mocks.length > 0
        ? ` in ${row.dirs.mocks} (${mocks.map((mock: any) => mock.id).join(', ')})`
        : ` — ${row.dirs.mocks} is empty`))
    for (const mock of unknownMocks) {
      problems.push({ section: 'mocks', kind: 'mock-without-bridge',
        message: `${mock.rel} names bridge '${mock.id}', which no front in the tree declares — a fixture nobody reads` })
    }

    // The other half of the mock question, and the one only production pays for: a
    // `snapshot` bridge is a SERVER-OWNED record the page only reads, so a missing file
    // is not "empty" — the ladder falls through to the declared `state` and the page
    // paints values nothing confirmed. A WARNING, not a
    // problem: an intentionally empty record is a real shape and `source: 'remote'` is
    // the deployment that supplies the rest, so only the target can settle it.
    const coverage = recordCoverage({ rootDir, manifest: { ...manifest, bridges: row.bridges }, dataDir: row.dirs.data, mocksDir: row.dirs.mocks })
    const forbidden = coverage.records.filter((id: string) => recordless.has(id))
    // The size of the records this app WRITES, read from the same folder the coverage
    // just listed (a record it ships, never a guess about what a declaration may become).
    const large = largeWrittenRecords({
      dir: coverage.dir,
      records: coverage.records,
      homes: row.bridges,
      skip: new Set<string>([...forbidden, ...recordless]),
    })
    recordRows.push({
      fronts: row.fronts,
      dir: coverage.dir,
      exists: coverage.exists,
      records: coverage.records.length,
      missing: coverage.missing.map((entry: any) => entry.id),
      forbidden,
      large: large.map((entry) => entry.bridge),
    })
    say(`records  ${label}: ${coverage.dir}${coverage.exists ? '' : ' (MISSING)'}: ${coverage.records.length} file(s)` +
      (coverage.missing.length > 0 ? ` — no record for ${brief(coverage.missing.map((entry: any) => entry.id))}` : ''))
    if (!coverage.exists && coverage.missing.length > 0) {
      warnings.push({
        section: 'records',
        kind: 'data-dir-missing',
        dir: coverage.dir,
        bridges: coverage.missing.map((entry: any) => entry.id),
        message: `the record folder '${coverage.dir}' does not exist — its ` +
          `${coverage.missing.length} server-owned bridge(s) (${brief(coverage.missing.map((entry: any) => entry.id))}) ` +
          'have no record, so build/serve paint their declared state. Create `apps/<app>/__data` and fill it ' +
          'with `loomor snapshot`',
      })
    } else {
      for (const entry of coverage.missing) {
        warnings.push({
          section: 'records',
          kind: 'bridge-without-record',
          bridge: entry.id,
          file: entry.file,
          message: `bridge '${entry.id}' is server-owned (durability 'snapshot') but '${entry.file}' does not exist — ` +
            'build/serve paint its declared state' +
            (entry.mock ? `; only \`loomor dev\` finds ${entry.mock}` : '') +
            '',
        })
      }
    }

    for (const entry of large) {
      warnings.push({
        section: 'records',
        kind: 'record-size',
        fronts: row.fronts,
        bridge: entry.bridge,
        file: entry.file,
        bytes: entry.bytes,
        key: entry.key,
        rows: entry.rows,
        message: `bridge '${entry.bridge}' is 'synced' and its record '${entry.file}' is ${entry.bytes} B` +
          (entry.key ? ` (${entry.rows} rows in '${entry.key}')` : '') +
          ' — a write sends the WHOLE record and every reader re-reads it whole, so one change costs ' +
          'that many bytes per open tab. Keep a written record in single-digit KB: one record per ' +
          'entity (keyed by id) plus one small index record the list reads (01 §6 rule 13)',
      })
    }

    for (const id of forbidden) {
      problems.push({
        section: 'records',
        kind: 'record-forbidden',
        id,
        message: `${coverage.dir}/${id}.json exists, but bridge '${id}' declares record: 'none' — its record ` +
          'belongs to the CALLER (a visitor\u2019s session), so no file may stand in for it. Delete the file; a ' +
          'development fixture goes in `__mocks` where only `dev` reads it',
      })
    }
  }
  // One folder keeps the flat shape it always had (`dir`/`mocks`/`records`/...), so a
  // `--json` consumer written against a one-front project keeps reading the same keys;
  // every run also carries `scopes`, which is the answer when there is more than one.
  const onlyMocks = mockRows.length === 1 ? mockRows[0] : null
  sections.push({
    section: 'mocks',
    devOnly: true,
    frontScoped: Boolean(selectedFront),
    scopes: mockRows,
    ...(onlyMocks
      ? { dir: onlyMocks.dir, front: onlyMocks.fronts[0] ?? null, mocks: onlyMocks.mocks, skipped: onlyMocks.skipped }
      : {}),
  })
  const onlyRecords = recordRows.length === 1 ? recordRows[0] : null
  sections.push({
    section: 'records',
    scopes: recordRows,
    ...(onlyRecords
      ? {
          dir: onlyRecords.dir,
          front: onlyRecords.fronts[0] ?? null,
          exists: onlyRecords.exists,
          records: onlyRecords.records,
          missing: onlyRecords.missing,
          forbidden: onlyRecords.forbidden,
          large: onlyRecords.large,
        }
      : {}),
  })

  // ── 1a-ter-bis. SERVICES — a declared write with no home on its front
  // `dev`/`serve` refuse this at boot, and a boot refusal is a good failure but a late
  // one: it needs a deploy to notice, and a gate that only runs `doctor` never sees it.
  // The declaration is in the file (`export const bridges = [...]`), so the same two
  // mistakes are reported here, from the same grammar and with the same wording the
  // loader would throw — one rule, two moments.
  // Read as TEXT, never imported: doctor diagnoses a checkout, and executing an app
  // module is not the price of a verdict. A declaration this cannot read is a WARNING
  // that says so, never a silent pass.
  const SERVICE_BRIDGES_ANY = /export\s+(?:const|let|var)\s+bridges\s*=/
  const SERVICE_BRIDGES_ARRAY = /export\s+(?:const|let|var)\s+bridges\s*=\s*\[([^\]]*)\]/
  const declaredServiceBridges = (source: string) => {
    if (!SERVICE_BRIDGES_ANY.test(source)) return { readable: true, declared: undefined }
    const array = SERVICE_BRIDGES_ARRAY.exec(source)
    if (!array) return { readable: false, declared: undefined }
    return { readable: true, declared: [...array[1].matchAll(/['"`]([^'"`]+)['"`]/g)].map((match) => match[1]) }
  }
  // One SCOPE per front, because the registry is per front: the same declaration is
  // right on the front that owns the bridge and wrong on the one that does not. Without
  // `fronts` the project is one front and owns every home, so a typo is still caught.
  const serviceScopes = selectedFront
    ? [{ front: selectedFront, label: `front '${selectedFront.name}'` }]
    : fronts.declared
      ? [...fronts.fronts.values()].map((entry: any) => ({ front: entry, label: `front '${entry.name}'` }))
      : [{ front: null, label: 'the project' }]
  const serviceSections: any[] = []
  for (const scope of serviceScopes) {
    const registered = registeredBridgeIds({ manifest: tree, front: scope.front })
    const services = serviceFileRels({ rootDir, manifest: tree, front: scope.front }).map((entry: any) => {
      let source = ''
      try { source = readFileSync(join(rootDir, entry.rel), 'utf8') } catch { /* the wiring pass reports an unreadable module */ }
      const declaration = declaredServiceBridges(source)
      if (!declaration.readable) {
        warnings.push({
          section: 'services',
          kind: 'service-bridges-unreadable',
          file: entry.rel,
          message: `${entry.rel} exports \`bridges\`, but not as an array literal, so its writes can only be ` +
            'checked when the service boots — write `export const bridges = [...]` so a static check can see it ' +
            '',
        })
      }
      const findings = serviceBridgeFindings({
        declared: declaration.declared, rel: entry.rel, tree: entry.tree,
        front: scope.front, registered, project: tree,
      })
      for (const finding of findings) {
        problems.push({
          section: 'services', kind: finding.kind, front: scope.front?.name ?? null,
          file: entry.rel, bridge: finding.bridge,
          message: finding.message.replace(/^\[loomor\]\s*/, ''),
        })
      }
      return { file: entry.rel, feature: entry.feature, bridges: declaration.declared ?? [] }
    })
    const written = [...new Set<string>(services.flatMap((service: any) => service.bridges))]
    serviceSections.push({
      front: scope.front?.name ?? null,
      features: [...new Set<string>(services.map((service: any) => service.feature))],
      services,
      writes: written,
    })
    say(`services ${scope.label}: ${services.length} file(s)` +
      (services.length > 0
        ? ` in ${[...new Set<string>(services.map((service: any) => service.feature))].join(', ')} — writes ${written.join(', ') || 'nothing declared'}`
        : ''))
  }
  sections.push({ section: 'services', scopes: serviceSections })

  // ── 1a-quater. PAGE DATA — where each loader RESOLVED
  // A declaration is a NAME, and until now the answer lived only in the manifest: a page
  // in one feature naming a module in the app's shell is correct but two folders apart,
  // and `doctor` (the command whose job is "tell me what the tree means") only RAN the
  // loader, never said which file it picked. One row per page that has a loader, with the
  // form it came in, so the location is never a guess.
  // A page may name SEVERAL loaders, and each is its own row: the order is the
  // merge order, so a reader has to see it, not just the first file.
  const loaderRows = (tree.pages || [])
    .filter((page: any) => page.dataFile)
    .flatMap((page: any) => {
      const targets = Array.isArray(page.dataLoaders) && page.dataLoaders.length > 0
        ? page.dataLoaders
        : [{ file: page.dataFile, export: page.dataExport }]
      const listed = targets.length > 1
      return targets.map((target: any, index: number) => ({
        route: page.route,
        app: page.app ?? null,
        file: target.file,
        export: target.export || 'default',
        form: target.export ? 'declared' : 'sibling',
        ...(listed ? { order: `${index + 1}/${targets.length}` } : {}),
      }))
    })
  for (const row of loaderRows) {
    say(`page data ${row.route} → ${row.file}` +
      `${row.export === 'default' ? '' : `#${row.export}`} (${row.form}` +
      `${row.order ? `, ${row.order}` : ''})`)
  }
  sections.push({ section: 'page-data', count: loaderRows.length, loaders: loaderRows })

  // ── 1a-quater. SESSION — the one cookie the framework knows by name
  // The effective NAME and SCOPE are printed because they are the two facts a page's
  // identity depends on and the two a project can get wrong silently (a name the app does
  // not read, a `Domain` that never reaches the front). The SECRET is reported as set or
  // missing and never printed: a doctor report is pasted into issues, and a secret in a
  // paste is a leaked secret.
  let sessionRow: any = null
  try {
    const resolved = resolveSessionOptions(config, selectedFront?.name ?? null)
    sessionRow = resolved
      ? {
          front: selectedFront?.name ?? null,
          cookieName: resolved.cookieName,
          path: resolved.path,
          domain: resolved.domain,
          sameSite: resolved.sameSite,
          secure: resolved.secure === null ? 'auto (Secure except a loopback http request)' : resolved.secure,
          maxAge: resolved.maxAge,
          secret: 'set',
        }
      : { front: selectedFront?.name ?? null, cookieName: null, secret: 'not declared' }
  } catch (error: any) {
    // A half-declared `session` is the one config mistake every command refuses at boot;
    // the report says it once as a problem instead of dying before the other sections run.
    problems.push({ section: 'session', kind: 'config-refused', front: selectedFront?.name ?? null, message: String(error?.message || error) })
    sessionRow = { front: selectedFront?.name ?? null, cookieName: null, secret: 'refused', code: error?.code ?? null }
  }
  if (sessionRow) {
    say(sessionRow.cookieName
      ? `session  cookie '${sessionRow.cookieName}' (path ${sessionRow.path}, ` +
        `${sessionRow.domain ? `domain ${sessionRow.domain}` : 'host-only'}, SameSite ${sessionRow.sameSite}, ` +
        `secure ${sessionRow.secure}, secret ${sessionRow.secret})`
      : `session  none declared (secret ${sessionRow.secret})`)
    sections.push({ section: 'session', ...sessionRow })
  }

  // ── 1a-quinquies. DRIFT — one id, two folders, two contents
  // The cost of a per-front copy, and the only one that is silent: every front boots
  // the record in ITS folder, so two copies that disagree paint two different first
  // paints from one build input. A record is GENERATED, so copies are meant to agree —
  // when they do not, either `snapshot` was run for one front or someone hand-edited a
  // cache. A warning, because only the target knows which copy is right.
  const drift = recordDrift({ rootDir, manifest: tree, config })
  if (drift.dirs.length > 1) {
    sections.push({
      section: 'record-drift',
      dirs: drift.dirs.map((entry: any) => ({ front: entry.front, dir: entry.dir })),
      duplicates: drift.duplicates,
    })
    say(`records  ${drift.dirs.length} folder(s) declared` +
      (drift.duplicates.length > 0
        ? ` — ${drift.duplicates.length} id(s) differ: ${brief(drift.duplicates.map((entry: any) => entry.id))}`
        : ' — copies agree'))
    for (const entry of drift.duplicates) {
      warnings.push({
        section: 'records',
        kind: 'record-drift',
        id: entry.id,
        files: entry.files,
        message: `record '${entry.id}' differs between ${entry.files.join(' and ')} — a per-front folder is a ` +
          'CACHE of one owner, so copies must be regenerated together: run `loomor snapshot --all`, and never ' +
          'hand-edit one copy',
      })
    }
  }

  // ── 1a-bis. ISLANDS — the same three owners as a bridge, one more axis: a feature
  // (a route family), a mounted package, or `shared` (the shell). The split is what a
  // reader of a URL needs (`/islands/<owner>/<Name>.mjs`), and it is the line the
  // scan enforces: a project feature with no page is an error, so `feature-owned`
  // here can never hide a folder that only holds a widget.
  const sharedIslands = islands.filter(([, island]: any) => island?.feature === 'shared')
  const packageIslands = islands.filter(([, island]: any) => Boolean(island?.package))
  const featureIslands = islands.length - sharedIslands.length - packageIslands.length
  // The inventory row carries the measured WEIGHT of each island, filled in by the render pass
  // below (H23): the number was computed for the budget check and dropped for everything under
  // it, so a model reading `sections.islands` saw 61 rows and not one number. `weight` is the
  // HEAVIEST occurrence the pass measured and `route`/`front` name where it read it; an island
  // no rendered route mounts keeps `weight: null` (its pages are `ssr`/parametric, so the
  // number is the BROWSER's own probe — see `sections.render.weights`).
  const islandsSection: any = {
    section: 'islands',
    total: islands.length,
    shared: sharedIslands.length,
    packages: packageIslands.length,
    featureOwned: featureIslands,
    islands: islands.map(([name, island]: any) => ({
      name, owner: island?.feature || null, file: island.file,
      weight: null, route: null, front: null, budget: null, over: null,
    })),
  }
  sections.push(islandsSection)
  say(`islands  total=${islands.length} shared=${sharedIslands.length}` +
    ` package=${packageIslands.length} feature-owned=${featureIslands}`)

  // ── 1b. PACKAGES — what npm put in, and what each one asks of the app
  // A package is part of the tree now, so the doctor answers the two questions a
  // reader of the manifest actually has: where did this come from, and what does it
  // need from me? A missing required bridge is a SCAN failure (the build never half-
  // runs), so this section is the standing inventory, not a warning list.
  const mounted = [...(manifest.thirdParty || [])].sort((a: any, b: any) => a.name.localeCompare(b.name))
  sections.push({
    section: 'packages',
    mounted: mounted.length,
    packages: mounted.map((pkg: any) => ({
      name: pkg.name,
      version: pkg.version ?? null,
      api: pkg.api,
      source: pkg.source || 'config',
      requiresBridges: pkg.requiresBridges || [],
    })),
  })
  if (mounted.length > 0) {
    say(`packages mounted=${mounted.length}`)
    for (const pkg of mounted) {
      const needs = pkg.requiresBridges || []
      // `dependency` = npm installed it; `config` = `thirdParty` names it (a linked,
      // hoisted or vendored package the dependency list cannot express).
      say(`  • ${pkg.name}@${pkg.version ?? '?'} (package api ${pkg.api}, ${pkg.source === 'config' ? 'thirdParty' : 'dependency'})` +
        (needs.length > 0 ? ` needs bridges: ${needs.join(', ')}` : ' needs no bridge'))
    }
  }

  // ── 1c. PERMANENTS — what a swap is asked to carry
  // `data-loomor-permanent` keeps a NON-island element across a soft swap by moving the
  // same node into the destination's counterpart. Two declarations ask for that and get
  // nothing, and both are answerable from the pages themselves:
  //
  //  - A permanent INSIDE an island marker means nothing. `permanentElements()` skips an
  //    element whose ancestor (or self) is a marker, because the island owns that subtree
  //    and `data-loomor-preserve` is what decides it — two mechanisms moving one node
  //    would move it twice. The author declared a survivor and got none.
  //  - A key no OTHER page declares has no destination. `planPreservation` matches old
  //    to new BY KEY, so a swap can only carry a permanent into a slot that exists;
  //    otherwise "the old one goes with the page" (the docs say it plainly: a permanent
  //    is not resurrected). The declaration never does anything on any navigation.
  //
  // Pairing is judged PER APP (`page.app`), never tree-wide: a soft swap stays inside one
  // front's origin, so a key another app's page happens to share is not a destination.
  // A page with route params is exempt from the second rule — `/products/1` → `/products/2`
  // is a real swap over the same page file, so its params ARE a destination and the
  // report cannot prove there is none.
  const permanentAttr = (open: string, name: string): string | null => {
    // The trailing boundary is load-bearing: `id="data-loomor-permanent-an-element…"` in a
    // docs page is a HEADING's id, not a declaration, and a prefix match would read it as one.
    const match = new RegExp(`\\b${name}(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'<>]+)))?(?=[\\s/]|$)`).exec(open)
    if (!match) return null
    // A valueless attribute reads as an empty key, the same way `getAttribute()` does for
    // the runtime: `data-loomor-permanent` alone is the ordinal spelling, not a typo.
    return match[1] ?? match[2] ?? match[3] ?? ''
  }
  const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])
  /** Every permanent in a composed page, with the island marker enclosing it (if any). */
  const readPermanents = (html: string) => {
    const clean = html
      .replace(/<!--[\s\S]*?-->/g, '')
      // A script/style BODY is raw text: markup inside it opens no element, so it is cut
      // before the walk instead of being read as tags.
      .replace(/<(script|style)\b([^>]*)>[\s\S]*?<\/\1>/gi, '<$1$2></$1>')
    const stack: Array<{ tag: string; island: string | null }> = []
    const found: Array<{ key: string; island: string | null }> = []
    let unnamed = 0
    for (const match of clean.matchAll(/<(\/?)([A-Za-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g)) {
      const [, closing, rawTag, attrs, selfClosing] = match
      const tag = rawTag.toLowerCase()
      if (closing) {
        for (let i = stack.length - 1; i >= 0; i--) {
          if (stack[i].tag !== tag) continue
          stack.splice(i, 1)
          break
        }
        continue
      }
      const marker = permanentAttr(attrs, 'data-loomor-island')
      const permanent = permanentAttr(attrs, 'data-loomor-permanent')
      if (permanent !== null) {
        const named = permanent.trim()
        const enclosing = marker !== null
          ? marker
          : [...stack].reverse().find((entry) => entry.island !== null)?.island ?? null
        // Ordinals count UNNAMED permanents outside every marker — the runtime's `#0`, `#1`
        // are handed out by `permanentElements()`, which never sees the skipped ones.
        const key = named || (enclosing !== null ? '(inside a marker)' : `#${unnamed++}`)
        found.push({ key, island: enclosing })
      }
      if (VOID_ELEMENTS.has(tag) || selfClosing) continue
      stack.push({ tag, island: marker !== null ? marker : null })
    }
    return found
  }
  const permanentPages: any[] = []
  for (const page of pages) {
    let source: string
    try {
      source = readFileSync(join(rootDir, page.root, page.htmlFile), 'utf8')
    } catch { continue } // an unreadable page is the wiring/scan finding, not this pass's
    let composed: string
    try {
      // The LAYOUT-APPLIED page, the same reading `wiringCheck` and the scan take: a
      // permanent a shared header declares belongs to every page that shows it, and
      // judging the raw file would call that key unpaired on all of them.
      composed = applyLayouts(source, { rootDir, appRoot: page.root, layoutDirs: layoutDirsFor(page), render: false })
    } catch { continue } // a missing layout is a wiring finding, named there
    permanentPages.push({
      app: page.app ?? '',
      route: page.route,
      params: Array.isArray(page.params) ? page.params : [],
      declared: readPermanents(composed),
    })
  }
  const inIsland: any[] = []
  const unpaired: any[] = []
  for (const page of permanentPages) {
    for (const entry of page.declared) {
      if (entry.island === null) continue
      inIsland.push({
        section: 'permanents', kind: 'permanent-in-island', route: page.route, key: entry.key,
        island: entry.island || null,
        message: `page '${page.route}' marks '${entry.key}' permanent inside the island marker ` +
          `'${entry.island || '(unnamed)'}' — inside a marker the attribute means nothing: the island owns ` +
          'that subtree and `data-loomor-preserve` is what keeps it',
      })
    }
  }
  const byApp = new Map<string, any[]>()
  for (const page of permanentPages) {
    if (!byApp.has(page.app)) byApp.set(page.app, [])
    byApp.get(page.app)!.push(page)
  }
  for (const [app, appPages] of byApp) {
    // One page has no swap to survive: every key would be "unpaired" and the finding would
    // say nothing about the code.
    if (appPages.length < 2) continue
    const declaredOn = new Map<string, any[]>()
    for (const page of appPages) {
      for (const entry of page.declared) {
        if (entry.island !== null) continue // already reported: it is not a candidate at all
        if (!declaredOn.has(entry.key)) declaredOn.set(entry.key, [])
        declaredOn.get(entry.key)!.push(page)
      }
    }
    for (const [key, holders] of declaredOn) {
      const routes = [...new Set<any>(holders.map((page) => page.route))]
      if (routes.length > 1) continue
      const only = holders[0]
      if (only.params.length > 0) continue // its own params are a destination
      const label = key.startsWith('#') ? `an unnamed permanent (ordinal ${key})` : `permanent '${key}'`
      unpaired.push({
        section: 'permanents', kind: 'permanent-unpaired', route: only.route, key, app: app || null, routes,
        message: `page '${only.route}' declares ${label} and no other page` +
          `${app ? ` in '${app}'` : ''} declares it, so no soft swap can carry it anywhere — the node goes ` +
          `with its page. Declare the same ${key.startsWith('#') ? 'ordinal' : 'key'} on the page it should ` +
          'survive into, or drop the attribute',
      })
    }
  }
  const declaredPermanents = permanentPages.reduce((total, page) => total + page.declared.length, 0)
  sections.push({ section: 'permanents', pages: permanentPages.length, declared: declaredPermanents,
    inIsland: inIsland.length, unpaired: unpaired.length })
  for (const finding of [...inIsland, ...unpaired]) warnings.push(finding)
  if (inIsland.length + unpaired.length > 0) {
    say(`permanent declared=${declaredPermanents} in-island=${inIsland.length} unpaired=${unpaired.length}`)
  }

  // ── 2. WIRING (the boot verdict, without a server) ─────────────────────
  let wiring = { problems: [] as any[], warnings: [] as any[], deadRoutes: [] as any[], pages: [] as any[] }
  if (pages.length > 0) {
    wiring = await checkProjectWiring({ manifest, rootDir, generateEntries: true })
    sections.push({ section: 'wiring',
      problems: wiring.problems.length, warnings: (wiring.warnings || []).length,
      deadRoutes: wiring.deadRoutes.length, generated: (wiring as any).generated.length })
    say(`wiring   problems=${wiring.problems.length} warnings=${(wiring.warnings || []).length}` +
      ` dead-routes=${wiring.deadRoutes.length} generated-entries=${(wiring as any).generated.length}`)
    // Generated entries are the Remix model, not a finding — a page that RUNS on
    // a generated entry is alive. Only actual problems count against health.
    for (const problem of wiring.problems) problems.push({ section: 'wiring', ...problem })
    // A count nobody can read is not a report: the line above prints `warnings=N`, so
    // each one is listed like every other section's. They stay warnings, not problems
    // (a page that ships an entry for nothing is waste, not a dead page), and the
    // `WIRING` message already names the route and the reason.
    for (const warning of wiring.warnings || []) {
      warnings.push({ section: 'wiring', ...warning })
    }
  }

  // ── 3. COMPILE — every island, before a route asks for it ───────────────
  let compiled = 0
  const homesByReader = new Map<any, any>()
  for (const [name, island] of islands) {
    // The ownership rows above already read every island once; an unreadable one is still
    // THIS pass's finding, so it is reported here and nowhere else.
    const source = islandSource(island.file)
    if (source === undefined) {
      problems.push({ section: 'compile', kind: 'unreadable-island', island: name,
        message: `island '${name}' file ${island.file} cannot be read` })
      continue
    }
    try {
      compileIslandFile(source, { mode: 'csr', fineGrained: true, name, filePath: island.file, cabins: cabinsFor(island.app) })
      compiled++
    } catch (error: any) {
      // `error.message` is `Validation failed with 1 error(s)` — no code, no line — so the
      // formatted block the compiler already built (with the source line and caret) is
      // printed under it. Without this, doctor named the broken island and hid the reason,
      // leaving the author to call `compileIslandFile` by hand (report C19).
      problems.push({ section: 'compile', kind: 'compile-error', island: name,
        message: `island '${name}' does not compile: ${error.code ? `${error.code} ` : ''}${failureReport(error)}` })
    }
    // The island's own declaration is what mounts check against.
    for (const id of declaredBridges(source)) {
      if (!homesByReader.has(id)) homesByReader.set(id, [])
      homesByReader.get(id).push(name)
    }
  }
  sections.push({ section: 'compile', ok: compiled, of: islands.length })
  say(`compile  ok=${compiled}/${islands.length}`)

  // ── 3b. RENDER (on by default; `--no-render` skips it) — what a REQUEST would produce
  // `compile` proves an island parses; it says nothing about the SSR that runs when a
  // request arrives. A tree can be green here and answer 500 on its first request — the
  // field saw that twice (a compiled island whose SSR threw). This pass runs the SAME
  // renderer the server runs (`runPageLoader` then `renderRouteHTML`, one renderer in
  // `projectModel`), once per static route, and files a RENDER throw as a PROBLEM naming
  // the route. A page whose LOADER cannot answer (no session, backend down) is a WARNING:
  // the loader is the project's code and the environment is not the tree's health, so it
  // is named and skipped rather than failing a page that is correct and private. That is
  // what lets the pass be the DEFAULT; `--no-render` skips it when the tree should not be
  // rendered at all (a CI box with no backend, a very large tree).
  if (render) {
    const rendered: string[] = []
    const skipped: string[] = []
    const failed: { route: string, message: string }[] = []
    // One row per (front, route, island) for EVERY marker the pass renders (H23), not only
    // the ones over the budget: the number is computed for each marker anyway, and the
    // per-island half of the report was the half without a number. It is the join key for
    // `sections.islands` (whose rows are keyed by `<app>/<Name>`), and the answer for a
    // reader who wants the weight of a specific page rather than a tree-wide rollup.
    const weights: { front: string | null, route: string, island: string, weight: number, budget: number, over: boolean }[] = []
    // A PATTERN names no URL, so the pass cannot request it unless the project says which
    // URL stands in (`routing.samples`). The sample is the project's own statement, never a
    // guess: a made-up parameter would measure a page the app may not have and report its
    // findings under a route that does not exist. A pattern with no sample is COUNTED, not
    // warned — most projects with a `[id]` family simply have nothing to render — so the
    // reader can tell "nothing to measure" from "every page passed".
    const sampled: string[] = []
    const unrendered: string[] = []
    const routeRules = routeRulesOf(config)
    // A MODEL IS PER FRONT: the record folder is derived from one app, so a bare run on a
    // multi-front project cannot load one model for the whole tree (the selection names
    // several apps and the model refuses it). Each front is its own scope — its own
    // records, its own snapshot, its own pages — exactly as `serve` boots it.
    const scopes: { front: any, manifest: any }[] = []
    if (selectedFront) scopes.push({ front: selectedFront, manifest })
    else {
      for (const front of fronts.fronts.values()) {
        if (!front.hosted) continue
        try {
          const selection = selectFront({ manifest: tree, config, front: front.name })
          scopes.push({ front: selection.front, manifest: selection.manifest })
        } catch (error: any) {
          const message = String(error?.message || error).split(/\r?\n/)[0]
          problems.push({ section: 'render', kind: 'model-error', front: front.name, message })
        }
      }
      if (scopes.length === 0) scopes.push({ front: null, manifest })
    }
    const extensions = createExtensionHost(config?.compiler?.extensions)
    const apiBase = apiBaseOf(config)
    // The front map the render publishes, resolved once for the whole tree: a page's cross-front
    // link must point at the same origin here as it does on the server that serves it.
    const frontMap = frontMapOf(fronts.fronts)
    for (const scope of scopes) {
      // This front's session cookie: the same resolution `dev`/`serve` boot,
      // so a page here receives the name and scope its served render will receive.
      const session = resolveSessionOptions(config, scope.front?.name ?? null)
      let model: any
      let snapshots: any
      try {
        model = await loadProjectModel({
          rootDir,
          config,
          manifest: scope.manifest,
          dataDir: dataDirFor(scope.front, tree),
          mocksDir: mocksDirFor(scope.front, tree),
          log: { log() {}, error() {} },
        })
        snapshots = model.snapshotsForRequest({ front: scope.front?.name ?? null })
      } catch (error: any) {
        // A model that cannot load is the finding: every page of that front fails alike.
        const message = String(error?.message || error).split(/\r?\n/)[0]
        problems.push({ section: 'render', kind: 'model-error', front: scope.front?.name ?? null, message })
        failed.push({ route: '*', message })
        continue
      }
      for (const page of scope.manifest.pages || []) {
        // A pattern is not a route a request can name; the static ones are what a deploy
        // serves from disk, and what a render can be asked for without a parameter. A
        // catch-all is one of them (`routeIsDynamic`). When the project named a SAMPLE URL
        // for the pattern, that URL is what gets rendered and the finding is still reported
        // under the pattern — the loader receives the params the pattern would have handed
        // it (`matchRoute`), so this measures the family rather than a page beside it.
        const pattern = routeIsDynamic(page.route)
        const sample = pattern ? sampleURLFor(routeRules, page.route) : null
        if (pattern && !sample) {
          // A family with no sample is a CHOICE, not a defect — `unrendered` is where the
          // reader sees it, and `routing.samples` is how it becomes measurable. Filing a
          // warning here was measured wrong (F17): the pass's own contract says so.
          unrendered.push(page.route)
          continue
        }
        const url = new URL(sample || page.route, 'http://localhost')
        const params = sample ? (matchRoute(page.route, url.pathname) || {}) : {}
        let pageData: any
        try {
          // A health check does not DELIVER the page, so a loader-declared response header
          // has nowhere to go here: collected and dropped on purpose. The delivery paths are
          // `dev` and `serve`.
          pageData = await runPageLoader({
            rootDir, page, params, url, request: new Request(url.href), session,
            onHeader: () => {},
            // A health check delivers nothing, so the jar answers `canWrite() === false` and a
            // write names the page: a silent drop would hide a page that mints
            // an identity in a render a doctor pass cannot hand to anyone.
            noResponse: "doctor's render pass delivers no page",
          })
        } catch (error: any) {
          // The loader is the app's code and may need what a health check cannot supply.
          const message = String(error?.message || error).split(/\r?\n/)[0]
          skipped.push(page.route)
          warnings.push({ section: 'render', kind: 'loader-error', front: scope.front?.name ?? null, route: page.route, message })
          continue
        }
        try {
          const html = renderRouteHTML({ rootDir, manifest: scope.manifest, page, url, bridges: snapshots, pageData, extensions, apiBase, fronts: frontMap })
          rendered.push(page.route)
          if (sample) sampled.push(page.route)
          // A page's WEIGHT is a runtime measurement the browser makes and nothing else
          // reports: an island over the per-frame budget still hydrates (it is never split), so the page works while one frame carries thousands of nodes. The
          // dev console says so; a tree in CI never opens that console, so the gate says it
          // here, on the same rendered markup the browser will hydrate.
          const budget = Number(scope.manifest?.hydrationBudget) > 0
            ? Math.floor(Number(scope.manifest.hydrationBudget))
            : DEFAULT_HYDRATION_BUDGET
          for (const weight of renderedIslandWeights(html || '')) {
            const over = weight.weight > budget
            weights.push({
              front: scope.front?.name ?? null,
              route: page.route,
              island: weight.name,
              weight: weight.weight,
              budget,
              over,
            })
            if (!over) continue
            warnings.push({
              section: 'render',
              kind: 'hydration-budget',
              front: scope.front?.name ?? null,
              route: page.route,
              island: weight.name,
              weight: weight.weight,
              budget,
              message: `island '${weight.name}' on ${page.route} weighs ${weight.weight} DOM nodes — over ` +
                `the ${budget}-node per-frame budget. It still hydrates, in one frame: split the ` +
                'island, window the list (03 R19), or raise `dev.hydrationBudget` if the page really is this big',
            })
          }
        } catch (error: any) {
          // The rendered page's failure is reported the way the COMPILE pass reports one:
          // the compiler's own formatted block (code, file, line, caret) when the throw is
          // a compiler failure, and the plain message otherwise. This pass used to keep the
          // first line only, so an island whose validation fails at RENDER time named a
          // route and hid the rule that broke — the same block `loomor build` had already
          // printed (project 09 F3).
          const message = failureReport(error)
          failed.push({ route: page.route, message: message.split(/\r?\n/)[0] })
          problems.push({ section: 'render', kind: 'render-error', front: scope.front?.name ?? null, route: page.route, message })
        }
      }
    }
    sections.push({ section: 'render', rendered: rendered.length, skipped, failed, sampled, unrendered, weights })
    // Roll the measured weight back onto each island's inventory row: the HEAVIEST occurrence
    // wins (one number per island, since the row is keyed by name) and carries the route and
    // front it was read on, so "which page is this island heavy on?" is answered without a
    // second pass. An island no rendered route mounts keeps `weight: null` — a parametric or
    // `ssr` route is not rendered here at all (its test is the project's own browser probe,
    // `gate:serve`'s board table, or `__LOOMOR_DEV__.hydrationBudget` in the dev console).
    const heaviest = new Map<string, any>()
    for (const row of weights) {
      const seen = heaviest.get(row.island)
      if (!seen || row.weight > seen.weight) heaviest.set(row.island, row)
    }
    for (const entry of islandsSection.islands) {
      const bare = entry.name.includes('/') ? entry.name.slice(entry.name.lastIndexOf('/') + 1) : entry.name
      const best = heaviest.get(bare)
      if (!best) continue
      entry.weight = best.weight
      entry.route = best.route
      entry.front = best.front
      entry.budget = best.budget
      entry.over = best.over
    }
    const total = rendered.length + skipped.length + failed.length
    say(`render   ok=${rendered.length}/${total}` + (skipped.length ? ` skipped=${skipped.length}` : '') +
      (sampled.length ? ` sampled=${sampled.length}` : '') + (unrendered.length ? ` unrendered=${unrendered.length}` : ''))
    // The reason goes out in FULL (the formatted block has its own newlines); the
    // section's `failed` list stays one line per route so a summary is still scannable.
    for (const problem of problems.filter((entry) => entry.section === 'render' && entry.kind === 'render-error')) {
      say(`  ✖ ${problem.route} — ${problem.message}`)
    }
  }

  // ── 4. DATA — every bridge an island reads is in the registry, and is its own
  const registry = new Set(bridges.map((bridge) => bridge.id))
  const missingHomes = new Map<any, any>()
  for (const [id, readers] of homesByReader) {
    if (registry.has(id)) continue
    missingHomes.set(id, readers)
  }
  // A feature-owned bridge is not a project-wide one: an island in
  // another feature that reads it is reaching over a boundary the scan can check.
  for (const [id, readers] of homesByReader) {
    const record = bridges.find((bridge: any) => bridge.id === id)
    const owner = record?.owner
    // A mounted package's bridge is project-wide like `shared`: the shell
    // ships WITH the fronts, so its records are not one app's private business.
    if (!owner || owner === 'shared' || record?.package || record?.shared) continue
    for (const reader of readers) {
      // Islands are keyed `<app>/<Name>` by the scan; the bridge registry names them
      // bare, so the owner is found by the entry's own `name` field when the key misses.
      const readerIsland = manifest.islands?.[reader]
        || Object.values<any>(manifest.islands || {}).find((island) => island?.name === reader)
      const readerOwner = readerIsland?.feature
      if (!readerOwner || readerOwner === owner) continue
      problems.push({ section: 'data', kind: 'foreign-bridge', bridge: id, island: reader,
        message: `island '${reader}' (feature '${readerOwner}') reads bridge '${id}', which belongs to ` +
          `feature '${owner}' — a feature's bridge is private to its own islands` })
    }
  }
  for (const [id, readers] of missingHomes) {
    problems.push({ section: 'data', kind: 'unknown-bridge-home', bridge: id,
      message: `bridge '${id}' (read by ${readers.join(', ')}) is not in the scanned registry — ` +
        `mounts throw "Unknown bridge '${id}'"` })
  }
  // ── 4a. A synced bridge nothing writes — the transport exists, the producer does not.
  // `snapshot` is excluded on purpose: it names a server-owned record the page only reads,
  // so "no writer" is its DESIGN (a blanket check here would flag the store's own
  // catalog/vendors/faq). `ephemeral` is excluded too: page state may legitimately start
  // at its declared record and never move. `synced` is the one level whose whole job is
  // carrying a write out of the browser, which makes a missing writer actionable.
  const unwritten = bridges.filter((bridge: any) =>
    bridge.durability === 'synced' && homesByReader.has(bridge.id) && !(treeWriters.get(bridge.id) || []).length)
  for (const bridge of unwritten) {
    const readers: string[] = homesByReader.get(bridge.id)
    warnings.push({
      section: 'data',
      kind: 'no-writer',
      bridge: bridge.id,
      bridges: [bridge.id],
      readers,
      message: `bridge '${bridge.id}' is synced — it exists to carry a write to the server — but no island ` +
        `writes it: ${readers.join(', ')} only ever read it, so the record never moves. Wire the write, or ` +
        'declare it `snapshot` if the server owns the record',
    })
  }
  sections.push({ section: 'data', missingHomes: missingHomes.size, unwritten: unwritten.length })
  say(`data     unknown-homes=${missingHomes.size} zero-writer=${unwritten.length}`)

  if (!quiet && wiring.problems?.length > 0) logWiringProblems(wiring, 'doctor')
  for (const problem of problems) {
    if (problem.section === 'wiring') continue // already logged by logWiringProblems
    say(`✖ [${problem.section}] ${problem.message}`)
  }
  for (const warning of warnings) say(`⚠ [${warning.section}] ${warning.message}`)
  // ── 6. ARTIFACT (`--artifact`) — the bundle a build produced, read as bytes.
  // The build runs this same gate on its own output (option E). Running it
  // here matters for the case the build cannot cover: a bundle built elsewhere, or one
  // that was built before a dependency changed. `--out` names the directory, otherwise
  // the front's own `outDir` (or `dist`) is used.
  if (artifact) {
    const target = artifactDir || selectedFront?.outDir || 'dist'
    const verdict = checkArtifact(join(rootDir, target), {
      routes: (manifest.pages || []).map((page: any) => page.route),
      // A sibling front's route is answered by that front's deployment, not this bundle.
      foreignRoutes: (tree.pages || [])
        .map((page: any) => page.route)
        .filter((route: any) => !(manifest.pages || []).some((page: any) => page.route === route)),
      // A route `ssr.prerender` left out of the artifact is rendered by the server.
      excludedRoutes: Array.isArray(config.ssr?.prerender) ? config.ssr.prerender : [],
      // And so is a page that declared `mode="ssr"` for itself: a build
      // leaves it out on purpose, so its absence is the declaration, not a gap.
      optedOutRoutes: (manifest.pages || [])
        .filter((page: any) => page.modeDeclared && page.mode === 'ssr')
        .map((page: any) => page.route),
    })
    sections.push({
      section: 'artifact',
      dir: target,
      files: verdict.files,
      checked: verdict.checked,
      dynamic: verdict.dynamic.length,
      foreign: verdict.foreign.length,
      excluded: verdict.excluded.length,
      optedOut: verdict.optedOut.length,
      missing: verdict.missing,
    })
    say(`artifact ${target}: ${verdict.files} file(s), ${verdict.checked} URL(s) checked, ` +
      `${verdict.dynamic.length} dynamic + ${verdict.foreign.length} sibling-front + ` +
      `${verdict.excluded.length} prerender-excluded + ${verdict.optedOut.length} server-rendered route(s), ` +
      `${verdict.missing.length} missing`)
    for (const path of verdict.missing) {
      problems.push({ section: 'artifact', kind: 'missing-artifact-url',
        message: `${target} names '${path}', which the output does not contain — deploy it beside the bundle or fix the reference` })
    }
  }

  if (!quiet) {
    say(problems.length === 0
      ? '✔ doctor: healthy' + (warnings.length > 0 ? ` (${warnings.length} warning(s))` : '')
      : `✖ doctor: ${problems.length} problem(s)`)
  }
  // `healthy` is about problems only; a warning is reported, never counted here, so a
  // CI gate that predates this channel keeps its meaning.
  return { healthy: problems.length === 0, warnings, sections, problems }
}

/** Parse `doctor [dir] [--json] [--quiet]` — the value/flag grammar of dev/build. */
export interface DoctorArgs {
  /** Project directory, or null when the caller should use process.cwd(). */
  dir: string | null
  json: boolean
  quiet: boolean
  /** `--artifact`: also read the built bundle and resolve every URL it names. */
  artifact: boolean
  /** `--out DIR`: which directory `--artifact` reads (default: the front's outDir). */
  artifactDir: string | null
  /** `--front NAME` (or `--front=NAME`): check that front's selection; null = the tree,
   * `''` = the flag was given with no name (refused, not ignored). */
  front: string | null
  /** `--hosted-only`: this checkout hosts only `front`; siblings need no tree here. */
  hostedOnly: boolean
  /** `--no-render`: skip the render pass. It is ON by default — the health gate renders
   *  every static route once; a page loader that cannot answer is a warning, not a failure. */
  render: boolean
}

/** Parse `loomor doctor [dir] [--front NAME] [--json] [--quiet]` — a bare word is the dir. */
export function parseDoctorArgs(args: any): DoctorArgs {
  const out: DoctorArgs = { dir: null, json: false, quiet: false, front: null, hostedOnly: false, artifact: false, artifactDir: null, render: true }
  const rest: string[] = args || []
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--hosted-only') { out.hostedOnly = true; continue }
    const inline = /^--front=(.*)$/.exec(arg)
    if (inline) { out.front = inline[1]; continue }
    // A flag's value is never another flag: `--front --json` is a missing name, and
    // `--json` still reaches the report.
    if (arg === '--front') {
      const next = rest[i + 1]
      out.front = next === undefined || String(next).startsWith('--') ? '' : next
      if (out.front !== '') i++
      continue
    }
    const inlineOut = /^--out=(.*)$/.exec(arg)
    if (inlineOut) { out.artifactDir = inlineOut[1]; continue }
    if (arg === '--out') {
      const next = rest[i + 1]
      out.artifactDir = next === undefined || String(next).startsWith('--') ? '' : next
      if (out.artifactDir !== '') i++
      if (out.artifactDir === '') throw new Error('--out expects a directory')
      continue
    }
    if (arg === '--artifact') out.artifact = true
    else if (arg === '--no-render') out.render = false
    else if (arg === '--render') out.render = true
    else if (arg === '--json') out.json = true
    else if (arg === '--quiet') out.quiet = true
    else if (!arg.startsWith('--') && out.dir === null) out.dir = arg
  }
  // A bare `--front` keeps its empty string, so `runDoctor` can refuse it instead of
  // quietly reporting the whole tree.
  return out
}
