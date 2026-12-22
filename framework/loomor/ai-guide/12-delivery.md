# 12 — The delivery contract

Every project ends the same way, and this chapter is that ending: what must be checked, when a check
becomes obligatory because of what you touched, which answers are rejections rather than taste, and
what the handoff has to contain. A brief says *what* to build; this says when it is **done** — and no
brief can lower it.

---

## 1. What "done" means

Done means the checks below were **run**, their real output is in the report, and every check that
could not run is written as `not run` with the reason. A green sentence with no command behind it is
not a result. If a project's own brief and this chapter disagree about what is required, this chapter
wins, and the disagreement is worth one line in the handoff.

---

## 2. Obligatory, in every project

| # | Check | Why it is not optional |
|---|---|---|
| 1 | `doctor` **after every slice**, not only at the end — and the verdict is the EXIT CODE (`0` clean / `1` problems), with `--json` when the numbers have to be data (02 §4.1) | a scan/wiring/compile failure is cheapest to read while you still remember the change; a from-scratch project collects three of them before its first page renders, and a gate read off the prose stops gating the moment the wording changes |
| 2 | the no-JS read of every route you touched (`curl` the URL and look for the content) | SSR is the product: a marker with children renders nothing and reports nothing |
| 3 | a parity pass over your routes — the server markup compared with the hydrated DOM, marker by marker, with whitespace collapsed and as a SUBSET (a client-resolved `<Await>` arm may add text; the server's text must all still be there) | the first client paint must equal the server paint; a client-only value in the first frame is invisible until this runs, while an equal-string compare fails on the space the server keeps between two inline elements (06 §2) |
| 4 | one click-through of every route with the console open | `console.error` and a failed request are the two failures no unit test sees |
| 5 | the project's build (`loomor build ...`), if it has one — **and the artifact gate GREEN without `--no-gate`**. A project that mixes `ssg` pages with pages declaring `data-loomor-mode="ssr"` is the case to watch: those pages are `optedOut` (the build says "serve them with `loomor serve`"), so a link to one must not read as a missing file. If the gate names them, the install predates the fix (09 row 109) — upgrade rather than disabling the gate, which is the one check this list exists to keep | dev fixtures can hide a record that the shipped data does not have, and `--no-gate` turns a deployable artifact into an unverified one |
| 6 | `git status` — only the project's own files changed | a change outside the tree (a patch inside the framework package) is code nobody can review |

Run 1 after each slice; 2–4 before you say "done"; 5–6 once at the end.

---

## 3. Conditional — obligatory when you touched what they cover

| You added or changed | Also check | The failure it catches |
|---|---|---|
| a bridge or a write | a WHOLE record lands and survives a reload; an undeclared key or a wrong top-level type is refused with a `400` naming the key; a record missing declared keys is kept and REPLACES the one before it (so a partial write is silent destruction, not an error) | a record no page can render, a key that vanishes without a word, or a write that never left the browser |
| a server-owned value (a service route) | the happy path **and** the refusal path (missing field, wrong content type, foreign origin) | a decision the client can author |
| a form | submit it empty, then invalid, then valid | an error that never reaches the user, or a record built from a refused submit. With `required` on a `<Field>` the EMPTY case is the browser's — nothing is created and no application error appears, so assert "nothing was created"; the app-level message is what the invalid case must show |
| a control a visitor can reach before its island has loaded | throttle the network (or act immediately on a cold page): a `submit`/`change` is held and replayed, a `click` is held only on a `preload="interaction"` marker — on every other preload it is LOST | an action that only works on the second try — the pre-hydration net holds a click only where the click is the tap that woke the island (08 §2, 03 R16) |
| a URL-seeded value (`urlProps`/`urlState`) | open that URL in a fresh tab, then reload it | a filter that works on click and forgets on reload |
| soft navigation (`data-loomor-navigation`) | click through the links: focus lands on `<main>`, and `preserve`/`permanent` marks hold — then navigate to a page that does NOT carry the preserved marker | a full page load, or an island that resets: `preserve` survives only into a destination with the same name + ordinal (08 §2, 03 R8) |
| a page mode other than `ssr` (`ssg`/`isr`/`csr`) | that mode's own consequence: `isr` needs a positive `ttl`, and a built page must not need a server. For a value on an `isr`/served page: write the record, cross the TTL, then read BOTH the raw HTML and the hydrated value | a page that only looks right in dev, and two observers "disagreeing" about freshness when they answer different questions — the HTML prints the boot read, the hydrated island reads the live record (08 §2/§3) |
| a cached page (`isr`/`ssg`) | `curl -sI` twice, then once with `-H 'X-Loomor-Revalidate: true'`: `x-loomor-cache` must report `MISS` → `HIT` → `REVALIDATED`, and `BYPASS` means the page is not actually cached | a cache that exists only in the template — the mode is a response fact (01 §7d) |
| an `isr` page with a client refresh | write the id's record (or press the refresh control), then watch the boundary and `x-loomor-cache`: only changed islands re-mount, `loomor:island-revalidated` fires once per boundary, and state kept in a bridge survives | patching by hand, a page that is not `isr` so nothing refreshes, or local state silently reset (03 R21) |
| a deployment with more than one process | declare `bridgeEvents` under every command that boots it, then write on instance A and watch a page connected to B | the silent single-process default: every instance healthy, no frame crossing (01 §6) |
| a link to another front | open it in `dev` AND in a build: the dev click must land on the loopback port, the built href on `fronts.<name>.origin` — then change that front's `origin` in the config and check both halves follow the published map rather than a copy | a deployed origin dev cannot reach, `/admin/...` on that front's own host, or an address copied into app code that no longer follows `fronts` (03 R22) |
| a motion | switch to no-JS, then rebuild the list and ISR-patch the island: the timeline never outlives its element, and a route entrance does not start on mount (`strategy="skip"` — the trigger it names still fires on a later transition) | an animation on a removed node, or an entrance that replays on every load (03 R23) |
| the site's own URL list (`/sitemap.xml`) | read it from `dev`, from `serve` and from the build output: one document, one origin, and the routes `sitemap.exclude` names missing from all three | a served origin that 404s a URL its own artifact contains, or two lists that disagree — the tree cannot fix that one, because `build` overwrites a hand-written `public/sitemap.xml` and `dev` never reads it (09 row 216) |
| a `host-of` pair | break the slot name once and watch the boot refuse it (`E_HOST_SLOT_MISSING`), then load the page: the child's marker sits inside the host's region, once, destroying the host tears it down, and the host's own hydration leaves a child that already painted its rows alone (both orders) | a child that renders twice, a region that stays empty, or a typo accepted (03 R24) |
| a list that grows (`loadMore`, a feed) | Back from a detail page: the same offset and the same window, with no `?page` in the address; then a reload | depth kept in island state (forgotten), a double append from two observers, or an observer left watching a detached sentinel (03 R19/R20) |
| a second front (`fronts`) | `doctor`, then a build of **each** front, every cross-front link, and the shared-record flow driven on ONE origin | a page published by no front, a link that 404s on the other origin, or a cross-front flow that only ever worked because one dev process was serving both |
| an async block (`<Await>`, a fetch in a handler) | the loading, the empty and the error state — not only the happy one; with JS off, the `#pending` arm IS the page | a spinner that never resolves into a message, or a `#pending` arm with a different layout (03 R27) |
| a region the visitor can fail into (a chart, a widget, a library) | throw once inside it: the `<ErrorBoundary>` shows its arm, the rest of the island keeps working, and the failure is reported once (03 R26) | a boundary inside a loop/branch, or an arm nobody can reach |
| an optimistic write or a list on a bridge | make the write fail: the value rolls back, the error reaches the caller, and the list is the previous one — then two quick writes in one `batch` land as one commit (03 R25) | a rollback that forgot one key, or a helper used to pace a binding |
| an image or a library that owns the DOM | the no-JS read of the page, the `?w=` ladder the deployment really serves, and the library's `dispose` running on unmount (03 R28, R31) | a ladder nothing serves, a capsule nothing disposes |
| a shared cabin or slot | it is rendered by **two** consumers with different data | props that only work in the first caller |
| a refusal path (a service's `false`/`400`, a boundary refusal) | the read AFTER it: the record is unchanged, and the next paint shows that | a UI that re-aligned itself to a write the server never kept |
| a record two panels share (support + admin, buyer + its badge) | drive the SAME record from two tabs and read it back | drift: two copies of one entity, each painting a different value |
| a value the browser is supposed to remember (a draft, a filter, a choice) | which paint supplies it, with the reload between them — and, for a draft that must survive a NAVIGATION, which of the three shapes supplies it (stay on the page, write it to the owner, or the URL; 03 R17) | `persist.storage` is planned (08 §2): a reload re-seeds from the URL or from the owner, never from the client — and an island's state does not cross a navigation even with `preserve` (03 R8) |
| language, direction or dark mode | the no-JS read of the same page in each spelling the project declares | a runtime language/theme switch: the runtime writes neither `lang` nor `dir`, and no client store remembers a choice (01 §7a) |
| a suggestion box or a type-ahead | watch the network while typing a multi-character query | a request per keystroke, which is a second data source (03 R2) |
| a page-level `<script>` tag, or a shared `.js` unit | `doctor`, then read the generated manifest for that tag | a second registration path nothing tracks (01 §1c) |
| a Service Worker or an offline shell | let the worker take control of a page, then rebuild (or upgrade the framework) and reload WITH that control: the document may come from the cache, the modules must come from the server. Also `curl -s <origin>/sw.js | head -3`: the cache name it serves must carry a build id, and it must move when the entry or a precached asset changes | a stale runtime under a fixed URL — the page `curl` shows is fine while the browser reports `The requested module '/runtime/X.js' does not provide an export named ...` and an island never mounts. Cache the document, a font, an icon; keep `/runtime/*`, `/islands/*` and `*.mjs` out of cache-first, and give the cache a name the build bumps. Declaring it (`serviceWorker: { entry, cacheName }`) over a `.loomor` entry is what makes that name move: an undeclared worker is a static file the build re-copies, so it keeps whatever name its author typed, and an entry the build cannot read or stamp is refused rather than copied (03 R33, 05 §6) |
| a page-weight budget, or any number you quote as "the page weighs" | measure it the way the browser does, from its resource entries on a real load of the route: the route's own bundle, each island's module, the modules THOSE import, and the framework's navigation module on a page that navigates — then compare against the budget | a budget that passes while pages are over it: `runtime/*` plus the page module is a FLOOR, not the page, and one project's routes were 55–97 KiB heavier than that floor at every route (08 §3, 09 row 147) |
| a compression/weight ceiling ("the HTML must stay under 170 KB") | measure the number the ceiling is about: `curl -s -o out.html -w "%{size_download}" URL` on the DEPLOYED host, then `gzip -9 -c out.html | wc -c` — and for a whole ROUTE (the document plus every module it loads) apply the same pair to each request the document makes | a ceiling nobody is measuring: `loomor serve` and `loomor dev` answer `content-encoding: identity`, so the 456 KB document one field project shipped per route read as "over budget" while its gzip was 21 KB — a framework server is not the edge, and an uncompressed number is not the number a budget names (one field project). The same trap one level down: `runtime/*` plus the page module is a FLOOR, not the page, so a route is measured by crawling the graph (row above). Since 1.132 the framework's OWN graph is at least shipped COMPACTED by `build` and `serve` (`/runtime/**` + `/utils/**`: 487.4 KB raw / 153.6 KB gzip → 173.8 / 55.5), which is why the uncompressed route total dropped by roughly the same amount without the host changing — the compression itself is still the edge's job |
| a font the page `preload`s | `<link rel="preload" as="font" type="font/woff2" href=".../x.woff2" crossorigin>` — `crossorigin` is REQUIRED, same-origin included; then reload with the console open and count the font request | the browser fetches the font TWICE on the first visit: a font request is always CORS-mode, so a preload without `crossorigin` fills a different cache key, is reported as "A preload ... is found, but is not used because the request credentials mode does not match", and the attribute-free version measured 111 KB re-downloaded per first visit on one field project |
| response headers for the module URLs (`/runtime/*`, `/islands/*`, `feature.entry.js`) | `curl -sI` one of each after a deploy: `cache-control` must ask the browser to revalidate, and a hashed filename (or a versioned directory) is the only thing that may be `immutable` | a CDN or browser pinning the OLD runtime or entry under a URL the next build overwrites — the same failure a cache-first worker causes, one layer up |

---

## 4. Rejections, not taste

Each of these is a second mechanism where the framework has exactly one, or a shortcut past a rule
stated in [01-contract.md](01-contract.md). Any one of them is a "stop and reconsider":

1. an island marker with an authored child (a skeleton, a spinner) — SSR switches off silently;
2. `key` from the row index, or mutating a list in place instead of assigning a new array;
3. creating a bridge inside an island, or reading one without declaring it;
4. a partial write to a synced bridge (only some declared keys in one `set`) — it is not refused, it
   quietly deletes the keys you left out;
5. writing a derived (`projection`) key;
6. a hand-written `mount`, a listener on `document`, or a second store to work around a bridge;
7. reading a clock, a random value or `window` in the first render;
8. a value taken from today's date for a field that must be stable;
9. an island nested in control flow, inside another island, a cabin or a slot;
10. choosing `csr` to escape the SSR requirements — the mode is legitimate for a page that is
    genuinely client-only; using it to cover a page that should render is a lie the parity pass
    catches;
11. trusting the UI that a write landed — local state is applied before the transport answers, so a
    record that never left the browser looks exactly like one that did; READ the outcome
    (`writeStatus()` / `onWriteStatus(fn)`, 01 §6) and read the record back (`GET /api/bridges/:ns`)
    in the flow that claims it;
12. "I'll relax the assertion, the behaviour is close enough" — repairing a check instead of the
    cause is the one change that is always wrong;
13. a page-level `<script>` tag for behaviour, or a plain `.js`/`.ts` file used as an interactive
    unit — the scan mounts four kinds of source, and a second registration path on the page is the
    one thing this architecture cannot have (01 §1c);
14. a `<Script>` top-level name read by `config` — `E_COMPILE_SCRIPT_SCOPE`; the helper goes inside
    `methods` and is called as `c.methods.x(...)` (01 §4a);
15. a runtime language, direction or theme switch — one language and one direction per deployment,
    and a choice the visitor makes has no store to live in (01 §7a, 08 §2);
16. a request per keystroke behind a suggestion box — the page already holds the rows, and a second
    source disagrees with the record the server painted (03 R2);
17. a second writer for a record that already has a home — two writers is how two truths drift
    apart (01 §6 rules 9–11);
18. an island config ASSEMBLED rather than written — `defineIsland(cfg)`, `defineIsland(factory(...))`,
    `export default cfg` or a spread of a base object. The compiler never runs author code: before
    1.129 it read such a config as EMPTY (no state, no declared bridges, no handlers) while `build`
    and `doctor` stayed green, and the PAGE's bridge manifest still expected the ids the source text
    mentioned. It is `E_COMPILE_CONFIG_NOT_LITERAL` now — write the object where `defineIsland` is
    called (01 §4, 05 §1, 09 row 232).

---

## 5. The handoff

A report is read by someone who was not there. These sections, in this order — an empty one is a
claim that there was nothing to say:

```md
## What was built      one line per file, with its role (page / island / bridge / cabin / style / config)
## The map             | route | page | islands | data it reads |
## Data homes          | id | file | keys | derived keys | durability/persist |
## Decisions           one line each, with the reason, for everything the brief left open
## Checks              | # | command | the real output, with its counters |
## Guide compliance    which chapters were used, and which rule was applied where
## Limitations         what could not be verified (a check that would not run, a runtime that lacks
                       a planned feature) — with what a reader must assume instead
```

**There is no "conflicts and gaps" section, because there is no acceptable conflict.** A place where the
guide and the tree disagreed, or where the guide answered nothing and you had to guess, is a defect
that the same change fixes: correct the guide (or the core doc or spec it came from) when the tree is
right, and the code when the spec is. Writing it down instead is how the next reader learns the same
wrong thing — see 05 §7 for the three-way test.

**Limitations is the section that matters most, and it is not the same thing.** It names what was not
verified and what a reader should assume, not what you left inconsistent.
