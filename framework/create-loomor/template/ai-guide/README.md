# Loomor — AI guide

**Audience:** a model that has to build or change a Loomor frontend and cannot read 40 000 lines
of core first.
**Promise:** read this file, then the one chapter your task needs, and you can produce code that
passes `doctor`, a hydration sweep and a server/client parity pass without reading the compiler's
internals.
**Non-promise:** this is not API reference. When you need a signature, the authority list below says
where it lives.

> Loomor is *AI-friendly* because it is strict: a small number of rules, mechanically checked,
> and a failure that names itself. The rules are not style preferences — each one is enforced by
> the compiler, the validator, a conformance test or a gate, and this guide always says which.

```
Guide version:     1.200
Verified against:  framework package 0.6.0, create-loomor 0.6.0, create-loomor-package 0.6.0, on 2026-12-23
Status:            release candidate — rules and recipes match the code on that date
```

> **Version labels, and the one number this guide skips.** A row can be written together with the NEXT
> release, so the status history and the line above can differ by one: **1.109** is what
> [08-status.md](08-status.md) calls the projection read-key fix, and the version line went `1.108` →
> `1.110` in the commit that wrote both rows. A project report that cites "the 1.109 build" means that fix.

> **Editing this guide?** The version is a claim, not decoration. Change what a capability can do —
> a new row or a changed verdict in [08-status.md](08-status.md) — and you bump `Guide version`
> (`1.x` → `1.x+1`) **in the same commit**, so a reader can tell two copies apart instead of diffing
> them. A rule edit moves its row in [09-traceability.md](09-traceability.md) the same way.
>
> **What a chapter may name.** These chapters are handed to a model on their own, so a reference its
> reader cannot follow is a defect: a path into another documentation tree, a frozen specification's
> number, a file, symbol or test of the framework's implementation, a command that is not one the
> framework itself offers, or a named project. What stays is the framework's own surface — its
> commands, the keys a project writes, its import paths, the codes it prints — the addresses inside
> this folder, and the files a project of the reader's own has.

**The golden rule — Documentation First.** A pattern that is not in this guide is **not
supported** until the running framework confirms it: investigate it first (the compiler's own error,
the compiler's source, a conformance test), then implement, and say what you verified it against.
Do not carry React, Vue, Svelte or Astro habits into Loomor; the syntax you will reach for is usually
the one thing that does not exist.

---

## Getting this guide

A project created with `npx create-loomor my-app` or `npm create loomor-package my-island` carries
this guide in `ai-guide/` and an `AGENTS.md` entry file at the project root. In an existing project,
`npx loomor ai-guide --write` installs or refreshes both. `npx loomor ai-guide` prints this entry
chapter, `npx loomor ai-guide --list` lists the chapters, and `npx loomor ai-guide --all` prints the
whole guide. The same files are published as raw text beside the online documentation.

---

## The eleven rules

Breaking any of these produces code that either does not compile or silently loses SSR. Nothing
else in this guide matters as much. Severity is the cost of the failure: **CRITICAL** breaks the
page or the architecture, **HIGH** creates a bug that only shows up later.

| # | Sev | Rule | Authority | What breaks |
|---|---|---|---|---|
| 1 | CRITICAL | A page is HTML plus **markers**. Islands are assembled and hydrated by the build, never mounted by hand. | the build's entry generator | a hand-written `mount()` double-mounts or never runs |
| 2 | CRITICAL | **An island marker must be empty.** `<div data-loomor-island="X"></div>` — no children, not even a skeleton. | the compiler's island injector | authored children silently suppress SSR: the page ships a blank island |
| 3 | CRITICAL | **Never nest an island** inside an island, a cabin, `<If>`, `<Await>`, `<Switch>`, `<For>` or `<slot>`. | the validator's declaration-site check | `E_COMPILE_NESTED_ISLAND` / island never hydrates |
| 4 | HIGH | A `<For>` row names its identity: `key` is an **expression over the item**, never an index. `<Cabin>` is fine inside a row; an `<Island>` and an `<ErrorBoundary>` are refused; a per-row visibility toggle goes in `<Show>`. | `E_COMPILE_FOR_MISSING_KEY` / `E_COMPILE_FOR_ATTR` / `E_COMPILE_FOR_ALIAS`; the validator and the code generator | a delete renumbers every later row, or the item is rebuilt and loses DOM state |
| 5 | HIGH | State is **sugar, not magic**: keys are identifiers, defaults are JSON constants, and `'@key'`-style sugar never hides a dependency. The config itself is a **literal** at `defineIsland(...)` — a factory call, an imported object, a spread or a computed `bridges` list is refused, never emptied. | `E_COMPILE_STATE_KEY`, `E_COMPILE_STATE_UNRESOLVED`, `E_COMPILE_CONFIG_NOT_LITERAL` | `E_COMPILE_*` at build, or a stale value at runtime — before 1.129 the second one: an island with no state, no declared bridges and no handlers, every command green |
| 6 | HIGH | **Effects declare their dependencies.** A dep must name a channel the runtime can dispatch: a declared state key, `state.<key>`, `bridge.<id>.<key>`, or a computed name (a `props.<key>` read is accepted but carries no channel). `deps: []` is mount-only; no `deps` (or `deps: null`) wires no `onUpdate`, so keep such an effect to `onMount`/`onDestroy`. | `E_COMPILE_EFFECT_DEP`; the runtime's effect binder | `E_COMPILE_EFFECT_DEP` |
| 7 | CRITICAL | **One entity, one bridge, one home.** Create it at module scope; read it only through `bridges: ['id']` + `ctx.bridge('id')`. | the runtime's bridge registry | `E_*` duplicate bridge, or two truths that disagree |
| 8 | CRITICAL | A synced bridge is written **whole** (`set({…})` with every key) and only by the side that owns it — a record needs an OWNER (a backend origin, or the dev server; `persist.storage` stores nothing). Projection keys are read-only. `loomor build` **enforces** the owner: a front with `synced` bridges and no `backend.origin` is refused, because the origin is baked into the page manifest and a `dist` mounts no `/api/bridges` (01 §6). | `loomor build` (the page manifest) and the runtime's write path | `400` naming an undeclared key or a wrong type; a partial write is KEPT and replaces the rest / `E_BRIDGE_DERIVED_SET`; `[loomor build] N synced bridge(s) … no backend.origin` |
| 9 | CRITICAL | **SSR is the product.** Every island must show its content with JavaScript disabled, and the first client paint must equal the server paint. | the SSR and hydration sweep | blank page in the HTML, or a hydration flash |
| 10 | CRITICAL | **Do not invent surface.** There is no streaming, no `mount`/`unmount` lifecycle key, no `ctx.bridge.attach`, no `durability:'persistent'`. | the compiler's tag catalogue and the runtime's surface | code that typechecks against a document and fails at runtime |
| 11 | HIGH | **Install nothing and patch nothing.** The compiler is the only build system: no bundler, no UI/CSS/state library, and the framework package you build *against* is never a file to edit. Need a pattern? [03-recipes.md](03-recipes.md) is complete on purpose — if the shape you need is not there, that is a defect in this guide: confirm the shape against the tree and add the recipe in the same change, rather than inventing a second mechanism. | 02 §1, 04 §2 | a second build system, a dependency the runtime never loads, or a local patch the next install overwrites |

---

## The mandatory workflow

```
UNDERSTAND  read this file + the chapter your task needs; find the sibling that already does it
PLAN        name the route, the island, the bridge id and its keys — before writing
IMPLEMENT   smallest diff: page → island → data; copy a recipe, do not invent a shape
VALIDATE    doctor after every slice, then the checks 12 makes obligatory for what you touched
REVIEW      the ten questions in 04-workflow, the checklist in 07, the contract in 12
```

Which chapter to consult, and when:

| Step | Consult |
|---|---|
| picking a file location, a route, a config key | [02-anatomy.md](02-anatomy.md) |
| writing an island, a template, a bridge, a write | [01-contract.md](01-contract.md), then [03-recipes.md](03-recipes.md) |
| deciding *whether* Loomor supports something | [08-status.md](08-status.md) — implemented, planned or removed |
| which `data-loomor-*` may I write, and where | [11-attributes.md](11-attributes.md) — the whole namespace, one row per name |
| a failure you cannot name | [05-failures.md](05-failures.md) |
| choosing a command | [06-testing.md](06-testing.md) |
| a question the guide does not answer — does the tree accept this? | [10-verification.md](10-verification.md) — the probe, the emitted module, the printed list |
| finishing | [07-checklist.md](07-checklist.md) |
| deciding what "done" means — the obligatory and conditional checks, the rejections, the report | [12-delivery.md](12-delivery.md) |

---

## The authority ladder

When two sources disagree, the one higher in this list wins. Do not "fix" the winner in your head —
report the mismatch.

1. **What the framework does when you run it** — the compiler, the validator and the runtime, both
   their behaviour and the source that ships inside the installed package. If a recipe here
   contradicts them, the code wins and this guide is wrong.
2. **This guide's own record** — [09-traceability.md](09-traceability.md) states, for every claim
   here, what proves it, and [08-status.md](08-status.md) states what state a capability is in.

This guide is a *distillation*, so it is allowed to be less complete than the framework is; it is not
allowed to be more confident than the framework is. When a rule cannot be settled against the
framework, treat it as unknown and write down what you checked.

---

## Map

| Chapter | Read it when |
|---|---|
| [01-contract.md](01-contract.md) | always, before the first line of code — islands, templates, markers, the page→entry contract, bridges, state, SSR |
| [02-anatomy.md](02-anatomy.md) | you are deciding *where a file goes* or *what a route will be* |
| [03-recipes.md](03-recipes.md) | you need a page, an island, a bridge, a cabin, a form, an async block, a guarded write, a list on a bridge, an image, a region, a motion, a navigation, or the shell (head/header/footer) every page shares |
| [04-workflow.md](04-workflow.md) | start of every task — the loop, and the self-review before "done" |
| [05-failures.md](05-failures.md) | something is blank, doubled, not hydrating, or 400s |
| [06-testing.md](06-testing.md) | you are about to run or interpret the test estate |
| [07-checklist.md](07-checklist.md) | final pass, one page |
| [08-status.md](08-status.md) | deciding whether a capability is implemented, limited, planned or removed |
| [09-traceability.md](09-traceability.md) | you need the source and the check behind a rule |
| [10-verification.md](10-verification.md) | the guide does not answer your question yet — you are about to measure the compiler instead of guessing, and to write the finding down |
| [11-attributes.md](11-attributes.md) | you are about to write a `data-loomor-*` attribute and want the exact name, owner and values |
| [12-delivery.md](12-delivery.md) | before you call anything finished — the obligatory checks, the conditional ones, the rejections, and the handoff's shape |

---

## The 60-second orientation

```
<project root>/               loomor.config.js + package.json live here (not in apps/<front>)
  apps/
    <front>/                  one audience each; a front is selected with --front
      features/<feature>/
        pages/*.html          routes: index.html → /, about.html → /about
        islands/*.island.loomor   LDT template + <Script>defineIsland({…})</Script>
      shared/                 THIS tree's shell: islands/, cabins/, layout/, styles/,
                              assets/ (fonts), bridges/, logic/ — no folder is shared
                              between fronts, so every front carries its own copy
      __data/  __mocks/       THIS app's records and dev fixtures (derived, never configured)
      public/                 the folder this front serves at / (derived: apps/<app>/public;
                              fronts.<name>.public overrides it)

The whole tree — every folder, and which one owns what — is [02-anatomy.md](02-anatomy.md) §1.
```

Four facts that cost the most time:

- The **island's markup is not the page's markup**. The page holds an empty marker; the island owns
  the subtree, and the injector fills it at build time.
- **`apps/<app>/__data` is the product, `apps/<app>/__mocks` is the dev ladder.** Both folders are
  DERIVED from the app tree, so there is no key that names them (a `data`/`mocks` key is a config
  error); `loomor dev` reads the mock first, and a field missing from the mock is a field your island
  will *not* see, even though the JSON has it.
- **With no backend yet, the FIRST data file of a bridge is the fixture.**
  `apps/<app>/__mocks/<id>.mock.js` needs no process, no port, no install and no database: write it,
  run `loomor dev`, and the page has data (04 §2). Never stand up an HTTP mock server, a fake API
  module or a stub service where a fixture folder does the job — that is a second data home nobody
  declared, and the framework's own ladder stops applying to it. The fixture is not scaffolding: it
  stays in the tree, `dev` keeps reading it, and the page has the same values again after any
  restart. When the page must ship or a real backend arrives, promote the fixture into
  `apps/<app>/__data/<id>.json` — the same SHAPE, so the promotion is a copy — or write it with
  `loomor snapshot` once the owner exists; `build`/`serve` boot the record, never the fixture.
- **Nothing is reactive by accident.** No proxy, no polling: a value changes in the DOM only
  because a template expression reads it and something wrote it.

---

## When you are stuck

1. Re-read the rule you are about to break, in [01-contract.md](01-contract.md).
2. Find the shape in [03-recipes.md](03-recipes.md) — a recipe that is missing is a defect in this
   guide: write it once you have confirmed the shape, not an invented second mechanism.
3. Look the symptom up in [05-failures.md](05-failures.md).
4. If this guide and the running framework disagree, the **framework wins** — and the correction
   belongs to the same change (05 §7): fix the sentence here (or the doc it came from) so the next
   reader does not meet the same wrong rule.

Do not resolve an ambiguity by adding a second mechanism (a proxy, a hand-rolled store, a manual
`addEventListener` on `document`). Loomor's whole value is that there is exactly one mechanism per
job, and a parallel one is not a workaround — it is the next bug.
