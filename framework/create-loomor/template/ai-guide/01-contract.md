# 01 — The contract

The rules a model must not break, each with the mechanism that enforces it and the way you can
check yourself before running anything. The mechanism is named in the framework's own terms — the
compiler, the validator, the runtime, the servers — because that is what you will meet.

---

## 1. An island is a file with two halves

```html
<Island name="ProductGrid" priority="high">
  <Template>
    <section data-testid="product-grid">
      <h2>{{ computed.heading }}</h2>
      <For each="computed.rows" as="item" key="item.id + '-' + item.stock">
        <Cabin name="ProductCard" :product="item" />
      </For>
      <If cond="computed.isEmpty"><p>کالایی یافت نشد.</p></If>
    </section>
  </Template>

  <Script>
  defineIsland({
    state: { query: '' },
    computed: { rows(c) { return c.props.items } },
    handlers: { setQuery(c, v) { c.state.query = v } },
    bridges: ['cart'],
  })
  </Script>
</Island>
```

- `<Script>` holds a **bare `defineIsland({…})`** — no import, no `export default`. The compiler
  hoists it. (the `import … export default` variant is retired — write the bare form.)
- File name, `name=` and the page marker must agree: `ProductGrid.island.loomor` →
  `<Island name="ProductGrid">` → `data-loomor-island="ProductGrid"`.
- One `<Template>` root, one `<Island>` root. A second root is `E_COMPILE_DUAL_ROOT`.
- `priority` on the tag is the declaration; the root tag is the only place a setting is written.

**Rule 1a — no imports of another feature.** Cross-feature sharing is a bridge (data), a shared
cabin (markup), or a shared shell island. `import` between two features creates a second wiring
graph the manifest does not know about.

### 1b. The page names an entry that the compiler writes

Every page that mounts islands ends with ONE entry module — one per **feature**, so every page of
`tasks/` names the same file:

```html
<script type="module" src="/features/<feature>/<feature>.entry.js"></script>
```

- **The file must not be authored.** The compiler generates it from `.loomor/manifest.json`:
  each marker → the feature that OWNS the island, first registering the bridges those islands
  declare (the Remix model: the entry registers the feature's islands). `dev` serves the
  generated source; `build` emits it per feature into `dist/`.
- **A hand-written `apps/<front>/features/<f>/<f>.entry.js` silently overrides it.** That escape
  hatch exists on purpose; do not use it unless the generated default is measurably wrong, because
  then every marker's import and every bridge registration becomes your job.
- **The tag is still mandatory.** A page with markers and no entry tag is a *dead page*: HTTP 200,
  every marker empty, nothing mounts. `doctor` and `dev` name it `no-entry` — and no other check
  can see it, because the page and the islands are individually fine.
- The URL must match `features/<feature>/<anything>.entry.js`; the generated build writes the
  `<feature>.entry.js` spelling, so copy that. A page in a feature with a typo names an entry that
  404s (`missing-entry`) while the compiler's own file sits unused.

Self-check: `npx loomor doctor .` prints `wiring problems=0` — every page that mounts islands names a
real entry, every marker resolves, and each entry registers the bridges its islands declare. The
separate `warnings` count is the mirror case: an entry shipped for a page that mounts nothing.

### 1c. An island is the only unit the framework runs

A plain `.js` or `.ts` file is never an interactive unit and never a page-level script. The scan
discovers exactly four kinds of source — `pages/**/*.html`, `*.island.loomor`,
`*.cabin.loomor` and `shared/**/*.bridge.js` — plus two folders it *serves* rather than mounts: a
feature's `services/` (the app's own server code) and its `assets/`, plus one
DECLARED source it reads but never scans: the service worker entry (the paragraph below). A static
folder is the APP's (`apps/<app>/public`): it is copied, never scanned, and a `public/` at the
project root is refused, because no front serves or copies it (02 §1). Nothing else runs. So a `header.js` dropped beside a page loads on no route, hydrates no marker and is
reported by no check: the code is fine and nothing reaches it — the same invisible failure `doctor`
calls `dead-page` for a marker nothing mounts.

What a plain module IS for, and where it lives: a **bridge** (`shared/bridges/<id>.bridge.js`, or
`features/<f>/bridges/<id>.bridge.js` for one feature — the record's owner), a **`logic/` helper**
(pure functions an island imports) and a **feature service**
(`features/<f>/services/*.service.js` — the only place `fetch` lives). All three are reached by
import or by registry, never by a `<script>` tag on a page.

**The offline shell is a DECLARED entry, not a file in the static folder.** A worker is not
mounted, hydrated or served a document, so the scan does not find it: it is DECLARED
(`serviceWorker: { entry, cacheName }`). The entry is a `.loomor` source whose whole body is one
`<Script>` block — the project's own code format — and the framework emits that block at the
declared URL with the build id stamped into the cache name; an entry that declares `<Template>`,
`<Style>`, `<Island>` or `<Cabin>` is REFUSED, because a worker has no document to put markup in.
A plain `.js` entry is still read as its own bytes and stamped the same way, but it is the RETIRED
shape: the one file that can pin a client to last release's runtime should not be the one file
outside the project's format. What nothing replaces is the static folder — every build copies it
verbatim, so a worker dropped there carries a cache name no deploy ever changes (03 R33, 07 §G).
Register it from an island like any other browser capability (03 R33).

**A worker the PAGE owns is not the offline shell, and nothing declares it.** A dedicated worker
(`new Worker('/feed.worker.js')`) is a file in the app's static folder: `apps/<app>/public` is served
at `/` by `dev` and `serve`, and `build` copies it byte for byte. It is not mounted, hydrated,
compiled, type-checked or scanned — no check names it, `doctor`'s `worker none declared` is a
statement about the shell above, and only a hand-written `public/sw.js` is warned about. Its
lifetime, its messages and its cost are the page's: create it in an effect with `deps: []` and
`terminate()` it in the disposer (03 R44). The DECLARED worker is the other one — the only worker the
framework emits, stamps and checks.

**Shared chrome is a shared shell FILE, not a shared script.** A layout
(`shared/layout/<name>.island.loomor`) is compiled like an island — `<Fragment>` markup,
`<Script>` props, `<Cabin>` inlining — and reached through `data-loomor-head` / `-header` /
`-footer` (09 row 22, 03 R35). It may be written in either of two shapes, and the second is the
one a shell usually wants:

| Shape | File starts with | Names itself? |
|---|---|---|
| bare markup | `<Fragment>…</Fragment>`, or plain markup, optionally followed by `<Script>` | no |
| an island root | `<Island name="siteHeader">` | **yes** — `name` must be the file stem, or the scan refuses the file |

**The layout's ROOT is not a page marker.** It is server-rendered with the props the page passes on
the region tag — and with the page's own route params and page-data output beneath them — and it
never hydrates: a `<Script>` on the root runs on the SERVER only, so a
handler, an effect or `init` written there never runs in the browser. What hydrates is every island
marker the layout CONTAINS — write `<div data-loomor-island="CartBadge"></div>` in the shell and
the page pipeline renders and adopts it on every page that names the layout. That is how a header
badge that reads a bridge is declared once and is live everywhere. A second `<script>` on the page
is a second registration path the manifest does not know about, which is the one thing this
architecture cannot have.

---

## 2. `defineIsland` keys

| Key | Meaning | Trap |
|---|---|---|
| `props` | schema for `data-loomor-props`; read via `ctx.props` | defaults must be JSON constants |
| `state` | **initial** state, sugar; `init(ctx)` for dynamic setup | see §4 |
| `init(ctx)` | runs before mount; `this` is undefined | use `c.onUnmount` for cleanup |
| `computed` | memoised derived value, deps extracted statically | reading `Date.now()` freezes it |
| `methods` | internal helpers, defined `(c, …)` | call as `c.methods.x(…)`, never re-pass `ctx` |
| `handlers` | called from the template: `@click="name"` or `@click="handlers.name(args)"` | a template call resolves against `handlers` ONLY — a function written under `methods` is not reachable as `handlers.name` (it compiles green and fails at the click), so declare it under `handlers` or forward: `handlers: { save(c, id) { c.methods.save(id) } }` |
| `effects` | `{ deps: […], onMount, onUpdate, onDestroy }` | a dep must name a channel the runtime can dispatch; `deps: []` is mount-only, and no `deps` (or `deps: null`) wires no `onUpdate` |
| `bridges` | **declaration of consumption** — the only way in | there is no `attach` |
| `urlProps` / `urlState` | seed props/state from the URL query, e.g. `{ q: 'q' }` | declared in the island, not on the page |

`ctx` members: `props`, `state`, `computed`, `methods`, `bridge(name)`, `el` (read-only),
`host`, `id`, `onUnmount(fn)`, `sandbox(name)`, `handlers`. That list is the SAME on all three mount
paths (CSR mount, SSR hydration, the compiled module) and nothing outside it is authored surface:
runtime internals live under `__` (`__updates`, `__cleanups`, `__sandboxes`). A member that appears
on one path only is a framework bug, not a feature: the three sets are pinned equal.

**Cleanup has exactly one declarative path:** return a disposer from `onMount`, or register
`ctx.onUnmount(fn)`. There is no `onDestroy` outside `effects`, and no `unmount` key.

---

## 3. Template grammar

| Want | Write | Notes |
|---|---|---|
| text | `{{ expr }}` | bare `{{ count }}` is **not** state — prefix `state.` |
| attribute | `:attr="expr"` (`:class`, `:value`, …) | static `attr="text"` for literals |
| event | `@click="name"` / `@click="handlers.name(args)"` | `$event` in scope; `.prevent`, `.stop` |
| loop | `<For each as key>` | all three required, attribute set is **closed** |
| conditional | `<If cond="…">…</If>` | no `else`; write the inverse `<If>` |
| visibility | `<Show when="…">…</Show>` | keeps the node, toggles `display` |
| reuse | `<Cabin name="…" :prop="…" />` | inlined at compile time |
| page content | `<Slot />`, `<Slot name="x" />` | slots come from the page markup only |
| group | `<Fragment>…</Fragment>` | no element of its own |
| others | `<Switch>/<Case>/<Default>`, `<Await>`, `<Portal to>`, `<Html>`, `<ClientOnly>`, `<Image>`, `<Motion>`, `<ErrorBoundary>`, `<Sandbox>` | the tag-lowering pass — 03 has the usable shapes |

**What `:attr` writes.** The compiler picks the operation from the NAME, because `el.value =
x` and `el.setAttribute('value', x)` are not the same thing: `class` is
`setAttribute('class', ...)`, `style` is `cssText`, an identifier name is assigned as the DOM
PROPERTY it reflects (you write `:tabindex`, the write is `el.tabIndex`), and a hyphenated
name (`:aria-*`, `:data-*`) is an attribute. **On an element in a foreign namespace (SVG or
MathML) EVERY name is an attribute** — `cx`, `cy`, `r`, `x`, `y`, `d`, `points` are read-only
`SVGAnimated*` accessors, so `el.cx = 4` throws (`Cannot set property cx of #<SVGCircleElement>
which has only a getter`) and the binding never paints, and a MathML element takes no IDL
members at all, so the same write there is silent. Write the name the way the markup spells
it and the compiler writes the attribute (09 row 96).

Forbidden, with the code that stops you:

| Writing | Code |
|---|---|
| an `<Island>` inside `<If>`, `<For>`, `<Show>`, `<Await>`, `<Case>`, `<Default>` | `E_COMPILE_ISLAND_IN_CONTROL_FLOW` |
| an `<Island>` inside a template/cabin at all | `E_COMPILE_NESTED_ISLAND` |
| `<For>` without `each`/`as`/`key` | `E_COMPILE_FOR_MISSING_KEY` |
| `<For index="…">`, `filter`, destructuring | `E_COMPILE_FOR_ATTR` |
| alias `state`/`ctx`/`getBridge`/a JS keyword, or an alias an enclosing `<For>` already uses | `E_COMPILE_FOR_ALIAS` — the alias is a parameter of the row's evaluator |
| a `key` that reads a name nothing at the key site declares (`key="id"` where the alias is `row`) | `E_COMPILE_FOR_KEY` — the key is one expression over the row |
| an `each` that reads a name nothing at the loop site declares (`each="rows"`, or the loop's own alias) | `E_COMPILE_FOR_EACH` — the list is read before a row exists |
| a `cond`/`when`/`value` that is a bare name (`<If cond="ok">`) | `E_COMPILE_SLOT_UNRESOLVED` — an expression slot is read where the tag sits |
| `<ErrorBoundary>` inside a `<For>` | validator (the loop rebuilds rows) |
| JSX-style attributes (`className`, `onClick`) | `E_COMPILE_JSX_ATTR` |
| a tag outside the closed 26-tag catalog | `E_COMPILE_UNKNOWN_TAG` |
| `on:click`, LDT tags in a plain `.html` page | removed / `E_COMPILE_UNKNOWN_TAG` |

**Inside a `<For>` row.** `<Cabin>` is legal and is the app's standard row (the cabin pre-pass
inlines it). `<If>` has a row generator, but a visibility toggle that must survive list writes
belongs in `<Show>`: it rides the item's own binding instead of rebuilding the arm. `<Island>`
and `<ErrorBoundary>` are refused. Anything the row generator cannot build fails at compile
time — never silently at runtime.

**`<For key>` is an expression over item data**, e.g. `key="row.id"` or
`key="item.id + '-' + item.stock"`. Identity must come from the record, not from the row index,
or a delete renumbers every row after it.

The key is the identity at EVERY level, including a `<For>` inside a row. A child list is reconciled
by its keys, so a `computed` that re-projects its rows on each read (fresh objects, same keys — the
normal shape of a projection) keeps every child node: a row that was rebuilt instead would take
focus, held state and DOM identity with it. Write the key at every level, and derive a projected
row's key from the record it projects (09 row 72).

**A row is one element.** When your row's root is a region or a group (`<Show>`, `<If>`, `<Fragment>`,
`<Slot>`, `<Portal>`, `<ClientOnly>`, `<Html>`), the compiler wraps it in a layout-transparent
`<div style="display: contents">` so the row has an identity the reconciler can move and remove
(a bare `<Show>` row root made the item a DocumentFragment and its removal threw
`element.remove is not a function`). Do not depend on the row root being the element you wrote;
depend on a `data-testid` you put *inside* it.

> What a rule states and what the framework does can differ: one reading of the nesting rules makes a
> `<Cabin>` inside a `<For>` item a compile error, while the tree inlines cabins inside rows in 30+
> places. When that happens, follow the code, and record the mismatch in your handoff.

---

## 4. State, computed, effects — the three places that "just work" in other frameworks

**State sugar is static.** `state: { q: '' }` compiles into the island module's initial state.

| Mistake | Code |
|---|---|
| non-identifier key: `{ 'cart-total': 5 }` | `E_COMPILE_STATE_KEY` |
| computed default at build time: `{ now: Date.now() }` | `E_COMPILE_STATE_UNRESOLVED` |
| `state` that is not an object literal: `state: makeState()` | `E_COMPILE_STATE_UNRESOLVED` (the section, not a key) |
| a name declared at `<Script>` top level and referenced by config | `E_COMPILE_SCRIPT_SCOPE` |
| the whole config, a spread or a section written as anything but a literal: `defineIsland(cfg)`, `{ ...base }`, `handlers: shared`, `bridges: IDS` | `E_COMPILE_CONFIG_NOT_LITERAL` |

**The config is READ, not run.** Every section of `defineIsland({...})` — `state`, `props`,
`bridges`, `init`, `handlers`, `computed`, `methods`, `effects` — is extracted from the object
LITERAL at build time. The compiler never evaluates author code, so a factory call, an imported
config, a local `const`, a spread or a computed value is not something it can see: before 1.129 each
of those compiled to an empty section in silence (a project's five islands through a shared factory
shipped with no state, no declared bridges and no handlers, `build` and `doctor` green). Write the
literal at the call site; a helper may build DATA a state key holds, never the config itself, and a
bridge list is written as `bridges: ['cart', 'catalog']` — a `bridges: IDS` would declare nothing
while the page's manifest and imports still expected the ids (05 §1, 09 row 232).

**Rule 4a — `<Script>` helpers are island code, not config code.** A name declared at the top of
`<Script>` cannot be referenced from `config` or from anywhere outside the island's own methods:
`E_COMPILE_SCRIPT_SCOPE`, because codegen must read a setting statically and has no way to hoist a
top-level declaration into one. Put the helper where it is called — inside `methods`, `handlers`,
`computed` or `init` — and call it as `c.methods.x(…)`; the context is passed for you, never
re-passed (09 row 9, `script-scope-decls`).

An `import` is the one top-level binding the module DOES carry: every import the `<Script>` writes
reaches the generated module (its specifier is rewritten at serve time), so an imported helper may be
called from a template expression as well as from a method — and a TYPE is written
`import type { T } from './types.js'`, which says the binding is not a runtime one and keeps the
module from asking the browser for a name that does not exist there (1.189, 09 row 243). An import
does not reach EVERY expression, and the compiler REFUSES it in two shapes. A `<For>` ROW is the
newer one: a row is compiled to its own evaluator, which reads the row's alias, `state`, `ctx` and
the bridge reader but not the module's own scope, so an import a row's expression reads would be a
`ReferenceError` the browser swallows while the server renders the row — `E_COMPILE_SLOT_UNRESOLVED`
names the import and the slot instead, on a `:binding`, a `{{ }}` text run, an interpolated
attribute and a nested row alike. The `cond`/`when`/`value` slot of `<If>`/`<Show>`/`<Switch>` is the
older one, and it follows WHERE the slot is compiled. OUTSIDE a `<For>` the expression is written
INLINE into the module, where an import IS in scope, so an import read there compiles (1.191); INSIDE
a row the same slot becomes the row's own evaluator, so an import written there is refused under the
same code. The row rule is import-scoped, and a name
the read's own scope provides is not the import even when the two spell the same: a row's own alias
is the evaluator's own parameter, and a `<Const>` name is its expression before codegen. A `<Const>`
whose own `expr` reads an import is not that case: the read of the name really reads the import, so it
is refused the same way, directly and through another const (1.192). The `<Const>`
half — in the row rule, the `cond`/`when`/`value` slot, the `key` and the `each` alike — is bounded by
where that substitution really reaches: the declaration must be in scope at the read (its own
container, before the read, or an ancestor's), so a `<Const>` in a SIBLING container never exempts the
read (1.191). Read a helper a row needs through
`computed` or `methods`; a global (`window`, `Math`) is still fine, because the rule is about imports
— the one closed set of module-scope names a row cannot reach (1.191, 09 row 244).

**Effects declare deps in a form the runtime can dispatch**, checked by codegen: a state key
(`'count'`), `'state.count'`, `'bridge.<id>.<key>'`, or a computed name. A `'props.<key>'` read is
accepted too, but it carries no channel, so that `onUpdate` never fires. `'cart.total'` (no prefix)
and a stray bare word are `E_COMPILE_EFFECT_DEP`. `deps: []` is mount-only, and an effect with no
`deps` (or `deps: null`) simply wires no `onUpdate` and is not refused — keep those to
`onMount`/`onDestroy`. There is no "run on everything".

**Rule 4b — a computed's bridge read IS its dependency.** The extractor reads the `computed` block,
so the functional read is the source: `c.bridge('cart').get('total')` depends on `bridge.cart.total`,
and a KEYLESS `c.bridge('cart').get()` (or `record.get()` on an alias the body bound once) depends on
the WHOLE record (`bridge.cart.*`), which any write to any key refreshes. Both work on the server
too — SSR evaluates the computed over the bridge snapshot, so the markup and the first client frame
agree. Outside a `computed` a `get()` is a snapshot of the moment it ran, which is what `init`, a
handler and a method want. Prefer the keys you actually read (09 row 71).

**Nothing is reactive by accident.** There is no proxy and no polling: a DOM value changes only
because a template expression reads it and something wrote the thing it reads. So:

- mutate through `c.state.x = v` in a handler/method, never `el.textContent = …`;
- when a loop's data changes, write a **new array** (`c.state.rows = c.state.rows.map(…)`);
- a historical gotcha worth knowing: `Date.now()` inside `computed` is cached and never refreshes
  — the dependency extractor cannot see a clock.

---

## 5. Pages, markers, and the one attribute you may author

Pages are plain HTML. A marker names a boundary and passes data to it — **it does not configure the
island**. Settings (priority, preload, lazy, ssr, preserve, host-of) are the island's own
declaration: write them on its root tag, and the compiler emits them onto the marker as
`data-loomor-*`. A setting written on the page is `E_COMPILE_ISLAND_ATTR`, because two answers for one
island is exactly the ambiguity this contract removes.

"Plain HTML" describes AUTHORSHIP, not delivery — the one reading of "pages are plain HTML"
that costs a model a rewrite. The document the browser receives is the server-rendered one
(§7), every island's markup is already inside it, and the client's job is to adopt that
markup, not to build it: a page is never a client-side shell that constructs itself. The one
per-marker exception is `ssr="false"`, and the page's strategy is the `data-loomor-mode`
declaration on `<body>`, not a second client renderer.

You author on the marker:

| Attribute | Meaning |
|---|---|
| `data-loomor-island="Name"` | the island boundary — **must be empty** |
| `data-loomor-props='{"…":…}'` | JSON props for that boundary — an INPUT the SSR pass reads and strips: the served page carries them in ONE id-keyed props script instead (11 §2.1) |
| `data-loomor-id="…"` | instance id, for several boundaries of one island |
| `data-loomor-head` / `-header` / `-footer` | shell composition from a shared island |
| `data-loomor-mode` / `-ttl` on `<body>` | page render strategy (`ssr`/`ssg`/`isr`/`csr`) |
| `data-loomor-navigation` on `<html>`/`<body>` | **opt-in** soft navigation: `basic` \| `preserve` \| `prefetch`. Without it every link is a full page load — and `data-loomor-focus`, `preserve` and `permanent` never come into play |

The island declares, the compiler writes the marker attribute:

| Root tag (`<Island …>`) | Emitted as | Values |
|---|---|---|
| `priority="high"` | `data-loomor-priority` | `high` \| `medium` \| `low` (default `medium`) |
| `preload="visible"` | `data-loomor-preload` | `immediate` \| `visible` \| `interaction` \| `idle` \| `manual` |
| `lazy="true"` | `data-loomor-lazy` | `true` \| `false` — code splitting, not a render strategy |
| `ssr="false"` | `data-loomor-ssr` | `true` \| `false` — the **only** per-marker way to opt out of SSR |
| `preserve="true"` | `data-loomor-preserve` | keep the boundary alive across soft navigation — only into a DESTINATION that carries a preserve marker with the same name + ordinal; otherwise the island unmounts like any other, and a TOP-LEVEL loss is silent today (08 §2, 09 row 93) |
| `host-of="…"` | `data-loomor-host-of` | host slot for DOM nesting |

The retired sugar form (`data-loomor-island="name=ProductGrid; priority=high"`) is refused with a
message naming the root-tag declaration; so is an unknown key or a value outside the enum
(`E_COMPILE_ISLAND_ATTR`). A bare flag is not shorthand either: `<Island lazy>` and
`<div data-loomor-lazy>` are both errors — every setting states its value.

`preload` is a TRIGGER, not a hint, and each value waits for exactly one thing (08 §2, 11 §2.2):
`immediate` enqueues at schedule time, `visible` waits for an `IntersectionObserver`, `idle` waits
for `requestIdleCallback`, `manual` waits for the API, and **`interaction` waits for a `mouseenter`
or a `focusin` on the marker — never a click**. A touch visitor gets no hover, so the tap's own
`focusin` is what wakes the island, and that same tap's `click` follows a few milliseconds later.
Since 2026-11-13 that click is HELD and replayed (Rule 5c), so a click-only control is safe: one tap,
one handler call, one navigation — at the cost of waiting for the import the tap itself started.

A setting is written ONCE, on the island's root tag; the marker is a name and nothing else. The
installer never writes a default either: `data-loomor-priority` exists only when the island deviated
from `medium`, so reading the attribute to mean "not the default" inverts its meaning — a missing
`priority` is `medium`, and a missing `preload` is `immediate`.

`MARKER_ATTRS` is **not** the list of what you may write: it is the
registry of every name that can exist on a marker, so it also holds these six settings, because the
compiler copies them there. Permission comes from the table above (the island's root tag) and from
`AUTHOR_ATTRS`, which is the whole author half and larger than this page's tables: beyond the marker
trio and the shell keys it also carries `data-loomor-navigation` (opt a document into soft
navigation), `-permanent` (keep a non-island element across a swap), `-focus` (where focus lands
after a soft nav), `-safe` (a script that survives a page swap), `-module` (a hand-written entry's
module name) and `-host` (bind a template to a slot). The whole namespace — every name, its owner
and its closed values — is [11-attributes.md](11-attributes.md); use it rather than concluding a key
is unsupported because a table here omits it.

**Rule 5a — the marker is empty.** `<div data-loomor-island="X"></div>`. Not a skeleton, not a
spinner, not `aria-busy` children. The compiler decides to server-render on an
element-free body, so children *silently suppress SSR* and the page ships a blank box.
If you want a loading state, put it inside the island's own `<Template>` behind `<If>`.

**Rule 5b — the authored `data-loomor-*` hook is `data-loomor-target`.** It is the one attribute
meaning "my own script queries this node". `data-testid` is a test's handle and must never be the
selector an island depends on. Everything else in the family (`-ref`, `-iref`, `-item`, `-arm`,
`-priority`, `-lazy`, `-ssr`, `-hydrated`, the error stamps) is compiler or runtime output —
authored `-priority`/`-ssr` on a page marker is the `E_COMPILE_ISLAND_ATTR` above.

**Rule 5c — the window between a marker's HTML and its handlers is one net wide.** A marker is in the
document before its island module has run, and a visitor can act in that window. Two events are held
per marker and replayed after the activation settles — a `submit` (through
`form.requestSubmit(submitter)`) and a `change` — so a bound handler gets ONE real event it may
cancel, and a form with no handler still posts. On a `preload="interaction"` marker a `click` is the
THIRD: it is the tap whose `focusin` started the import, so it is held and replayed with `el.click()`
(the platform's activation, so a link navigates and a submit button submits), and the tap waits for
the import instead of being dropped. On every other preload a `click` in the window reaches no
handler: `visible`/`idle` hydrate without a gesture, and so does `immediate` — the default, which
`lazy` never changes. Nothing is ever QUEUED (08 §2) — a held event is replayed once, after its
own activation.

---

## 6. Bridges — one entity, one home

```js
// apps/<app>/shared/bridges/<domain>/cart.bridge.js
import { createBridge } from 'loomor/runtime/Bridge'
import { createServerSync } from 'loomor/runtime/bridgeTransport'

export const cartBridge = createBridge('cart', {
  scope: 'session',                 // 'session' | 'page' | 'ephemeral'
  durability: 'synced',             // 'ephemeral' | 'synced' | 'snapshot'
  persist: { storage: 'local', namespace: '<owner>:cart', version: 'v1', ttl: 86400 },  // `storage` is schema, not implementation (below)
  sync: createServerSync({ endpoint: '/api/bridges', namespace: '<owner>:cart' }),
  state: { items: [], count: 0 },
  // ONE function of the WHOLE record, returning the whole record.
  projection: (record) => ({ ...record, count: (record.items || []).length }),
})
```

**`projection` is a function, not a map of getters.** The shape `projection: { count: (s) => s.items.length }`
is not a second spelling — it is an object, the runtime tests `typeof === 'function'`, and the whole
declaration is silently skipped. Read it as: *one pure, idempotent function that maps a raw record to
the record with its derived meaning filled in*.

- it runs at boot, at the serve boundary and in the live runtime after every write **and** every
  adoption — so a derived key can never be authored, by an island or by a client;
- return the whole record (`{ ...record, cost }`): a partial answer is merged now, but every bridge
  bridges all return the record, and a projection that drops a field drops it for every reader;
- **every derived key must be declared in `state`** (`state: { …, count: 0 }`). Adoption drops keys the
  home never declared, so `count` would be computed and then thrown away;
- keep it pure and idempotent — projecting an already-projected record must change nothing.
- **what the projection OWNS is what it COMPUTES**: the keys its answer added to the record it was
  given, or whose value it changed. The passthrough half (`...record`) stays the writer's, so the
  write-through still carries `items`, `revision`, `updatedAt` and the wire record is a real record;
  only `count` is left out (2026-11-16). A projection that recomputes a key to the value already in
  `state` still owns it — ownership is read from the answer, not from whether this run moved the number.

**The namespace is the record's identity, not a label.** A write is sent to
`/api/bridges/<namespace>` and the page that paints it is decided by that string: no prefix (`cart`)
or the namespace the bridge declares for itself (`shop:cart`) is this home's own record, and every
front that boots the bridge paints it — a shared `shop:session` is read by the staff front too.
Any other prefix (`admin:catalog`) is a DIFFERENT record: it is served at its own URL, it just does
not become this page's first paint. So share a record between fronts by sharing the bridge, never by
having one front write another's prefix (09 row 38, [05-failures.md](05-failures.md) §5).

**An id and its namespace may spell differently, and that is fine.** `store:cart` → `cart` is the
coincidence, not the rule: a bridge `docTree` may declare `scribe:doc-tree`, and the server resolves the
namespace by the DECLARATION it booted, not by slicing after the colon — so both `/api/bridges/scribe:doc-tree`
(the URL `sync.read()` asks for) and `/api/bridges/docTree` answer the same record, and a session write
paints under `docTree`. Never derive a bridge id from a namespace with `split(':')` in app code for the
same reason; declare, then read the declaration (09 row 192).

**A prefix must be a front this project DECLARES.** `shop:cart` is legal because `fronts.shop`
exists; the project's own name is not a front, and `doctor` refuses the tree with one problem per
file when the prefix names none (`bridge 'cart' (<file>) declares namespace 'myproject:cart', but no
front named 'myproject' is declared`). A bridge several fronts share therefore declares **no prefix
at all** — the unprefixed namespace IS the shared record, and every front that boots the bridge
paints it. The prefix is the front whose backend holds the record, never a brand name or a guess.

**Durability is about WHO OWNS the record, and there is no client-side copy.** `ephemeral` is this
page's state (nothing leaves the browser), `snapshot` is server content the page only reads (a write
is `E_BRIDGE_SNAPSHOT_SET`), and `synced` means a server owns the record — so it needs an OWNER: a
`sync` transport pointed at `backend.origin`, or a process that serves `/api/bridges`.

Who serves that route differs, and the difference decides which topology a `synced` bridge fits:

- `loomor dev` mounts reads and writes, backed by its in-memory store;
- `loomor serve` mounts the READ from the model it booted, and a WRITE only where a feature service
  claims that endpoint (`apps/<app>/features/<f>/services/*.service.js`, via `ctx.readWrite(req)`);
  a write no service claims is still answered `404`, but as an API: the JSON body carries
  `E_BRIDGE_WRITE_READ_ONLY`, never the tree's not-found page — the branch recognises
  `/api/bridges/<namespace>` for ANY method, declared or not, and the framework invents no `405`
  (09 row 107; the tree's HTML page is what a JSON client reported as "invalid response" instead of
  "this server does not accept writes"). The service does not expose a second read:
  it returns `false` for `GET`, the framework's read answers, and the record a `POST` kept is the one
  the next request renders (`ctx.model.write`). Its refusal (`400` + its own reason) leaves the record
  untouched, and `ctx.readWrite` still enforces the framework guard first — JSON only (`415`),
  same-origin only (`403`), bounded (`413`);
- a built artifact (`dist`) mounts NOTHING. It cannot: the origin is baked into the page manifest, so
  there is no process left to answer at that URL.

Locked by the serve rows (the claimed endpoint's `200`/`400`, the unclaimed bridge's `404`, the read
that stays the framework's, and the two guard statuses), and for the ORDER: the app's endpoints are
checked before the framework's record reads, so a service that answers a `GET` on a bridge URL is the
one that answers it, and its `false` hands that URL back to the framework. `dev` follows the same
precedence — only a declined `POST` differs, because `dev` writes a record locally and `serve` has no
writer to fall back to.

**So `loomor build` REFUSES a front whose registry holds `synced` bridges and no `backend.origin`.**
The refusal happens before the output directory is created, exits non-zero, and names every id with the
key to declare. The reasoning is the one that bans fixtures and `onError: 'defaults'`: a page that
looks right and fails every write is worse than a boot that says what is missing. `serve` has no such
gate — it mounts the route and its services, so same-origin is a valid topology there — and a front
with no `synced` bridge builds with no origin at all (nothing to own). Locked by the build's
backend-origin row.

One thing follows from that, and it decides whether a second browser is fresh: **`loomor serve` reads
the records once, at boot.** It renders each page per request, but the data it paints from was read
when the process started and nothing watches it afterwards, so the manifest it emits says its snapshots
are a cached answer (`bridgeSnapshotsCached`) and every page reconciles a `synced` bridge once at boot.
A page served that way is fresh for the life of the process; a BUILT page's HTML and its snapshot are
written at the same moment, so its claim is true of the artifact and it keeps the skip. What that
leaves unchanged: a record other users change, on a page a build wrote, is `isr` — not `ssr` with a
hope (09 row 49).


`persist` is read for three things and only three: `namespace` (the record's identity — the URL, the
snapshot scope and the cross-tab channel), `version` (a stored record from another schema is ignored,
never migrated) and `ttl` (seconds; an expired read is skipped). **`persist.storage`
(`'local'|'session'|'indexeddb')` is declared and NOT implemented — the runtime writes
no browser storage at all.** A reload survives because of the OWNER: the dev server's in-memory store
or the app's backend serves the record again. A ``synced`` bridge with no owner applies every write
locally and stores nothing; the console says so once (`did not persist: POST ... failed`), and the UI
will look perfectly happy. Decide the owner before you choose `synced`.

**A write the owner refused is OBSERVABLE from the island — a console line is not the only place.**
The state is applied synchronously and the owner answers later, so `set()` has nothing to return; the
home records each SETTLED attempt instead and the island reads it:

```js
init(ctx) {
  const off = ctx.bridge('cart').onWriteStatus((status) => {
    ctx.state.error = status.error ? `ذخیره نشد (${status.error.status ?? 'network'})` : ''
  })
  ctx.onUnmount(off)
}
// on demand, without subscribing: ctx.bridge('cart').writeStatus()
//   → { attempts, failures, error: { message, status?, code?, at } | null }
```

`error.status` is the boundary's answer when there was one (`400`/`403`/`413`/`415`), `error.code`
is the owner's STABLE half when it named one (`E_BRIDGE_WRITE_SCHEMA`, `E_BRIDGE_WRITE_READ_ONLY`,
or an app's own — branch on this one), and the message is the transport's reason (a refused
connection, a record that will not serialise). `onWriteStatus` is
called on SUCCESS too — a failure bar has to clear — and it is not a state subscription: the status is
not a record key, so it cannot collide with one. `attempts === 0` means nothing has settled yet (or
the transport answers nothing: a hand-written `sync.write` that returns `void` keeps it unknown). It
is never "stored" on evidence the home does not have. Pinned by 05 §4 and 09 row 51.

**A `409` has no retry that is not a storm — and the home ADOPTS the record the refusal carries.**
The failure above names the status; the recovery is the part with a trap. Re-committing the record
the owner refused re-enters the same write path (measured: 966 attempts in a few seconds, because
every refusal called back into the writer). What the page should hold instead is the owner's own
record, and the owner already sends it: a refusal body may carry `records` (namespace → that
record, `null` for a home it has none of — the same map a transaction refusal carries, 01 §6's
write boundary). When it does, the runtime applies it before it reports the refusal — for a ONE-home
write as well as a commit — so after a refused `set()` the home holds the owner's record and the
status observer already reads it. There is nothing for the app to do but STOP writing.

```js
// The owner's answer (an app endpoint, `ctx.readWrite` + your own `409`):
if (refused) json(res, 409, { ok: false, code: 'RECORD_MOVED', error: 'the record moved on',
  records: { 'bidder:exam': current } })   // ← the rollback, adopted by the home
```

An owner that refuses with a status and NO `records` (a hand-written endpoint, a proxy's `502`)
leaves the local record as it is, and only then does the app do the rollback itself:
`reapplyBridgeSnapshot(id, record)` — `loomor/runtime/Bridge` — is the one public path that applies a
server record WITHOUT queueing a write-through: read the owner once (`GET /api/bridges/<ns>`), hand
the record to it, and the home's own `projection` re-derives the derived keys as it adopts. It is
documented as the dev-reload path; it is also that fallback rollback.

```js
if (status.error?.status === 409 && !adopted) {   // only when the refusal carried no `records`
  const res = await fetch(`${apiBase}/api/bridges/bidder:exam`)
  if (res.ok) reapplyBridgeSnapshot('exam', await res.json())   // adopt, do not re-write
}
```

**Expect many 409s when writers are concurrent, and retry with backoff — never in a loop.**
A single record with several writers is an optimistic-concurrency race: in a measured run of
12 writers at 5 operations/second on one page, most attempts (over 80%) were refused with
409, and a tight retry loop would multiply them into a storm. The shape that converges: wait
with exponential backoff and jitter (the `retry` helper in 03 R25 does this and does not retry
`AbortError`), re-read or adopt the owner's latest record, re-apply only the user's change to
that fresh record, and send at most one write per logical action. If the owner endpoint accepts
an idempotency key, reuse the SAME key for every retry of that action so a retry that arrives
after a lost answer cannot apply the change twice; without one, reconcile by reading the record
back before sending again. Every retry must stop when the page unmounts or the user leaves the
page.

**An SSR read carries no request cookie.** The page is rendered before any browser `fetch` exists, so
a bridge's `sync.read()` at SSR time is a plain fetch with no cookie jar: an authenticated record
reads as anonymous and the island paints its empty/`#rejected` arm (measured: a watchlist and a queue
empty in SSR, correct after hydration). The cookie-authenticated first paint comes from the page's
own loader — `apps/<app>/features/<f>/pages/<page>.page.data.ts` runs in the server with the request
in hand — and its value reaches every island on the page as props (02 §2, 05 §5). Do not expect
`sync.read()` to see a session, and do not "fix" it by loosening the owner's authentication.

**The cookie itself stays out of the page's reach.** The loader above (or the session record the
owner fills) is how identity reaches the UI, so the session cookie is set `HttpOnly`: a credential
JavaScript can read is one XSS away from being lifted, and reading it buys nothing — the browser
already sends it, and the fields an interface shows (role, name, id) belong to the record the owner
writes (03 R5). A session is a RECORD: `read()`/props carry what the page renders, the cookie stays
the server's, and a `document.cookie` read in an island is a second source of truth nothing keeps
in step.

**A loader may also SET that cookie, and it is the one response header it owns.** It writes it through its own `cookies` — `cookies.set(name, value, options)` for a cookie whose name you choose, `cookies.session.set(value)` for the ONE signed cookie the project configures (03 R41) — or, the low-level spelling that still works, `setHeader('set-cookie', ...)` (03 R37). The header set is closed: the visitor whose identity the render just worked out is told so in the SAME answer — no second round trip, which is the round trip a project otherwise pays on every new visitor — and any other header name is `E_PAGE_DATA_HEADER`, because the rest of the answer is the page's own declaration (`data-loomor-mode` / `ttl`). The value goes to the header and never into props or the served HTML, and on a stored route (`isr`/`ssg`) a render that sets one is NOT stored: a cached entry is replayed for whoever asks next and cannot carry one visitor's cookie to the next. The same rule reaches the REQUEST: on a stored route the loader is rendered visitor-blind (`cookie`/`authorization` are absent), because a cached page whose body named visitor A would paint A for visitor B — and an identity page belongs on `ssr` (03 R37). The jar is per LOADER, never shared by a page's loaders: they run concurrently, so a shared jar would make what an author observes depend on which round trip finished first (03 R41).

**A loader may also REFUSE or REDIRECT, and both are answers rather than failures.** `throw redirect('/login')` (03 R40) is a 303 with a `location` and no page — nothing rendered, nothing stored — and `throw error(404, 'no such order')` is that status instead of the route: `dev` and `serve` render the front's own not-found page for `404` (the same page an unknown URL gets); its reason is logged, not substituted for the authored body. A not-found page whose loader itself answers `404` is not rendered again: `dev` ends with the diagnostic at 404; `serve` uses plain 404 text. Any other status uses this origin's diagnostic page at that same status: `dev` shows the reason, `serve` keeps it in the log. They are thrown, not returned, because a return value is data and every caller would have to recognise the two again. A built page is a FILE and can do neither, so `loomor build` refuses such a page with `E_PAGE_DATA_REDIRECT` / `E_PAGE_DATA_ERROR` and names the way out (`data-loomor-mode="ssr"`). When a tree authors a static not-found page and build renders it, those bytes are also emitted as `dist/404.html`, the static-host fallback; no fallback page is invented when the tree has none.

**A page may run several loaders, and its loader may return real types.** `data-loomor-pagedata="identity,sales#loadSales"` starts both together — they are concurrent — and merges their objects one level deep, later winning, so an app-level rule (“who is asking”) and a feature’s own query are two owners instead of one loader that imports the session module to read a catalog (03 R39). And the value a loader RETURNS is JSON plus `Date`, `Map`, `Set` and `URL`: those four keep their type across the props script, so an island formats a real `Date` rather than a string the server already chose. A loader is a READ, not a gate — every declared one runs even when a sibling refuses, because they start together — and what keeps declaration order is everything the author observes: the merge, the header lines and the FIRST DECLARED failure. There is no layout-level data: shared data is a named loader each page declares, and `*.layout.data.*` is refused by name (03 R39).

**How app code reaches the owner.** A relative path means the page's OWN origin, which stops being the
owner the moment `backend.origin` is declared: `fetch('/api/orders')` then lands on the front's dev
server (or on `serve`), which mounts no app command — a `404` or a page of HTML where a receipt was
expected. The owner's origin is published in the page manifest, and that key is the one the bridge
transport itself resolves against (09 row 46):

```js
const apiBase = globalThis.__LOOMOR_PAGE_MANIFEST__?.apiBase ?? ''
const res = await fetch(`${apiBase}/api/orders`, { /* … */ })
```

The global is assigned by the entry module, so code that runs while modules are still evaluating reads
it before it exists. Inside a handler, an `init` or an `effect` it is there; at module scope, read the
page's own manifest script (the runtime falls back to exactly that), or leave the request to a handler.

**A cross-origin owner needs credentials — and the record stream is one of those requests.** The
default transport sends `credentials: 'same-origin'`, so an identity cannot ride a bridge to another
origin. Declare the transport instead:
`sync: createServerSync({ endpoint: '/api/bridges', namespace, credentials: 'include' })` — which also
opens the stream with `withCredentials`. The owner must then answer with the requesting origin echoed
in `Access-Control-Allow-Origin` **plus** `Access-Control-Allow-Credentials: true`; `*` is refused by
the browser for a credentialed request, and the failure is silent — reads and writes keep working
while no live update ever arrives (05 §4).

**`credentials: 'include'` is only half of a split-origin session: the cookie must allow the trip.**
A front on `:4440` writing to an owner on `:4450` is a cross-SITE request, and a session cookie set
`SameSite=Lax` is stored and then never sent on that `fetch`: every write is `403` (or a `401`), the
page looks fine, and nothing in the JS says why. The owner's `Set-Cookie` must carry
`SameSite=None; Secure` (and the browser will only store it over HTTPS, or on `localhost` where
`Secure` is exempt) — plus `Path=/` and a domain that covers both origins, or one cookie per origin.
A deployment that serves the API from the page's own origin does not have this problem at all: the
cheapest fix is a proxy/edge, and CORS plus a `None` cookie is the fallback (measured on a
three-front project: every write `403` until the cookie was `None; Secure`).

**An owner that authenticates must keep its sessions where its cookie points.** The cookie is the
credential and the session record is the server's; a process that keeps sessions in memory and
signs a 30-day cookie serves `403` for every write after a restart, because the cookie outlives the
record it names. Either sign a stateless cookie (the payload IS the session, verified per request)
or make a restart a sign-out — let `401` clear the cookie instead of leaving the page in a state no
click can leave (01 §6, 05 §4).

**A cross-origin `apiBase` costs a preflight per bridge WRITE.** The write carries
`Content-Type: application/json`, which is not a CORS-safelisted value, so the browser sends `OPTIONS`
before it. A READ sends no header of the framework's own: a GET has no body, and sending the same
`Content-Type` on it made every read preflighted too — a page with seven bridges paid seven extra
round trips on load: half of that page's cross-origin requests under `serve`, 15% of its requests
overall (a real Chrome measured 46 requests → 39, 2026-11-15; fixed, 09 row 114). A read is
preflighted only if the `headers` you configure add a non-simple one. Serving the
API under the page's own origin (a proxy or an edge) removes CORS entirely,
`Access-Control-Max-Age` lets the browser cache the preflight, and answering `OPTIONS` is part of
owning a cross-origin `apiBase`. A same-origin API is a deployment choice, never a requirement.

**A bridge is a RECORD, and a record is READABLE.** The framework mounts two read URLs for every
home it boots — `GET /api/bridges/<namespace>` (the URL `sync.read()` asks) and `GET /api/<bridgeId>`
(the snapshot the page was painted from) — and answers both from its own model. The origin allowlist
above covers **writes only**; a read carries no `Origin` check and no credential. So a password
hash, a client secret or a private key in a home's `state` — or in the `__data/<id>.json` it ships —
is public to anyone who can reach that URL. A project with no accounts at all has the same exposure,
which is why this is the framework's job and not an auth library's: no auth library sits in front of
a URL the framework owns.

Declare what the record answers to, instead of leaving every project to wildcard it:

```js
createBridge('canvasGraph', {
  read: 'same-origin',   // default — no `Access-Control-Allow-Origin`, exactly today's bytes
  // read: 'public',     // `Access-Control-Allow-Origin: *` — sibling fronts read each other
  // read: 'owner',      // 401 without `authorization: Bearer <bridges.ownerToken>`
})
```

| `read` | Wire | What it is |
|---|---|---|
| `same-origin` *(default)* | no ACAO | a browser on another origin cannot read the reply. A **browser boundary, not confidentiality**: a `curl`, a script or a server-side fetch reads it just the same |
| `public` | `ACAO: *` | any origin may read. This is what a multi-front app must write today (the wildcard its own backend carries, stated instead of implied) |
| `owner` | `401` without the token; the allowed origin echoed | the credential is the project's token (`bridges.ownerToken` in `loomor.config.*`, from the environment), never the session cookie: a bridge write is anonymous by design, and a read must not pretend otherwise. Never `*` beside a credential |

`ownerOnly` and `snapshot` are **write/integrity** rules, not privacy controls: `ownerOnly` refuses a
client WRITE and `snapshot` makes a home read-only; neither checks who is reading. And `read` is a
contract ADDED, not a default changed — a tree that declares none keeps the bytes it serves today
(no header, no new refusal).

`doctor` carries the other half. It reads the literal `state` keys and the shipped
`__data/<id>.json` and reports `credential-in-record`: a WARNING naming the bridge and the key(s),
carried in `--json`, never a build failure — a heuristic must not break a working tree. A false
positive is answered once per key, in the declaration:
`createBridge('cart', { ..., doctor: { allowPublic: ['token'] } })`.

**Where a credential actually belongs.** Not in a home, and not in the page: an API key, a session
secret, a password hash and a signing key live in the app's backend (a file, a service, an
environment variable the server reads) and reach the page only as the fields it RENDERS — a role, a
name, an id. The one-line reason: a bridge is a record, and a record is readable.

**What the boundary refuses, and with which status** (`POST /api/bridges/<namespace>`, 09 row 48): an
undeclared key or a top-level type that does not match the declared default's is `400` naming the key;
a foreign `Origin` is `403`; a content type that is not JSON is `415`; a body over the limit is `413`.
Completeness is NOT checked — a record missing declared keys is kept and replaces the one before it.

**A derived (`projection`) key never reaches the owner — the frame carries the AUTHORED record.** The
runtime strips the keys the home's own `projection` derives before it hands the frame to the transport
(`_authoredRecord`, 2026-11-16), so `data` is the record the writer authored and the owner re-derives the
derived keys from it — exactly like the serve boundary (`projectWritten`) and the home itself on the way
back. Until then the frame carried every declared `state` key, derived ones included
(`keys=items,count,revision` — measured), which made a projected home unusable against an owner written
outside the framework that refuses a derived key with `400`: EVERY real write was refused while the page
had already applied the record and said "saved" (a field project worked around it at its boundary). Two
consequences for an owner you write yourself: **a derived key in a write is worth refusing** (it is a
third party's arithmetic over a record it does not own), and a record you serve must be re-projected on
the way out, because what you store is the authored record (01 §6, `projection` above; 05 §4,
09 row 113).

**"Derived" means computed here, not "named in the answer".** The documented idiom returns the whole
record (`({ ...record, count })`), so a key list read off the answer owns EVERYTHING — and an empty
frame stores nothing while the page says "saved". Ownership is the difference between the record the
projection was handed and the record it returned: keys it added are its, keys it passed
through are the writer's. If a projection ever owns every key of the record, that difference is empty
and the frame is sent WHOLE, with a dev warning, rather than sent empty (measured on three pages of a
field project, 2026-11-16).

**A CHANGED key is only the projection's when the change did not come from that key itself.** A
reference app's cart stamps a line's identity on the lines it was handed
(`items: record.items.map((line) => ({ ...line, key: keyOf(line) }))`), and reading "changed
⇒ the projection's" stripped the whole `items` key: every add-to-cart wrote `{ count, total }`, the
cart's own backend refused each one (`400 cart.items باید آرایهای از خطوط سبد باشد`) and the server's
record kept no lines at all. So the runtime asks behaviourally whether the projection READ the key — it
runs the projection once more with that one key replaced by a value of its own kind (`[marker]` for an
array, another string for a string) and compares its answer with the real one. A `count` computed from
`items` answers the same either way and does not travel; a key whose answer moves with its own value
(the stamped lines, the viewing trail's dedup) travels, because the owner re-runs this very projection
over what it stored and cannot re-derive a stamp from lines it does not have. A projection that throws
on that probe keeps the old verdict (the key is the projection's), so nothing new is shipped on a
guess. Locked by the write-frame rows, and measured on every projected home a built sample ships
(09 row 203).

**The other end of the rule is the owner's.** A frame CARRIES the record, so a key is cleared by sending
its empty value (`items: []`, `''`, `0`) — never by leaving the key out. The serve boundary refuses a
record that omits a key its own projection reads with `E_BRIDGE_WRITE_READ_KEY`, naming the key and the
projection's file, and stores nothing: it re-runs that same projection over what it stored, so a missing
key re-derives to something else, and the writer's "saved" would be a page's opinion. A derived key is
not demanded there — sending one is what this side withholds. Both ends ask
the same key reader, so the keep-rule and the refuse-rule are one answer (09 row 204, locked by the
boundary row).

One case a value comparison cannot settle: on the FIRST write of a projected home no projection has run
yet, so a computed key still holds its declared default (`gaps: {}` over `caps: {}`, `capCount: 0`) and
looks equal to what the projection would compute. The same probe settles it, because it asks the same
question — does the answer move when this key's own value moves — not "did it change": a computed
`capCount` answers the same whatever that key holds, a passthrough hands the probe back. So declare
every derived key in `state` with its natural empty value and leave the passthrough spread in place; the
first frame is protected exactly like the later ones. The probe's stand-in is the key's OWN KIND
(`probeValue`): an object sentinel used to make a type-guarded, rebuilding projection (`items.map(…)`)
answer `[]`, which read as "computed" and — because the verdict accumulates — stripped that key from
every later frame of the page (the cart's `{ count, total }` and its `400`, 2026-11-24).

**The body is the transport's frame, and `data` is the record.** Every synced write arrives as
`{ data, timestamp, version }`: `data` is the record, while `timestamp` and `version` belong to the
transport and are never keys of `state`. An owner written outside the framework — a `backend.origin`
process claiming `/api/bridges/<ns>`, rather than a feature service that receives the frame through
`ctx.readWrite` — must unwrap `data` BEFORE validating. An owner that validates the body itself
refuses every real write with its own `400` naming `data` as an undeclared key, while the page reports
"saved" — measured in a field project whose endpoint answered that to every write (09 row 113). A
`GET` on the same URL answers the record alone, with no envelope.

One trap in the same family: `loomor snapshot` reads through the SAME GET a page does, so a value
derived per READER (a `viewer`, a `mine`) lands in the snapshot and becomes every visitor's first
paint. Derive only for a request that carries an `Origin` — a page has one, the snapshot command and a
script do not.

Note the specifier: `loomor/runtime/Bridge` (capital B). The path is case-sensitive, so
`loomor/runtime/bridge` does not resolve on a Linux build.

**Access** — declaration, then read:

```js
defineIsland({ bridges: ['cart'], handlers: { add(c, id) { … } } })
// in the template:  {{ bridge.cart.count }}
// in the script:    c.bridge('cart').get('count')
```

**Declare per island, and only what that island reads.** `bridges: [...]` is one island's
declaration of consumption, and a page's manifest carries the UNION of its islands' declarations —
so an id you list and never read is a record shipped on every page that island appears on. **The
list is a LITERAL at the call site** (`bridges: ['cart', 'catalog']`, one or two quotes alike): three
consumers read it — the compiled `ctx.bridge()` guard, the page manifest's seed set and the entry's
bridge imports — and since 1.129 ALL of them read the same declaration, so `bridges: IDS` is
`E_COMPILE_CONFIG_NOT_LITERAL` instead of a list that quietly declared nothing. A field
report measured it: an island that declared a 1200-row registry and read only `props` produced a
512 KB page whose manifest was 391 KB; once the declaration named what the file actually used, the
page was 39 KB and the manifest 979 B. Nothing refuses an over-declaration (it is legal), so the
check is yours: if neither the template nor the script names the id, drop it.

| Operation | Meaning |
|---|---|
| `get(key)` / `select(key)` | read |
| `set({ … })` | atomic write + one notification turn |
| `set(key, value)` | sugar for `set({ [key]: value })` |
| `batch(fn)` | several writes, one commit |
| `commit({ … })` | one bridge, or several in ONE transaction (nesting depth 1) |
| `subscribe(key, fn)` | returns an id; `unsubscribe(id)` |

**`commit({ … })` across homes is one TRANSACTION, not two writes.** Every named home's update is
validated BEFORE any is applied — the home exists, it is not `snapshot`, its update is a plain object,
and its keys are declared and typed — so one refusal aborts the whole commit with no partial apply
(the multi-bridge commit aborts atomically: S7). That is the LOCAL store. The OWNER's half is a second fact, and since 2026-11-19 it is
carried the one way it can be: **one commit's `synced` homes go to the owner in ONE request**, not one
per home (09 row 173). N requests can each be accepted or refused on their own, so N of them can
never add up to a transaction — a field project measured exactly that (`200`/`400`/`200`, two homes
changed) before this was fixed.

What the runtime does, and what decides it:

- the homes of one commit whose transports share a collection endpoint are grouped and sent as ONE
  `POST /api/bridges` carrying `{ writes: [{ namespace, data, timestamp, version }] }` — the
  transport's `transaction` half, which the built-in `createServerSync` provides (the default
  `synced` transport too, so a home that names no `sync:` is not the one path left out);
- the owner validates EVERY write before applying ANY (`loomor dev` does it through the batch
  write path; your own backend: mount `loomor/server/bridgeBatch`). A refusal applies nothing and
  answers its CURRENT record per namespace; the page adopts them
  (`reapplyBridgeSnapshot`), so no page keeps half a transaction and `writeStatus()` reports the
  refusal on every home of the commit;
- an owner that answers `404`/`405` has no collection route: the runtime writes per home (the local
  guarantee only), says so once in dev, and `loomor serve` is that by design — it mounts no write,
  because a deployed app's records belong to its own backend. Mount the handler there;
- homes of DIFFERENT owners (two endpoints) are two transactions, not one: atomicity cannot span
  two stores nobody coordinates;
- a hand-written `sync: { read, write }` without `transaction` keeps the per-home writes.

What that buys, and what it refuses:

- **all-or-nothing**, in **one notification turn**: two islands reading the pair repaint once, and no
  reader can observe a half-applied pair;
- **depth 1**: a `commit()` inside `batch()` is `E_BRIDGE_SUGAR_UNDECLARED` ;
- an unknown home is `E_BRIDGE_NOT_FOUND`; a `snapshot` home is `E_BRIDGE_SNAPSHOT_SET` (read-only) —
  either one aborts the commit;
- a MIXED object is refused rather than guessed (`commit() form is mixed`): a home name beside a key
  that is not a home, or a `{ SET, GET }` block beside a home name, because the three legal forms
  (alias updates, one home's DSL, `{ home: updates, … }`) would each read it differently.

Use it when ONE action writes two records (an order and its stock, a cart and its coupon). Two
`set()` calls are two writes, two paints, and a reader that can catch the middle.

Rules, each with its enforcement:

1. **Never construct a bridge inside an island.** A duplicate id fails the scan; the bridge map
   is built from `bridges/**` only.
2. **Never `attach`.** `ctx.bridge.attach` was removed (`E_RUNTIME_REMOVED_API`).
3. **A synced bridge is written whole** — `set({ … })` with every declared key. The boundary does
   **not** measure completeness, and there is no "partial write" error: it checks the keys that ARE
   there (rule 4) and then keeps the record as given, **replacing** the one it held. A partial write
   therefore deletes every key you left out — which is how one side's stale field overwrites
   another's fresh one, only louder. Send the whole record, from the home that owns it.
4. **Only declared keys persist, and a wrong type is refused.** An undeclared key, or a value whose
   type does not match the declared default's, is a `400` naming the key (`POST /api/bridges/:ns`).
   An entity's own rules (a cart line needs `id`/`price`) are **not** this layer's business (rule 8) —
   they belong to the app's service, which validates before it persists.
5. **Projection keys are read-only** (`E_BRIDGE_DERIVED_SET` on a local `set`/`commit`; a 400 at the serve boundary).
   They are re-derived on both sides, so a written `count` is a second truth.
6. **Money and choices are server truth.** Prices are re-derived from the catalogue, coupons are
   codes, payment methods are ids. A client-side amount is a bug, not a feature.
7. **A UI-only shared island that needs a bridge is not a cabin.** Cabins never import a bridge;
   if the markup needed one, it belongs in a shared island.
8. **Bridges do not decide.** No business rules, no "god bridge" — one entity per bridge.
9. **One number, one home.** A value the owner computes (a price, a remaining capacity, a total) is
   READ here, never recomputed: what the island displays is exactly what the record holds. A
   client-side recalculation is a second truth even when the arithmetic is right — it disagrees the
   moment the record changes, and the two numbers then sit one screen apart.
10. **Money is an integer.** Store and send minor units (rials, cents) as integers; no
    floating-point arithmetic on a price anywhere in the island, because `0.1 + 0.2 !== 0.3`
    becomes a receipt.
11. **A draft is a second record, not a flag on the live one.** A value readers must not see
    mid-edit — an unpublished event, an internal note — is a separate record (or a separate bridge)
    that the publishing side WRITES when it publishes, so the public page never renders an
    in-progress edit. A `status` field on the live record makes every reader race the writer.
12. **A lifecycle transition has one owner.** The side that may move a record between its states
    (draft → pending → published → cancelled) is declared once. A UI control that flips the status
    is a second writer with a second rule.
13. **A record is the unit of WRITE, so a collection sized by the DATA is not one record.** A `set()`
    sends the record its home holds — the whole thing, not a diff — and every reader that hears an
    announcement re-reads it whole (below). The cost is linear in the item count: a field board
    measured 8 145 B at 20 cards, 39 757 B at 100 and 79 265 B at 200 for the SAME one-card move
    (≈395 B per card; the command's own path stayed 61 B at every size). At ~600 rows one gesture
    puts ~230 KB on the wire, and every open tab re-reads those bytes. Keep a record a user WRITES
    in single-digit KB; past that the shape is **one record per entity** (keyed by id, written by
    the screen that owns it) plus at most one small INDEX record (ids + a version) that the list
    reads and the write announces. Keys that come from CONFIG (a cart, a session, filters) are the
    single-record case; a count that comes from DATA (orders, cards, messages) is the split case
    (03 R34 has the shape: the index is the one bridge, each entity is its own record behind the
    app's endpoint; 03 R32 has the per-client fact).
14. **Presence and other per-client transient facts are not records.** A shared record is
    last-writer-wins on the whole document (rule 3), so two clients that "edit their own rows" of
    one record delete each other: a three-client board lost the other clients' rows in 60 of 60
    cycles (120 of 120 rows), and every cycle paid a read-modify-write `GET` before its `POST`. A
    fact that belongs to ONE client and expires — who is here, who is typing, a cursor — is written
    by the SERVER on a heartbeat and read by everyone else; the client never `set()`s it (03 R32).

**Several processes need a relay to stay live — and undeclared is a SILENT single process.** The
record hub holds its subscriptions in ONE process, so a write accepted on instance A reaches A's
pages only; pages connected to B hear about it through a relay both share. A deployment that runs
more than one process — a second front, a teammate's instance on the same data, several `serve`
replicas — declares it under the command that boots it, read through `bridgeEventOptions` so `dev` and
`serve` cannot grow two contracts:

```js
// loomor.config.js
import { createBusRelay } from 'loomor/server/bridgeEvents'

// bus: your Redis / NATS / MQTT client, shaped as
//   { publish(channel, message), subscribe(channel, onMessage) }
const relay = createBusRelay(bus)

export default {
  dev:   { bridgeEvents: { relay, instanceId: 'dev-1' } },
  serve: { bridgeEvents: { relay, instanceId: process.env.INSTANCE_ID } },
}
```

- **Undeclared means one process, silently** — correct for a single server, and wrong the moment a
  second one answers the same hostname. Nothing detects that for you.
- **Declared and wrong is FATAL at boot, naming the key**: a relay without `publish`/`subscribe`, a
  non-object `bridgeEvents`, or a non-string `instanceId`. A boot that started is a boot nobody
  re-checks.
- **Identity only crosses the relay** — namespace, timestamp, version, never the record. A receiving
  page reads the record from its owner, delivery is at-most-once, and a broker that refuses a publish
  costs other instances freshness, not the write that got here (this instance's subscribers were
  already told).
- `instanceId` defaults to a random id per process; it exists so a hub drops the echo of its own
  publish.

Locked by the fan-out rows (another
instance's frame reaches this process, an accepted write is handed to the relay, undeclared is one
process and no relay, and a declaration that cannot fan out fails the boot; 09 row 62).

**An announcement is ONE full record read per open tab — and arrivals inside one window are
COALESCED into one of them.** A foreign write is delivered as identity only, and the page it reaches
re-reads the whole record (`GET /api/bridges/<ns>`); this tab's own echo is dropped (its `tab` id, or
the `timestamp` of its own last write). Announcements inside `ANNOUNCEMENT_COALESCE_MS` (250 ms,
`coalesceMs` per transport, `0` = off) are ONE delivery — one page event and one read per home,
last-wins — the write side's window applied to the read side. Before it, a live record cost
`announcements × tabs × record size`: a 60-lot catalog announced as lots changed was a steady stream
of 60-lot reads (measured: 9 reads in 30 s on two tabs, from a 5-second price tick), and a list that
ticks faster than it changes paid for every tick. With the window the reads scale with it — one
delivery, one read per home, at most ~4 a second however fast the owner writes.

**That window is also a LATENCY FLOOR.** A delivery waits up to 250 ms before it is sent, so the
write's read and paint land on top of that wait (measured p50 268/278 ms, p95 283/305 ms on a 20- and
a 200-card board). A path with a sub-300 ms event→paint budget passes `coalesceMs: 0` (one delivery
and one read per announcement), or paints inside 50 ms. Either way, keep the tick, not the record —
announce only a real write, keep the record small enough to re-read, or split the fast-changing key
into its own home (one record per concern, 01 §6).

**Derived bridges** take `sources: [bridge]` and `select(source)`, and are read through the
template (`{{ bridge.cartBadge.count }}`) like any other.

---

## 7. SSR is the product

Every island renders on the server unless the marker says `data-loomor-ssr="false"` — and even
then parity is the contract, not the exception:

- **No-JS page must show the content.** That is what a parity pass asserts: each route is
  loaded twice, once with JS off (server markup) and once with JS on (hydrated DOM), and the text
  of every marker is compared. The one WRITE such a page can finish is a native form posting to a
  service (`<Form native action method>`, 03 R6); every other action is island code and needs the
  bundle.
- **First client paint = server paint.** A mismatch is a hydration flash, and the gate fails on it.
- **A loop the client cannot adopt is REBUILT, not emptied.** Adoption is per row and needs a row
  the item render path can reproduce handle-for-handle; a row holding a nested `<For>` (or a
  `<Portal>`/`<ClientOnly>`/`<Html>`/`<Await>`) is not one of those, so hydration drops the served
  rows and the reconciler rebuilds them from the live state. That rebuild happens wherever the loop
  stands — including inside an `<If>` arm the server took, where the arm is *adopted* and therefore
  never mounts and never reconciles the loops it owns. A page that served ten rows with JS off
  showing zero with JS on is exactly that failure (09 row 137): the served markup must never be
  removed without a builder putting it back.
- **`<Show>` content is evaluated on the server even when hidden**, so every expression in it must
  be null-safe: `line.labels && line.labels.color`, `(x || 0)`. The framework does not check this
  one — it is the author's to hold — and it is the single most common way to 500 a page.
- **A page strategy lives on `<body data-loomor-mode>`**, is read once at scan, and is written into
  the manifest. `ssr` pages are not frozen by a build; `isr` requires a positive `ttl`; the others
  must not carry one (`E_COMPILE_PAGE_MODE`, `E_COMPILE_PAGE_TTL`).

**Rule 7a — language, direction and theme are facts of the DOCUMENT, not user state.**
`<html lang="fa" dir="rtl">` is part of the server markup a parity pass compares, so a language or
a theme chosen at runtime means rewriting the document's own facts on the client: a first paint that
disagrees with the server's, and a choice that has to be remembered somewhere. Nothing in the
runtime writes `lang` or `dir` (it only READS `data-loomor-navigation` off `documentElement`,
the runtime's own reader), and the one thing that could remember the choice — `persist.storage` — is
declared and NOT implemented (08 §2). So: one language and one direction per deployment (a second
language is a second front or a second page set), and the dark theme rides `prefers-color-scheme`,
which needs no storage and is true on both paints.

**Rule 7b — accessibility is markup, so it is SSR's job too.** The control the server renders is
the control the user gets: a label for every input, an error announced next to the field (not only
in a console line), keyboard reach for everything clickable, contrast that survives the dark theme,
and focus landing on `<main data-loomor-focus tabindex="-1">` after a soft navigation. Because both
paints are the same markup, an ARIA relationship added by JavaScript after mount is a relationship
the first paint does not have — the no-JS read is the proof.

**Rule 7c — layout is never content.** The server renderer emits one element per line with a
two-space indent, and that whitespace lives only BETWEEN elements: a text run is
emitted with no prefix, a list whose entries include text is emitted inline, and a
whitespace-preserving subtree (`<pre>`, `<textarea>`) is emitted verbatim. Both paints therefore
build the same text node from the same run, because the client never invents padding. Two
consequences for an author. **Whitespace that spans a LINE BREAK is layout**: indentation you write
inside an element in a `.loomor` file is collapsed at compile time and can never reach the DOM, so
re-indenting never changes the first paint. **A space on the SAME line as the text is content**: it
survives both paints, and it is the separator a reader sees between two inline pieces —
`<b>ارسال عادی</b> — {{ eta }}` keeps the space after `</b>`, and `… حساب، <a>حساب من</a>` keeps the
one before the link. A paint that trims those (a server stripping a run's edges) flickers the space
in at hydration; 09 row 190 is where that was measured. A hydration report compares a text run after
collapsing whitespace, so it names a changed WORD or a missing separator, never padding. And inside
`pre`/`textarea` you get exactly the line breaks you typed on both sides, so a value placed there
must not be given extra indentation. The layout invariant
locks the rule, and the two emitters that obey it are the SSR code generator and the island injector.

**Rule 7d — a cached page says what it did on the WIRE, and the headers are the proof.**
`data-loomor-mode` decides the policy (§5) and `loomor serve` reports the decision on every response,
so caching is measured rather than assumed:

| Header | Value | Meaning |
|---|---|---|
| `x-loomor-cache` | `BYPASS` | `ssr`/`csr`: rendered per request, never stored (`cache-control: no-store`) |
| | `MISS` | no entry, or one rendered from another source: rendered now and stored |
| | `HIT` | served from the cache, still fresh (`ssg` stays a HIT until it is revalidated) |
| | `STALE` | the TTL passed: the OLD bytes are served and a refresh runs behind the request |
| | `REVALIDATED` | the request forced a synchronous re-render |
| `x-loomor-cache-age` | seconds | the served entry's age; present only on a cached answer (`0` on a `MISS`) |
| `cache-control` | `no-store`, or `public, max-age=0, s-maxage=<window>, stale-while-revalidate=<window>` | bypass, or cached — the window is the page's `ttl`, and a year for `ssg`, because only an explicit revalidate may replace that entry |

Two request-side facts complete the contract:

- **`X-Loomor-Revalidate: true` is the ONLY synchronous refresh.** It renders the page now, writes the
  entry and answers `REVALIDATED`; without it an expired `isr` page answers `STALE` and refreshes in
  the background, and an `ssg` page never changes. Only `GET`/`HEAD` are cached, and the key is path
  + query.
- **A revalidation re-RENDERS; it does not re-READ.** The bridge records were read at boot, so a
  forced refresh cannot surface an edited `__data` file (09 row 95, the trap in 05 §5). A per-request
  value belongs to the page's own loader; a current value belongs to the record's owner.
- **Publishing or unpublishing a page's data is not a cache event.** A cached `isr` page keeps
  serving its stored HTML until its TTL ends, and an `ssg` page never changes by itself. An app
  that publishes, unpublishes or edits a public page must force the refresh itself (a `GET` of the
  public URL with `X-Loomor-Revalidate: true`, or the same header from a server-side request); a
  forced revalidation that the page's loader answers with a refusal (`error(404)`) drops the
  cached entry, so the next plain request answers that refusal instead of the old page (09 row 252).

**Client side.** An `isr` page can ask for either refresh without a reload: `revalidatePage()` from
`loomor/runtime` re-fetches the current URL with `X-Loomor-Revalidate: true`, diffs the islands by
instance id and patches only the changed boundaries — the old instance is torn down (its effects and
`ctx.onUnmount` run), the fresh SSR markup is re-hydrated through the page's own entry, and
`loomor:island-revalidated` is announced. A generated entry already calls it once per burst of
`loomor:bridge-synced` writes (400 ms), and the mode gate means `ssr`/`csr`/`ssg` never do; the full
shape is 03 R21.

The cache rows lock all five states, the query key, the bypass and the survival of the cache
across a restart. Proving a cache is a header read, never an inference from the markup (06 §4).

**Rule 7e — a dynamic `:binding` is guarded; an authored literal is yours.** A `:binding` on a
URL-ish attribute (`href`, `src`, `xlink:href`, `action`, `formaction`, `poster`, `background`,
`data`, `cite`, `ping`, `srcset`, `imagesrcset`) drops `javascript:`, `vbscript:` and every
non-raster `data:` URL (SVG included) on both SSR and the client, and a list attribute is checked
candidate by candidate; a raster `data:image/png`, `jpeg`, `gif`, `webp`, `avif`, `bmp` or `x-icon`
value stays. A dynamic `:srcdoc` is always dropped: raw HTML has no safe interpolation, so write a
static `srcdoc` or build the frame another way. A dynamic `:style` carrying `url(`, `expression(`,
`@import`, `behavior:`, `-moz-binding` or a script scheme is cleared. A literal
`href="javascript:…"` or an `on*` handler written in the template is author markup and is not
rewritten; do not build one from data, and use a `:binding` for any value that can change.

**Rule 7f — the framework runs under `script-src 'self'`; a nonce is not threaded.** No
Content-Security-Policy is emitted: a policy is yours, in a `<meta http-equiv>` or a response
header. The supported shape is `script-src 'self'` — every script the framework injects is
same-origin and external (the entry, the chunk guard and the soft-navigation claim). A page that
renders a `<For>` row adds `'unsafe-eval'`, because a row expression is evaluated through
`new Function`; a policy without it breaks the row. Inline style attributes (a dynamic `:style`
and a hidden `<Show>`) need `style-src 'unsafe-inline'` (or `style-src-attr 'unsafe-inline'`). A
`'strict-dynamic'` policy with a nonce is NOT supported: the framework's scripts carry no nonce,
and `'strict-dynamic'` ignores `'self'`. `frame-ancestors` and `sandbox` cannot be expressed in
`<meta>`; send them as response headers. A strict policy never needs `'unsafe-inline'` for
scripts on a soft-navigation page, because its click claim is a same-origin external script.

---

## 8. What does not exist (do not code against docs that say otherwise)

| Phantom | Reality |
|---|---|
| streaming (`data-loomor-stream="lazy"`) | not implemented; [08-status.md](08-status.md) records the decision |
| `mount` / `unmount` keys in `defineIsland` | lifecycle is `effects.<name>.{onMount,onUpdate,onDestroy}` + `ctx.onUnmount` |
| `ctx.bridge.attach(bridge)` | removed — `bridges: […]` |
| `durability: 'persistent'`, `persist: { type, key }` | removed — `durability: 'synced'`/`'snapshot'` + `persist` above |
| `bindText(el, v)` two-argument form | `E_RUNTIME_REMOVED_API` |
| `onChange` | removed |
| `import` between features | a bridge or a shared cabin |
| a bundler, a UI/CSS library, a state library | nothing is bundled: the compiler compiles your sources, a bridge is your store, and a plain stylesheet in the shell's `public/` is enough (02 §1, README rule 11) |
| editing `node_modules/loomor/**` | the framework is consumed, not patched; read its source to answer a question (09 proves the claim) and write your own code against it |
| hand-editing `.loomor/` | generated; `dev`/`build` rewrite it |
| a second state container (custom store, `window.__state`) | the bridge is the only shared truth |

When a document and this table disagree, run the code once, then fix whichever is wrong — the
document when the tree is right, the code when the spec is (05 §7). Nothing here is a document to
leave standing.

---

## Self-check before you run anything

1. Every marker is empty, and every island has a marker somewhere (an unreferenced island is a
   `DEAD PAGE` / lost feature — see [05-failures.md](05-failures.md) §2).
2. No island under control flow or inside another declaration.
3. Every `<For>` has `each`/`as`/`key`, and the key is an expression over the item.
4. Every `{{ … }}` that reads state says `state.`, and no expression in a `<Show>` can throw.
5. Every bridge used in the script is in `bridges: […]`, and no bridge is created here — and every
   id in that list is read by this file (an unused declaration rides every page this island lands on).
6. Every write to a synced bridge is whole and only touches declared keys.
7. Every effect has non-empty, well-formed `deps`.
8. Nothing from §8 appears anywhere in the diff.
9. No interactive code lives outside an island file, and no `<Script>` top-level name is referenced
   by config (01 §1c, §4a).
10. Every displayed number the owner computes is READ, never recomputed; money stays an integer
    (01 §6 rules 9–10).
11. The document's `lang`/`dir` are the deployment's, and the dark theme follows the system
    (01 §7a).
