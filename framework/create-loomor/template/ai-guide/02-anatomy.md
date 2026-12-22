# 02 — Anatomy: where a file goes

A Loomor project is **discovered, not registered**. There is no router file, no registry, no
`app.js`. The folder a file sits in *is* its route, its id and its owner. Getting this wrong is
the most common reason a model's work "does nothing": the code is fine and nothing scans it.

---

## 1. The tree

```
<project root>/                 loomor.config.js + package.json + node_modules live HERE
  AGENTS.md                     entry file for AI models (points at ai-guide/)
  ai-guide/                     the model guide: README.md + numbered chapters
  apps/
    <front>/                    one audience: shop, staff, vendors, …
      features/<feature>/
        pages/*.html            routes
        islands/*.island.loomor page-local islands
        bridges/<id>.bridge.js  a bridge only this feature reads
        services/*.service.js   calls to the outside world
        logic/*.js              pure helpers
      shared/                   THIS tree's shell: islands/layout/logic/assets
      __data/<id>.json          this app's RECORDS — the snapshot every mode boots
      __mocks/<id>.mock.js      this app's dev fixtures (same shape, dev-only)
      public/                   the ONLY static folder: served at / and copied by build
  shared/                       this front's own chrome: islands, cabins, layout,
                                styles, fonts (no folder is shared between fronts)
    package.json                loomor: { api: 2, bridges, cabins, islands, layout, assets }
    loomor/
      bridges/<domain>/<id>.bridge.js
      cabins/<Name>/<Name>.cabin.loomor
      islands/<Name>.island.loomor
      layout/  public/
  .loomor/                      generated: manifest.json, bridges.json — never edit
```

**A static folder belongs to the APP TREE.** `apps/<app>/public/` is the one folder a front
serves at `/` and `build` copies — for a one-front project with no `fronts` key too, where the
single app is derived from the tree. A `public/` at the project root is REFUSED by the scan,
because no front serves or copies it: the same invisible failure as a `.js` file that hydrates
nothing. `fronts.<name>.public` may name a different folder (the root included, if that is
really what you mean), and then it is served and copied like the app's own.

Three questions decide the folder:

| Question | Answer |
|---|---|
| Is it markup reused by more than one feature **of the same front**? | `apps/<front>/shared/islands/` |
| Is it markup reused by **several fronts**? | a mounted package, listed in that package's `loomor.cabins` |
| Does a **shared** piece of markup need a bridge? | it is not a cabin — make it a package island (`loomor.islands`), or an island in the app shell that owns it |

Rules that follow from that:

- **A cabin** is markup + props, inlined at compile time. No state, no lifecycle, no bridge import,
  no `emit()`. Interaction reaches the hosting island's handler. **A cabin is inlined by NAME from
the tree that uses it**, so "shared across fronts" is N copies and N cache stamps: editing
  `apps/<front>/shared/cabins/Pill/Pill.cabin.loomor` invalidates that front's pages and nothing else —
  the admin front's copy stays as it was until its own file changes. The one-file kit for several fronts is
  a mounted package (`loomor.cabins`), not a copied cabin.
- **A shell bridge** travels in a mounted package's `loomor.bridges`, or in the app that owns it
  (`apps/<front>/shared/bridges/`); a feature-private one lives in
  `apps/<front>/features/<f>/bridges/`. The same id must not exist twice — the scan fails.
- **A service** is where `fetch` lives. An island that talks to the network directly is a bug:
  the smoke gate and the serve boundary both assume the service is the seam.
- **What an island's `<Script>` may import, and from where.** A RELATIVE import of the island's own code
  is inlined for the SSR pass, so a `computed` may call it — and it must stay inside the
  island's owner (its feature, or the tree's `shared/`), or the scan refuses it. The module
  it reaches must be PLAIN ES MODULE code: named exports, no `export default`, no re-export, and **no
  bare npm import inside it**. That last one is the trap a bridge file sets: a `.bridge.js` imports
  `loomor/runtime/...` by package name, so an island that pulls a helper OUT of a bridge cannot be
  server-rendered — the scan now refuses it at build (the message says so, and the fix is to move the
  pure helper into a plain module beside the island, e.g. `logic/`), instead of the first request
  answering `500` with a message that named the bridge file and not the island that imported it
  (2026-11-16).
- **The record folder is DERIVED, never declared.** A record belongs to an app:
  `apps/<app>/__data/<bridgeId>.json` is the snapshot every mode boots, and
  `apps/<app>/__mocks/<bridgeId>.mock.js` is its dev-only fixture. No key names either folder: a
  project-level `data`/`mocks` and a `fronts.<name>.data` are refused with the derived path in the
  message. A front's key list is `root`, `routes`, `features`, `origin`, `port`, `outDir`, `public`,
  `session` and `serviceWorker` — plus `mocks`, which moves THAT front's fixture folder (a test on a
  volume is the case it serves); it never moves the record folder. Two apps without a `fronts` declaration is a config
  error, because there would be no single app to name. `__data`/`__mocks` are reserved names: the
  scan never reads them as a tree, they are closed to the URL space, and they are not copied to
  `dist/`. `/shared/**` and `/features/**` answer EVERY file under a tree, so a record folder kept
  inside one was readable at its own URL — `/shared/data/<bridgeId>.json` in the spelling of that
  time, `/shared/__data/...` today — measured `200` with the record body in `dev` and in `serve`
  before the guard existed; it is a `404` now, while `/api/bridges/<id>` still returns the record and
  every other file in that tree still serves.
- **`apps/<app>/__data/<bridgeId>.json` is the product.** `loomor build` prerenders from it and
  `loomor serve` boots from it. It is not a dev seed: `loomor snapshot --front <name>` writes it from
  the backend, `--all` resolves every app's folder, and nothing hand-edits it. A record belongs to the
  front that boots it, so a run writes it only into the folders whose own registry declares that id —
  and a bridge no folder of the run boots is skipped BEFORE its read, because asking a front's server
  for a bridge its own tree never declared can only answer `404`, which is no finding about a record.
  **On the server such a home has no SNAPSHOT**, so the first paint reads the declared `state`, not a
  record — see [03](03-recipes.md) R3 for the rule that keeps that paint identical to the client's.
- **`record: 'none'` is how a home says it has no file.** A session is the CALLER's state,
  so `session.json` would be one visitor's profile published to every reader — and baked into every
  built page. The bridge declares it (`createBridge('session', { record: 'none', … })`), the model
  drops the file before any bridge sees it (dev, serve and build alike), `snapshot` skips the id, and
  `doctor` reports a stray file as `record-forbidden`. A dev mock still works: a fixture is explicit
  and dev-only. A reference app's three `session` bridges declare it.
- **`apps/<app>/__mocks/<bridgeId>.mock.js` is the dev ladder.** `loomor dev` prefers it while it
  runs; `build`/`serve` never open the folder. A field missing from a mock is a field your island
  will not see in dev even though the JSON has it.
- **A credential never lives in a home, and `read` says who may fetch the record.** Every
  bridge's record is served by the framework at `GET /api/bridges/<namespace>` and
  `GET /api/<bridgeId>`; `read` — `same-origin` (the default) | `public` | `owner` — is the one
  declaration that controls that answer, and the origin allowlist on WRITES does not reach a read.
  Accounts, API keys, signing secrets and password hashes belong in the app's backend (a file, a
  service, an environment variable the server reads), never in `state`: a bridge is a record, and a
  record is readable. `doctor` reports a credential-shaped key as `credential-in-record` — a warning,
  never a refusal — and reads both the declaration and the shipped `__data/<id>.json`, because a key
  the schema never names can still travel in the file. The contract itself is [01](01-contract.md) §6.
  The ladder is PER BRIDGE, not per folder: a fixture replaces the record of its OWN id only, so a
  bridge with no fixture beside its siblings' fixtures still boots its `__data` file. And the first
  data file a project with no backend writes belongs here — a new project that only writes `__data`
  has no fixture layer, and a published project moves the other way (`snapshot` refreshes `__data`,
  `dev.mocks: false` boots it; 04 §2).
- **Styling has no build step.** With no `dev.tailwind` declared, put a plain stylesheet in the
  app's `public/` folder (`apps/<app>/public/`) and link it as `/app.css`: that folder is copied to the artifact root, so
  the same URL works in `dev`, `serve` and a static host. A package's declared `loomor.assets` is
  served at `/vendor/<package>/<path>` instead. Nothing else to configure — and nothing to install
  (README rule 11).

---

## 2. Routing

| File | Route |
|---|---|
| `features/home/pages/index.html` | `/` (when `routing.base = 'home'`) |
| `features/cart/pages/index.html` | `/cart` |
| `features/catalog/pages/products.html` | `/catalog/products` |
| `features/catalog/pages/category/[slug].html` | `/catalog/category/:slug` |

**One `[param]` is ONE path segment; `[...rest]` is a CATCH-ALL.** `category/[slug].html` answers
`/catalog/category/books` and not `/catalog/category/books/fiction` — for a variable depth, name the
page `[...rest]/index.html` instead: `docs/[...rest]/index.html` becomes the route `/docs/...rest`,
which answers `/docs` (with `rest === ''`), `/docs/guide` and `/docs/a/b` (with `rest === 'a/b'`), and
the value arrives as the ordinary route prop `props.rest`. The bracket grammar is closed: only
`[param]` and `[...rest]` are route syntax. A segment such as `[[id]]` is rejected during scan, not
published as a literal route; optional route parameters are not supported. Use two explicit pages or
one catch-all and make the optional choice in the page/loader. Three rules come with it:

- **A catch-all is the LAST segment of its route.** `docs/[...rest]/intro.html` is REFUSED when the
  route is minted ("only the LAST segment may be one") instead of becoming a page no request can reach —
  that refusal is what the earlier spelling produced in silence (09 row 174).
- **A literal route keeps its own URL.** A catch-all is asked LAST, in `dev`, in `serve` and in the
  generated entry's bundle table, so `docs/guide.html` is still served by `/docs/guide` while the
  catch-all takes every other `/docs/...` URL (a catch-all that sorted among the literal rows would
  have swallowed the sibling).
- **A SECOND catch-all over one prefix takes the first one's whole surface.** The score prefers the
  longer pattern, so `docs/:version/[...rest]/index.html` outranks `docs/[...rest]/index.html` and
  answers `/docs/12` (one segment is the version, `rest` is empty), `/docs/a/b` and `/docs/zzz`
  alike — the older catch-all is left with its bare root `/docs` only. Add a catch-all under an
  existing one only when you mean to move that whole surface, not to add one URL to it.

`props.rest` is a STRING of the remaining path segments joined by `/` (each one decoded, `/` between
them), because that is what a docs or slug page looks up; split it when you want the parts.

The default rule is mechanical: a feature owns its URL prefix, `index.html` is the route of its
folder. `routing.routes` bends the exceptions, keyed by `<feature>/pages/<file>`. Its target uses
the same closed bracket grammar: `[param]` and `[...rest]` are converted to the manifest's
`:param` and `...rest`; malformed, optional-looking, or embedded brackets are refused, and a
catch-all must still be the last target segment:

```js
routing: {
  base: 'home',
  routes: {
    'catalog/pages/products.html': '/products',
    'catalog/pages/category/[slug].html': '/category/[slug]',
  },
}
```

**`routing.routes` is the PROJECT's table, and one front's checkout DEFERS the keys it cannot
resolve.** One table serves the whole fleet, so its keys name pages of any app — correct in the
repository, unresolvable on a server carrying one front's tree. Under `--hosted-only --front <name>`
an entry whose page is not in this checkout is deferred instead of failing the scan (the same
checkout WITHOUT the flag, or a project with no sibling app tree, still refuses the typo — that
refusal is what catches a half-deployed tree), and a deferral is never silent: `doctor` files each
one as a `deferred-route-rule` warning naming the entry and the key, and `fronts` lists them under
`routing`. What it costs: the typo this table otherwise catches is caught on the complete checkout
(CI, a full clone), not on the server that carries one tree; and a deferred key must still spell its
target absolutely, because `/sitemap` versus `sitemap` is a grammar mistake in every deployment.

Only `.html` under `pages/` becomes a route, and the route strips **exactly** `.html` — nothing
else. So `catalog/pages/orders.page.html` is `/catalog/orders.page`, not `/catalog/orders`: `.page`
is a leftover of the `.page` → `.html` migration and it leaks into the URL. Name the page
`orders.html`, and its server loader `orders.page.data.ts` — the loader is looked up by stem, never by
the route's spelling.

**The loader has two spellings, and only one of them is a file.** The sibling above is the default; a page may also NAME a loader it shares with other pages — `<body data-loomor-pagedata="identity#loadIdentity">` resolves in the app’s `shared/pageData/` folder, so one server rule is one module rather than a three-line re-export beside every page (03 R36). The declaration takes a LIST — `<body data-loomor-pagedata="identity,sales#loadSales">` starts both together (they are concurrent) and merges their objects one level deep, later winning — so “who is asking” and “what this page shows” can be two owners (03 R39). A name nothing resolves is `E_COMPILE_PAGE_DATA_TARGET`, and a page with BOTH a name and a sibling file is `E_COMPILE_PAGE_DATA_DUPLICATE`. The attribute is one word (`pagedata`), written like the folder it resolves in; 1.100 spelled it `data-loomor-page-data` and that spelling is refused by name (`E_COMPILE_PAGE_DATA_RENAMED`).

**A loader can also answer the REQUEST instead of returning data.** `throw redirect('/login')` answers a 3xx with a `location` and no page; `throw error(404, 'no such order')` answers that status: the front’s own 404 page for a `404` in `dev` and `serve` alike, the front’s own page NAMED for the code when it ships one (`pages/500.html` for `error(500)`), and this origin’s generic page (carrying the code) only when it authors none — with the loader’s reason printed on that generic page in `dev`, and kept in the log in either server. A `set-cookie` the loader declared rides that refusal, because clearing a dead session and then saying `401` is one answer (03 R40). Both are thrown (not returned) because a return value is data, and both are refused by `loomor build` with `E_PAGE_DATA_REDIRECT` / `E_PAGE_DATA_ERROR`, since a built page is a FILE and cannot redirect or refuse; the fix the message names is `data-loomor-mode="ssr"` (03 R40). The values it may RETURN are JSON plus `Date`, `Map`, `Set` and `URL`, which travel to the client as themselves instead of as server-formatted strings (03 R39).

**A loader is not a gate, and a layout owns no data.** Every declared loader runs even when a sibling throws `redirect()`/`error()` — they start together — so the contract is a read, and a side effect belongs to a service instead. Shared data is a NAMED loader in `shared/pageData/` that each page declares, not an inheritance from `data-loomor-head/header/footer`: a `*.layout.data.*` file is refused at scan (`E_COMPILE_LAYOUT_DATA`) rather than sitting inert beside a page (03 R39).

A scan that finds **no** page is logged as an error and the dev server still starts
(the dev server's own not-found handler), so an empty `pages/` folder looks alive and 404s every URL.

**A page is plain HTML; `{{ … }}` is substituted only inside an `<Island>`.** The page file is the
shell: its `<div data-loomor-island="X"></div>` markers are replaced, and nothing else in the
document is touched — `{{ props.title }}` or `{{ page.orders.length }}` written between two markers
ships as those literal characters, with no error and no warning (measured: the first page a project
writes renders its mustache text). That silence is deliberate, unlike the TAG rule below: `{{ }}` is
ordinary text, and a page legitimately carries it in a `<code>`/`<pre>` sample — every one of the 142
occurrences of `{{` across a reference app's 193 page files (`git ls-files '*/pages/*.html'`) is a
documented example, none outside a `<code>`/`<pre>` — while a catalogue tag NAME is
syntax only the compiler owns. A value a page shows comes from an island on that page: declare it,
read it there, and let the island paint it (route params and page data reach islands as props).

**The compiler's own markup is the other half of that, and there it is refused rather than silent.**
Nothing parses a page as a template, so a catalogue tag written in one ships to the browser as those
literal characters: `<Form native action="/x" method="post">` arrives with its tag and its attributes,
`<Field>` is an unknown element rather than an input, and `<If>`/`<For>` never branch — measured, a
project's first attempt at R6's no-JS form reached the browser verbatim while the scan, the build and
`doctor` all stayed green. An island's **`<Script>` block** is the same mistake with a louder end: the
browser runs a page's `<Script>` as a plain classic script (HTML matches tag names case-insensitively)
and the console shows `ReferenceError: defineIsland is not defined` — measured in a browser, with every
command green. Both are one scan refusal (`E_COMPILE_MISPLACED_TAG`, naming the page file, every tag it
wrote and its line): write the marker in the page and the tag or block inside the island it mounts, or
write HTML. **`<Style>` is NOT part of this** — a page's `<Style>` is CSS the browser honours (measured),
so it keeps working. Prose is not markup either: an HTML comment, a lowercase `<script>`/`<style>` body
and sample text escaped as `&lt;Form&gt;` are read as text and are not findings. The rule is EVERY
reader's, not the tag and block readers' alone: a comment that names a layout region
(`data-loomor-header`), a marker (`data-loomor-island`), a head entry (`<meta>`/`<title>`), a
`<Fragment>` boundary, a page mode (`body data-loomor-mode`) or an entry `<script
src="/features/…">` neither becomes one nor hides the real one — each of those readers takes a comment for its subject and fails its own way (a 500 on a
balanced page, a render refused for an island nobody mounts, a head entry written from prose, a
layout-mounted island dropped from the page's island list). Locked by the layout-sharing and
page-marker conformance rows (09 row 213).

**Every name in the template grammar is EXACT.** The catalogue tags (`<If>`, `<For>`, `<Form>`,
`<Field>`, `<Image>`, …) and the file blocks (`<Island>`, `<Cabin>`, `<Template>`, `<Script>`,
`<Style>`) are read character by character: `<IF>`, `<iF>` and `<script>` are not them, and they are
REFUSED with the spelling the catalogue has (`E_COMPILE_UNKNOWN_TAG`, "…the catalogue has
`'<If>'`", or `<script> is not one of the file's blocks … this one is <Script>`). An all-lowercase
spelling is AUTHOR HTML by the catalogue's own rule, so it still COMPILES — with a warning that
names the tag it may have meant (`W_COMPILE_TAG_CASE`). Both halves matter because the silence used
to be total: the lowercase spelling of a tag shipped as an inert unknown element, and a lowercase
`<script>` in a `.loomor` file dropped the island's whole config — the module compiled with none of
the state or handlers, and every command stayed green. The exception is author HTML: `<form>`,
`<template>`, `<slot>`, `<text>`, `<image>` and `<html>` are real elements, so their lowercase
spelling is markup with no finding at all (`<form method="get" action="/search">` is R6's GET
shape); a `.loomor` file has none of them as blocks, so there the lowercase spelling is the miss.

**Route params arrive as props, not through a global.** `renderPageHTML` merges `{ ...params, ...pageData }`
into **every** island on the page before the marker's own props, so `/catalog/category/[slug]` hands
each island `props.slug` — declare it (`props: { slug: 'string' }`) and read `props.slug` in the
template; the same object reaches the client in the page props script, so both sides agree.

**A page with NO marker has ONE channel, and it is a layout region.** Page data and route params are
merged into MARKERS, so a zero-JS surface (`ssg`, no island, no entry tag) shows what its author
wrote — with one exception: a shared layout's ROOT is server-rendered and never hydrates, so it is
reached with the same values (`renderPageHTML` passes its `params` and `pageData` to
`applyLayouts`). A `[...rest]` page can therefore print the rest of its own path with no module at
all:

```
<footer data-loomor-footer="docsTrail"></footer>          ← the page, 0 scripts
<Fragment><p>/docs/{{ props.rest }}</p></Fragment>        ← shared/layout/docsTrail.island.loomor
```

The merge order is the island's — route params < page data < the `data-loomor-props` written on the
region tag — so an author prop still wins. What is NOT available: a record value. A bridge is read by
a MARKER, and adding a marker to get one costs the page its entry tag and its "zero JS" claim. The
choice is real and belongs in the plan: an authored index, a record-driven page that ships
JavaScript, or a server-rendered shell line.

`urlProps` / `urlState` are a different thing: they seed **query-string** values (`/search?q=…`) and
read `url.searchParams` only — a `[param]` segment is not in the query, so `urlProps: { id: 'id' }`
resolves to `undefined` on `/tasks/t1`. One more asymmetry to know before you reach for `urlState`:
its seed is server-only (the SSR pass), so a value the first client paint must also show has to be
read in `init` as well — see [05-failures.md](05-failures.md) §5.

**A `[param]` page is a route, not a file.** `features/catalog/pages/category/[slug].html` becomes the
pattern `/catalog/category/:slug`: every URL it matches is rendered per request by `loomor dev` and
`loomor serve`, and it is the page's own markup that decides what it shows (read `props.slug`, then a
guard for the id nobody has, 03 R2). A **build** cannot prerender it — the pattern has no single
output and the tree declares no param source — so `loomor build` reports it as not prerendered and
writes no file for it. That is not a broken page: it is a page whose URLs exist only where a server
renders them, which is what its static host needs a fallback route for.

**A page ends with its feature's entry script** — `<script type="module"
src="/features/<f>/<f>.entry.js"></script>`. The tag is yours to write; the file is generated from
the manifest and must not be created ([01-contract.md](01-contract.md) §1b).

**Every front authors its own not-found page.** `pages/404.html` is the route rendered with status
`404` for a URL no page claims: `dev.notFound` names it (`/404` when the project declares none),
and `dev` and `serve` use the same resolver and renderer
(the config loader, the static server and the dev server). Each front serves its OWN — a shared 404
would carry that page's islands and bridges onto a front that never declared them
(the front scanner), and a missing one degrades to a plain-text line. An `error(404)` from any
other page uses this same authored answer; if the not-found page's own loader refuses with `404`,
the server stops there instead of rendering it recursively (dev shows the diagnostic; serve answers
plain 404 text). A static build writes the rendered
page at `dist/404.html` too, the fallback name static hosts request for unknown URLs; if the tree
has no not-found page, it does not invent one. It is a page like any other: empty markers, real
content, and a way back.

---

## 3. Config (`loomor.config.js`)

The keys a project actually sets, and what each one owns:

| Key | What it owns |
|---|---|
| `name` | project name |
| `routing` | `base`, `routes` |
| `dev.port`, `dev.notFound`, `dev.tailwind` | dev server, not-found page, CSS pipeline |
| `fronts.<name>.{root, routes, features, origin, port, outDir, public, mocks, session, serviceWorker}`, `fronts.default` | deployable fronts — **only** when one project serves several audiences. `routes` and `features` are SELECTORS over the scanned manifest, not a route map: `routes` lists route patterns exactly as scanned (`'/products/:id'`) and selects the pages that already exist, `features` lists feature names — a front that only declares `root` gets that app's pages. A URL you want to be DIFFERENT is `routing.routes` (§2), never this key: a route map written here selects nothing and the pages it named answer `404` (a front whose declaration lists patterns nobody scanned is a scan error naming them). `fronts.<name>.public` is a FOLDER (this front's static payload, defaulting to `apps/<app>/public`), not a code location — and the project root only when a front NAMES it: the scan refuses a root `public/` that no declaration points at, while `fronts.<name>.public: './public'` makes the root that front's folder. The key list is CLOSED: any other key is a front-declaration error, and the record/fixture folders are not keys at all — they are derived from the app tree (`apps/<app>/__data`, `apps/<app>/__mocks`, §1), at project level and per front alike |
| `serviceWorker.{entry, cacheName, scope, url}` | the project's offline shell (`/sw.js` by default), declared once and read from a `.loomor` entry whose single `<Script>` block IS the worker — a worker copied into the static folder is the shape this replaces (a declared `.js` entry still works and is stamped, but it is the retired one). `build`, `dev` and `serve` emit that block at the declared URL with a build id stamped into the cache name, and `doctor` reports it; a front's own `serviceWorker` wins over this one. Leave `__LOOMOR_SW_CACHE__`/`__LOOMOR_SW_VERSION__` inside the block, and put no markup in the file — an entry without a token, or a `.loomor` entry with `<Template>`/`<Style>`/`<Island>`/`<Cabin>` or no `<Script>`, is REFUSED (03 R33) |
| `session.{cookieName, secret, path, domain, sameSite, secure, maxAge}` | the ONE signed session cookie a page loader reads and writes through `cookies.session`: `cookieName` and `secret` are a pair (a name without a secret fails the boot, because the cookie is signed), `sameSite: 'none'` needs an explicit `secure: true`, `domain` is the opt-in SSO shape and a domain no front lives inside refuses. Absent, the project has no session cookie and `cookies.set(name, value)` still works. `fronts.<name>.session` overrides any of the seven keys key by key (03 R41) |
| `sitemap.exclude` | routes that are session-shaped and not linkable |
| `backend.origin` | the origin a `synced` bridge's transport reaches — **baked into every built page**, so it must be right at build time. `loomor build` REFUSES a front whose `synced` bridges have no origin (01 §6) |
| `dev.mocks` | `true` unless set: `dev` boots `apps/<app>/__mocks` over `__data`. `false` switches to the shipped record |
| `dev.bridgeEvents`, `serve.bridgeEvents` | `{ relay, instanceId }` — the record fan-out for a deployment with more than one process. Undeclared is the silent single-process default; a declaration that cannot fan out fails the BOOT (01 §6) |

There is no `features` key and no `dev.server`: nothing registers, nothing hooks globally.
A global `app.js` is banned.

**The project's `.env` is read BEFORE this module evaluates.** `dev`, `build`, `serve` and `snapshot`
call `loadProjectEnv(rootDir)` first, so the config may read `process.env` —
`backend: { origin: process.env.API_ORIGIN }` is the supported way to follow a deployment without
forking the file. Node's `loadEnvFile` never overwrites an existing variable, so a value the shell or
the CI already set wins over `.env`. The consequence to remember: a key that only exists in `.env` is
visible to the config, but **not** to a runner that loads the config through its own library path —
set it in the environment when a gate or a test depends on it.

**One machine can refine the config without touching the file.** `loomor.config.local.{ts,mjs,js}` —
the config's own name with `.local` before the extension, which is what makes it the file a project
gitignores — is merged OVER the committed one: it wins for the keys it names and for nothing else
(a nested object merges key by key, `plugins` concatenate). Reach for it for what is true where you
are and not in the repository — a `dev.port`, a `backend.origin`, `sourcemaps: true` — and remember
both refusals, which are boot errors that name the file: it may not declare `fronts` (the front map
is the REPOSITORY's: the link target a front's pages emit at build time, and the topology every
deployment resolves), and it must be a plain object rather than a `defineConfig` result (the builder
fills every default, so merging one would replace the project's own values with defaults it never
wrote).

**A single front declares NOTHING.** With no `fronts` key the project *is* one front: every page
in `apps/` is served, and `--front` is an error — `this project declares no fronts`. A folder under
`apps/` is an app when it has `features/` or `shared/`; nothing else is reserved. This is the shape
`create-loomor` (0.5.1) ships, and the shape to start from:

```js
// loomor.config.js — a one-front project, no `fronts` and no `apps` key
export default { name: 'my-app', routing: { base: 'home' }, dev: { port: 4400 } }
```

**One project, several fronts.** The project root is then the folder that holds the config — the
parent of `apps/`, never `apps/<front>` itself. Add one entry per audience and pass `--front`:

```js
fronts: {
  shop:  { root: 'apps/shop',  port: 4310 },
  staff: { root: 'apps/staff', port: 4311 },
  vendors: { root: 'apps/vendors', port: 4312 },
}
```

```bash
loomor dev . --front shop      → 4310
loomor dev . --front staff     → 4311
loomor build . --front vendors → dist/vendors
loomor doctor .                # scan + wiring + compile + bridge sync, no server
```

Rules that are errors, not preferences: a front that selects no page (`root`/`routes`/`features`
missing), a route no front serves, a page no front publishes, a page two fronts claim. When exactly
one front is declared it becomes the default automatically; `fronts.default` picks one otherwise.

**A front is an audience, a deployment and a record owner — not a menu item.** Decide the boundary
with three questions: who reads it (a public visitor, a buyer, one back-office staff role), where is
it deployed (its own origin, its own release), and whose records does it own (the folder under
`apps/<app>/__data` no sibling writes). Sections that answer all three the same way belong on ONE
front: four back-office panels sharing one staff audience, one deploy and one record folder are four
features of one console, not four fronts — three fronts would each carry a copy of the same shell
and the same records. Split when an answer differs (a kiosk that must boot a different island set, a
front that must own a different record), and write the reason down: a front is the most expensive
thing in the config to get wrong, because every one pays for its own tree, its own shell and its own
build.

**One config, N deployments.** The config is the single source of truth for the whole fleet, but a
server hosts ONE front: it carries `apps/<front>`, the packages that front mounts, that front's
records and the config — not its siblings' trees. Say so on the command, never in a forked config:
`loomor serve . --front shop --hosted-only` (also accepted by `dev`, `build`, `doctor`, `snapshot`
and `fronts`). The flag makes the named front the only `hosted` one: the sibling declarations keep
their `origin` (the link target pages need) and claim no pages, so a missing sibling tree is a
deployment shape. Without it the same sparse checkout is refused at scan time — the check that
catches a half-deployed tree.

**An artifact carries one front's install graph, and that is a command, not a second config.** One
`package.json`, one lockfile and one `node_modules` are the project's policy; a deployment is one
front's. `loomor pack [dir] --front <name> [--out DIR]` writes `pack/<name>/` as that unit: the app
tree, the config **as written**, a `package.json` carrying only that front's PRODUCTION closure (the
framework, the packages its pages mount, the ones its own code names, the stylesheet toolchain), the
project lockfile filtered to that closure, and `pack.json` naming what travelled, the boot command
and the environment variable NAMES the carried code reads — `.env` never travels, because it belongs
to one machine and may hold a key. The packages only a sibling's pages mount are then not installed
on this front's server. It is a closure, not a second project: the artifact still boots with
`--hosted-only --front <name>` and is refused without it, because the config it carries is the
project's own. If that separation is still not enough, the front can be built and deployed as a
separate project — `pack` makes the scoped deployment one command, it does not replace that path.

**A tree's shell ships with that tree, and a package ships with itself.** `apps/<app>/shared/`
(layout, islands, logic) travels with its app and with no other, which is why the scan refuses a
relative import that leaves it for a SIBLING `apps/<app>/` tree — including the second hop through
a `logic/` helper — and refuses `/features/<f>/…` inside shell code (that prefix answers with
whichever front is serving). A mounted package's files travel beside it, so a package may import
its own siblings and `node_modules/`, never a front's tree. Chrome three fronts need is a package
(`loomor.bridges`/`layout`/`assets`), not a folder someone must remember to copy. What belongs in
a shell is CODE; records belong to the app (`apps/<app>/__data`), and `__mocks` is dev-only. The checks are locked by the shell
conformance rows: a shared shell, a package shell, and no copying.

---

## 4. Commands you will actually run

Run these from the project root (the folder with `loomor.config.js`) — never from `apps/<front>`.

Two declarations in `package.json` are what make the commands work, and nothing generates them for you:

- **`loomor` is a dependency of the project.** That one line does both jobs: it puts the CLI in
  `node_modules/.bin` (the `npx loomor` in the table below), and it is what resolves the specifiers
  your code writes — `loomor/runtime/Bridge`, `loomor/runtime/bridgeTransport` — through the package's
  own `exports` map. A registry install (`npm install loomor`) and a local path
  (a path into a checkout, what you want while developing against one) are the same thing to the
  resolver. WITHOUT the dependency `npx loomor` resolves the
  *name*, not this framework — it runs whatever a global install or the registry happens to provide
  (measured during this guide's writing: it started an unrelated global package called `loomor`), and
  `loomor/...` has no target at all.
- **`"type": "module"`.** Bridge modules, the generated entries and any server you write are ES
  modules. Without the key Node has to guess the type of every `.js` file it loads: the version this
  guide was written against prints `MODULE_TYPELESS_PACKAGE_JSON` and reparses the file, and an older
  one treats `import` in a `.js` as a syntax error. Declare it instead of relying on the guess.

There is no scaffold step: the config above plus those two lines is the whole setup.

| Goal | Command |
|---|---|
| static health check, no server — run it first, and after every slice | `npx loomor doctor .` |
| run one front | `npx loomor dev . --front <front>` (a one-front project passes no `--front`) |
| production build | `npx loomor build . --front <front>` |
| serve a built front | `npx loomor serve . --front <front>` |
| serve a one-front deployment checkout | `npx loomor serve . --front <front> --hosted-only` |
| refresh the records from the backend (each record into the folders that boot it) | `npx loomor snapshot . --front <front> --base <origin>`; `--all` for every app's folder |
| print or install the model guide | `npx loomor ai-guide` (add `--write` to install `AGENTS.md` + `ai-guide/` in an existing project) |
| scaffold/upgrade a tree | `npx loomor generate ...` (see `--help`) |

What each command prints, and which one to reach for when something is wrong, is
[05-failures.md](05-failures.md) §6 and [06-testing.md](06-testing.md) §4.

A project may wire any of them into its own scripts; nothing in the framework reads them.

### 4.1 The one command whose output is a contract

`doctor` is the gate every other chapter points at, so its output is not prose to skim — a pipeline
reads it, and a report quotes it:

- **Exit code.** `0` when the tree is healthy, `1` when there is at least one problem. A refusal is
  also `1` and names itself (an unknown `--front`, a missing config), so CI gates on the status alone
  and never parses the text. Warnings are reported and do NOT change it.
- **stdout.** One line per section (`scan`, `fronts`, `bridges`, `records`, `compile`, …), then a
  summary: `✔ doctor: healthy` — with the warning count when there is one — or
  `✖ doctor: N problem(s)`.
- **`--json`.** The same report as data instead of prose. `--json` implies quiet, so stdout is one
  parseable object: `healthy`, `problems`, `warnings`, and `sections` — where the counters live
  (pages / islands / bridges, the per-front rows, the per-section detail). Anything the terminal
  prints that is not in that object is commentary.
- **`--quiet`.** Silences EVERY line — the section report, the summary and any problem alike: the
  exit code is the whole answer, and `--json` is the channel that carries the problems.
- **Where the numbers live.** `sections` carries the counters, and two of them are worth naming
  because a reader joins on them. `sections.render.weights[]` is one row per `(front, route,
  island)` — `{ weight, budget, over }` — for EVERY marker the render pass measured, not only the
  ones over the budget, and `sections.islands.islands[]` carries that number rolled back onto the
  island's inventory row at its heaviest occurrence (`weight`, `route`, `front`, `budget`, `over`,
  or `weight: null` when no rendered route mounts it, since a parametric or `ssr` route is not
  rendered here at all). The weight is the marker itself plus the elements it owns, minus a nested
  island's subtree, so a project's own `querySelectorAll('*')` probe reads exactly one less; the
  browser's `__LOOMOR_DEV__.hydrationBudget` is the instrument for the routes this pass skips.

The proof that these are a contract and not a habit is [06-testing.md](06-testing.md) §1:
the smoke run drives the CLI itself and asserts the exit code, the summary line and the JSON.

A new island is only visible after the next `dev`/`build` scan. If your file "does not exist",
check the spelling of the extension (`.island.loomor`, not `.loomor` / `.island.html`) and whether
the marker names the same `name=`.

---

## 5. The generated folder

`.loomor/manifest.json` and `.loomor/bridges.json` are **output**. Every question about routing,
priority, ssr flags or bridge maps is answered from them; editing them by hand is overwritten on
the next command, and a hand-edit that "fixes" a symptom hides the scan bug that caused it.

If you need to know what the compiler saw, read the manifest — do not add a debug log to the island.
