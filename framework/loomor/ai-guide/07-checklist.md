# 07 — Checklist

One page. Use it before saying "done", and as the review rubric for someone else's diff.

---

## A. Before writing

- [ ] I found the closest existing feature and read its page → island → bridge → data.
- [ ] The route, island name, bridge id and keys are decided (and written down).
- [ ] I know which entity already owns the data I am about to display.
- [ ] The ownership table is written (04 §1): one row per entity — its writer, its readers, its home.
- [ ] I know what the server decides, and what the client may decide.
- [ ] `git status` is clean of other people's work, and I am on the branch I think I am.

## B. The page

- [ ] The file is under `features/<f>/pages/`, named `*.html`, and its URL is what I expect.
- [ ] `data-loomor-head` / `-header` / `-footer` are used, not pasted markup.
- [ ] `<main data-loomor-focus tabindex="-1">` exists when soft navigation can land here.
- [ ] The entry `<script type="module" src="/features/<f>/<f>.entry.js">` is present and correct,
      and I did **not** create the entry file (the compiler writes it — 01 §1b).
- [ ] A link to another front is absolute and points at that front's ORIGIN, read from the PUBLISHED
      front map (`__LOOMOR_PAGE_MANIFEST__.fronts.<name>.origin`) — in SSR and in the browser alike —
      with the loopback port resolved from `location`, and no copy of the address in app code (03 R22).
- [ ] A one-front project declares no `fronts` key, and I passed no `--front` (02 §3).
- [ ] Every island marker is **empty** — no skeleton, no spinner, no `aria-busy` child.
- [ ] `data-loomor-island="X"` matches the file name and `<Island name="X">` exactly.
- [ ] A route that carries an id (`/tasks/[id]`) renders its own empty state for an id with no
      record — still a 200, still a populated marker, no throw and no console error — and the empty
      state is in the SERVED HTML: an island that is `ssr="false"` (or a client-only branch) cannot
      be the only place it exists, or a crawler and a no-JS reader get a blank 200.
- [ ] Each empty state says WHY it is empty (filter matched nothing / no record / an id this page
      does not read), and the loading and error states carry their failure path and a retry.
- [ ] `pages/404.html` exists for THIS front (02 §2) — its own markers, its own islands, a way back.
- [ ] Every static file I ship is under `apps/<app>/public/` — the front's own folder — and never a
      `public/` at the project root: nothing serves or copies that root folder, so the scan refuses
      it. `fronts.<name>.public` is the only override (02 §1, 09 row 156).

## C. The island

- [ ] `<Template>` has a single root; `<Script>` holds a bare `defineIsland({…})`.
- [ ] No `<Island>` under control flow, inside another island, a cabin or a slot.
- [ ] Every `<For>` has `each`/`as`/`key`; the key is an expression over item data, not an index, and
      the alias is an identifier of its own — not `state`/`ctx`/`getBridge` and not the alias of an
      enclosing loop (01 §3, `E_COMPILE_FOR_ALIAS`).
- [ ] `<Cabin>` is used for rows; `<Island>`/`<ErrorBoundary>` never inside a row.
- [ ] A region that can fail on its own has ONE `<ErrorBoundary>` with a direct `#fallback`, placed by
      scope and never inside a `<For>` or a branch body (03 R26).
- [ ] Async data uses `<Await>`'s three arms, `#pending` carries the final layout and `role="status"`,
      and the resolved value is written where `#fulfilled` reads it (03 R27).
- [ ] An exclusive state uses `<Switch>`/`<Case match>`/`<Default>`, with the `<Default>` written unless
      "nothing" is intended (03 R27).
- [ ] An image is `<Image>` with `width`+`height` and an `alt` (empty for decoration), `priority` only
      on the one above the fold (03 R28).
- [ ] A toast/modal is a `<Portal>` whose target is declared in the page, never inside `<Show>`; raw
      markup is `<Html>` only for trusted input; text is `<Text>` (03 R29).
- [ ] A library that owns its DOM is a `<Sandbox>` whose factory returns `{ dispose }`, with input and
      output on `io` — and I know it scopes the DOM, not the JavaScript realm (03 R31).
- [ ] Every template read is prefixed: `state.` / `props.` / `computed.` / `bridge.<id>.`.
- [ ] Every expression inside `<Show>` or a hidden `<If>` is null-safe (the server evaluates it).
- [ ] No `data-testid` is used as a runtime selector; own nodes use `data-loomor-target`.
- [ ] Every control has a label, every error is announced next to its field, and everything
      clickable is reachable with the keyboard (01 §7b).
- [ ] No hand-written `mount`, no `addEventListener` on `document`, no proxy, no second store.
- [ ] An `isr` page that must refresh from the client calls `revalidatePage()` (never `patchIslands`),
      and every value that must survive a revalidation lives in a bridge (03 R21).
- [ ] A motion is declared in the template (`<Motion>`/`<Animate>`, never a callback), `when` reads only
      `state.*`/`bridge.*.*`, an entrance uses `strategy="skip"` (it suppresses the start mount would
      make, not the trigger it names), and nothing expects a timeline to
      survive a revalidation (03 R23).
- [ ] An island-in-island layout is two flat markers plus `host-of` (or a cabin); the host's template
      really has the named region, because a wrong name fails the scan rather than rendering somewhere
      unexpected (03 R24).
- [ ] No interactive unit outside an island file — no page `<script>`, no `header.js` (shared chrome
      is a shared island, 01 §1c) — and no `<Script>` top-level name read by `config` (01 §4a).
- [ ] No `import` between features.

## D. State and effects

- [ ] State keys are identifiers; defaults are JSON constants.
- [ ] Derived values live in `computed` and read through `c.*`.
- [ ] `init` does not rely on `this`; cleanup goes through `ctx.onUnmount` or a returned disposer.
- [ ] Every effect has `deps` in a legal form (`'key'`, `'state.key'`, `'bridge.<id>.<key>'`,
      a computed name, or `[]` for mount-only).
- [ ] Lists are replaced with a new array, never mutated in place; a list operation on a bridge goes
      through `useBridge`, not a hand-rolled read-modify-write (03 R25).
- [ ] An optimistic write restores on failure and re-throws, and a `bindForm` disposer is handed to
      `onUnmount` (03 R25).
- [ ] A growing list renders a WINDOW from a page-scoped cursor bridge (rows stay in their entity's
      record), keyed so an append adopts the rows already on screen, with the same handler behind a
      button for browsers with no `IntersectionObserver` (03 R19).

## E. Bridges

- [ ] The bridge I use is declared in `bridges: […]`; I did not create one in the island — and
      every id in that list is read by this file (an unused declaration rides every page it lands on,
      01 §6).
- [ ] The id exists in exactly one file, and that file is in the right home
      (a mounted package's `loomor.bridges` for several fronts, the app's
      `shared/bridges/` for one tree, `features/<f>/bridges/` for one feature).
- [ ] Every synced write sets **all** declared keys in one `set`.
- [ ] An owner outside the framework unwraps `body.data` before validating — the record is the
      frame's `data`, never the body itself (01 §6).
- [ ] I never write a `projection` key.
- [ ] Money, stock, identity and coupon decisions come from the server.
- [ ] Every number the server owns is READ, never recomputed here; money stays an integer (01 §6
      rules 9–10).
- [ ] The record I write is one a user WRITES: it stays in single-digit KB, and its item count comes
      from CONFIG, not from the data — a board, a feed or an order list is one record per entity plus
      a small index (01 §6 rule 13, 03 R34).
- [ ] No fact that belongs to ONE client and expires (presence, typing, a cursor) sits in a record
      anyone reads: the server writes it on a heartbeat and the client never `set()`s it (01 §6
      rule 14, 03 R32).
- [ ] `apps/<app>/__data/<id>.json` exists, and the `__mocks` fixture has the same shape and the same ids.

## F. SSR and parity

- [ ] The no-JS page shows the content (marker not empty, `ssr` not disabled).
- [ ] First client paint equals the server paint: no client-only value in the initial frame.
- [ ] Nothing in the first render reads a clock, a random number or `window`.
- [ ] Preserve/permanent marks are on the boundaries that must survive a soft nav.
- [ ] A depth that must survive Back lives in island state or a `scope: 'page'` + `durability:
      'ephemeral'` bridge — never in page props or page data (03 R20).
- [ ] Nothing in app code writes scroll (`window.scrollTo`, `history.scrollRestoration`): the runtime
      restores it after state (03 R20).
- [ ] A form that must submit with JS off is `<Form native action="…" method="post">` pointed at a
      service — never `<Form submit>` with `method="post"` and no `action` (03 R6).
- [ ] I did not try to fix a hydration whitespace mismatch by re-indenting the template: whitespace
      that spans a line break is layout and is collapsed on both paints, while a same-line space at a
      text run's edge is content and must be the same on both (01 §7c).

## G. Verification (report the exact commands)

The list below is the short form; [12-delivery.md](12-delivery.md) is the contract — which check is
obligatory for every project, which one becomes obligatory because of what you touched, and which
answers are rejections rather than taste.

- [ ] `loomor doctor .` — green, and re-run after each slice rather than once at the end. Its
      render pass is ON by default: a page whose loader cannot answer (a session, a backend that is
      not running here) is a WARNING naming the route, not a failure; `--no-render` skips the pass
      where the tree must not be rendered at all (08 §3, 09 row 158).
- [ ] If a page is `isr`/`ssg`, I proved the cache from the wire (`curl -sI`, `x-loomor-cache`), not
      from the template — and I know whether a refresh needs `X-Loomor-Revalidate: true` (01 §7d).
- [ ] One click-through of every route: no `console.error` and no failed request (404 resource,
      broken import, missing asset).
- [ ] `loomor build` — green (if the core changed).
- [ ] `loomor build` **without `--no-gate`** on a project that mixes `ssg` pages with pages declaring
      `data-loomor-mode="ssr"`: the gate must be green, because those routes are `optedOut` (served by
      `loomor serve`), not missing. A gate that names them, or a page manifest naming
      `/assets/islands/...`, is an install older than guide 1.49 (09 rows 109–110) — upgrade; do not
      ship the project with the gate off.
- [ ] `npm test` — green (if the core changed).
- [ ] the hydration-parity pass and the hydration sweep — green, and I know whether the run needed
      tab rebuilds or slow-settle reloads.
- [ ] If the project ships a Service Worker or any offline shell, I can say WHICH URLs it caches and
      what invalidates that cache: a document, a font and an icon may be cache-first; a MODULE URL
      (`/runtime/*`, `/islands/*`, `*.mjs`) may not — the framework upgrades a module in place, under
      a fixed URL, so a cache-first worker keeps serving the old one to every visitor who ever loaded
      a page (12 §3, 05 §6). It is DECLARED, never dropped in the static folder, and its source is a
      `.loomor` entry with one `<Script>` block: `serviceWorker: { entry, cacheName }`, tokens left
      where the stamped values go, `doctor` reporting the URL it is served at. A plain `.js` entry is
      accepted and stamped, but it is the retired shape — a worker copied into the static folder is
      the one no build can stamp (01 §1c, 03 R33).
- [ ] the smoke flow — green (if a flow, a bridge or a server-owned write changed).
- [ ] every link and asset path I wrote resolves — a dead one is a 404 nobody sees until a visitor hits it.
- [ ] Any gate I could not run is named in the report as a limitation, not omitted.

## H. Report

- [ ] Changed files, one line each.
- [ ] Route and ids I introduced.
- [ ] Commands run and their results.
- [ ] Assumptions I made where the request was silent.
- [ ] Limitations: what I could not verify and what a reader must assume instead (`persist.storage`, a
      runtime feature the guide marks planned, a check that would not run).
- [ ] No conflict carried forward: if the guide and the tree disagreed, the same change corrected one of
      them (05 §7) — the report names the correction, not a note.

---

## The five sentences that mean "stop and reconsider"

1. "I'll keep the island's state in sync with a listener."
2. "I'll hand-write the mount so I control the order."
3. "The mock doesn't have that field, so I'll guard it in the template."
4. "I'll relax the assertion, the behaviour is close enough."
5. "I'll add a small store to avoid touching the bridge."

Each of these is a second mechanism. Loomor's value is that there is exactly one; a parallel one
is not a shortcut, it is the next bug.
