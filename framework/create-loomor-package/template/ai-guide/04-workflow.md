# 04 — Workflow

How a model should work on a Loomor project: the loop, the diff budget, the self-review, and the
handoff. The point is not ceremony — each step exists because skipping it has a known failure
mode attached.

---

## The loop

```
0. Orient    → what already exists that is 80% of this task?
1. Plan      → files, route, ids, data shape — before writing
2. Write     → smallest diff, page → island → data, no reformatting
3. Verify    → doctor → build → the gate that covers the change
4. Review    → the ten questions below, on your own diff
5. Report    → what changed, what ran, what you assumed
```

### 0. Orient (5 minutes, saves an hour)

- Find the sibling that already does this in the project: `ls apps/<front>/features/` and open the
  closest island. Loomor has one shape per job — when no sibling exists, [03-recipes.md](03-recipes.md)
  has the shape.
- `git status` and the current branch before anything else. Other agents share this checkout.
- If the task names a gate ("parity fails", "doctor complains"), run it first and read the failure
  **before** changing code. A fix without a reproduced failure is a guess.

### 1. Plan (write it down, even for yourself)

Say, in the plan: the route, the island name(s), the bridge id(s) and keys, the files touched.
Then write the **ownership table** — one row per entity the feature touches, four columns:

```
| entity          | who WRITES it        | who READS it         | lives in |
| cart            | the buyer's service  | buyer + its badge    | cart     |
| order           | the order service    | buyer (read-only)    | orders   |
| internal note   | the support service  | staff front only     | notes    |
```

It answers the question that costs the most when it is answered late: **which side owns this
record**. A row nobody writes is a page that renders defaults; a row two sides write is two truths
that disagree on screen; a row the client writes (money, stock, identity) is the 400 the boundary
refuses (01 §6). The table is also the front-boundary argument: two rows with the same writer and
the same record folder do not need two fronts (02 §3).

Four ids decide most of the design:

| Id | Where it appears | Must match |
|---|---|---|
| island name | `<Island name>`, file name, `data-loomor-island` | all three, exactly |
| bridge id | `createBridge('<id>')`, `bridges: ['<id>']`, `apps/<app>/__data/<id>.json`, `apps/<app>/__mocks/<id>.mock.js` | all four |
| route | page path + `routing.routes` (only if bent) | the link you write |
| key | `projection` / record field + `<For key>` | the field, never an index |

If two of these are undecided, the task is not ready to write — decide them or ask.

### 2. Write

- **Smallest diff that satisfies the request.** No renaming, no reordering, no "while I'm here".
- **One concern per file**: page markup in `.html`, behaviour in the island, data in the bridge,
  network in a service or a `fetch` inside an async handler.
- **Data before UI** — but which of the two folders that is depends on ONE question: does a backend
  answer yet?
  - **No backend yet (the normal start).** The first file of a bridge is
    `apps/<app>/__mocks/<id>.mock.js` — `export default { … }`, the same SHAPE the record will have.
    That folder is what `loomor dev` reads, and a project that writes only `__data` has no fixture
    layer at all: dev paints the record file and every invented field looks shipped (02 §1, 05 §6).
    It is also all the "backend" a UI needs while the UI is being built: no server process, no port,
    nothing to install. **Do not hand-roll an HTTP mock** (an `http`/`express` server of your own, or
    a stub service module returning literals) where a fixture answers: that is a SECOND data home the
    model does not know about — the per-bridge ladder, the record-coverage warning and the shape check
    all stop applying to it — and its values drift from the record the deploy will boot. Reach for a
    real server only for a behaviour that cannot be expressed as data (a write the boundary must
    refuse, a stream, an auth handshake).
    The fixture is never throwaway either: `dev` keeps reading it after the backend exists, and when
    the page must SHIP you promote it into `apps/<app>/__data/<id>.json` — the same shape, so the
    promotion is a copy — or let `loomor snapshot --front <name>` write that file from a real owner.
  - **The backend is live.** `loomor snapshot --front <name> --base <origin>` writes
    `apps/<app>/__data/<id>.json`, and then `dev.mocks: false` in `loomor.config.js` makes dev boot
    THAT model instead of the fixtures — the preview and the deploy paint one record
    (02 §4 `dev.mocks`). Keep the mocks folder: it is the offline story, and `serve`/`build` never
    read it.

  Writing the record file first is still right (it is what `build`/`serve` boot and what `snapshot`
  owns); the point is that a project WITHOUT a backend must not leave the fixture out, because the
  file dev actually reads is the fixture. A UI invented before its record invents fields the server
  does not have — the exact shape of the field the server never had (05 §3).
- **Copy the shape, change the content.** If you find yourself writing a `useEffect`-like
  workaround, an event listener on `document`, or a proxy, stop: you are past the contract.

**Never touch:** `.loomor/**` (generated), a `*.html` page a `build` generated from markdown,
lockfiles, `dist/**`, another front's feature to "make mine work", and `node_modules/loomor/**` — the
framework is what you build against; read it to answer a question, never to patch it (a patch is lost
on the next install, and the project then runs code nobody can review).

**Install nothing.** There is no bundler, no UI kit, no CSS framework and no state library to add: the
compiler compiles the tree, a `bridge` is your store, and a plain stylesheet in the shell's `public/`
folder is the styling story when the project declares no CSS pipeline (02 §1). If the missing piece is
a *pattern*, it is a recipe in [03-recipes.md](03-recipes.md) — not an npm package.

**Re-run `doctor` after each slice, not only at the end.** A scan/wiring/compile failure is cheapest to
read while you still remember the change that caused it, and a from-scratch project accumulates three
of them before its first page renders.

### 3. Verify — smallest check that covers the change

| You changed | Run | Green means |
|---|---|---|
| a page or an island | `npx loomor doctor .` | scan + wiring + compile + bridge sync all pass |
| a bridge or a write | `doctor` again, then the flow by hand | the record reaches the page it owns, and the server refuses a partial one with a `400` that names the key |
| SSR or client output | the project's parity pass (a no-JS fetch per route compared with the hydrated DOM) | every route's server markup equals what the client builds |
| hydration or an entry | the hydration sweep over the project's routes | every marker mounts, no console error, no failed request |
| routing or navigation | a click-through of the links you touched | the route resolves, focus lands on `<main>`, nothing outside a `preserve`/`permanent` mark is lost |
| a flow (form, filter, checkout) | the flow's own e2e file, run alone | the flow completes from a cold load and after a reload |

If you are working *inside* the framework's own repository, its gates are the ones in
[06-testing.md](06-testing.md) — `npm test` for the conformance suite, the parity/hydration/smoke
gates for a real front. A project that has no such gate yet should get one before its second
feature: the sweep is the only thing that catches a marker nothing mounts.

Rules for reading a red gate — see [06-testing.md](06-testing.md) for the interpretation table:

- **Repair the cause, never the assertion.** Relaxing a check to get green is the one change that
  is always wrong here.
- **Rerun the affected check after a fix**, and only that one.
- **A gate you could not run is a limitation, not a pass.** Say which and why.

### 4. Review your own diff (the ten questions)

1. Is every island marker empty, and does every island have a marker?
2. Does the no-JS HTML show the content (a parity pass would catch it otherwise)?
3. Is every `<For>` keyed by data, and does it read a field the record actually has?
4. Does any expression inside `<Show>` / a hidden `<If>` throw when the data is absent?
5. Is every bridge this island uses declared in `bridges: […]` — and none created here?
6. Is every synced write whole, and limited to declared keys?
7. Does the new data file and its mock agree on shape and ids?
8. Did I add a second mechanism for something Loomor already does?
9. Did I edit a generated file or another front?
10. Can I name the FIN section, doc or gate behind each non-obvious choice?

Any "no" is a defect, not a style note.

### 5. Report

```
Changed: <files> — <one line each>
Route/ids: <page path> → <island name>; bridge <id> keys <k1,k2>
Verified: <commands actually run> — <result>
Assumed: <what the request left open and how you resolved it>
Known gaps: <checks not run, doc/code mismatches found>
```

The "Assumed" line matters more than it looks: the next agent has no memory of your reasoning,
and an unstated assumption is the next regression.

---

## Token economy

A 40 000-line core cannot be read. Do this instead:

- **Search, then read a window**: `grep -n` / `rg` for the symbol, then read ±60 lines.
- **Read one sibling feature end to end** (page → island → bridge → data). That teaches the shape
  faster than any amount of documentation, including this one.
- **Do not read `dist/`** — it is minified output of `src/`.
- **The framework package is readable.** When you need what a compiler module does, its source sits
  inside the installed package — search the symbol, read a window, and treat what you read as the
  rule. "It does not say" is a guide gap worth reporting.

---

## When to stop and ask

Ask when the request leaves a **contract** undecided, not when it leaves a detail undecided:

- a new route that collides with an existing one, or a page that changes an existing URL;
- a new bridge whose entity already has a home (two homes = two truths);
- a write to money, stock or identity (server-owned by rule, not by preference);
- a change to the runtime's 16-method surface, a FIN document, or a frozen contract.

Decide and state the assumption for everything else: naming, copy, spacing, which of two existing
components to reuse, the exact field names of a new local record.
