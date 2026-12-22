#!/usr/bin/env node
/**
 * gen-errors.mjs — compile `docs/contracts/errors.json` into a TypeScript module.
 *
 * The catalogue is normative (`docs/contracts/` wins over prose), but it is NOT in the
 * published package: `framework/loomor/package.json` ships `dist/` only. A compiler that
 * wants its message to COME FROM the catalogue therefore cannot read the JSON at run
 * time — so the JSON is compiled into `src/compiler/errorCatalog.generated.ts`, which
 * `tsc` carries into `dist/`. It sits in the compiler layer because that is the layer that
 * raises these codes: the browser is served `dist/runtime` + `dist/utils` only, so a
 * runtime raise site cannot import it (`codedError.ts`).
 *
 * Two consumers, one source:
 *
 *   - `compiler/../codedMessage(code, params)` fills the entry's `{placeholders}` and
 *     never re-types the sentence, so a site's message and the contract cannot drift;
 *   - `BUILT_CODES` lists the entries whose message is built this way, which is what the
 *     ratchet in `error-messages-from-catalogue.test.js` reads: a built code may not be
 *     raised with a literal message anywhere in `src/`.
 *
 * An entry opts in with `"builtInSource": true` in the JSON. That field is a claim about
 * the CODE, so it belongs beside the code's message rather than in a list here.
 *
 * ONE TRANSFORM, and only one: the citation a catalogue message may carry — the spec section
 * it came from (`(FIN-104 §6)`) or a finding id from an internal audit (`(F39)`, `(C23)`) —
 * is dropped on the way into the module. The catalogue keeps it, because its reader has this
 * repository (`docs/contracts/README.md`, `docs/internal/35-spec-citation-scope.md` §1); the
 * module's reader has the package and cannot open a suite that is not published, so the
 * sentence they see carries the rule and no address. `error-messages-from-catalogue.test.js`
 * (L5) compares what a raise site prints with the catalogue's sentence minus exactly this.
 *
 * Usage: node framework/loomor/scripts/gen-errors.mjs [--check]
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
// Two layouts build the package: the monorepo / GitHub repo (catalogue at the repo
// root) and the standalone npm package folder (catalogue copied into the package).
const CATALOGUE_CANDIDATES = [
  join(HERE, '..', '..', '..', 'docs/contracts/errors.json'),
  join(HERE, '..', 'docs/contracts/errors.json'),
]
const CATALOGUE = CATALOGUE_CANDIDATES.find((file) => existsSync(file))
if (!CATALOGUE) {
  throw new Error(`gen-errors: errors.json not found in: ${CATALOGUE_CANDIDATES.join(', ')}`)
}
const TARGET = join(HERE, '..', 'src/compiler/errorCatalog.generated.ts')

const { codes } = JSON.parse(readFileSync(CATALOGUE, 'utf8'))

/**
 * The citation a shipping message does not carry.
 *
 * Removes an address a package consumer cannot follow: a spec section (`FIN-101 §3`,
 * `FIN-118 §2.2/§2.3/§7; FIN-105 §2`) or an internal finding id (`F39`, `C23`), whether the
 * whole parenthetical is the address or it sits inside a longer one (`(ctx.sandbox(name) —
 * FIN-123 §3)`) or in running text (`use a CSS property from FIN-118 §2.2, …`). A reference a
 * reader CAN open is left alone — `(RFC 6265 §4.1.1)`, the cookie standard, stays.
 *
 * Exported because the conformance lock compares the raised sentence with the catalogue's
 * through this same function: one rule, two readers.
 *
 * @param {string} message a catalogue message
 * @returns {string} the sentence as it ships
 */
export function stripCitation(message) {
  return String(message)
    // A parenthetical that OPENS with the address: "(FIN-104 §6)", "(F39)",
    // "(FIN-103 §2.2; project F20: …)" — the whole group goes, address and all.
    .replace(/\s*\((?:FIN-\d+|[FC]\d+)[^)]*\)/g, '')
    // An address that CLOSES a parenthetical carrying other text — "(ctx.sandbox(name) —
    // FIN-123 §3)", "rules — FIN-101 §3/§7)" — leaves the group it was attached to.
    .replace(/\s*(?:—|–|,|;)\s*FIN-\d+(?:\s*§\s*[0-9./]+)*\s*\)/g, ')')
    // An address in running text, with the preposition that belonged to it:
    // "use a CSS property from FIN-118 §2.2, a transform.* path".
    .replace(/\s*\b(?:from|see)\s+(?=FIN-\d+)/g, '')
    .replace(/FIN-\d+(?:\s*§\s*[0-9./]+)*/g, '')
    .replace(/\s+([.;,])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/** The module text for a catalogue. Deterministic: the staleness test compares bytes. @private */
function render(entries) {
  const sorted = [...entries].sort((a, b) => a.code.localeCompare(b.code))
  const built = sorted.filter((entry) => entry.builtInSource).map((entry) => entry.code)

  const lines = []
  lines.push('// GENERATED FILE — do not edit by hand.')
  lines.push('// Source: docs/contracts/errors.json')
  lines.push('// Generator: the package\'s own build step (`npm run build`)')
  lines.push('//')
  lines.push('// The catalogue is normative, and the published package ships `dist/` only, so the')
  lines.push('// JSON cannot be read at run time. Compiled here, a raise site can BUILD its message')
  lines.push('// from the contract instead of repeating the sentence.')
  lines.push('//')
  lines.push('// One transform: the address a catalogue message may carry — the section of the')
  lines.push('// normative suite it came from, or a finding id from an internal audit — is dropped.')
  lines.push('// The catalogue keeps it for its own reader, who has this repository; the sentence a')
  lines.push('// project prints carries the rule without it, because nobody who installs the')
  lines.push('// package can open a suite that is not published.')
  lines.push('')
  lines.push('/** One catalogued code. @public */')
  lines.push('export interface CatalogueEntry {')
  lines.push('  code: string')
  lines.push('  phase: string')
  lines.push('  severity: string')
  lines.push('  /** The message template; `{name}` placeholders are filled by `codedMessage`. */')
  lines.push('  message: string')
  lines.push('}')
  lines.push('')
  lines.push('/** Every catalogued code, by code. @public */')
  lines.push('export const CATALOGUE: Record<string, CatalogueEntry> = {')
  for (const entry of sorted) {
    const kept = {
      code: entry.code,
      phase: entry.phase,
      severity: entry.severity,
      // The catalogue's sentence minus the address its shipped reader cannot open.
      message: stripCitation(entry.message),
    }
    lines.push(`  ${JSON.stringify(entry.code)}: ${JSON.stringify(kept)},`)
  }
  lines.push('}')
  lines.push('')
  lines.push('/**')
  lines.push(' * The codes whose message is BUILT from this catalogue (`"builtInSource": true`).')
  lines.push(' *')
  lines.push(' * A code graduates one at a time: its raise sites stop carrying a sentence and call')
  lines.push(' * `codedMessage(code, params)`. The ratchet test refuses a literal message for any')
  lines.push(' * code on this list, so a graduated code cannot drift back.')
  lines.push(' * @public')
  lines.push(' */')
  lines.push(`export const BUILT_CODES: readonly string[] = ${JSON.stringify(built)}`)
  lines.push('')
  return lines.join('\n')
}

/**
 * Write the module, or compare it against what is on disk under `--check`.
 *
 * Behind a guard so the module can be imported: `stripCitation` is the conformance lock's
 * copy of the ONE transform, and importing the file must not rewrite the artefact the lock
 * is checking (`error-messages-from-catalogue.test.js` L5).
 * @private
 */
function main() {
  const expected = render(codes)

  if (process.argv.includes('--check')) {
    let actual = ''
    try {
      actual = readFileSync(TARGET, 'utf8')
    } catch {
      actual = ''
    }
    if (actual !== expected) {
      console.error(
        '[gen-errors] src/compiler/errorCatalog.generated.ts is stale — run ' +
          '`node framework/loomor/scripts/gen-errors.mjs` (the build does it for you)',
      )
      process.exit(1)
    }
    console.log(`[gen-errors] current — ${codes.length} codes`)
    process.exit(0)
  }

  writeFileSync(TARGET, expected, 'utf8')
  console.log(`[gen-errors] wrote ${codes.length} codes (${codes.filter((e) => e.builtInSource).length} built from the catalogue)`)
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) main()
