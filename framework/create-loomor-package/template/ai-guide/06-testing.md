# 06 — Testing what you built

The layers of a check: what each one proves, what it needs, what a red means, and how to add a test
that belongs. The framework is what you test *against*, and every layer here uses it from the
outside — the compiler entry, a DOM double, a served response, a browser you drive yourself.

| Layer | Runs in | Proves | Cost |
|---|---|---|---|
| compile | Node, no browser | the compiler accepts or refuses a shape, and what it emits | seconds |
| runtime | Node against a DOM double | the compiled module behaves: bindings, adopt, effects, teardown | seconds |
| served | `serve` plus a plain HTTP read | what a response carries: headers, the props script, the marker | seconds |
| browser | a real Chromium you drive | a real page renders, hydrates, navigates and survives a reload | minutes |
| measurement | one probe per claim | one number, before and after | seconds–minutes |

The rule that makes the set useful: **each layer answers a question the layer below cannot.** Do not
"cover" a hydration bug with a compile test, and do not chase a compiler regression with a browser.

---

**A project has its own gates**: `loomor doctor .` over the tree, `loomor build` before you ship, and
whatever checks you write against your own routes. A rule you cannot check is a rule you will break
silently, so write the same KINDS of check the framework's own do — a parity pass, a hydration sweep,
a smoke flow — against your pages.

## 1. The compiler and the runtime, in memory

The package's compiler entry (`loomor/compiler`) is an ordinary module: point it at a throwaway tree
or a source string and read what comes back — no dev server, no page, no browser. `scanProject`
answers "does the scan accept this tree", `compileIslandFile` answers "what module does this island
compile to", and the page renderer answers "what HTML does this page ship".

```bash
node --test "your-tests/**/*.test.js"     # your suite, in Node
node -e "const {compileIslandFile}=await import('loomor/compiler'); ..."   # one shape, right now
loomor doctor . --json                    # the tree's own verdict, no server
```

The three questions a compile check answers, in order: the generated module as a string (does the
shape I wrote exist), the code as a string for an `E_*` refusal (is the refusal legible), and the
manifest (`manifest.pages[...].islandNames` — what the page actually mounts, in document order).

Drive the compiled module against a **DOM double** you control: no server, no browser, and the same
node objects before and after the hydration call. What these lock, by area:

| Area | What it pins |
|---|---|
| grammar and validation | nesting, a key that is an expression, state keys, non-literal config, effect deps, script scope, form fields and slots |
| island settings and the marker rule | an authored child suppresses the server body, and the settings the marker carries agree with the island |
| SSR output | the server string: regions, text runs, error boundaries, routes the page ships |
| bridges | the write boundary and projection keys, propagation between evaluators, a build that refuses a synced front with no owner, a claimed endpoint that writes while an unclaimed bridge answers `404`, and the order both servers check the app's endpoints before the framework's record reads |
| errors and boundaries | a fallback that renders, an effect that throws, a boundary inside a branch |
| the CLI | the exit codes, the summary line and `--json` of `doctor`, and the dev server's own responses |

## 2. A real browser against your routes

Boot a server and drive a real Chromium yourself — the protocol is small enough that a page script,
a CDP call and an assertion is all a flow suite needs. Four passes are worth their cost:

| Pass | What it proves |
|---|---|
| hydration sweep | **every route** loads, every marker the MANIFEST declares mounts (`islandNames` is the expectation, so a page the manifest calls island-free must stay bare), with no console error and no broken resource |
| hydration parity | for every route, the no-JS markup equals the hydrated DOM, marker by marker — compared on TEXT with whitespace collapsed and as a SUBSET, never as an equal string: the server keeps the space between two inline elements and a client re-render does not (`سلجوقی تیموری` vs `سلجوقیتیموری`), so an unstripped compare calls every tagged list diverged; and a branch only the client resolves (an `<Await>` arm, an `isr` refresh) ADDS text, so the rule is "everything the SSR painted is still there", never "the two are the same length" |
| smoke | pages, controls, DOM changes and navigations across a front, including one end-to-end flow that survives a reload |
| flow suites | one file per user-visible flow: a filter, a form, a detail page, a checkout |

Two counts in a sweep's output are **not** decoration:

```
40 routes, 425 marker occurrences, 39 pages with an SSR body, 0 page errors, 0 broken resources
tab rebuilds: N   slow settles reloaded: M
```

- `tab rebuilds` > 0 / `slow settles` > 0 means the run was **rescued**, not clean. Report it as
  "green with N rescues", never as "green".
- `mounted=0` on one route is an entry/island bug; `mounted=0` on *every* route after some point is
  a lost execution context (rerun before believing it). A route the manifest declares island-free
  prints `markers= 0 mounted= 0` by design — there the failure is the other direction: the manifest
  says none and the DOM has one.

Narrow a failing sweep to one route or one flow, not by re-running everything: a suite you drive
yourself can take the routes from the command line, and a run that names the failing route in one
line is worth the ten lines that make it possible.

Two flaws a parity pass cannot see, both of which make it green:

- **A shared staleness.** Both sides read the same snapshot, so a page painted from a record the
  owner no longer has AGREES with itself. Add a RECORD pass: read the owner, compare the served
  bytes with it, and name the value that differs.
- **A value the server lost.** "Everything the server painted is still there" is the right compare,
  but a server that painted `حالت جاری:` where the client paints `حالت جاری: comfortable` is a
  PREFIX: the pass is green and the record's value is gone. Report both directions — a marker whose
  server text is EMPTY where the client has text is a client-only paint and must be reported too.

Measure a delivery fact on the artifact that delivers it: a `dev` page carries the dev server's own
client (`<script src="/__loomor/client.js">` plus its inline scripts), so "zero JS" cannot be
counted there — a genuinely zero-JS page reads as 2 scripts in `dev` and 0 on the built artifact.
Count on the built artifact or on a `serve` response, and name the artifact your number came from.

## 3. One measured claim at a time

Some claims cannot be asserted cheaply and some must be **measured** rather than assumed: a
propagation between two evaluators, a computed value on a synced bridge, batch behaviour, the cost of
a row, a bundle's bytes, a route's weight. Write one command per claim, print the numbers it asserts,
and keep it out of the suite that must stay fast.

A perf claim in a report needs a run before and after. "It should be faster" is not a measurement.

The trap: **a probe that cannot see its corpus measures nothing.** A measurement that scans a path
which has moved asserts on an empty set and prints a green number. Point every probe at one loader
that fails loudly when the corpus is missing, and let it name what it scanned.

## 4. The CLI's own gates, and the checks only a response can make

| Gate | Command | Red means |
|---|---|---|
| project health | `loomor doctor .` | a scan, wiring, compile or bridge-sync problem — no server needed |
| the build's gate | `loomor build` | a route the build refuses; `--no-gate` skips only the checks that need a server |
| records | `loomor snapshot --front <name> --base <origin>` | the record the owner serves and the file under `__data` disagree |
| served props | `curl -s <url>` and read the page's ONE `<script type="application/json" data-loomor-props>`: the marker's `data-loomor-id` must be a KEY of that map, with the values the page passed | the marker itself never carries props — that script is the carrier — so grepping the marker proves nothing, and an island that paints its defaults after hydration is a lookup that missed (11 §2.1, 05 §5) |
| served cache | `curl -sI <url>` twice, then once with `-H 'X-Loomor-Revalidate: true'` | the page is not `isr`/`ssg` (it answers `BYPASS`), or the state contradicts the mode: `x-loomor-cache` (`MISS`/`HIT`/`STALE`/`REVALIDATED`/`BYPASS`) plus `x-loomor-cache-age` is the proof, never the markup (01 §7d) |
| a route's real weight | `curl -s -o out.html -w "%{size_download}" <url>` then `gzip -9 -c out.html | wc -c`, per request the document makes | a number quoted from `runtime/*` alone: that is a FLOOR, not the page |

The cache is an assertion about RESPONSES, so test it the way a client sees it: the first request is
a `MISS`, the second a `HIT`, the header forces `REVALIDATED`, the TTL turns a `HIT` into `STALE`, and
`ssr`/`csr` never cache. Five requests, five assertions.

Three facts about the CLI's verdicts worth memorizing:

- `doctor` renders by default, and a page whose loader cannot answer here (a session, a backend that
  is not running) is a WARNING naming the route, not a failure; `--no-render` skips that pass where
  the tree must not be rendered at all (08 §3).
- Read a refusal before you interpret it: the code is the contract, the message is the fix, and a
  refusal with no `E_*` is itself a finding (05 §7).
- A name is compared spelling by spelling: a module path that resolves on a case-insensitive
  filesystem fails on Linux, which is how that drift survives a green local run.

## 5. Writing a check that belongs

| The change | The check |
|---|---|
| a compiler rule, a codegen shape, a runtime contract | a compile test: an in-memory island, an assertion on the emitted code or on a DOM double |
| a user-visible flow (clicks, navigation, reload) | a browser flow: boot a server, drive the route, assert on the DOM |
| a performance or budget claim | one probe that prints the numbers it asserts |
| what hydration does and does NOT write over an `ssr` island's server markup (the adoption boundary: static attribute and text bindings, and the `<For>` exception) | compile an island, tamper the server HTML, hydrate it against the DOM double; the dev-channel counterpart is the report that NAMES a disagreeing ref and writes nothing |
| a documentation invariant of your own | the one command that reads it, so a claim cannot drift past a green run |

Fixture rules — each of them a finding once:

1. **A fixture may invent copy, prices, thresholds. It may not invent ids, routes or shape.** The
   ids and the identities are the project's.
2. **`apps/<app>/__mocks/<id>.mock.js` must mirror `apps/<app>/__data/<id>.json`'s shape**, or dev
   hides a field the build shows (see 05 §6). A project with no backend starts its data life
   in `__mocks` (04 §2), and a test that boots the record instead proves nothing about the page dev
   serves.
3. **A mock is the file dev actually reads.** Editing `__data/` while `loomor dev` runs changes
   nothing for a bridge that has a fixture (05 §6). The switch is per bridge: to test a page against
   the real records, delete that one file (or set `dev.mocks: false` for the whole run).
4. **An assertion about a page must name that page.** A helper that reloads "the current route" after
   a navigation asserts about the wrong page (05 §6).
5. **A test may not measure the clock.** A bounded wait is real wall-clock time in a browser and an
   accident in a test: a client that polls for the runtime's pool and then wires itself means a test
   that sleeps is asserting that the MACHINE delivered its timers on schedule — on a loaded runner
   each one fires late, the lateness accumulates, and the assertion reads `0` for code that is
   correct. Either poll a CONDITION with a generous ceiling, or take the clock away:
   `t.mock.timers.enable({ apis: ['setTimeout'] })`, read the budget out of the code under test and
   `tick` it. A mocked tick fires one generation, so a poll chain is walked, not jumped. Then the
   assertion is about the behaviour, and §6's rule 4 stays true: no deadline had to be widened.

## 6. How to read a red run

1. **Read the first failure only.** Later ones are usually cascade.
2. **Classify it**: compile code (`E_COMPILE_*`) → your template; `mounted=0` → entry/wiring;
   parity mismatch → SSR/client divergence; `400` → the bridge write boundary; a lost browser target
   → your tooling (rerun once, then report with the counter).
3. **Reproduce smaller**: one route, one test file, or one island compiled in memory.
4. **Fix the cause.** Relaxing an assertion, skipping a test or widening a deadline is not a fix; if
   a deadline genuinely must change, say why in the report.
5. **Rerun only the affected check** after the fix, and report the exact command and result.
