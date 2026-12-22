# 03 — Recipes

Copy a recipe; do not invent a shape. Each recipe is complete on purpose — the files it shows are
the files you write, and nothing here sends you to another project for a missing detail.
Placeholders are `<angle-bracketed>`.

---

## R1 — A static page with the shell

`apps/<front>/features/<f>/pages/<stem>.html`

```html
<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head data-loomor-head="<HeadIsland>">
  <title>…</title>
</head>
<body class="bg-gray-50 text-gray-900">
  <header class="sticky top-0 z-50 border-b bg-white" data-loomor-header="<HeaderIsland>"></header>

  <main class="mx-auto max-w-6xl space-y-8 px-4 py-8 outline-none" data-loomor-focus tabindex="-1">
    <h1 class="text-xl font-black">…</h1>
    <!-- an empty marker, nothing inside it -->
    <div data-loomor-island="<IslandName>"></div>
  </main>

  <footer class="mt-16 bg-gray-900 text-gray-300" data-loomor-footer="<FooterIsland>"></footer>

  <script type="module" src="/features/<f>/<f>.entry.js"></script>
</body>
</html>
```

- `data-loomor-head` / `-header` / `-footer` compose the shared shell islands; do not paste markup
  that already lives in `<HeaderIsland>`/`<FooterIsland>`.
- `data-loomor-focus tabindex="-1"` on `<main>` is the app's convention: after a soft navigation,
  focus has a target that is not `<body>`.
- `/features/<f>/<f>.entry.js` is named by the page but **generated** by the compiler; do not create
  the file. A hand-written one silently overrides the generated registration (01 §1b).
- A page for an app without its own shell omits those three attributes; it does not invent one.
- The page above is complete: title, the three shell attributes, one empty marker, the generated
  entry. Nothing else belongs in a `.html` page.

---

## R2 — An island: state, computed, handler

`apps/<front>/features/<f>/islands/<Name>.island.loomor`

```html
<Island name="<Name>" priority="medium">
  <Template>
    <section data-testid="<name>" class="space-y-3">
      <input :value="state.q" @input="handlers.setQ($event.target.value)"
             placeholder="جست‌وجو" class="rounded-lg border px-3 py-2 text-sm" />

      <p data-testid="<name>-count">{{ computed.rows.length }} نتیجه</p>

      <For each="computed.rows" as="row" key="row.id">
        <a :href="'/products/' + row.id" class="block rounded-lg border p-3">{{ row.name }}</a>
      </For>

      <If cond="computed.isEmpty"><p class="text-sm text-gray-500">چیزی پیدا نشد.</p></If>
    </section>
  </Template>

  <Script>
  defineIsland({
    props: { items: { type: 'array', default: [] } },
    state: { q: '' },
    computed: {
      rows(c) {
        const q = c.state.q.trim().toLowerCase()
        return q ? c.props.items.filter((r) => r.name.toLowerCase().includes(q)) : c.props.items
      },
      isEmpty(c) { return c.computed.rows.length === 0 },
    },
    handlers: {
      setQ(c, v) { c.state.q = v },
    },
  })
  </Script>
</Island>
```

Why this shape: `computed` is where derived data goes (deps are extracted statically, so it must
read what it depends on through `c.`); `state` is what the user types; the loop key is the record
id; the empty state is an `<If>` because there is no `else`.

**Two empty states, and both are the island's own.** `rows.length === 0` is the empty list; a route
that carries an id with no matching record (`/tasks/t-999`) is the empty *record* — the same `<If>`
arounds it, the island renders genuinely empty, and the page is still a 200 with a populated marker
(no 404, no throw, no console error). A missing record is data, not a routing failure: the route
exists, so `dev.notFound` is the wrong answer here, and an unguarded `state.item.title` is the other
wrong one — that is the SSR 500 in [05-failures.md](05-failures.md) §5.

Verify: `loomor doctor .` sees the island, and the page's no-JS HTML already contains the rows.

---

## R3 — An island that reads shared data (no writes)

```html
<Island name="<Name>" priority="high">
  <Template>
    <section data-testid="<name>">
      <If cond="bridge.<id>.<key>">
        <h1>{{ bridge.<id>.<key> }}</h1>
      </If>
      <If cond="!bridge.<id>.<key>"><p>اطلاعاتی برای نمایش نیست.</p></If>
    </section>
  </Template>
  <Script>
  defineIsland({
    // declaration only: the bridge is created in its own file, never here
    bridges: ['<id>'],
  })
  </Script>
</Island>
```

Template reads use the prefix form (`bridge.<id>.<key>`); the script uses
`c.bridge('<id>').get('<key>')`. Both subscribe for you — there is no manual listener.

The `<If>` pair is not cosmetic: the first paint is the server snapshot, so the read-only island
must render something meaningful before any client write happens.

**Except on a home that has no record.** A `record: 'none'` home (a session, and any `scope: 'page'` +
`durability: 'ephemeral'` cursor) has no record FILE — the model drops one for it in a single place
(02 §1), and `doctor` reports a stray file as `record-forbidden` — but its first paint is NOT empty.
The server renders from a map of snapshots seeded from each live bridge's own declared `state`, so the
served HTML STATES THE DECLARED DEFAULTS AS FACT while the browser paints the owner's value once its
record arrives. Three conditions make that dangerous, and all three must hold: (1) the template PAINTS
that key, or a computed that derives from it; (2) its declared default is not the empty paint; (3) the
correct value lives where the server cannot see it — the OWNER (a session, a user record). The page
then makes a claim about a visitor it cannot know: a reader with JS off, a screenshot, a crawler or a
cached response sees `visitor` for a signed-in user, or a selected block nobody selected. Measured on
a field project from both sides: its bound page manifest carried the declared `{ blockId: 'b3' }`
while the browser painted the owner's state.

The default is therefore part of the parity contract: make it the value that paints the SAME arm on
both sides (`''`, `false`, `null`, `[]`), or give the home a record the owner serves. A value the first
paint must SHOW belongs in a record, never in a default. Two halves to close yourself: an ATTRIBUTE
(`title`, `aria-label`, `aria-pressed`, a class) never reaches a text compare, so a divergence there is
live while the gate is green (10 §6); and the compiler's warning judges the HOME, so read its two facts
separately — the READ it names (`bridge.<id>.<key>`) and the keys the home declares non-empty
(`W_COMPILE_RECORDLESS_DEFAULT`, 05 §5).

**A per-visitor home paints a SHAPE, never a CLAIM.** A session (who is signed in) is a record the
browser has and the server does not, so the server's arm is chosen by whatever the template says about
that home's DECLARED default. `«بدون نشست — نقش مهمان»` is a claim, and hydration replaces it: the
parity pass reported the badge diverging at character 0 (a field project's `UserBadge`, 05 §5). The
first paint owes the reader a skeleton — the same box, no text — and the name arrives after hydration.
When an owner issues a session, that skeleton is exactly where a server-rendered identity goes.

**What only the client can know belongs at the END of a marker, not inside it.** A subset compare asks
"is the server's string still in the client's", so a client that REPLACES text diverges, and one that
INSERTS in the middle breaks the contiguity of the server's string and diverges too. Appending is the
only placement that survives the rule: a field project's byline moved from the article's header line
to its end and the marker went green with no change to the compare (10 §6).

The island above is complete. The bridge it reads is R4; the only seeds an island may take from the
URL are in 02 §2.

---

## R4 — A shared bridge, and a new feature's use of it

`apps/<app>/shared/bridges/<domain>/<id>.bridge.js`

```js
import { createBridge } from 'loomor/runtime/Bridge'
import { createServerSync } from 'loomor/runtime/bridgeTransport'

export const <id>Bridge = createBridge('<id>', {
  scope: 'session',
  durability: 'synced',
  // The namespace is the RECORD's identity, not a label: it is the URL a write arrives on, and what
  // decides which page that write may paint (01 §6). One namespace per record — a front name, or any
  // name your project owns. Two fronts that share a bridge share this string.
  // `namespace`, `version` and `ttl` are the three keys `persist` is READ for. `storage` is part of the
  // declared schema (`'local' | 'session' | 'indexeddb'`), which is why the contract and the example
  // tree both write it — but the runtime writes NO browser storage yet, so a record survives a reload
  // through its OWNER and never through a copy in the browser (01 §6, 08 §2).
  persist: { storage: 'local', namespace: '<owner>:<id>', version: 'v1', ttl: 86400 },
  sync: createServerSync({ endpoint: '/api/bridges', namespace: '<owner>:<id>' }),
  state: { items: [], count: 0 },
  // One pure function of the WHOLE record, returning the record with its derived
  // meaning filled in — not a map of getters.
  projection: (record) => ({ ...record, count: (record.items || []).length }),
})
```

Then the record file with the same id: `apps/<app>/__data/<id>.json` with the initial record (the
server snapshot that SSR and `serve` boot from), and — for dev —
`apps/<app>/__mocks/<id>.mock.js` **with the same shape**. Those folders are derived from the app
tree (02 §1): there is no `config.data`/`config.mocks` to set, and `loomor snapshot` writes
the record folder for you. A home whose value belongs to the VISITOR (a session, a login) declares
`record: 'none'` instead and keeps its fixture in `__mocks`.

Checklist for a new bridge:

- [ ] the id appears in exactly one file (scan fails on duplicates);
- [ ] every key the UI writes is declared in `state`;
- [ ] nothing in the app depends on `persist.storage`: the key is part of the declared schema, but the
      runtime writes NO browser storage, so the record survives through its OWNER, never through a
      copy in the browser (01 §6, 08 §2);
- [ ] derived values are in `projection` — a FUNCTION returning the whole record — and every
      derived key is also declared in `state` (an undeclared key is dropped on adoption);
- [ ] `__data/` and `__mocks/` agree on shape and ids (a mock that omits a field hides it in dev);
- [ ] the desktop/mobile snapshot record has the same ids the UI links to.

The bridge above is complete. The island that reads it is R3, and a bridge is never created inside
an island.

---

## R5 — A server-owned write (the checkout shape)

Three steps, in this order, and the order is the contract:

```js
async pay(c) {
  // 1. validate what only the client knows (empty cart, chosen ids)
  const lines = c.bridge('cart').get('items')
  if (lines.length === 0) { c.state.error = 'سبد خرید خالی است.'; return }

  // 2. decide on the server when the decision is not yours:
  //    prices are re-derived, coupons are codes, the order id is the server's.
  const res = await fetch('/api/orders', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lines }) })
  if (!res.ok) { c.state.error = 'ثبت سفارش ناموفق بود.'; return }
  const order = await res.json()

  // 3. write the home of each entity ONCE, whole, and leave the page last.
  c.bridge('orders').set({ items: [...orders.get('items'), order], count: orders.get('count') + 1, lastId: order.id })
  c.bridge('payments').set({ gateways, gatewayId, status: 'paid', transaction: order.receipt })
  c.bridge('cart').set({ items: [], count: 0, total: 0 })

  // 4. the next page reads from the bridge, so a reload (and a no-JS render) shows the same receipt
  setTimeout(() => window.location.assign('/checkout/success'), 250)
}
```

- The owner may not be THIS origin: with `backend.origin` declared, `fetch('/api/orders')` goes to the
  front's own server, which mounts no app command. Resolve the path against the page manifest's
  `apiBase` — the same key the bridge transport uses (01 §6, 09 row 46) — or the command never leaves
  the front.
- Never write a `total` the server will recompute; write the record and let `projection` derive.
- **A timestamp is the owner's clock too.** `createdAt`/`updatedAt` are written by the service that
  lands the record (`at: now` in R32), never sent by the browser: two clients' clocks disagree, and
  a record stamped by the client is a freshness claim the owner cannot honour. A client that sends
  one ends up preserving the previous record's value to avoid losing the key — the field a cache or
  a reconcile compares then says nothing.
- **The page does not hear its own echo — it ADOPTS the owner's record.** A `synced` `set()` applies
  locally and posts the client's `{ data, timestamp, version }`; the owner answers with ITS clock, and
  the transport's delivery path drops the echo only when the announced `timestamp` equals the one
  this tab sent. A different stamp means the page treats its own write as news: it re-reads the record
  and adopts the owner's. That is the contract (the owner's record is the authority), so a flow asserts
  that the value MOVED, never `before + 1` — a field project measured `revision` 12 → 16 while its
  island still displayed 12, and its first assertion was the wrong half (05 §3).
- **A REFUSED write adopts the owner's record too, and the app does not hand it back.** A refusal body
  may carry `records` (namespace → the owner's current record, `null` for one it has none of). The
  runtime applies it before it reports the refusal — for a one-home write as well as a commit — so
  after a refused `set()` the home holds the owner's record, not the value that was refused, and
  `onWriteStatus` sees that state (01 §6). An owner that refuses with a status and no record leaves
  the local record alone; THAT is the case the app rolls back itself, with `reapplyBridgeSnapshot`.
- Never `location.assign` before the writes: leaving the page cancels the sync flight.
- `payments.transaction` is the receipt's home. A receipt page that re-fetches on mount breaks on
  reload, because the record is not in the URL: write it to its home, then navigate.

The **server half** is a feature service — `apps/<front>/features/<f>/services/<name>.service.js` —
and it is the only place a decision belongs:

```js
// apps/<front>/features/<f>/services/<name>.service.js
/** One JSON answer. @private */
function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

/** `true` = this service answered; `false` = not ours, hand it back to the framework. */
export const api = {
  '/api/orders': async (req, res, ctx) => {
    if (req.method !== 'POST') return false

    // The guard is the FRAMEWORK's, and it is the same one the bridge endpoint uses:
    // JSON content type, a declared origin, a bounded body. Never JSON.parse a raw body.
    const write = await ctx.readWrite(req)
    if (!write.ok) { json(res, write.status, { ok: false, error: write.error }); return true }

    const lines = write.value?.lines
    if (!Array.isArray(lines) || lines.length === 0) {
      json(res, 400, { ok: false, error: 'سبد خرید خالی است.' })
      return true
    }

    // The server decides: prices come from the snapshot it serves, the id is its own.
    const receipt = { id: nextId(), lines: priced(lines, ctx.model.snapshotFor('catalog')) }
    json(res, 200, receipt)
    return true
  },
}
```

- The service boots only on the fronts that publish its feature, so a write belongs to the front
  that serves the page. Declare what it writes — `export const bridges = ['orders']` — and every id
  is checked against that front's registry at boot: an id a sibling front owns, or one no bridge
  declares, stops the server with this file's path instead of answering a user with a 400.
- A route returns `true` when it answered and `false` when it does not claim the request.
- `ctx.model` reads the same records SSR painted — `snapshotFor('<id>')`, `recordFor('<namespace>')` —
  so a price derived here and a price in the HTML cannot disagree.
- A service may own a **bridge namespace** too: claim `/api/bridges/<namespace>` and land the record
  through `ctx.model.write(namespace, body)`. That is how a record stays server-derived
  (`selectedId` in, `cost` out) instead of whatever the client posted, and how a forbidden field is
  refused with a `400` that names it.
- One endpoint, one owner: two services claiming the same path is a boot error.

---

## R6 — A form that the platform validates

```html
<Form submit="register" class="grid gap-3" data-testid="signup-form">
  <Field name="fullName" label="نام و نام خانوادگی" required autocomplete="name" />
  <Field name="email" label="ایمیل" type="email" required autocomplete="email" />
  <button type="submit" :disabled="state.sending" class="rounded-lg bg-indigo-600 px-4 py-2 text-white">
    ثبت‌نام
  </button>
</Form>
```

```js
defineIsland({
  bridges: ['session'],
  state: { fullName: '', email: '', sending: false, error: '', ok: '' },
  handlers: {
    async register(c) {
      c.state.sending = true; c.state.error = ''
      try {
        const res = await fetch('/api/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: c.state.fullName, email: c.state.email }) })
        const body = await res.json().catch(() => ({}))
        if (!res.ok) { c.state.error = body.error || `HTTP ${res.status}`; return }
        c.state.ok = 'حساب ساخته شد.'
      } finally { c.state.sending = false }
    },
  },
})
```

- `<Form submit="handler">` lowers to `<form @submit.prevent="…">`; `<Field name>` lowers to a real
  `<input>` bound to `state.<name>`. `required`, `type`, `minlength`, autofill and Enter keep
  working because the platform owns them. `native` is the third shape — the one that needs no
  JavaScript at all (below).
- The handler only checks what the platform cannot (two fields matching), then sends.
- `E_COMPILE_FORM_SUBMIT` / `E_COMPILE_FIELD_NAME` mean the tag was used outside the grammar; a
  `<Form>` inside a `<Form>` is `E_COMPILE_FORM_NESTED`.

The form and its handler above are complete. The service that owns `/api/signup` is R5's shape with
its own validation.

### The same shape without JavaScript

`<Form native>` is the escape hatch straight to the platform: it renders a `<form>` and synthesizes
no event at all. It is a TAG like every other one, so it lives in an ISLAND's `<Template>` — the page
mounts that island with its marker and this markup is what the island renders. A tag written in the
page FILE itself compiles nothing and is refused at scan (02 §2), which is exactly how this recipe's
first attempt shipped an inert `<Form native …>` and a `<Field>` that was not an input.

```html
<Form native action="/api/reports" method="post" enctype="multipart/form-data" class="grid gap-3">
  <input type="file" name="attachment" required />
  <Field name="note" label="توضیح" />
  <button type="submit">ارسال</button>
</Form>
```

- `native` is consumed by the tag; `action`, `method` and `enctype` reach the element, so the submit
  is a real browser navigation that completes with the bundle blocked. This is the only WRITE a
  no-JS page can finish — every island action is client code.
- `<Field>` keeps working inside it (it lowers to an `<input name>` bound to `state.note`, and posts
  that `name`). A file input cannot be a `<Field>`: `E_COMPILE_FIELD_TYPE` refuses it because a
  `FileList` is not a value the state proxy holds, so write the `<input type="file">` yourself.
- The POST needs a route. A Loomor page answers `GET`, so `<form method="post">` with no `action`
  posts to the page's own URL and 404s invisibly (`W_COMPILE_FORM_POST`). Point it at the feature
  service and let that service read the body: `request.formData()` for `multipart/form-data` (JSON is
  the BRIDGE boundary, not the form boundary), validate, then answer with the GET to land on.
- SSR renders the native form as ordinary markup — no handler, no marker — so the no-JS page is
  complete and its first paint is its only paint. The PAGE stays plain HTML: it carries the marker that
  mounts this island and nothing else, and the zero-JS claim is about the page's bundle, not about
  where the tag is written.

---

## R7 — A shared cabin, and a row that toggles

`apps/<app>/shared/cabins/<Name>/<Name>.cabin.loomor`

```html
<Cabin name="<Name>">
  <Template>
    <article class="rounded-xl border p-3">
      <b>{{ title }}</b>
      <Show when="subtitle"><span class="text-xs text-gray-500">{{ subtitle }}</span></Show>
      <Slot />
    </article>
  </Template>
</Cabin>
```

A cabin has **no `<Script>`**: props are the attributes the caller passes, and inside the
`<Template>` they are read **bare** (`{{ title }}`), not through `props.`. (an earlier example shows
`{{ props.amount }}` plus an `export default { props }` block; no cabin in the tree has one —
follow the tree.)

Used in a row (`:prop` binds an expression, a bare `prop="text"` is a literal):

```html
<For each="state.rows" as="row" key="row.id">
  <Cabin name="<Name>" :title="row.title" :subtitle="row.subtitle">
    <button @click="handlers.remove(row.id)">حذف</button>
  </Cabin>
</For>
```

- A cabin has **no state, no lifecycle and no props schema**: the button calls the *island's*
  handler, and an unpassed prop simply renders empty.
- **The prop name is an attribute name at the call site and an identifier inside the cabin**, and the
  kebab-case spelling binds the camelCase one: `<Cabin name="RoomRow" :room-id="row.id" />` satisfies
  `{{ roomId }}`. Until 2026-11-19 the kebab key matched no word the template could write, so the prop
  was silently unread and the RENDER threw `ReferenceError: roomId is not defined` with the compiler
  green (09 row 170, 05 §5). An exact key wins over its own alias — pass one spelling per prop.
- Inside the cabin a prop is substituted wherever the receiving tag's value **is an expression** —
  `when` (`<Show>`), `cond` (`<If>`), `each`/`key` (`<For>`), `match` (`<Case>`), `src` (`<Await>`),
  `value`, `to`, and every `:bound` attribute. A plain `attr="text"` stays a **literal**, which is why
  `when="subtitle"` above tests the *prop* while `currency="تومان"` passes a string.
- A cabin never imports a bridge. If the markup needs one, it is an island (`apps/<app>/shared/islands/`).
- A cabin's home is ONE tree's `shared/cabins/`: markup reused by several fronts is the same
  file copied per app (each front owns its shell) or a mounted npm package in `node_modules` —
  mounted either because the project DEPENDS on it (`dependencies`/`devDependencies`) and the
  package's own `package.json` carries a `loomor` section, or, when the dependency list cannot
  say it (a linked workspace, a hoisted transitive, a tarball), because the config names it in
  `thirdParty` — there is no project-wide `packages/` folder, and a config that still declares
  the old `features`/`cabins` keys is refused at boot. A package's `loomor` section declares
  `api: 2` (the current package contract; `api: 1` packages still run), the islands and
  cabins it ships, and the bridges it requires.
- Per-row visibility uses `<Show when>` and a null-safe expression
  (`row.labels && row.labels.color`), because the server evaluates `<Show>` bodies even when hidden.
- When a row's identity is composite (same product, different options), put the key on the record in
  the bridge's `projection` and read `key="line.key"` — never rebuild the string in the template.

The cabin above is complete: no `<Script>`, bare prop reads, and a row that toggles.

---

## R8 — Survive a soft navigation

Two mechanisms, two jobs:

| Need | Mark |
|---|---|
| an **island** stays mounted (its state, effects, listeners survive) | `preserve="true"` on the island's own ROOT TAG, in its `.island.loomor` file |
| a **non-island element** outside every marker moves to the new page | `data-loomor-permanent="<name>"` on the element |

```html
<!-- <Name>.island.loomor — the island declares its own hydration settings -->
<Island name="<Name>" preserve="true">
  ...
</Island>

<!-- page — the marker NAMES the island and configures NOTHING -->
<div data-loomor-island="<Name>"></div>

<!-- element: same strip on two pages, so it is the same node across the nav -->
<div class="bg-primary-container text-on-primary" data-loomor-permanent="promo-strip">…</div>
```

**A page marker carries its name (plus `data-loomor-props`/`data-loomor-id`) and nothing else.**
Hydration settings — `priority`, `preload`, `lazy`, `ssr`, `preserve` and the `host-of` relation —
belong to the island's own root tag, written once next to the name that identifies it; the COMPILER
emits them as `data-loomor-*` on the marker, which is what the runtime reads. `preserve` is spelled
there and NOWHERE else: `data-loomor-preserve="true"` in a page is a BUILD ERROR
(`E_COMPILE_ISLAND_ATTR`), exactly like a marker `data-loomor-ssr`, and the refusal names the root
tag and the setting to write instead (11 §1).

A permanent inside an island marker is not a permanent — the island owns that subtree and
`preserve` is what decides. Nested permanents ride along inside their surviving parent.

`preserve` is a MATCH, not a promise: the island survives only into a destination whose page carries
a preserve marker with the same name and ordinal. Navigate to a page without that
marker — or to one whose marker is not itself preserved — and the island unmounts like any other,
taking its state with it; for a TOP-LEVEL island that loss is silent today, so check the destination
before relying on the mark (08 §2, 09 row 93).

Do not expect a detail page's data to survive without a bridge: navigation replaces the document
body, so the next page renders from the bridge snapshot, not from the previous page's JS memory.

---

## R9 — Async work without a framework

```js
defineIsland({
  state: { rows: [], loading: false, error: '', done: false },
  handlers: {
    async loadMore(c) {
      if (c.state.loading || c.state.done) return
      c.state.loading = true
      try {
        const res = await fetch(`/api/catalog?page=${c.state.rows.length}`)
        if (!res.ok) { c.state.error = `HTTP ${res.status}`; return }
        const page = await res.json()
        c.state.rows = [...c.state.rows, ...page.items]   // new array, so the loop re-renders
        c.state.done = page.items.length === 0
      } finally { c.state.loading = false }
    },
  },
  effects: {
    // `deps: []` = mount-only (onUpdate never fires); a non-empty list re-runs onUpdate
    ping: { deps: [], onMount(c) { /* measure, observe, attach back-button hooks */ }, onDestroy(c) { /* cleanup */ } },
  },
})
```

- Guard re-entry with a state flag (`loading`), because a click can land twice.
- Append by assigning a new array; mutating `rows.push(…)` updates nothing.
- `onMount` may return a disposer; `onDestroy` is for effects that need to undo on teardown.
- For an IntersectionObserver sentinel, query your own node with `data-loomor-target="…"`, not a
  `data-testid`.

The handler above is complete: a re-entry guard, a new-array append, and an effect whose `deps`
decide when it re-runs.

---

## R10 — A URL that stays shareable

`urlProps`/`urlState` are a READ (02 §2): the server seeds a prop and the initial state from the query.
Nothing in the runtime writes the URL, so the island does it — after the state it names has changed:

```js
defineIsland({
  state: { q: '', specialty: 'all' },
  urlProps: { q: 'q' },              // the SSR prop `init` reads
  urlState: { q: 'q' },              // the state the SSR render starts from
  init(c) { if (c.props.q) c.state.q = c.props.q },
  methods: {
    // The URL is a VIEW of the filters, so it is written with replaceState: pushState would
    // make the back button undo the filter one keystroke at a time, which is not a history.
    syncUrl(c) {
      const url = new URL(location.href)
      c.state.q ? url.searchParams.set('q', c.state.q) : url.searchParams.delete('q')
      c.state.specialty === 'all' ? url.searchParams.delete('specialty') : url.searchParams.set('specialty', c.state.specialty)
      history.replaceState(null, '', url)
    },
  },
  handlers: {
    // A method already receives ctx as its first argument (01 §4), so a CALL passes the
    // rest only: `c.methods.syncUrl(...)` — the `c` in `syncUrl(c)` is the DECLARATION's
    // parameter, not something to pass again. Passing it shifted every later argument.
    search(c, value) { c.state.q = value; c.methods.syncUrl() },
    pick(c, id) { c.state.specialty = id; c.methods.syncUrl() },
  },
})
```

- Read the seed in `init` as well: the `urlState` seed exists only on the SERVER, so a state the first
  client frame must show needs the prop (the `urlProps` half) — 05 §5.
- The check is 12 §3's: open the URL in a fresh tab, then reload it. A filter that only survives a
  click is a filter nobody can share.

---

## R11 — A bound choice (and why not `<select>`)

```html
<div role="group" aria-label="تخصص">
  <button type="button" data-loomor-target="chip"
          :aria-pressed="state.specialty === option.id ? 'true' : 'false'"
          :class="state.specialty === option.id ? 'chip chip--on' : 'chip'"
          @click="handlers.pick(option.id)">{{ option.label }}</button>
</div>
```

A native `<select>` is the one control an SSR-first framework cannot bind honestly: its selected option
is browser STATE, not markup (a `value` attribute on `<select>` is not something the browser reads), so
the server cannot mark the matching `<option>` and the no-JS frame disagrees with the record; the first
client write can also land before a `<For>` has mounted the options. What that used to cost, in one
build, was worse than a wrong label: the `:value` writer called the caret API on the `<select>`, and a
`<select>` has none, so every write to that key ended in a `TypeError` the runtime reported as
`[Loomor State] Update failed for key ...` (05 §4) — the value landed, but the console named a
failure on every change.

The fix in the framework makes the caret opt-in — a `<select :value>` no longer throws — but the
honest control for a bound choice stays a **radio group** (`<input type="radio" :checked="...">`) or
the button group above: markup decides on both sides, `:checked`/`:aria-pressed` is server-rendered
state, and no caret API is involved.

**A boolean bound to an ARIA or `data-*` name is the STRING `"true"`/`"false"`, on BOTH sides.**
Those names are strings — ARIA's enumerated attributes read `"true"`/`"false"`/`"mixed"`, and an
empty `aria-pressed` is not a pressed state — so `:aria-pressed="cond"` serves
`aria-pressed="true"`/`"false"` and the client's own write is the same string, which is what the
hydration compare reads. The compiler owns which names are boolean and which are attributes
(the props transport), so the ternary above is a legal spelling of the same binding and not a
requirement: the boolean alone is `String(v)` on both sides. The OTHER convention belongs to HTML's
BOOLEAN attributes — `:hidden`, `:checked`, `:disabled`, `:readonly`: those are PRESENCE, where `true`
is the empty value and `false` writes NO attribute at all, because the client reaches them as the
element's own property (`setAttribute('hidden', 'false')` would hide the element instead).

---

## R12 — A stable "today" (a date is data)

A date the page has to agree with itself about is not a clock read. `Date.now()` in the first render
breaks SSR/client parity (12 §4 #8) and a `computed` caches it forever (01 §4), so "today" is a value
the page READS:

```js
// __data/<id>.json  — or a field a service owns, or a page loader
{ "today": "2026-11-08", "todayLabel": "۱۸ آبان ۱۴۰۵" }
```

Render the record's own field on the server and the client; whoever owns the data decides how it rolls
over (a new snapshot, a service that recomputes it, a loader). Never both: a clock read in the render
is exactly the divergence the parity pass exists to catch.

---

## R13 — Publishing a draft (an admin front, a public front)

One record, two views of it, and a version — the shape a backoffice uses when the public page must not
move while somebody edits:

```js
// apps/<app>/shared/bridges/directory/directory.bridge.js
state: {
  doctors: [],             // what the admin front edits (drafts)
  publishedDoctors: [],    // what the public front reads
  publishedVersion: 0,
},
```

- The admin front's island writes `doctors` (whole record); «publish» assigns `publishedDoctors` from it and
  bumps `publishedVersion` — a copy, so a draft edit changes nothing a visitor can see.
- The public island reads `publishedDoctors` only. Both fronts declare the same bridge and namespace,
  so one record serves both (01 §6).
- The alternative is a derived bridge (`sources: [directory]` + `select`) when the public view is a
  PURE projection of the drafts and an editor watching it change live is acceptable. Choose the copy
  the moment a draft must not be visible early.

**Share the namespace, not the id.** The two fronts above declare ONE id (`directory`) with one
`namespace`, which is how one record serves both. That is the rule, and it is enforced: an id is one
declaration, so a second front that states a different `durability`, or leaves `record` unstated where
the first says `'none'`, fails the scan with both declarations named — a record folder, a
`record-forbidden` verdict and a size gate are the ID's answers, not a front's. A field project read
R13 as "both fronts declare the same bridge" and gave its reader (`snapshot`, file-backed) and its
writer (`synced`, `record: 'none'`) the same id: nothing refused it, and the collision arrived later as
`apps/<app>/__data/<id>.json exists, but bridge '<id>' declares record: 'none'` — a message
about a FILE in the reader's own tree that named neither front. Two shapes need two ids on one
namespace; the writer's id is the handle that writes, the reader's is the handle that reads.

**Observe this on ONE origin.** Two `loomor dev` processes keep two in-memory stores, so a publish on
`:4411` is invisible on `:4410`, and “the flow does not work” is really “there are two servers”. Run
the cross-front flow on one process (or point both at a real backend), then check the build of each
front separately (12 §3).

---

## R14 — A record that arrives after mount (the session shape)

The snapshot an island gets at mount is **not a promise that the record is there**. A bridge that
loads its record from the backend (a session, a catalog) can still be empty when the island hydrates,
and the server-rendered markup was built from whatever the server had — often the neutral default
(`role: 'guest'`). So the shape «read the record in `init`, decide once, move on» silently keeps the
default on the client.

Three facts make this concrete, and they are worth knowing before you write the decision at all:

- **`init` is not part of the server render.** SSR builds its markup from the literal `state:` block
  (plus caller overrides); the compiled `renderToString` never calls `init`. Whatever an `init`
  decides is therefore absent from the HTML a visitor receives.
- A write to `c.state` inside `init`/`onMount` **does** paint now (09 row 73): the first render reads
  live state and the keys those hooks changed are painted once the update registry exists. What it
  still cannot do is reach the SERVER: SSR runs no hook, so a value that must be in the served HTML
  has to come from props, the declared `state:` or a record. Rewriting the same value later does not
  repaint either — the state proxy skips a write whose value did not change, so there is no update.
- Bridges announce; they do not replay. `subscribe(fn)` is only about **future** writes, so a decision
  made before the announcement is lost rather than corrected later.

So the decision must live where it can still happen: after mount, and again on every record write —
and, if it writes a value the template shows, after the mount: that write paints now (09 row 73),
while an install older than 2026-11-12 needs one tick first. Write it as an idempotent function:

```js
// apps/<app>/features/home/islands/<Front>Entry.island.loomor
defineIsland({
  bridges: ['session'],
  state: { redirected: false },
  methods: {
    enter(c) {
      if (c.state.redirected) return              // idempotent: subscribe fires per write
      const role = c.bridge('session').get('role')
      if (role === 'guest' || !role) return       // still unknown — wait for the next record
      c.state.redirected = true
      window.location.replace(role === 'admin' ? '/admin' : '/account')
    },
  },
  effects: {
    enterOnSession: {
      deps: [],
      onMount(c) {
        c.methods.enter()                          // already-there case
        const bridge = c.bridge('session')
        const id = bridge.subscribe(() => c.methods.enter())
        return () => bridge.unsubscribe(id)
      },
    },
  },
})
```

The guard is not decoration: `redirected` is the difference between one redirect and a loop, because
the subscription fires on every write to the record (a language change, a name edit) while the page is
still visible during `location.replace`.

A redirect needs no paint, and a first-paint decision does not need a delay either: a write made in
`onMount` paints in the first client frame (09 row 73), so the first call stays synchronous (an
install older than 2026-11-12 still needs one tick). What the hooks cannot reach is the *served* HTML
— see the bullet above. Re-applying the decision on a later record write is a no-op unless the value
actually changed (R15).

Both halves must agree — decide from the same field, and never let one front read `role` while the
other reads `userId`. A panel whose record has no snapshot guarantee needs the entry island to decide
**and** the header to render the same truth (05 §3).

---

## R15 — A soft navigation's destination

`preserve="true"` keeps an island mounted across a soft navigation (R8). That is the reason its
own first render is not the answer for "which page am I on": the header survives, the page under it
changes, and no state write announces it.

Two mechanisms, and only one of them is truthful:

| Read | What it answers at event time |
|---|---|
| `window.location.href` inside the `loomor:navigated` listener | the page you are **leaving** — the URL is swapped after the listeners run |
| `event.detail.url` | the destination the navigation announced |

```js
syncPath: {
  deps: [],
  onMount(c) {
    const update = (event) => {
      const announced = event && event.detail && event.detail.url
      const target = announced || window.location.href   // first load: nothing announced
      try { c.state.path = new URL(target, window.location.origin).pathname }
      catch (error) { c.state.path = window.location.pathname }
    }
    // The first decision paints by itself (05 §5, fixed 2026-11-12), so it runs here; on an
    // install older than that, defer it with `setTimeout(update, 0)`.
    update()
    window.addEventListener('loomor:navigated', update)
    window.addEventListener('popstate', update)
    return () => {
      window.removeEventListener('loomor:navigated', update)
      window.removeEventListener('popstate', update)
    }
  },
},
```

Compare **pathnames**, not full URLs: the menu compares `state.path` against its own `href`, and a
query string or a hash is not a different menu item. Bind the result with `:aria-current` on the link
so the state is visible to assistive tech as well as to the eye, and keep the fallback to
`location` — a hard load announces nothing, and `href` is then already the destination.

---

## R16 — An action that must survive the hydration window

A marker is in the page before its island module has run, and a visitor can act in that gap. The
runtime holds `submit` and `change` for it — activates the marker, then replays them
(`form.requestSubmit`), so a bound handler sees a real event and may cancel it while a form with no
handler still posts. A `click` is held too, but ONLY on a `preload="interaction"` marker, where the
click is the tap whose `focusin` started the import (08 §2, 09 row 91). On any other preload a
`click` in that window reaches no handler and is never replayed.

So the shape that works on the first try under ANY preload is still a **form submit**:

```html
<!-- `<Form submit>` lowers to `@submit.prevent`, and the submit is held and replayed -->
<Form submit="save" class="grid gap-3">
  <Field name="email" type="email" required autocomplete="email" />
  <button type="submit" :disabled="state.sending">ثبت</button>
</Form>
```

Two consequences to write into the app: the handler runs with `$event.target` bound to the form (the
typed values are in `new FormData($event.target)`), and a control whose whole job is "client-side
immediately" should not be the only way to reach a critical action — a button that explains why it
is not ready beats one that silently does nothing.

---

## R17 — Carry a draft across a navigation

An island's memory stops at a navigation: `preserve` keeps it alive only into a matching destination
(R8), and no client-side store exists (`persist.storage` is planned, 08 §2). When typed text has to
come back after a trip to sign-in, pick one of the THREE confirmed shapes:

| Shape | Use when | Where it lives |
|---|---|---|
| stay on the page | sign-in can happen in place (a panel, a modal, a second island) | the island's own state — nothing is lost because nothing navigates |
| write it to the OWNER before leaving | the draft is worth a round trip (a long form, a checkout step) | the feature's service route plus a bridge record (R5) |
| put it in the URL | it is small and shareable (`?q=`, `?step=2`) | `urlState` / `urlProps` (R10) |

What does NOT work: `localStorage`/`sessionStorage`/`indexedDB` (nothing under `runtime/` writes
them, 09 row 42), and expecting `preserve` alone to carry the draft when the destination has no
matching marker. Name which of the three supplies it in the handoff (12 §3).

---

## R18 — Keep focus across a list update

The runtime manages focus after a **navigation** (it lands on `data-loomor-focus`) and never during a
re-render. A keyed list that reorders or removes MOVES its row elements, and the browser drops focus
from a moved node — so after a sort, a removal or an "apply" the caret is on `<body>` (08 §2,
09 row 94). Pass the control through and restore it after the write:

```html
<button @click="handlers.moveUp(row.id, $event.currentTarget)">بالا</button>
```

```js
handlers: {
  moveUp(c, id, control) {
    c.state.rows = reorder(c.state.rows, id)      // a NEW array: the runtime MOVES the row elements
    if (control && control.isConnected) control.focus()   // the moved row IS the same node
  },
},
```

Prefer the node you hold over re-querying by position: after a reorder the row is the same element,
so the reference is stable while an index is not. When the row itself disappears, move focus to a
stable neighbour (the list container with `tabindex="-1"`, or the next row's control) instead of
leaving it nowhere.

---

## R19 — A feed that grows (pagination with no `?page=`)

Three facts, three homes: the **entity** owns the rows, a **cursor bridge** owns the depth, a
**derived bridge** owns the window. The whole pattern is five small files —
`shared/bridges/ecommerce/catalog.bridge.js`, `feed.bridge.js`, `feedWindow.bridge.js`,
`pages/products.page.data.ts` and `features/catalog/islands/ProductGrid.island.loomor`.

```js
// shared/bridges/<domain>/feed.bridge.js — DEPTH, not data
export const FEED_WINDOW_SIZE = 6
export const feedBridge = createBridge('feed', {
  scope: 'page',             // this visit's cursor; page memory replays it on the way back (R20)
  durability: 'ephemeral',   // nothing leaves the browser
  state: { page: 1, size: FEED_WINDOW_SIZE },  // the declared default IS the server's first window
})
```

```js
// the window is a PROJECTION over rows + cursor — never a second copy of the rows
import { createDerivedBridge } from 'loomor/runtime/DerivedBridge'

export const feedWindowBridge = createDerivedBridge('feedWindow', {
  scope: 'page',
  sources: [catalogBridge, feedBridge],
  select: (catalog, feed) => {
    const items = Array.isArray(catalog.items) ? catalog.items : []
    const size = Number(feed.size) > 0 ? Math.floor(Number(feed.size)) : 0
    const page = Number(feed.page) > 0 ? Math.floor(Number(feed.page)) : 1
    const rows = size > 0 ? items.slice(0, page * size) : []
    return {
      rows,
      hasMore: size > 0 && rows.length < items.length,
      exhausted: size > 0 && rows.length >= items.length,
    }
  },
})
```

The page says WHAT it is — a boolean, no rows and no size (page data would be a second home for
both, and the two drift):

```ts
// pages/products.page.data.ts
export default async function load() { return { feed: true } }
```

```js
// features/catalog/islands/ProductGrid.island.loomor — its <Script> block
defineIsland({
  props: ['feed'],
  bridges: ['catalog', 'feed', 'feedWindow'],   // declare exactly what the template reads
  computed: {
    feedMode(c) { return c.props.feed === true },
    rows(c) { return c.bridge('feedWindow').get('rows') || [] },
    hasMore(c) { return c.bridge('feedWindow').get('hasMore') === true },
    exhausted(c) { return c.bridge('feedWindow').get('exhausted') === true },
  },
  handlers: {
    loadMore(c) {
      if (!c.computed.hasMore) return                 // re-entry guard: an observer can fire twice
      const feed = c.bridge('feed')
      feed.set({ page: (Number(feed.get('page')) || 1) + 1 })
    },
  },
})
```

```html
<For each="computed.rows" as="item" key="item.id">
  <Cabin name="ProductCard" :product="item" />
</For>

<If cond="computed.feedMode">
  <div data-loomor-target="feed-sentinel">
    <If cond="computed.hasMore">
      <button type="button" @click="handlers.loadMore()">بیشتر</button>
    </If>
    <If cond="computed.exhausted"><p>همهٔ موارد نمایش داده شد.</p></If>
  </div>
</If>
```

Rules the pattern depends on:

1. **The keyed `<For>` is what makes appending cheap.** `rows` grows, the rows already on screen are
   ADOPTED, and only the new ones are built. Never append by re-rendering the list's container.
2. **`computed.feedMode` keeps the sentinel off routes that mount the same island as a complete
   list** (`/category/:slug`, `/collections/:facet`): the page declares it, the island does not guess.
3. **One observer, armed in `init`, disconnected in `ctx.onUnmount`, re-checked after each append.**
   A short page leaves the sentinel in view and an observer that never fires twice stalls the feed.
   `init` runs BEFORE the first client render, so query the sentinel on the next frame —
   `requestAnimationFrame`, or a `setTimeout` when the document is hidden (rAF is paused there).
4. **The button is the no-JS/no-observer path**, behind the SAME handler — one code path, two ways
   to reach it.
5. **No `?page=`, no `replaceState`.** The depth is the cursor, so scrolling never grows the address
   bar, and a reload deliberately starts at the first window (what a fresh or shared link expects).
6. **A real backend changes only the handler.** `loadMore` fetches the next page and writes what it
   got into the entity's record; the window stays a pure projection. Keep the cursor a cursor.

Island state is the wrong home for the depth: it dies with the island (so a count badge or a sticky
bar cannot read it) and it is gone after a trip to a detail page. `scope: 'page'` +
`durability: 'ephemeral'` is exactly what page memory replays on the way back (R20).

---

## R20 — Come back to the same scroll

A soft navigation replaces the document body, and the runtime does not leave the destination at the
top: it remembers the page you LEFT and puts it back. What it records, on every soft navigation
(the runtime's page memory):

| Recorded | Detail |
|---|---|
| the scroll offset | the window's `scrollY` at the moment of leaving |
| every island's state | `getState()`, keyed `name#ordinal` — the same identity preservation uses |
| page-scoped client bridges | records with `scope: 'page'` whose durability is client-owned (`ephemeral`) — a `snapshot` record is NOT replayed, because the server's is fresher |

Restore order is the reverse of capture, and it is the order the page grew in: **bridges → island
state → scroll** (`restorePageMemory`). A restored feed window ADDS height, so scrolling first would
land at a position the page did not have yet.

What decides whether YOUR depth comes back:

1. **The memory is keyed by PATH, not by query.** `/products?page=3` and `/products` are one page for a
   returning visitor, so the depth neither needs to be in the URL nor can be carried by it (R19).
2. **It is per DOCUMENT and per soft navigation.** A reload, a fresh tab, or a full page load starts at
   the top with the first window: nothing is in storage (`persist.storage` is not implemented).
   `preserve`/`permanent` are a different mechanism (R8) and do not fill this gap.
3. **The depth must live where the runtime can read it** — an island's `getState()` or a page-scoped
   `ephemeral` bridge. A page prop or a page-data value is rendered again by the destination's loader,
   so it cannot remember what the visitor did.

The record is filed under the page ON SCREEN: the runtime moves the URL and its tracked path with the
swap, before the destination hydrates (the URL-with-swap rows), because the next
navigation reads that tracked path — a click the visitor makes while the previous page is still
hydrating must record the page it is leaving, not the one before it.
4. **Twenty pages are remembered**, oldest dropped first; a revisit refreshes that page's position.
5. **A preserved island is SKIPPED on restore** — its state was never lost, so its snapshot is stale
   by definition.
6. **There is no API and no opt-in.** No `scrollTo`, no `rememberScroll`, no attribute. Do not set
   `history.scrollRestoration` and do not call `window.scrollTo` in a handler: the runtime sets
   `manual` and its own restore must win. A same-page `#anchor` is still the browser's (the runtime
   ignores that `popstate`), so an in-page jump is not undone a frame later.
7. **Focus after a re-render is a different problem** — a keyed reorder that MOVES the focused row
   drops focus; that is R18, not scroll.

The proof is a Back from a detail page: same offset, deeper window, no `?page` in the address. The
symptom rows when it does not happen are in 05 §5.

---

## R21 — Refresh an `isr` page from the client

`revalidatePage(ttl?)` is the whole client path, exported from `loomor/runtime` (the runtime entry).
A generated entry already calls it, so most pages need nothing:

```js
// emitted into every generated entry — do not add a second listener
const REVALIDATE_DEBOUNCE_MS = 400
// ...and a floor: a CONTINUOUS stream is not a burst. At most one revalidation per window,
// with the suppressed run RESCHEDULED, so the freshest announcement is still honoured.
const REVALIDATE_MIN_INTERVAL_MS = 5000
let revalidateTimer = null
let revalidateNotBefore = 0
const runRevalidate = () => {
  revalidateTimer = null
  const wait = revalidateNotBefore - Date.now()
  if (wait > 0) { revalidateTimer = setTimeout(runRevalidate, wait); return }
  revalidateNotBefore = Date.now() + REVALIDATE_MIN_INTERVAL_MS
  revalidatePage()
}
const scheduleRevalidate = () => {
  if (revalidateTimer) clearTimeout(revalidateTimer)
  revalidateTimer = setTimeout(runRevalidate, REVALIDATE_DEBOUNCE_MS)
}
document.addEventListener('loomor:bridge-synced', scheduleRevalidate)
```

What it does, in order (the runtime's revalidate door):

1. **Mode gate.** No `document` → return; page mode is not `isr` → return. `ssr`/`csr` never
   revalidate, and an `ssg` page cannot be refreshed from the browser at all — its entry is frozen
   until a deploy or a server-side `X-Loomor-Revalidate` (01 §7d).
2. **The page's own switch.** `<body data-loomor-revalidate="off">` ends the call, and it is read here
   — not in the entry — so an island calling `revalidatePage()` directly obeys it too. This is the
   lever for **"a cached route that carries a LIVE record"**: a service that writes a record on a tick
   (a price feed, a job) would otherwise keep every open cached page fetching ITSELF forever — a field
   project measured 35 self-fetches of one page in 21 s against a 17/s stream, and a full document GET
   every 5 s under a 5 s tick. Three levers, in order of bluntness: `data-loomor-revalidate="off"` on
   the page, `stream: false` in `createServerSync` (no announcement to react to at all — the switch the
   framework used to mention only in a type comment), and the 5 s floor above (the default).
3. **TTL.** The argument wins; otherwise `<body data-loomor-ttl>`; a value `<= 0` ends the call.
4. **Request.** Re-fetches the CURRENT URL with `X-Loomor-Revalidate: true` — the one synchronous
   refresh the server understands (01 §7d).
5. **Diff, per boundary.** Parses the response and compares each mounted marker's `innerHTML`,
   matching by `data-loomor-id` first (multi-instance pages) and by island name as the fallback. An
   unchanged island is not touched.
6. **Patch** (`patchIslands`): (a) tears the OLD instance down through the runtime — EVERY instance
   bound to that boundary, `onDestroy` effects and `ctx.onUnmount` disposers run, and nested
   boundaries are invalidated through their host (01 §5); (b) replaces the marker's `innerHTML` with
   the fresh SSR output; (c) re-hydrates through the PAGE's own door — `window.__LOOMOR_REHYDRATE__`,
   published by every generated entry — **handed the patched boundary**, so only that subtree is
   walked (the hook is `hydratePage(pathname, root)`); it ensures the bridges the fresh markup
   declares and loads the island's module; (d) dispatches `loomor:island-revalidated` with
   `{ islandId, element }`. One boundary, one live instance: a page that ends up with two instances on
   an element (a patch that could not name the instance it re-hydrated) made `destroyIsland`'s nested
   scan recurse until `RangeError`, which broke the patch and left a revalidation loop that never
   stopped — both halves are guarded in the core now (2026-11-16), and
   the patch-boundary rows pins them.
7. **Scheduling.** The apply step runs in `requestIdleCallback` (3 s timeout) when available, else
   immediately. A failed fetch is REPORTED once (phase `hydration`) and leaves the page as it was.

**A stored route's key is the request URL, query included.** A filter that lives in the URL
(`?kind=decision`) is a stored answer of its OWN: every address misses once and then hits, its
revalidation is its own, and the unfiltered entry is not invalidated by it. Two filters are two
entries — never one entry serving the wrong list — and the `x-loomor-cache` header is how a project
proves which one answered (01 §7d).

What that means for app code:

- **A patched island is a FRESH mount, not a restore.** Its state block is the new payload's, so a
  value the visitor changed locally is gone unless it lives in a bridge (a page-scoped cursor, R19,
  survives — the bridge is not the island).
- **`loomor:island-revalidated` means "this boundary was rebuilt"**, never "the values updated". A
  value update is what the bridge subscription is for; this event is for the things that must follow
  a re-mount (a measurement, a focus fix, analytics).
- **Do not keep the instance.** A closure over the old `ctx`, a listener on the element, a timer started
  in `init`: undo every one in `onDestroy`/`ctx.onUnmount` — the patch is what proves it.
- **Call it for the cases the debounce does not cover** — a refresh control, a long-lived tab, a write
  that did not travel through a bridge transport:

```js
import { revalidatePage, isStaticPage, getPageMode } from 'loomor/runtime'

defineIsland({
  handlers: {
    refresh(c) {
      if (getPageMode() === 'isr') revalidatePage()    // no-op on every other mode
      else if (!isStaticPage()) location.reload()      // ssr/csr have no cache to refresh
      // ssg: nothing a browser can do — refresh it on the server or at deploy
    },
  },
})
```

Never call `patchIslands` yourself (it is exported for probes and tests): it takes the patch list the
runtime already computed from the page's markup, and a hand-built list is a second diff.

Locked by the patch-bridge rows (the page hook is called once, the revalidated markup is what it
is handed, hydration re-reads the LIVE record, and only ONE hydration path runs) and measured by
a probe (3/3): the old instance is destroyed
with `onDestroy` run, the fresh marker re-hydrates as a fresh instance on the same boundary, a nested
island is unmounted by host invalidation and re-hydrated carrying its `hostOf`, and a host registers
nothing for a nested boundary.

---

## R22 — Link to another front

A front is an ORIGIN, not a path prefix (02 §3). `/admin/users` on the front's own host is a 404 in every
environment; the `admin` front is `https://admin.example.com/users`. Two facts make the link correct in
both environments, and only the second one is a decision a project makes:

- **The framework PUBLISHES the project's front map, so no address is copied into your code.** Every
  page that mounts an island carries the map — `{ "<name>": { "origin", "port" } }` for every
  declared front — in its page manifest, which the entry parses into
  `globalThis.__LOOMOR_PAGE_MANIFEST__`. SSR has no document to parse, so the framework writes that
  SAME key before the islands run: one island's `computed` reads a sibling front's origin with one
  expression in both environments. The declaration in `loomor.config.js` (the one `loomor fronts`
  prints) is therefore the only source, and moving a front moves every link that leaves your origin
  with it.
- **`loomor dev` serves each front on its own loopback port** (`fronts.<name>.port`), where the
  deployed origin is not reachable. That half stays yours, because a page served on loopback must
  build the dev URL from `location`, while SSR — which has no location — uses the published origin.
  The framework cannot decide it for you: whether THIS document came from loopback says nothing
  about the deployment (a hostname, a tunnel or a proxy can each serve the deployed origin).

One project module keeps the rule
(`apps/<front>/shared/logic/front-origins.js`):

```js
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

export function adminHref(path, where = typeof location === 'undefined' ? null : location) {
  // Published by the framework, in the browser and during SSR alike — never a copy.
  const admin = globalThis.__LOOMOR_PAGE_MANIFEST__?.fronts?.admin
  // A page that mounts no island carries no manifest: that page's own default must be absolute.
  if (!admin || !admin.origin) throw new Error('this page publishes no fronts.admin.origin')
  const onLoopback = where && LOOPBACK.has(String(where.hostname || '').toLowerCase())
  const base = onLoopback
    ? `${where.protocol || 'http:'}//${where.hostname}:${admin.port}`   // dev: this machine, one port per front
    : admin.origin                                                       // SSR and the deployed browser
  return base + (String(path).startsWith('/') ? path : `/${path}`)
}
```

Do **not** reach the value through a plain `computed` and a single `:href`. A computed with no
reactive source is MEMOIZED, and adoption writes nothing (`ssr` markup is the server's), so after
hydration the browser keeps the server's paint — the deployed URL — and the dev click leaves for a
host it cannot reach. The value must ride a source that something WRITES after mount: read it from
`state`, and let an `onMount` effect write the browser's own answer (the `location` half). The
published origin stays the fallback, so the server and the first client paint agree:

```js
import { adminHref } from '../logic/front-origins.js'

defineIsland({
  state: { adminUrl: '' },
  computed: {
    // SSR has no `location`, and the browser is adopted with the server's bytes first, so the
    // fallback is the deployed URL on both. The state key is what a browser write moves.
    adminUrl(c) { return c.state.adminUrl || adminHref('/users', null) },
  },
  effects: {
    onThisMachine: {
      // Browser only (onMount never runs on the server). On a deployed host the write equals
      // the fallback, so nothing moves; on loopback it differs and the binding repaints.
      onMount(c) { if (typeof location !== 'undefined') c.state.adminUrl = adminHref('/users') },
    },
  },
})
```

A state key whose value MOVES is the one thing adoption re-asserts. Inside a `<For>` the rows are
reconciled on adoption too, so a LIST of links (the footer is one) may read the computed directly —
a single `:href` may not.

What you do NOT get across a front boundary:

- **No soft navigation.** A cross-origin href is left to the browser (the runtime's navigator returns
  when `url.origin !== location.origin`), so the destination is a full page load. `prefetch` is
  same-origin only, and `preserve`/`permanent` do not cross either.
- **No shared URL space.** Each front owns its routes; another front's route is a 404 on THIS origin
  (the build-time route-ownership check is what keeps it so).
- **No free state.** A record crosses because both fronts boot the same bridge (01 §6); a session
  cookie crosses only if the deployment makes it (sibling subdomains, `Domain`).
- **No `basePath`.** Loomor does not rewrite links, so three audiences under one domain is the
  project's own prefixing problem; the framework's answer is three origins.
- **A DEFAULT that points at another front must be ABSOLUTE.** A cabin or a shell whose `href` default is
  `/notifications` fails the build's artifact gate (`build artifact is incomplete: 1 URL(s) the output
  names do not exist ... notifications`), because a root-relative URL is read as a route of THIS front and
  that page belongs to the sibling one. Default to the absolute deployed URL, or default to nothing and
  let the page pass the link.

The SSR half is pinned by the navigation rows ("the footer links the admin front on ITS OWN
origin": every href to the admin front absolute and under `fronts.admin.origin`, never `/admin/…`), and the dev
half by the resolver above, driven with a loopback `location` and with a front map that MOVED (a module
that kept its own copy would answer the copy) — and the browser's answer reaches the page only through
the state write the `onMount` effect makes, so a click in dev lands on the admin front's port and a
click on a deployed front lands on the admin front's real host.

---

## R23 — Animate an element (Motion DSL)

Motion is **data before it is an animation**: you declare a timeline in the template, the compiler
resolves it to absolute times and stamps the target, and the runtime plays exactly that timeline.
No callbacks, no timeline mutated from a handler, nothing the compiler did not see.

Four tags, all compile-time (their children never reach the DOM):

| Tag | Attributes | Job |
|---|---|---|
| `<Motion>` | `target` (required), `id?`, `when?`, `scope?`, `mode?`, `strategy?`, `easing?` | one timeline on a selector |
| `<Animate>` | `property`, `to`, `duration`, `from?`, `delay?`, `easing?` | one step |
| `<Sequence>` | — | children run one after another (sugar for `mode="sequence"`) |
| `<Parallel>` | — | children start together (sugar for `mode="parallel"`) |

```html
<Island name="DropdownMotion">
  <Template>
    <button :aria-expanded="state.open" @click="handlers.toggle()">Menu</button>
    <nav id="menu"><a href="/docs">Docs</a></nav>

    <Motion target="#menu" id="menu-open" when="state.open" strategy="skip">
      <Sequence>
        <Animate property="opacity" from="0" to="1" duration="140ms" />
        <Animate property="transform.y" from="-8px" to="0px" duration="140ms" easing="ease-out" />
      </Sequence>
    </Motion>
  </Template>

  <Script>
  defineIsland({
    state: { open: false },
    handlers: { toggle(c) { c.state.open = !c.state.open } },
  })
  </Script>
</Island>
```

What the compiler enforces (each is a compile error, not a runtime warning):

- **`target` is a selector RELATIVE to the island** — a tag, `#id`, `.class`, `[attr]`,
  `[attr="value"]`, or a compound of those (`nav#menu.open`). No combinator, pseudo-class, `*` or
  comma (they need a live DOM); zero matches is `E_MOTION_TARGET_NOT_FOUND`, and a target inside
  `<ClientOnly>` cannot be resolved because the server emits none of that content.
- **`property` is a closed list** — `opacity`, the `transform.*` family, `width`/`height`, `color`,
  `background-color`, `border-color`, the `margin-*`/`padding-*` set, or `--any-custom-property`
  (`E_MOTION_UNKNOWN_PROPERTY`). Two `transform.*` steps in one `<Parallel>` COMPOSE (they map onto
  one CSS `transform`), which is what you want for a slide + scale.
- **Time needs a unit** — `140ms` or `0.3s`; a bare `240` is `E_MOTION_BAD_TIME`. `delay` is folded
  into the step's absolute start at compile time.
- **Easing** — `linear`, `ease`, `ease-in`, `ease-out`, `ease-in-out`, or `cubic-bezier(a, b, c, d)`.
- **`from` is optional.** Omitted, the step starts from the element's current value (one implicit
  keyframe); `from="0.4"` is explicit and wins.
- **`id` is unique per compiled unit**, and re-applying a motion with the same id on the same
  element cancels the previous run first (`E_MOTION_DUPLICATE_ID` for two declared ids; a cabin used
  twice with the same explicit id is the same error).

`when` is the reactive trigger, and it is deliberately narrow:

| Value of the condition | What happens |
|---|---|
| becomes `true` | the timeline starts (or replays, if it was cancelled) |
| stays `true` | nothing — a running timeline is not restarted |
| becomes `false` | it is cancelled and the element returns to its base value |

- Only `state.<path>` and `bridge.<id>.<key>` are analysable (a comparison with a literal is fine).
  `props.*`, `computed.*`, a call (`bridge('nav')`), a dynamic key (`state[k]`) or a free name is
  `E_MOTION_UNANALYZABLE_WHEN`, because the compiler has to register the dependency.
- A nested write subscribes the TOP key (`state.user.open` subscribes `user`), so reassign
  `state.user` to fire it; mutating `state.user.open` in place does not.
- The trigger is removed with the island: a write after teardown starts nothing.

`strategy` decides what happens when the island MOUNTS, not whether the trigger exists: `run` (the
default) starts a motion with no `when` there, `skip` does not — the honest default for an entrance
animation that must not replay after hydration. A motion with `when` is armed under EITHER strategy,
so with `skip` the trigger still runs the timeline on a later `false` → `true`; what is suppressed is
the start mount would make when the condition already holds (the dropdown above relies on this —
its state starts `false`, so `skip` costs nothing and the first toggle animates).

What the browser receives: the server writes `data-motion` (a JSON ARRAY, because one element can be
the target of several) plus `data-motion-id` on the target, and **no starting styles**. The client
starts the timeline after the island's DOM exists, on both the SSR-adoption and client-mount paths;
an island with no motion imports no motion runtime at all.

Teardown and revalidation:

- Destroying an island cancels every timeline under its boundary BEFORE the DOM is removed (a nav
  swap, a list rebuild, an ISR patch), so an animation never outlives its element.
- `cancelMotion(id)` from `loomor/runtime/motion` cancels one id; `initMotions`/`cancelMotions` are
  framework internals.
- A patch replaces the island's boundary: the visible result jumps to the fresh SSR markup, and the
  timeline the new markup carries is a NEW motion (same id, new element) — do not expect a running
  animation to continue across a revalidation.

Not supported today (reaching for it either fails to compile or does nothing): `scope="global"`
cross-island choreography, `<stagger>`/`<keyframes>`/`<shared-layout>`, `strategy="resume"`,
`prefers-reduced-motion` (gate the element yourself if it matters), and any executor other than
WAAPI — a browser without `Element.animate` gets the static end state.

Locked by the motion rows (the closed catalogue, every rejection with its code, and no
`<motion>`/`<animate>` left behind), its two runtime halves.

---

## R24 — Nest one island in another's region (`host-of`)

Island-in-island is a compile error, so DOM nesting is TWO flat islands plus a declared relationship:

```html
<!-- Toolbox.island.loomor: the host owns a named region -->
<Island name="Toolbox">
  <Template>
    <section data-loomor-host="tools">…</section>
  </Template>
</Island>

<!-- FilterBar.island.loomor: the nested island says where it belongs -->
<Island name="FilterBar" host-of="Toolbox:tools">
```

```html
<!-- page.html: both markers flat, at page level -->
<div data-loomor-island="Toolbox"></div>
<div data-loomor-island="FilterBar"></div>
```

**Both halves are real, and one thing is still only metadata.** In order:

- **Only the page writes markers.** `data-loomor-island` is the page shell's contact with the
  framework: `renderPageHTML` reads the markers of the page and its layouts, gives each an id,
  renders its SSR body and writes its manifest entry. A marker written inside an ISLAND's or a
  CABIN's template arrives after all three steps, so it got no id, no server markup and no manifest
  entry — and the client still scheduled an island the build never published (a missing module at
  hydration, in `dev` a bare client mount). It is now `E_COMPILE_NESTED_ISLAND` at scan time, naming
  the island, the marker and this recipe. A `<Island>` TAG inside a cabin body is refused the same
  way: a cabin is inlined after validation, so no layer judged it before. Layouts stay legal —
  a layout in `shared/layout` is a shell file, not a registered island, which is why a shared header
  may carry `<Cart>`.
- **The scan checks the names.** The host island's `<Template>` is read for its regions
  (`hostSlots`), and a child naming a host that is not declared in its app or the project core — or a
  slot that host does not offer — fails the boot with `E_HOST_SLOT_MISSING`, listing the slots that
  exist. The check reads the PARSED template: a `data-loomor-host` inside a comment is not a slot.
- **One instance, one address.** A region the host renders more than once — a slot inside a `<For>`,
  or two elements carrying one `data-loomor-host` — is `E_HOST_SLOT_REPEATED`: the child is one
  marker with one id and one hydration, so there is no row it could mean. Keep the row's markup in
  the host and branch inside the row with `<If>`, move the slot outside the repeat, or share the row
  data through a bridge (a per-row island is `E_COMPILE_ISLAND_IN_CONTROL_FLOW` either way).
- **A chain is fine; a loop is not.** `C` may say `host-of="B:outer"` while `B` says
  `host-of="A:outer"`; SSR nests from the inside out, so the deepest island rides the body that
  carries it. A relation that comes back on itself (`A → B → A`) is `E_HOST_SLOT_CYCLE` and prints
  the loop: no order puts an island inside itself, so pick the island that OWNS the region and
  declare the others against it.
- **SSR moves the child into the region.** The injector renders both islands, then relocates the
  child's marker — `data-loomor-id`, settings and body together — inside the host's
  `data-loomor-host="<slot>"` element and EMPTIES the child's page-level position, so the island
  hydrates once. The page file is unchanged: both markers stay flat.
- **The runtime is informed, not in charge.** It stores `hostOf` on the instance and devtools shows
  it, but a host gains no mount order, no state coupling and no keep-alive over the child. Share data
  through a bridge, never through the relationship.
- **Neither island adopts the other's markup.** Hydration reads handles whose ids come from the
  AUTHORED PATH, and they are only unique inside one island: before 1.117 a host read the child's
  `data-loomor-ref` nodes and comment anchors too, so a host hydrating second paired the child's own
  `<For>`/`<Show>` anchors as its regions and removed the rows between them — a live child instance
  with no DOM and no error (`[data-graph-node]` 2 → 0 on a measured pair). An island now adopts
  only the handles whose nearest `data-loomor-island` ancestor is itself, so the two orders (host
  first, child first) both leave the child's server rows to the child. Nothing is required of you:
  keep both declarations flat, and a host may render its own loops and regions beside the slot.

One consequence is real: if a render's host output has no such region (an `<If>` arm closed), the
child stays where the page put it — the compile check owns declarations, and a render must not drop
content in silence.

Teardown follows the DOM, not the declaration. `destroyIsland` looks for ACTIVE instances whose
element is physically inside the boundary being destroyed, tears them down first in reverse document
order, then cancels the host's motions and runs its cleanups before clearing its `innerHTML`. So a
child only rides its host when the markup really contained it; a flat child is untouched.

Under an ISR revalidation the same rule runs on the host boundary: the old host instance is destroyed
(contained children first), the fresh SSR markup is swapped in, and the boundary is re-hydrated
through the page's entry — the child's marker in that fresh markup was placed there by the injector
again, hydrates independently and carries its `hostOf` because the attribute is compiled from the
child's own root tag.

Reach for `host-of` when the region belongs to the host's layout (a toolbar inside a board); reach for
a `<Cabin>` (compile-time inlining, R7) when the child is markup the host renders, and two siblings
plus a bridge when they only share data.

---

## R25 — A list on a bridge, a write that rolls back (`loomor/runtime`)

The runtime publishes helpers that expand to operations you could write by hand. They exist because
the hand-written versions are the ones that go wrong: a list append that reads a stale record, an
optimistic write with no rollback, a disposer nobody calls.

```js
import { useBridge, optimistic, optimisticList, retry, debounce, bindForm } from 'loomor/runtime'
```

**`useBridge(id, initialState?)`** finds or creates a bridge and returns list operations over one key
(`items` unless named): `add`, `removeById`, `removeByIndex`, `update`, `toggle`, `clear`, `select`,
`state`, `batch(fn)`, `_core`. Every one is a `set` — `batch` coalesces them into one commit, which is
why it is the right wrapper for "add three rows and clear the coupons".

**`optimistic(state, key, value, fn)`** writes `value`, runs `fn`, restores the old value when `fn`
throws, and **re-throws**: the caller still owns what the visitor sees. `optimisticList(state, listKey,
operation, fn)` is the same trade for `{ type: 'add', item }`, `{ type: 'remove', itemId }` or
`{ type: 'update', itemId, updates }`.

```js
defineIsland({
  state: { liked: false, saved: [] },
  handlers: {
    async like(c) {
      c.state.liked = true
      await optimistic(c.state, 'liked', true, () => api.like(c.props.id))
    },
    async save(c) {
      await optimisticList(c.state, 'saved', { type: 'add', item: c.props.record }, () => api.save(c.props.record))
    },
  },
})
```

**`retry(fn, { maxRetries, delayMs, backoff, shouldRetry, signal })`** retries a rejection with
exponential backoff (3 attempts, 1000 ms, ×2 by default). An `AbortError` is never retried — a
cancelled request is not a transient failure — and `shouldRetry(error, attempt)` is how a permission
error stops after the first try.

**`debounce(fn, 300)` / `throttle(fn, 100)`** are for the decisions a template cannot carry: a search
write on keystroke, a scroll-driven read. Do **not** use them to pace a binding: a `{{ computed.x }}`
re-evaluates only on its dependencies, and wrapping it in a timer is how a page keeps stale text.

**`bindForm(form, state, { autoSubmit, validate })`** wires every `[name]` input to `state[name]`
one-way (DOM → state) and returns a disposer. Call it from `onMount` and hand the disposer to
`c.onUnmount`:

```js
effects: {
  form: {
    onMount: (c) => c.onUnmount(bindForm(c.el.querySelector('form'), c.state, {
      autoSubmit: true,
      validate: (state) => (!state.email.includes('@') ? { email: 'invalid' } : null),
    })),
  },
},
```

**What these are not.** They are not the language: a `<For>`, a `{{ }}` binding and a bridge
subscription are compiled and cost nothing at runtime. Reach for sugar for the three things a template
cannot express — a retry policy, an optimistic write with a rollback, a disposer with an owner.

---

## R26 — A region that degrades (`<ErrorBoundary>`)

A handler that throws inside a boundary's region is **reported and replaced**; outside one it is
reported and rethrown. The arm is mandatory and is where the failure becomes visible.

```html
<ErrorBoundary name="chart">
  <div id="chart" data-loomor-target></div>
  <Template #fallback><p class="err">Chart unavailable</p></Template>
</ErrorBoundary>
```

- **Place it by SCOPE, not by island.** Around one data-driven region inside a larger island it buys
  containment: the rest of the island keeps updating. At the island's root it buys a better total
  failure, not containment.
- **Never inside `<For>` or a branch body** (`E_COMPILE_BOUNDARY_IN_LOOP` / `_IN_BRANCH`): the loop or
  the `<If>`/`<Switch>`/`<Await>` arm rebuilds its children and has no boundary to hand a failure to.
  Keep the boundary outside and branch inside a row with `<If>`.
- **One `#fallback`, a direct child** (`E_COMPILE_BOUNDARY_FALLBACK`); `#fallback` anywhere else is
  `E_COMPILE_MISPLACED_TAG`.
- **The arm is terminal for that REGION, and there is no reset button**. A compiled
  group keeps no builder — a client-built one builds its subtree once, an SSR one adopted the
  server's markup — so `recover()`, `retry()` and `reset()` all return `false` and the arm stays.
  `E_BOUNDARY_FAILURE_LIMIT` only says a spent budget stopped the REPORTING; nothing put markup
  back. There is also **no `ctx.errorBoundary` handle**: `errorBoundary` on the island config was the
  retired mechanism and is deprecated, so `ctx.errorBoundary.reset('chart')`
  throws at the click — the only boundary objects the island has are internal refs the generated
  code keeps (`ctx.__boundaries`, keyed by the REGION id `eb_<path>`, not by the tag's `name`). Do
  not build a recovery button on either name.
- **A recoverable failure is state; the boundary is for the one you did not anticipate.** Do not put
  the boundary inside the branch that would re-mount it (`E_COMPILE_BOUNDARY_IN_BRANCH`) — write the
  pair the spec prescribes, and let the retry button write the state the region reads:

```html
<section class="panel">
  <If cond="state.chartFailed">
    <Template><button type="button" @click="handlers.retryChart">دوباره</button></Template>
  </If>
  <If cond="!state.chartFailed">
    <Template><div id="chart" data-loomor-target="chart"></div></Template>
  </If>
</section>

<!-- handlers: retryChart(c) { c.state.chartFailed = false; c.methods.loadChart() } -->
```

  Set `state.chartFailed` in the place that knows the work failed (an `<Await>` branch, a handler
  that read the result). That pair rebuilds the content because it is a branch, not because anything
  reset a boundary. A region that needs BOTH containment and recovery keeps the state-driven pair as
  the content and the boundary around it, and accepts that a failure inside swaps the pair as a
  whole.

---

## R27 — Async data (`<Await>`), and several exclusive states (`<Switch>`)

`<Await>` is a branch with three arms, not a loader you register. `src` is an ordinary template
expression, read where the tag sits.

```html
<Await src="methods.load()">
  <Template #pending><p class="loading" role="status">Loading…</p></Template>
  <Template #fulfilled>
    <blockquote><p>{{ state.quote }}</p><footer>— {{ state.author }}</footer></blockquote>
  </Template>
  <Template #rejected><p class="err">Could not load today's quote.</p></Template>
</Await>
```

- **The server renders `#pending`, always.** Server rendering is synchronous and never waits, so the
  pending arm is the real first paint: give it the layout of the final content and `role="status"`.
- **A plain value is already fulfilled** (`<Await src="state.label">` never shows pending), and a
  synchronous throw while building the source is a rejection.
- **The value is not copied into state.** The method that owns the request writes the result where the
  `#fulfilled` arm reads it.
- **`src` runs once per mount, plus once per dependency change** — the dependencies are the
  `state.*`/`bridge.*` keys the expression NAMES (`methods.load()` names none, so it runs at mount and
  only then). It is not re-evaluated on every render, and an unrelated write does not restart it.
- **Each run owns an `AbortSignal`, and `src` may name it.** `signal` is a name the tag provides, not
  a scope you reach into: write it in the expression (`methods.load(state.query, signal)`) and it
  arrives as the method's next argument after `ctx`. The run that REPLACES this one aborts it first,
  and unmount aborts whatever is still in flight, so a request nobody can show is not kept alive. It
  is optional — a source that never writes `signal` behaves exactly as before, and the generation
  guard still decides the arm. Passing it to `fetch` is how a late `c.state` write in your own
  `.then` is prevented rather than merely ignored — **but only when the promise belongs to this run**.
  A read DEDUPED across mounts (the project's `readOnce`, a shared in-flight promise) must NOT hand
  the per-run signal to `fetch`: the request may be serving another mount that is still on screen,
  so one mount's unmount would cancel it for everyone. There the signal decides whether THIS run may
  paint — `if (signal?.aborted) return rows` before the `c.state` write, and no state write on an
  aborted rejection — while the shared read runs to completion (measured in the field on a lot
  panel whose trail read is deduped).
- **Never start a request in `src`.** `src` is the render-time expression that returns the promise,
  not the place the request begins: a source that calls `fetch` fires a request every time it runs
  (a dependency change, a remount, a second instance of the tag), and a page that keeps its own
  `src` dependency moving fetches in a loop. Build the promise in `init`/an effect, cache the VALUE
  (never the promise — a `.then` writes to the `ctx` of the mount that created it, and a remount
  leaves that `ctx` dead), and let `src` return the cached value or the in-flight promise it owns.
- **Two instances of this tag make two requests, and nothing dedupes them.** `src` runs per instance and a
  promise belongs to the `ctx` that started it, so no run can be shared across two mounts. When one
  record must be fetched ONCE, the value gets one home (rule 7): an owner writes the record into a
  bridge and every `src` READS it — `<Await src="bridge.quote.result">`. The read is a bridge dependency
  like any other, so a write to that key re-arms every mounted instance.
- **A bridge read is a VALUE read, so the arm is decided when it runs.** A record the bridge does not
  hold yet is `undefined`, which the plain-value rule above settles as `#fulfilled` with nothing in it —
  not `#pending`. Keep the request inside the island and branch on a status key when the first paint has
  to say "loading"; use the bridge form when the record is already there (a later navigation, a synced
  front) and the tag only has to re-arm on a write.
- **An `<Await>` inside a `<For>` is refused** (`E_COMPILE_MISPLACED_TAG`): the tag owns ONE status
  key per island, not one per row, and its source is compiled where the row alias does not exist —
  measured: every row rendered the same arm, the alias threw, and the arm became `#rejected` with
  nothing reported. Put the async per-row data in the record the list is built from, and branch
  inside a row with `<If>`.
- `src` may be a bare callable on purpose; every other slot (`cond`, `when`, `value`, `each`) must be a
  resolved expression (`E_COMPILE_SLOT_UNRESOLVED`).

`<Switch>` is for several exclusive values. It lowers to a chain of `<If>`s, so the arms are evaluated
in order and only the first match mounts:

```html
<Switch value="state.role">
  <Case match="admin"><p>Admin tools</p></Case>
  <Case match="seller"><p>Seller tools</p></Case>
  <Default><p>Read-only view</p></Default>
</Switch>
```

`match` is a **value**, so a bare word is the string (`match="admin"`); `value` is read where the tag
sits. A `<Case>` with no `<Default>` leaves the region empty for an unknown value — write the
`<Default>` unless "nothing" is the intended answer.

---

## R28 — Images (`<Image>`)

`<Image>` is a plan, not a component: it becomes a real `<img>` with dimensions, a `srcset` ladder and a
loading policy. It is the only way to get the plan — a hand-written `<img>` ships neither.

```html
<Image src="/img/cover.svg" alt="Release cover" width="1280" height="720" priority />
<Image :src="state.diagram" alt="Architecture diagram" width="960" height="540" sizes="(min-width: 800px) 50vw, 100vw" />
```

| You write | You get |
|---|---|
| `width` + `height` | the ratio, and no layout shift; **missing either is `E_COMPILE_IMAGE_DIMENSIONS`** |
| `src` (static) | a ladder of `640`/`960`/`1280` below the declared width, plus the width itself, as `?w=<n> <n>w` |
| `:src` (bound) | the same ladder as one bound expression, keeping a source's own query string |
| `priority` | `loading="eager"` + `fetchpriority="high"`; without it, `loading="lazy"` and `decoding="async"` |
| `alt` | forwarded; a missing one is `W_COMPILE_IMAGE_ALT`, and `alt=""` is the deliberate answer for decoration |
| `sizes` | forwarded; the generated `srcset` defaults to `100vw` |

`quality` and `format` are **dropped**: they describe a build-time optimizer this version does not have.
The `?w=` variants are the app's to serve — a ladder the deployment does not produce is a 404 per image,
and the fix is the asset pipeline, not the tag.

**A source that cannot vary makes the ladder a no-op.** `<Image>` emits the `?w=` variants whatever the
source is, and for an SVG (or any fixed asset) the app answers every one of them with the SAME bytes —
measured on one project: `?w=640` and `?w=960` both `200 · 731 B · image/svg+xml`. The requests are
harmless but buy nothing, so a brief that asks for a real weight saving needs a RASTER source behind the
tag; with an SVG, either accept three identical responses per image or use a plain `<img>` and no ladder.

**A ladder whose bytes are a ROUTE fails the build, and that is the gate working.** The artifact gate
resolves every `src`, `href` and `poster`, and each `srcset` candidate, INSIDE `dist` — the query string
is dropped first, so a generated `?w=` ladder resolves to the one file it names — and a page that names
a URL the bundle does not hold fails the build: `build artifact is incomplete: 1 URL(s) the output names
do not exist in dist: … api/media/note.svg`. The obvious way to make the ladder REAL is a feature
service at `/api/media/…?w=`, and that is precisely the case it refuses: a service URL is not a page, so
`ssr.prerender` cannot excuse it, and `--no-gate` disarms the check for the WHOLE bundle rather than for
this URL. `<Image src>` is therefore a BUNDLE URL: copy the asset into the front's
`apps/<app>/public/` (served at `/` in dev, copied to the artifact root by `build`) and let the ladder be
the hint it is, or give the pipeline real files to answer with. Measured on a field project, whose first
shape painted fine in `dev`, failed `build` with that message, and shipped as a static artifact
(the artifact gate, "the gate fails on a URL the bundle does not hold").

---

## R29 — Four region tags (`<Portal>`, `<ClientOnly>`, `<Html>`, `<Text>`)

Each one writes content somewhere other than where the tag sits, at a different time, or with a
different escaping rule. All four leave anchors so hydration finds the region again.

| Tag | Server | Client | Use for |
|---|---|---|---|
| `<Portal to>` | content **in place** | moves the nodes into `querySelector(to)`, anchors included, at MOUNT and on each apply of a state key it depends on | toasts, modals — anything the page shell owns |
| `<ClientOnly>` | anchors only | builds the content | focus/clock/map UI, never indexable content |
| `<Html value>` | the value **unescaped** | materializes it as nodes | trusted markup from a CMS |
| `<Text value>` | one escaped text run | binds that same text node | a reactive run without a wrapper element |

```html
<Portal to="#toast-root">
  <p class="toast" role="status">{{ state.message }}</p>
</Portal>
```

- **Declare the portal target once, in the page**, outside every island. A missing target is not an
  error: the content stays where it was — the server never moves anything, and on the client the
  region's own anchors stay in the island, so an element with no target is simply painted in place.
- **What the page builds LATER follows the same rule on every apply.** The region moves its ELEMENT
  and authored TEXT content into the target and leaves its anchor pair — the insertion point a
  click-opened arm or a reconciler-added row uses — in the island. Every state write re-applies the
  portal, so new content is carried over while the target exists, and lands in the island when the
  target is gone (a shell that removed or re-created its overlay container gets the content in place
  rather than a silent dead end). Only whitespace-only text stays behind: indentation is layout, and
  carrying it would put the template's line breaks into the shell's slot. Measured in a field
  project's portal menu and locked by the portal-region rows (09 row 191).
- **Teardown takes the moved nodes back OUT of the target.** They live outside the island's boundary,
  so clearing the marker cannot reach them; the region remembers what it moved and the runtime
  removes it through the instance's own teardown (`ctx.onUnmount` → `destroyIsland`, the one door a
  soft swap, a host boundary and an ISR patch all funnel through). Without it every unmount →
  re-hydrate cycle left another copy of the overlay and its listeners beside the previous one —
  measured through the ISR patch path: 1 → 2 → 3 → 4 panels per cycle, and 50 cycles left 50 drawers
  in the target with listeners `30 → 480`, while the heap stayed flat, which is why a heap number
  never showed it (the portal-teardown row).
- **An OPEN portal cannot also be parity-clean.** The server prints its content inside the island and
  the client's copy lives in the target, so a panel that ships open is a text difference at that
  marker by construction. Open it on the update path, after the initial pass — a microtask in `init`
  is the shape that works — and let the server paint the host and its counts.
- **Never put `<Portal>` inside `<Show>`** — a hidden parent cannot hide nodes that already left it;
  put the condition inside the portal.
- **`<ClientOnly>` is a rendering decision, not a privacy one**: the content still ships in the island
  module for the browser to build.
- **`<Html>` is the trust boundary.** Never pass a value that came from a visitor; escaped text is
  `<Text>`.

---

## R30 — Navigate from a handler (`navigate`)

Every recipe so far navigates by link, because that is the case a page has. When the destination is
decided by code — "after this save, open the record" — call the runtime:

```js
import { navigate, NavigationLevel } from 'loomor/runtime'

handlers: {
  async save(c) {
    const created = await api.create(c.state.draft)
    await navigate(`/records/${created.id}`, { level: NavigationLevel.ENHANCED })
  },
},
```

- **`level` is `basic` by default** and decides what survives: `basic` tears the leaving page down,
  `enhanced`/`advanced` keep the islands both documents carry (01 §5). Choose deliberately; the
  default is the safe one.
- **`history: false`** swaps the document without adding an entry — what the runtime's own `popstate`
  handler uses. A normal intra-app move leaves it at `true`.
- **Never `location.assign` for an in-app move.** It is a full page load: no preservation, no page
  memory, a re-fetch of every asset.
- **Cross-origin is left to the browser** (`url.origin !== location.origin` returns early), which is
  why a cross-front link is an `<a>` (R22), not a `navigate()` call.

---

## R31 — Third-party UI with a library that owns its DOM (`<Sandbox>`)

A capsule scopes the DOM an outside library is allowed to touch. It is for the library that cannot be
expressed as markup — a charting library, an editor, a game loop — and it is deliberately restrictive:

```html
<Sandbox name="sales-chart" profile="chart" :props="state.salesData" lazy />
```

```js
defineIsland({
  init(ctx) {
    const capsule = ctx.sandbox('sales-chart')
    capsule.mount((root, io) => {
      const chart = new Chart(root.querySelector('canvas'), { data: io.getInput('props') })
      const offInput = io.onInput('props', (data) => chart.update(data))
      const offOutput = io.onOutput('point-selected', (point) => ctx.bridge.set('selectedPoint', point))
      return { dispose() { offInput(); offOutput(); chart.destroy() } }
    })
  },
})
```

- **The tag declares the capsule; the script mounts the library.** `ctx.sandbox(name)` returns it
  (`undefined` for a name the island never declared — loud in dev), and the capsule exists before
  `init`, so a factory handed over early starts when the host arrives.
- **`mount(factory)` must return `{ dispose }`.** That is where listeners die; the capsule calls it.
- **Input goes in through `io`**, never by writing into the library instance from outside, and output
  comes back through `io.onOutput` — the island writes the bridge.
- **`lazy`** attaches and starts only when the capsule is near the viewport; the SSR placeholder works
  without JavaScript.
- **What it is not: execution isolation.** The capsule scopes the DOM (a closed shadow root), not the
  JavaScript realm. A library that must be truly untrusted is a sandboxed iframe, not this tag.

Use a `<Cabin>` (R7) when the library fits the model, and a sandbox only when it does not.

---

## R32 — Presence, and facts that expire (the heartbeat shape)

Presence is the first thing a collaborative screen adds and the first thing a shared record destroys.
A record is written WHOLE (01 §6 rule 3), so two clients that "just update their own row" delete each
other's work. Measured on a three-client board: the shared-record version lost the other clients'
rows in **60 of 60 cycles** (120 of 120 rows), and every cycle paid a read-modify-write `GET` before
its `POST`. The server-written version below lost **none** (0 of 60, 0 of 120) over the same run.

The shape is one sentence: **the server is the only writer, the client sends a heartbeat, everybody
reads.**

```js
// apps/<front>/features/<f>/bridges/presence.bridge.js
import { createBridge } from 'loomor/runtime/Bridge'
import { createServerSync } from 'loomor/runtime/bridgeTransport'

export const presenceBridge = createBridge('presence', {
  scope: 'session',
  // `snapshot` = a SERVER-owned record the page only reads, which is what the service below
  // makes true. It is not a quieter `synced`: BOTH levels reconcile at load and subscribe to
  // the same announcement stream (the bridge gates the read and the subscription on
  // `synced` OR `snapshot`), while `synced` promises that a write LEAVES the browser — so a
  // `synced` home no island writes is `doctor`'s `no-writer` warning, whose message names
  // `snapshot` as the fix. The TRANSPORT is still required: with no `sync` there is no read,
  // no stream and no announcement, whatever the level says (09 row 169).
  durability: 'snapshot',
  sync: createServerSync({ endpoint: '/api/bridges', namespace: '<owner>:presence' }),
  // No `persist` here: a `snapshot` home is re-read from its owner and nothing writes browser storage
  // (08 §2), so the keys `persist` is read for would promise a local copy that is a screenshot the
  // moment it is written. The list the page paints is re-read from the server every time.
  state: { people: [] },
})
```

A `snapshot` home needs its record file — `apps/<app>/__data/presence.json` with
`{ "people": [] }`. That file is what `serve` and `build` boot and what SSR paints; a
server-owned home without one is the coverage warning 08 §3 lists.

```js
// apps/<front>/features/<f>/services/presence.service.js
export const bridges = ['presence']            // the ids this service writes (checked at boot)

export const api = {
  '/api/presence/heartbeat': async (req, res, ctx) => {
    if (req.method !== 'POST') return false
    const write = await ctx.readWrite(req)     // the framework's guard: JSON, declared origin, bounded body
    if (!write.ok) return false

    const id = String(write.value?.clientId ?? '')
    if (!id) return false
    const now = Date.now()
    const current = ctx.model.recordFor('presence') ?? { people: [] }

    // one entry per client, replaced on every beat and pruned by AGE — the server owns the array
    const people = current.people.filter((p) => p.id !== id && now - p.at < 30_000)
    people.push({ id, name: String(write.value?.name ?? ''), at: now })
    ctx.model.write('presence', { people })    // announced like any other accepted write

    res.writeHead(204, { 'cache-control': 'no-store' })
    res.end()
    return true
  },
}
```

```js
// the island: a beat on a timer, and a read it already knows how to do
defineIsland({
  bridges: ['presence'],
  state: { people: [] },
  init(ctx) {
    const beat = () => fetch('/api/presence/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: ctx.id, name: ctx.props.name }),
    }).catch(() => {})

    beat()
    const timer = setInterval(beat, 15_000)
    const onVisible = () => { if (!document.hidden) beat() }
    document.addEventListener('visibilitychange', onVisible)
    ctx.onUnmount(() => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisible) })
  },
})
```

- **`ctx.model.write` is the only write**, and it announces through the same `onRecordWritten` hook
the bridge endpoint uses (01 §6), so a page reading `presence` re-reads it when someone beats. On a
`serve` deployment a namespace no service claims answers `404` on `POST` while its `GET` stays the
framework's read (08 §3), so a stray client `set()` fails loudly instead of erasing the list.
- **The client never `set()`s a record another client reads.** It POSTs on a timer and when the tab
becomes visible — small, idempotent, and the read path stays a read.
- **A beat costs more than the POST, so the beat interval IS a connection budget.** The `204` is
followed by an announcement and a re-read, and every other OPEN tab re-reads the same record for a
beat it did not send. Measured on a 15-second beat in ONE tab: 3 beats and 6 `GET`s in 35 seconds —
three requests per beat (the write plus two reads), about fifteen a minute, before any second tab is
open. Lengthen the beat, prune a wider window, or split a list that grows with the data (R34) before
you shorten it.
- **Prune by AGE on write.** An entry older than one heartbeat window is dropped by the next beat, so
a closed tab disappears within two windows and the service needs no timer and no background job.
- **Presence is a hint, not authority.** A stale read paints someone who left; the next beat corrects
it. Never gate a write, a charge or a permission on presence.
- **`cache-control: no-store` on the beat**, and on any response that carries the list: a cached `GET`
of a presence record is a screenshot, not a presence list.
- **The same shape covers cursors, "typing" and upload progress** — anything that belongs to ONE
client and expires. A value that must survive the client is state, and state belongs in a record
(R5). A collection that grows with the DATA is not one record either (01 §6 rule 13): split it per
entity and announce the index.

---

## R33 — An offline shell, declared (the worker the build stamps)

A service worker is the one file in a project that can make every other file wrong: it answers
from a cache, so a worker that serves `/runtime/*.js` or `/islands/*.mjs` cache-first keeps a
returning visitor on last release's runtime, and the island then fails to mount with
`The requested module '/runtime/X.js' does not provide an export named …` — an error naming the
island, never the worker. One field project shipped exactly that: a hand-written worker in its
static folder, one island that never mounted again until browser storage was cleared, and a stale
copy still sitting in `dist/` after the next build, because that folder is copied verbatim and
nothing ever versions it.

So the worker is a DECLARATION, and its source is a `.loomor` entry — never a file dropped in the
static folder (a plain `.js` entry is still accepted and stamped, but it is the retired shape):

```js
// loomor.config.js — the front's own key wins over this one
export default {
  serviceWorker: {
    entry: 'apps/<front>/shared/workers/offline.worker.loomor', // read, never copied
    cacheName: 'app-shell',                // emitted as `<cacheName>-<build id>`
    scope: '/',                            // a URL path; '/' is the default
    url: '/sw.js',                         // where it is served; the default
  },
}
```

The entry is a Loomor source like every other unit: one `<Script>` block, and nothing else. A
worker runs with no `document`, so an entry that declares `<Template>`, `<Style>`, `<Island>` or
`<Cabin>` is REFUSED rather than shipped as tags inside a script, and a lowercase `<script>` is
markup — not the worker — and is refused with it. The one thing the block must do is LEAVE A
TOKEN where the values go — an entry that leaves neither `__LOOMOR_SW_CACHE__` nor
`__LOOMOR_SW_VERSION__` is REFUSED by `build`, `dev` and `serve`, because a cache name the build
cannot change is the defect this primitive exists to prevent:

```html
<!-- apps/<front>/shared/workers/offline.worker.loomor -->
<Script>
const CACHE = '__LOOMOR_SW_CACHE__'      // → 'app-shell-1f3c9a2b'
const VERSION = '__LOOMOR_SW_VERSION__'  // → '1f3c9a2b' (content hash)
const SHELL = ['/app.css', '/icon.svg']  // what a cold offline load needs, and nothing else

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
    .then(() => self.clients.claim()))
})

// The stamped name is the worker's to know, not the page's: a page that wants its own document
// kept (it was fetched before any worker ran) ASKS, and the worker that owns the cache writes.
self.addEventListener('message', (event) => {
  const url = event.data && event.data.url
  if (typeof url !== 'string') return
  event.waitUntil(caches.open(CACHE).then((cache) => cache.add(new Request(url, { cache: 'reload' }))).catch(() => {}))
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  const url = new URL(request.url)

  // Writes, the API and the worker itself are never answered from a cache: a stale 200 on a POST
  // is a lie, and a stale worker is one the next deploy cannot replace.
  if (request.method !== 'GET' || url.origin !== location.origin) return
  if (url.pathname.startsWith('/api/') || url.pathname === '/sw.js') return

  // MODULE URLs are network-first, with the cache as the OFFLINE fallback and nothing more. This
  // is the rule the whole recipe exists for: the framework upgrades a module in place, under a
  // fixed URL, so a cache-first answer here pins the client to old bytes.
  if (/^\/(runtime|islands|features|shared|utils)\//.test(url.pathname) || url.pathname.endsWith('.mjs')) {
    event.respondWith(fetch(request).catch(() => caches.match(request)))
    return
  }

  // Documents and plain assets: network wins when the network is there, the cache answers when it
  // is not — measured both ways in the field, with the server stopped.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE)
    try {
      const fresh = await fetch(request)
      if (fresh.ok && fresh.type === 'basic') cache.put(request, fresh.clone())
      return fresh
    } catch {
      return (await cache.match(request)) || Response.error()
    }
  })())
})
</Script>
```

Register it once, from the page's own island (or a shared logic module an island imports) — the
URL and scope must be the declared ones, and a scope below the worker's own directory needs the
`Service-Worker-Allowed` response header, which `dev` and `serve` send for you. Registration is
also where a page asks the worker to keep the document it is standing on, because the page cannot
open a cache whose name contains a build id it does not know:

```js
defineIsland({
  init() {
    if (!('serviceWorker' in navigator)) return
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(async () => {
      await navigator.serviceWorker.ready
      navigator.serviceWorker.controller?.postMessage({ url: location.href })
    }).catch(() => {})
  },
})
```

- **What each command does.** `build` writes `dist/<front>/sw.js` from the entry's `<Script>`
  block, AFTER copying the static folder (so a stale copy cannot overwrite it), and reports
  `service worker: /sw.js (N bytes, cache stamped '<id>')`. `dev` answers the same URL from the
  same emitter, re-reading the entry per request — an edit is the next reload's worker. `serve`
  stamps once at boot. All three answer with `cache-control: no-cache` and
  `service-worker-allowed: <scope>`; a static host must send the second header itself if the scope
  is not `/`.
- **The build id is a content hash of the entry plus the front's static folder** — not a
  timestamp. An unchanged tree ships the same cache name, so a visitor keeps their shell across a
  no-op deploy; changing the `SHELL` list, the `fetch` handler or a precached icon moves it.
  Module bytes are deliberately NOT in the stamp: the modules are network-first, so the shell must
  not be invalidated by them.
- **`doctor` names the two shapes worth naming** (warnings, not problems): a hand-written worker
  in the static folder with no declaration, and a declared entry sitting beside one. Neither fails
  the command — a correctly network-first worker works — but the file that can pin a client to
  last release's runtime should not be the one file the build never stamps. A declaration the three
  commands would REFUSE — an entry that cannot be read, carries no token, or is a `.loomor` file
  with markup or no `<Script>` — is a PROBLEM in `doctor` too, so the four never disagree.
- **Verify it as a worker, not as a file.** `curl -s localhost:4310/sw.js | head -3` shows the
  stamped name; then reload with the worker controlling the page and check
  `await caches.keys()` names `<cacheName>-<id>`, and that `fetch('/runtime/RuntimeAPI.js')` on a
  second load returns the SERVER's bytes (200, not `(from service worker)`). Rebuild after a change
  to the entry and the cache name must move.
- **An app with no offline story needs none of this.** No declaration means no worker, and that is
  the default; this recipe is for the brief that asks for an offline shell, and it replaces the
  hand-written file rather than joining it.
- **The rule this recipe encodes.** A worker is project code, so its source is a `.loomor` entry —
  never a `.js` file, never a copy in the static folder. A `.js` entry still works (it is its own
  bytes), but it is the shape this rule retires: the project keeps one code format, and the one
  file that can pin a client to last release's runtime is not the one file outside it (01 §1c,
  07 §G).

---

## R34 — A board that grows with the data (one record per entity, plus an index)

A board written as one record is the shape 01 §6 rule 13 bans, and the cost is measured: the same
one-card move put **8 145 B** on the wire at 20 cards, **39 757 B** at 100 and **79 265 B** at 200
(≈395 B per card), while the command that caused it stayed 61 B. Every open tab pays that again,
because an announcement carries identity and the page re-reads the whole record.

The split is not "a smaller record". It is three decisions, and each one is forced:

- **A bridge id is a declaration, not a key.** The scan builds the bridge map from `bridges/**`, so
  a data-sized collection cannot become N bridges: there is no `createBridge` for an id the tree
  does not ship, and an island may never construct one (01 §6 rule 1).
- **When the CONTENT changes far more often than the membership, the ids leave the index.** The
  bullet above is written for a board, where every write is "a card arrived" — the membership and the
  version move together. A live order book inverts that: a field project's 50 Hz stream bumps a
  version on every quantity tick for three rooms while its `ids` change once every tenth tick, so an
  index carrying the ids was rewritten ~16 KB per tick and its append log compacted every 31 s
  (measured, 100 000 ticks). The fix keeps the contract and splits the rate: the bridge carries
  `{ version }` per room and NOTHING else (a count or a summary in it is the original defect one
  level down), the ids live in the owner's own per-room record written ONLY when the membership
  changes, and the window still comes back batched from the owner's endpoint — a client that needs
  the ids reads them there, never from the announcement. Measured after the split: 11.34 → 1.92 KB
  per tick (5.9×; 0.73 KB/tick when one room ticks), append 15.5 → 5.7 KB, compaction every 31 s →
  97 s, p95 write 15.4 → 11.7 ms, and the served page's snapshot for that bridge 13 015 → 136 B,
  with the served window unchanged (300 rows, 150 per side) and every window check green at 100 068
  ticks. A record left by the earlier shape migrates on boot: the ids move into the per-room records
  and the served window is preserved level for level.
- **So an entity's record lives where the app's data lives** — its own URL on the front's own
  service, one record per `id`, written WHOLE by the screen that opened it.
- **The only bridge is the INDEX**: `ids` plus a `version`. Every entity write lands it, so every
  open list hears "something changed", re-reads the index (identity only), and reads its window of
  cards in **one** batch request.

```js
// apps/<app>/features/board/bridges/board.bridge.js
import { createBridge } from 'loomor/runtime/Bridge'
import { createServerSync } from 'loomor/runtime/bridgeTransport'

export const boardBridge = createBridge('board', {
  scope: 'session',                 // the list outlives a page swap
  durability: 'synced',             // the service writes it; the client never does
  sync: createServerSync({ endpoint: '/api/bridges', namespace: '<owner>:board' }),
  state: { ids: [], version: 0 },   // the WHOLE index — no titles, no bodies, no counts of data
})
```

```js
// apps/<app>/features/board/services/board.service.js
export const bridges = ['board']    // the ids this service writes (checked against the front at boot)

const INDEX = '<owner>:board'

/**
 * One entity's whole record, keyed by id. On a real backend this is one row per card;
 * `dev` and `serve` keep it in the process — the same lifetime the framework's own
 * session store has — and seed it from the `cards` snapshot the page was rendered with.
 * @private
 */
const cards = new Map()

function seed(ctx) {
  if (cards.size > 0) return
  for (const card of ctx.model.snapshotFor('cards')?.items ?? []) cards.set(card.id, card)
}

/** The entity contract: a card is only a card when it carries these. @private */
function cardProblem(card) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) return 'card باید یک شیء باشد'
  if (typeof card.id !== 'string' || card.id === '') return 'card.id لازم است'
  if (typeof card.title !== 'string') return 'card.title باید رشته باشد'
  if (typeof card.column !== 'string' || card.column === '') return 'card.column لازم است'
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

export const api = {
  // The index is the SERVICE's to write. `set()` is last-writer-wins on `ids`, so two tabs
  // that each add a card lose one id; refusing the browser here keeps dev and serve equal.
  [`/api/bridges/${INDEX}`]: async (req, res) => {
    if (req.method !== 'POST') return false
    json(res, 400, { ok: false, error: 'ایندکس تخته را سرویس می‌نویسد، نه مرورگر.' })
    return true
  },

  // ONE endpoint for the entities: a batch read for the window, and one card per write.
  '/api/board/cards': async (req, res, ctx) => {
    if (req.method === 'GET') {
      seed(ctx)
      const asked = String(new URL(req.url, 'http://localhost').searchParams.get('ids') ?? '')
        .split(',').filter(Boolean)
      json(res, 200, { ok: true, cards: asked.map((id) => cards.get(id)).filter(Boolean) })
      return true
    }
    if (req.method !== 'POST') return false

    // The guard is the framework's: JSON content type, a declared origin, a bounded body.
    const write = await ctx.readWrite(req)
    if (!write.ok) { json(res, write.status, { ok: false, error: write.error }); return true }

    const card = write.value?.card
    const problem = cardProblem(card)
    if (problem !== undefined) { json(res, 400, { ok: false, error: problem }); return true }

    seed(ctx)
    cards.set(card.id, card)                       // ONE entity's record, replaced whole

    // The announcement: the index is what every list hears, and it stays ids + version.
    const current = ctx.model.recordFor(INDEX) ?? { version: 0 }
    const next = { ids: [...cards.keys()], version: (Number(current.version) || 0) + 1 }
    const landed = ctx.model.write(INDEX, next)
    if (!landed.ok) { json(res, 400, { ok: false, error: landed.error }); return true }

    // The reply carries the card and the new version, never the ids: a response that
    // echoes the index would grow with the board again.
    json(res, 200, { ok: true, card, version: next.version })
    return true
  },
}
```

```js
// apps/<app>/features/board/islands/Board.island.loomor — the list is a WINDOW, not a home
defineIsland({
  bridges: ['board'],
  state: { cards: [], loading: false },
  computed: {
    ids(c) { return c.bridge('board').get('ids') || [] },
  },
  methods: {
    async load(c) {
      const ids = c.computed.ids
      if (ids.length === 0) { c.state.cards = []; return }
      c.state.loading = true
      try {
        const res = await fetch(`/api/board/cards?ids=${encodeURIComponent(ids.join(','))}`)
        if (!res.ok) return                       // the paint stays; the bar says so (writeStatus)
        const body = await res.json()
        c.state.cards = body.cards ?? []          // replaced wholesale, never merged
      } finally { c.state.loading = false }
    },
    async move(c, id, column) {
      const card = c.state.cards.find((row) => row.id === id)
      if (!card) return
      const res = await fetch('/api/board/cards', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ card: { ...card, column } }),  // this card, whole, and nothing else
      })
      if (!res.ok) return
      const body = await res.json()
      c.state.cards = c.state.cards.map((row) => (row.id === id ? body.card : row))
    },
  },
  effects: {
    live: {
      deps: [],
      onMount(c) {
        c.methods.load()                          // mount is not an announcement
        const bridge = c.bridge('board')
        const id = bridge.subscribe(() => { c.methods.load() })
        return () => bridge.unsubscribe(id)
      },
    },
  },
})
```

```html
<!-- the template reads the window; grouping into lanes is a computed over it -->
<For each="state.cards" as="card" key="card.id">
  <article :data-card="card.id" :data-column="card.column" class="rounded-lg border p-3">
    <h2 class="text-sm font-bold">{{ card.title }}</h2>
    <button type="button" @click="handlers.move(card.id, 'done')">انجام شد</button>
  </article>
</For>
```

- **One writer per entity.** The screen that opened a card posts THAT card (~400 B) — the size of a
  move no longer depends on how many cards the board holds. Two tabs editing two cards do not
  overwrite each other, which is the other half of the win: a shared record lost rows in 60 of 60
  cycles (01 §6 rule 14).
- **The index is `ids` + `version` and nothing else.** A title, a summary or a per-row count in the
  index is the original defect one level down: it grows with the data and is re-read by every tab
  on every write. Ids only — a 600-card board's index is ≈9 KB at ~15 B per id, against ≈230 KB for
  the single record it replaces.
- **The client never writes the index.** `set()` replaces the whole record, so two tabs adding a
  card each would keep one id. The service computes `ids` from its own store and bumps `version`, and
  the endpoint above claims `/api/bridges/<namespace>` so a stray client write is a `400` in `dev`
  and in `serve` — not a race that only shows under load.
- **The write announces, the read is batched.** `ctx.model.write` goes through the same
  `onRecordWritten` hook the bridge endpoint uses (01 §6), so every open list re-reads the index and
  then asks for its window in ONE request. Never one request per card; that trades a 79 KB write for
  N round trips and loses.
- **The served HTML still needs its content.** The page renders from the `cards` snapshot the tree
  ships — a read-only record, so its size is not this recipe's problem — and the writable split
  begins at the first edit. A board whose served HTML carries only ids breaks the rule that an
  island cannot be a page's only home with nothing in it (09 row 159): render the snapshot, hydrate
  the window.
- **The `Map` is the app's storage slot, not a fixture.** `dev`/`serve` are the same process the
  framework's own record store lives in, so a restart drops those writes; a deployed front posts to
  its own backend (`backend.origin`), which persists one row per card and announces through its own
  `/api/bridge-events`. What must not move is the shape: one entity per record, one small index.
- **Why a bridge cannot do this.** A per-entity record addressed as `<owner>:card:<id>` is not a
  bridge: `model.write` refuses an id this front does not register, and the registry is built from
  files. The bridge layer carries the index because the index is a fixed, small, named thing; the
  entities are the app's data and belong behind the app's endpoint.

Verify it as bytes and as announcements, not as a screenshot:

```bash
curl -s 'localhost:4310/api/board/cards?ids=card-1,card-2' | jq '.cards | length'   # 2, one request
curl -s localhost:4310/api/bridges/<owner>:board | jq '.version, (.ids | length)'    # bumped, ids
curl -s -X POST localhost:4310/api/board/cards -H 'content-type: application/json' \
  -d '{"card":{"id":"card-1","title":"…","column":"doing"}}' | wc -c            # ≈400 B, not 79 000
```

Then `loomor doctor`: the index's `__data` record is a few KB (it is `synced`, so `record-size`
measures it), while the `cards` snapshot is skipped — the page only reads it. A board in `__data`
that is still one 79 KB record is the shape this recipe replaces (01 §6 rule 13, 03 R32 for the
per-client fact that is not a record either).

---

## R35 — Shared chrome declared once (`head`, `header`, `footer`)

Three regions carry the chrome every page of a front shares, and a page fills each by NAMING a file:

```html
<head   data-loomor-head="siteHead">        <!-- the layout's entries are MERGED in -->
<header data-loomor-header="siteHeader">    <!-- the layout's markup REPLACES the region -->
<footer data-loomor-footer="siteFooter"></footer>
```

The file lives at `apps/<app>/shared/layout/<name>.island.loomor` — an app's own shell; a mounted
package declares its own folder with `loomor.layout`. A page that names a layout the chain does not
hold fails loudly.

**A shell has two legal shapes, and the difference is the root.**

```html
<!-- (a) markup alone: nothing declares itself, nothing to name -->
<Fragment>
  <a class="brand" href="/">{{ props.site }}</a>
  <div data-loomor-island="CartBadge"></div>
</Fragment>

<Script>
defineIsland({ props: { site: { type: 'string', default: 'Store' } } })
</Script>
```

```html
<!-- (b) an island root: `name` must be the FILE STEM, or the scan refuses the file -->
<Island name="siteHeader">
  <Template>
    <Fragment>
      <a class="brand" href="/">{{ props.site }}</a>
      <div data-loomor-island="CartBadge"></div>
    </Fragment>
  </Template>
  <Script>defineIsland({ props: { site: { type: 'string', default: 'Store' } } })</Script>
</Island>
```

`<Cabin>` inlining works in either shape, and so does a sibling-module import in the `<Script>`.

- **Props arrive on the REGION tag, not inside the file.** The page owns the values:
  `<header data-loomor-header="siteHeader" data-loomor-props='{"site":"فروشگاه"}'>`. A prop the page
  does not pass takes the `<Script>` default; there is no other channel into a shell.
- **Never put `data-loomor-props` on a marker INSIDE a template or a layout.** It is a page (and
  region) attribute; inside a template the `{...}` value is `E_COMPILE_JSX_ATTR`. A marker in a shell
  renders with its own island's defaults — to give that island per-page values, put the ISLAND in the
  page, not the shell.
- **The layout's ROOT does not hydrate.** It is server-rendered, so a `<Script>` on the root runs on
  the server only: an `init`, a handler or an effect written there never runs in the browser. **What
  hydrates is every island marker the layout contains** — the page pipeline renders and adopts
  `<div data-loomor-island="CartBadge"></div>` on every page that names the layout. That is the whole
  point: a header badge that reads a bridge is declared once and is live everywhere.
- **A region's own children are thrown away** (with a `[Loomor layout]` warning in dev). Per-page
  content belongs in the page's `<main>`, never inside the region tag; the region tag's own
  attributes (`class`, `id`, `aria-*`) survive, and the directives do not reach the output.
- **`head` is a MERGE, page first.** The page's own `<title>`/`<meta name>`/`<link rel>` win their
  identity, and the layout contributes only what the page does not state — so a shared head is site
  defaults, not "the whole head", and there is no opt-out to remember.
- **One region of each tag per page.** The first `<header data-loomor-header>` in document order is
  filled; a second one is left exactly as authored (its directive included), so it never becomes a
  second header. Put the shell region once, on the page's own `<body>` level.

Verify it as bytes, not as a screenshot:

```bash
curl -s localhost:4310/ | grep -c 'data-loomor-island="CartBadge"'   # a marker the SHELL declared
curl -s localhost:4310/ | head -c 400                                 # the merged head, page first
```

Then `loomor doctor .`: its render pass walks every static route through the server's own renderer, so
a shell that does not compile fails there — with the code, the file and the line — instead of becoming
a 500 on the first request.

## R36 — Name a shared loader instead of writing one

A page’s server loader is normally a file beside it:

```
apps/<app>/features/orders/pages/orders/[slug].page.data.ts
```

When the SAME rule serves many pages — an identity read from the request, a tenant, a locale — a page
can NAME it instead of shipping a three-line re-export of its own:

```html
<body data-loomor-pagedata="identity#loadIdentity">
```

```ts
// apps/<app>/shared/pageData/identity.ts
export async function loadIdentity({ request }: { request: Request }) {
  const cookie = request.headers.get('cookie') ?? ''
  return { who: cookie.includes('demo=u-5') ? 'Mahdi' : 'guest' }
}
```

- **The name resolves in the page’s own app**: `shared/pageData/<name>.ts | .mjs | .js` — the same
  “a name is a file in a declared folder” rule `data-loomor-header` follows. The scan records the module
  (`page.dataFile`) and the function (`page.dataExport`), so nothing re-reads the page’s HTML at render time.
- **`#export` picks the function**; without it the `default` export is called. One module can therefore serve
  several pages (and several purposes) without a copy of the wiring per page.
- **The grammar is closed.** A target that does not parse, and a name nothing resolves, are
  `E_COMPILE_PAGE_DATA_TARGET`, naming the folder and the extensions it tried.
- **A page with BOTH a name and a sibling file is refused** (`E_COMPILE_PAGE_DATA_DUPLICATE`): a declaration
  the sibling silently outranks is the silent no-op this platform keeps removing. Delete the file to move to
  the shared name.
- **The request reaches a named loader**, so an identity declared this way is in the SERVED bytes with JS off —
  which is what the loader is for (01 §6). `loomor build` calls it with a header-less GET, so it must answer the
  no-visitor case instead of throwing.
- **The spelling is one word: `pagedata`** — the attribute is written the way the folder is (`shared/pageData/`).
  1.100 shipped `data-loomor-page-data`; that spelling is REFUSED by name (`E_COMPILE_PAGE_DATA_RENAMED`, the
  message naming the new one), never ignored: a declaration nothing reads would render the page with no loader
  while its markup still claimed one.
- **The LOGIC belongs to the feature; the DECLARATION belongs to the app.** A loader one feature owns reads
  best beside it, but a named module resolves in the app's `shared/pageData/` and not in `features/<f>/` — a
  name several pages must agree on is app-level, exactly like a layout name in `shared/layout/` (02 §1). So a
  feature's server logic lives in `features/<f>/services/` (plain ESM; it is the `export const api = {...}`
  table that makes a services file a ROUTE, not what makes it a service) and the loader in
  `shared/pageData/` stays the thin module R36 wanted: one server rule, one module. Two copies of an identity
  rule is what a front's own identity test exists to catch — a per-feature loader folder would make
  that the normal shape.

## R37 — Tell the visitor who they are, in the same answer

The page loader is where a render finds out WHO is asking, and the loader's `cookies` is
how it answers: one jar, built per loader, writing on the one response header a loader owns.

```ts
// apps/<app>/shared/pageData/identity.ts (or a sibling <page>.page.data.ts)
export default async function load({ cookies }) {
  const who = cookies.session.get()                // verified payload, or null
  if (!who) cookies.session.set(idFor(request))    // ONE signed set-cookie line
  cookies.set('theme', 'dark', { httpOnly: false }) // a cookie whose name you choose
  return { who: who ? nameOf(who) : null }          // JSON props, never the credential
}
```

The session cookie's NAME, SECRET and SCOPE are project configuration, not arguments (R41), and the
codec owns the line: `cookies.set(name, value, options)` writes the attribute order, the scope and the
prefix rules for you, and a name or a value the wire cannot carry is refused by name
(`E_COOKIE_NAME` / `E_COOKIE_VALUE`) instead of travelling as something the browser trims.

`setHeader('set-cookie', line)` is still the low-level spelling and still works — it is what an app
that owns its own codec writes — but it is unverified, so `dev` says ONCE per route that the jar is the
shape that replaces it. Everything below applies to both spellings.

- **The set is CLOSED: `set-cookie` only.** Any other name throws `E_PAGE_DATA_HEADER`, naming it —
  `content-type`, the cache policy and `x-loomor-cache` belong to the page's own declaration
  (`data-loomor-mode` / `data-loomor-ttl`), so a loader cannot argue with the page it belongs to.
- **The one name may answer TWICE.** A session and a flag are two `set-cookie` lines on the same
  answer: the servers collect a LIST per name and write it as repeated header lines, so the second
  `setHeader` call never replaces the first (1.102 fixed a collector that kept only the last value).
- **It lands in `dev` and `serve` alike**, merged into the answer the caller writes; the value goes to
  the header and never into props or the served bytes (01 §6 — a credential in the HTML is one XSS away
  from being lifted).
- **A stored route stops storing.** If the loader declares one on an `isr`/`ssg` page, that render is NOT
  stored (one line naming the route): a cached entry is replayed for whoever asks next and cannot carry
  one visitor's cookie to the next. The route behaves as `ssr` while its loader stays visitor-aware —
  which is the honest answer for a page whose body depends on who is asking.
- **`build` and `doctor` drop it**, with one line naming the page and the way out
  (`data-loomor-mode="ssr"`); a built page has no visitor to carry a cookie for.
- **A stored route renders visitor-BLIND.** The same act that makes a cached answer
  unshareable, seen from the request side: on an `isr`/`ssg` route the loader receives the
  request WITHOUT `cookie`/`authorization` — the same header-less GET `build` and `doctor`
  render — so a page whose body read the cookie cannot cache one visitor's name for the
  next. Before 1.103 it could: the loader got the real request, and only a header it WROTE
  refused storage. The first affected render says so once, naming the route and
  `data-loomor-mode="ssr"`. Corollary: identity is `ssr`; per-visitor VARIATIONS of a
  stored route (an A/B bucket in a cookie) are not available — that is a `Vary`
  conversation, not a cookie one.
- **The jar refuses where a line has nowhere to go, and says so up front.** `cookies.canWrite()` is
  `false` in `build` and `doctor` (no visitor to carry a cookie for), and a `cookies.set` there is
  `E_COOKIE_NO_SINK` naming the cookie and the page — a silent drop would ship a page whose identity
  rule never ran. So a page that builds AND mints branches: `if (cookies.canWrite()) ...`.
- **The cookie is host-scoped, and that is a deployment fact.** The line you write has no
  `Domain` attribute unless you add one, which is why the `__Host-` prefix is available and
  why one cookie serves every front on the SAME host (cookies ignore the port). Two fronts on
  unrelated registrable domains share nothing: no cookie crosses that boundary, so a shared
  identity there is an issuer (a redirect/OIDC flow), not a cookie — and an app that assumes
  otherwise does not fail loudly, it mints a SECOND identity for the same person. Adding
  `Domain=.example.com` shares it across subdomains at the cost of `__Host-` and of every
  subdomain being able to overwrite it; that trade is the project's to make, in its own code.

## R38 — An edit is the next request’s truth, one import away

A loader is a thin module BY DESIGN since R36: the rule it applies usually sits one import away
(`shared/logic/session.server.js`, a services module). So the freshness promise covers the loader’s
**import graph**, not just its file:

- **The key is the graph.** `loomor dev` and `loomor serve --watch` re-import a loader when ANY file it
  reaches changed (the newest mtime in its static imports, plus how many files it reached), and every
  project module resolves to `?v=<its own mtime>` — so an edit one hop away is the next request’s truth,
  and ten hops away is the same question.
- **An unchanged module keeps its instance.** The key is per file, not per request: two loaders importing
  one session module reach ONE instance until that module changes, and editing loader A does not reset
  loader B’s state. A tree nobody touched pays a `stat` per resolve and re-evaluates nothing.
- **A graph cannot tear.** A file’s URL changes only when that file’s bytes do, so a save that touches the
  loader and its import together runs both new — never loader v2 against a cached import v1.
- **`serve` is frozen unless you ask.** `--watch` is the opt-in, and the startup line says which promise
  is in force (`freshness: frozen …` / `freshness: an edit …`): an answer that stood for hours must not
  change because a file moved under it, and an operator must be able to see which one they got.
- **`build` and `doctor` install nothing.** They are one-shot processes; a fresh boot is their correct
  answer. On a Node without `module.registerHooks` (< 22.15) the loader FILE is still keyed and `dev`
  says so in one line instead of claiming the wider promise.
- **`doctor` names where each loader RESOLVED** (`page-data` section: route → file, export, and whether it
  came by NAME or as a sibling file), so a module two folders from its page is never a guess.

## R39 — One page, several loaders — and values JSON cannot carry

“Who is asking” and “what this page shows” are two owners. The declaration takes a LIST, so a page
composes both instead of one loader importing the session module to read a catalog:

```html
<body data-loomor-pagedata="identity,sales#loadSales">
```

```ts
// apps/<app>/shared/pageData/identity.ts  → { who: 'Mahdi' }        (app-level rule)
// apps/<app>/shared/pageData/sales.ts     → { rows: [...], period }  (this page's data)
```

- **Order is the page’s, and later wins.** The loaders START TOGETHER — they are concurrent, with no
  `parent()` and no access to a sibling’s output — and what keeps declaration order is everything the
  author observes: the merge (**one level deep**, so a key both return belongs to the later one), the
  header lines in declaration order, and the FIRST DECLARED failure. So a second loader can sharpen what an
  app-level rule supplied without the first one knowing about the page.
- **Every name resolves at scan time**, one manifest entry per loader (`page.dataLoaders`, with
  `dataFile`/`dataExport` still naming the first for older readers), so nothing reads the page’s HTML at
  render time. A broken list, a target that does not parse, or a name nothing resolves is
  `E_COMPILE_PAGE_DATA_TARGET`; a page with BOTH a list and a sibling file is still
  `E_COMPILE_PAGE_DATA_DUPLICATE` (R36).
- **One loader is still exactly one.** The single-name form and the sibling file are unchanged — the list
  is what a page that needs two owners writes, not a new required shape.
- **A failed loader names its position**: the wrapped error says `(2/3: apps/<app>/shared/pageData/…ts)`,
  so a list of three is not a guessing game about which one threw. `doctor` prints one row per loader with
  the same `2/3` order.
- **A loader is not a gate.** Every declared loader runs, even when an earlier one throws
  `redirect()`/`error()` — they start together, so one decision does not cancel a sibling half-way. The
  contract is read-only data: a side effect that must be skipped when the request is refused belongs to
  the service the answer depends on, not to the loader.
- **There is no layout data.** A layout (`data-loomor-head/header/footer`) is markup and owns no data, and
  its islands are the page's own islands, so they already receive the page's props. Shared data is a
  NAMED loader in `shared/pageData/` that each page declares (`data-loomor-pagedata="site#loadSite"`) —
  the visible owner instead of an automatic inheritance. A `*.layout.data.*` file (the SvelteKit shape)
  is refused at scan with `E_COMPILE_LAYOUT_DATA`, because the walk reads only `.html`: it would sit there
  looking like a loader while every page rendered as if it had none.
- **The return value is JSON plus four structured types.** `Date`, `Map`, `Set` and `URL` travel to the
  client as the values they are — tagged inside the page props script and revived during hydration — so an
  island receives a real `Date` and formats it itself instead of receiving a string the server chose. A
  function, `undefined`, a class instance, `NaN`, an invalid `Date` or a cycle is still a page failure,
  named with its path; nothing is silently dropped.
- **No dependency graph, by design.** `depends`/`invalidate`/`untrack` and streamed loader promises
  have answers here, not equivalents: `revalidatePage()` refreshes one page, ISR owns delivery, a
  bridge's sync owns a record — and the loader waits for its own answer, because the complete no-JS
  HTML (and build/dev byte parity) is built on it. Reach for one of those instead of porting Kit's
  graph.
- **Convert what the protocol cannot carry.** `BigInt` and `RegExp` are refused with a named error, not
  tagged: each new tag is a decode path in every client, and the loader can hand over a number/string or
  `source`/`flags` instead. The protocol carries four structured types, deliberately.
- **`$loomor` is reserved in page data.** The tag object is `{ "$loomor": "date" | "map" | "set" | "url", "v": … }`,
  and an app object that carries the key without that exact shape is left alone. Use another key if a
  record’s own data needs one.
- **A plain value keeps its bytes.** Only those four types are tagged, so a page whose loader returns
  strings and numbers produces the same props script it did before the codec existed (`build`/`dev` parity).
- **A reference app carries the sample.** `/system/loader-lab` declares
  `data-loomor-pagedata="visitor,loaderLab#loadLab"` and its island prints which loader owns the shared
  key and the TYPE the moment arrived as, so the merge and the codec are readable on a running page
  (the loader-lab flow).

## R40 — Answer the request instead of rendering it

A loader does not always return data. When the answer is “go elsewhere” or “no”, it THROWS, because a
return value is data and every caller would have to recognise these two again — and one would forget:

```ts
import { redirect, error } from 'loomor/server/pageData'

export default async function load({ params, request }) {
  const who = await currentUser(request)                 // app code: the trust boundary
  if (!who) throw redirect(`/login?next=/orders/${params.id}`)
  const order = await findOrder(params.id)
  if (!order) throw error(404, 'no such order')
  return { order }
}
```

- **`redirect(location, status = 303)`** answers that 3xx with a `location` header and no page: nothing is
  rendered, no props script is written, and nothing is stored — a cached 3xx would outlive the session that
  produced it. The target may be absolute or origin-relative.
- **`error(status, message?)`** answers that 4xx/5xx instead of a page, at the status the loader named, and
  never stores it. The body is the answer the front already authors for that status: a **`404`** renders the
  front’s own not-found page (`pages/404.html`) in `dev` and `serve` alike — the same surface an unknown URL
  gets — and the loader’s reason goes to the log. Any other code renders the page this front authors for it
  when the tree ships one (`pages/500.html` is `/500`, and a feature’s `…/500` answers for the front; when
  several features author one, the FIRST such route in manifest order decides), at the loader’s status and
  never publicly cacheable: `serve` writes `no-store`, while `dev` writes `no-store` on the
  framework-authored diagnostic and answers a RENDERED page (the authored one included) `no-cache` + a weak
  ETag, because that is what every dev render does — a Persian refusal page is not replaced by the origin’s
  English one.
  Only a tree that authors no such page gets the origin’s generic page carrying that code, with the reason
  printed on that page in `dev` so the cause is visible and kept in the log in `serve`, because a
  production origin does not hand its internals to a visitor. Never a page that says `500` because the
  loader refused with something else. The page refusing with the status it IS is not rendered again:
  `dev` ends with its diagnostic at that code, `serve` with its plain refusal.
- **`set-cookie` lines travel on the refusal too.** Whatever a loader declared with
  `setHeader('set-cookie', …)` rides the answer it gave — `redirect()`, `error()` and the authored status
  page included — in declaration order. A logout that clears its cookie and then refuses must hand the
  browser the cleared line, or the visitor keeps the cookie that makes every later request fail the same
  way. Nothing else may be set: `E_PAGE_DATA_HEADER` names the closed set.
- **A built page cannot do either.** A file cannot redirect and cannot refuse, so `loomor build` fails that
  page with `E_PAGE_DATA_REDIRECT` / `E_PAGE_DATA_ERROR` and names the declaration that makes it a
  RESPONSE: `data-loomor-mode="ssr"`. It never writes a file whose loader said no.
- **A background ISR regeneration that meets one leaves the stored entry alone** and asks again on the next
  request (one line says so); a session-shaped page belongs in `ssr` from the start.
- **Neither is a crash.** They are not reported to the error boundary and no stack is printed: the loader
  decided, and the caller branches with `isPageDataRedirect` / `isPageDataError` instead of matching prose.
- **A reference app carries the sample.** `/system/loader-lab?gate=exit` throws
  `redirect('/system/status')` from its own named loader: the e2e asserts the `303`, the `location`, the
  empty body and `no-store`, follows it in a real browser, and then CLICKS the page's gate link so the
  same answer arrives through soft navigation (the loader-lab flow).
- **Soft navigation adopts the URL that answered.** A click is a `fetch`, the browser follows the
  `3xx` itself, and the bytes can therefore belong to another URL than the one asked for. The swap
  takes `response.url` for the address bar, the page bundle it mounts, the page memory and the
  `loomor:navigated` detail — otherwise the target's body would be painted at the refused URL, with
  the wrong bundle mounted against its markers (`dev` prints one line saying where it went).

## R41 — A signed session cookie, configured once

R37 writes the cookie; this recipe is where its NAME, its SECRET and its SCOPE live — project
configuration, so every front and every command agrees, and so the one mistake that mints a second
identity for the same person is refused at boot instead of at a request.

```js
// loomor.config.mjs
export default {
  session: {
    cookieName: 'app_session',                    // no invented default: say the name
    secret: process.env.SESSION_SECRET,           // signs + verifies; never in the repo
    path: '/',
    sameSite: 'lax',                              // default; 'none' also needs secure: true
    maxAge: 604800,                               // seconds; absent = dies with the browser
  },
  fronts: { admin: { session: { cookieName: 'admin_session' } } }, // key-by-key override
}
```

- **`cookieName` and `secret` are a PAIR.** `cookieName` without `secret` fails the boot with
  `E_CONFIG_SESSION_SECRET` (the cookie is SIGNED — that is the difference between a payload this
  server wrote and a value a visitor typed); `secret` alone fails with `E_COOKIE_SESSION_NAME`.
- **`cookies.session` is the accessor.** `get()` verifies and answers the payload, or `null` for an
  absent, edited, truncated or rotated cookie — never a thrown page; `set(value, options?)` signs what it
  writes (`<base64url(value)>.<hmac>`, so the wire is always a legal cookie value) with its `options`
  OVERRIDING the configured scope key by key (a "remember me" `maxAge` is one call, and an unknown key is
  `E_COOKIE_OPTION` rather than a silently dropped one); `delete()` clears it in the configured scope.
  There is no session STORE: `session.get()` is `{ verified payload | null }`, and what it means — a user
  row, a role, a membership — is the app's (a payload is not permission).
- **The scope is validated by the codec that writes it.** A `__Host-` name with a `domain`, `sameSite:
  'none'` without an explicit `secure: true`, a negative `maxAge` or a path that does not start with `/`
  refuses at boot with the codec's own code (`E_COOKIE_PREFIX` / `E_COOKIE_SAMESITE` / `E_COOKIE_MAXAGE` /
  `E_COOKIE_OPTION`). Say `secure: true` if you want `__Host-` or `none`; a dev server then sends `Secure`
  too (browsers accept it on localhost), and every other origin keeps `Secure` anyway — the rule reads the
  request's REAL host (the request's own origin), so a served page is never mistaken for the
  loopback dev exception. That shape is CLIENT INPUT, so it is measured before it is used: a `Host` the
  URL parser refuses (`evil host with spaces`, a port above 65535) falls back to the loopback origin
  instead of turning a page into a 500, and the authority never comes from the request TARGET
  (the request URL keeps its path and query only), so an absolute-form target naming
  `localhost` cannot buy a public server the dev exception either.
- **`session.domain` is the opt-in SSO shape, and a front outside it is refused.** A cookie scoped to one
  registrable domain never reaches another, so two fronts outside it would each mint their own identity
  for the same person: `E_CONFIG_SESSION_DOMAIN` names the front and the host it answers at, and says the
  real answer for unrelated domains is an issuer (OIDC). Leave `domain` out and the cookie is host-only,
  which is what keeps `__Host-` legal and what one cookie per host already gives you (cookies ignore ports).
- **`doctor` prints the effective name and scope** — `cookie 'app_session' (path /, host-only, SameSite
  Lax, secure auto …, secret set)` — and never the secret: a report is pasted into issues.
- **The bytes are pinned.** `serializeCookie('app_session', v, { maxAge: 604800, secure: false })` is
  `app_session=<v>; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800` — the line an app writes today, in the
  fixed attribute order `Path, Domain, Secure, HttpOnly, SameSite, Expires, Max-Age`. A
  deployment gate that reads the header byte for byte keeps passing when its app moves to the jar.

---

## R42 — A catch-all route, and the page it serves

`apps/<front>/features/<f>/pages/docs/[...rest]/index.html`

```html
<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head data-loomor-head="<HeadIsland>">
  <title>...</title>
</head>
<body class="bg-gray-50 text-gray-900">
  <main class="mx-auto max-w-3xl space-y-6 px-4 py-8 outline-none" data-loomor-focus tabindex="-1">
    <div data-loomor-island="DocsPage"></div>
  </main>
  <script type="module" src="/features/<f>/<f>.entry.js"></script>
</body>
</html>
```

`apps/<front>/features/<f>/islands/DocsPage.island.loomor`

```html
<Island name="DocsPage" priority="high">
  <Template>
    <article data-testid="doc" class="space-y-3">
      <h1 class="text-xl font-black">{{ props.rest || 'مستندات' }}</h1>
      <If cond="props.rest"><p data-testid="doc-path">/docs/{{ props.rest }}</p></If>
      <If cond="!props.rest"><p class="text-sm text-gray-500">یک مسیر را از فهرست انتخاب کنید.</p></If>
    </article>
  </Template>
  <Script>
  defineIsland({
    props: { rest: { type: 'string', default: '' } },
  })
  </Script>
</Island>
```

- **`[...rest]` is ONE route for a whole subtree.** `/docs` (`rest === ''`), `/docs/guide` and
  `/docs/a/b` (`rest === 'a/b'`) all answer this page; the value arrives as `props.rest`, a STRING of
  the remaining segments joined by `/`, each one decoded (02 §2). Split it when you want the parts;
  never add a page per depth.
- **Nothing may be written BELOW the catch-all.** `docs/[...rest]/intro.html` is refused where the
  route is minted — "only the LAST segment may be one" — instead of becoming a URL no request can
  name (05 §1, 09 row 174). Everything the subtree serves lives inside `[...rest]/index.html` and
  branches on `props.rest`; exactly one segment is a `[param]` page, not this one.
- **A literal sibling keeps its own URL.** The catch-all is asked LAST in `dev`, in `serve` and in the
  entry's bundle table, so `pages/docs/intro.html` still answers `/docs/intro`.
- **A SECOND catch-all is TOTAL.** `docs/[version]/[...rest]/index.html` outranks
  `docs/[...rest]/index.html` — the score prefers the longer pattern — so it answers `/docs/12` (one
  segment is the version, `rest` empty), `/docs/a/b` and `/docs/zzz` alike, and the older page keeps
  only its bare root `/docs`. Add one only when you mean to move that whole surface (02 §2).
- **`build` writes the bundle, not a page file.** A dynamic route is SKIPPED by the page pass
  (`routeIsDynamic` is the same predicate the build's gate and prerender pass, `doctor`'s render
  pass and the sitemap read), so the catch-all is rendered per request by `dev` and `serve` while
  its route bundle ships in the artifact.
- **`{{ }}` belongs to the island.** The page holds an empty marker and nothing else: text written
  between two markers ships literally, and a route param paints only from an island's template
  (05 §2).

---

## R43 — A stream of external input, one read per delivery

A producer the page did not author — a Worker message, a socket frame, a `postMessage`, a
`setInterval` — delivers on ITS schedule. Every delivery that reaches `c.state.x = v` is a write, and
a write is a DOM flush: the write path merges only what happens inside ONE TICK, because `set()`
marks the key dirty and the notify round is scheduled on a **microtask**
(the bridge's flush scheduling), not on a frame. Two hundred tasks are therefore two
hundred rounds. Measured on a field project's live feed: a 200 msg/s producer stayed **1:1
(200 → 200 flushes/s)** with no guard, and became **59.9 flushes/s** — 3.33 messages per flush — with
a one-frame window.

The sample takes its arrivals from the framework's OWN producer — the page's record stream — because
a feed is usually a record somebody else writes, and loom already carries that news to every open
page: ONE pooled `EventSource` per page however many bridges (09 row 43), closed on `pagehide` and
re-opened by a restored page (01 §6). Those arrivals are merged BEFORE your code runs: announcements inside
`ANNOUNCEMENT_COALESCE_MS` (250 ms) are ONE delivery, last-wins (05 §5, 09 row 131), so the subscriber
below runs at most ~4 times a second whatever the owner's rate — measured against the transport on
2026-12-02 with a 200 msg/s producer: **4 deliveries in one second, 50 messages each**, the smallest
gap between two deliveries 250 ms, and never two of them inside one 16.7 ms frame. A page-side frame
over that would merge nothing and re-time the island's one read to the next paint, so this island has
no `pending`, no `frame` and no timer to cancel: the delivery itself is the window.

```html
<Island name="LiveFeed" priority="medium">
  <Template>
    <section data-testid="live-feed" class="space-y-2">
      <p class="text-xs text-gray-500">{{ state.syncs }} همگامسازی، {{ state.rows.length }} سطر</p>
      <ul class="space-y-1">
        <For each="state.rows" as="row" key="row.id">
          <li class="rounded border px-3 py-1 text-sm">{{ row.text }}</li>
        </For>
      </ul>
    </section>
  </Template>

  <Script>
  defineIsland({
    bridges: ['live'],        // the record the owner writes; this page only reads it
    state: { rows: [], syncs: 0 },
    init(c) {
      const bridge = c.bridge('live')

      // The producer: the page's pooled record stream (`/api/bridge-events`), which fires per
      // write its OWNER made — another user, another device, a service, another tab. Its
      // arrivals are pre-merged (one window of `ANNOUNCEMENT_COALESCE_MS`, 250 ms, per call):
      // one delivery, one read, one write, and no window left here to open.
      const id = bridge.subscribe(() => {
        c.state.syncs += 1                                     // one notify round
        c.state.rows = (bridge.get('rows') || []).slice(-200)  // ONE read for the whole burst
      })

      c.onUnmount(() => bridge.unsubscribe(id))
    },
  })
  </Script>
</Island>
```

A producer loom does NOT carry gets the window instead — a Worker's `onmessage` (R44), a socket you
opened, a `postMessage`, a `setInterval` — and so does the record stream when the page lowers the
transport's window (`coalesceMs: 0`, 05 §5's latency lever: the merge IS a floor). Nothing merged
those arrivals, so 200 messages a second are 200 writes and 200 DOM flushes (the measurement above),
and the island coalesces them itself:

```js
// A producer nothing merged: the window is the island's to open. Inside `init(c)`.
let pending = 0, frame = 0, timer = 0

const flush = () => {
  frame = 0
  timer = 0
  if (pending === 0) return
  const arrivals = pending
  pending = 0
  c.state.syncs += arrivals                            // one notify for the whole burst
}

const schedule = () => {
  if (frame || timer) return
  if (document.hidden) timer = setTimeout(flush, 16)   // rAF is paused in a hidden document
  else frame = requestAnimationFrame(flush)
}

// the producer's own handler:  pending += 1; schedule()
// c.onUnmount: if (frame) cancelAnimationFrame(frame); if (timer) clearTimeout(timer)
```

- **One delivery, one read, one write — and no page-side window.** The subscriber's two writes are
  the whole of what a delivery costs this page: the record is read once per window, never once per
  message, and this island opens no frame, queue or timer of its own — a delivery cannot share a
  frame with the next one, so a `pending` counter here would never exceed 1.
- **Do not open the stream yourself.** The pool above feeds `bridge.subscribe`, and a hand-written
  `EventSource` in an island is a second connection per page for the same news — the budget that
  pool exists to keep. A `fetch` loop on the record is the same mistake on a different clock.
- **A producer nothing merged gets the window above, and there it is the whole fix.** The producer's
  handler marks an arrival and asks for ONE frame, and `flush` is the only `c.state` write and the
  only READ, so N arrivals reach the DOM once. That is the whole difference between 200 flushes and 60.
- **The frame is the window, and choosing it is your call.** rAF is one flush per painted frame
  (≤ 60/s); `setTimeout(flush, 16)` is the same window while the document is hidden, where rAF does
  not run at all (R19). A `setTimeout(flush, 0)` is a tick, not a frame — use it only when the
  producer outruns the display by more than one order of magnitude.
- **Cancel BOTH timers, and release the subscription in the disposer.** `ctx.onUnmount` runs before
  the nodes go (01 §2), so a frame that outlives it writes into a destroyed instance; and the stream
  itself belongs to the page, so it is the pool — not an island's disposer — that closes it. A guard
  with no producer left to cancel it is how a destroyed instance keeps being written to.
- **Read the record WHOLE, and let it own the order.** The template paints the owner's own array,
  newest last: merging your own copy of the arrivals is how a feed starts rendering out of order or
  resurrects a row the owner deleted. `slice(-200)` bounds what the page holds.
- **Other readers are unaffected.** The record is the truth and each page reads it for itself, so a
  second island showing the same feed keeps its own window (or none): coalescing is the reader's
  island's job, not the writer's.
- **Each row carries its `id`.** The keyed `<For>` then adopts the rows already on screen instead of
  rebuilding the list on every flush (R19's first rule).

---

## R44 — A Worker the page owns

A dedicated worker is neither an island nor the offline shell: the scan never sees it, nothing
compiles or type-checks it, it has no SSR, and its lifetime is the page's own.

`apps/<app>/public/feed.worker.js`

```js
// A PLAIN file. `apps/<app>/public` is served at `/` by `dev` and `serve`, and `build` copies it
// VERBATIM — so nothing here is compiled, type-checked, server-rendered or checked for a retired
// shape. The URL below is the whole contract: no bundle, no content hash, no manifest entry.
let timer = 0

self.onmessage = (event) => {
  const start = !!(event.data && event.data.start)
  if (start && !timer) timer = setInterval(() => self.postMessage({ tick: Date.now() }), 5)
  if (!start && timer) { clearInterval(timer); timer = 0 }
}
```

`apps/<front>/features/<f>/islands/<Name>.island.loomor`

```html
<Island name="<Name>" priority="medium">
  <Template>
    <p data-testid="<name>-tick">{{ state.ticks }} پیام</p>
  </Template>
  <Script>
  defineIsland({
    state: { ticks: 0 },
    effects: {
      feed: {
        deps: [],                        // created ONCE: a state write must not re-run it
        onMount(c) {
          const worker = new Worker('/feed.worker.js')
          worker.onmessage = () => { c.state.ticks += 1 }
          worker.postMessage({ start: true })
          return () => {                 // the returned disposer is the ONE cleanup path
            worker.onmessage = null      // drop the handler first...
            worker.terminate()           // ...then stop the thread
          }
        },
      },
    },
  })
  </Script>
</Island>
```

- **The static folder IS the contract.** `apps/<app>/public/feed.worker.js` is answered at
  `/feed.worker.js` by `dev` and `serve`, and `build` copies the folder byte for byte
  (`cpSync` of `publicDirFor`). Nothing hashes, bundles or versions it, so editing this file changes
  no URL: the browser and any CDN see the same path, and what makes the new bytes arrive is a
  `cache-control` header, not a content hash.
- **Nothing checks it, and one command says nothing about it.** It is not scanned, compiled,
  type-checked or rendered: a syntax error in it is a console line in the browser and a green
  `doctor`. `doctor`'s `worker none declared` is a statement about the offline SHELL (R33), not about
  this file, and the service-worker check warns only about a hand-written
  `public/sw.js` — so no check will tell you this worker exists, or that it stopped.
- **Create it once, and terminate it in the disposer.** `deps: []` (or `init` + `ctx.onUnmount`) is
  the shape; without `terminate()` a mount/unmount cycle leaks a thread per cycle, and a surviving
  `onmessage` keeps the destroyed island's context reachable.
- **A worker is a PRODUCER, not a writer.** The `+= 1` above is the smallest demo; at a hundred
  messages a second it is a DOM flush per message, so coalesce it (R43). A worker that computes and
  posts a RESULT once per second needs none of that.
- **Its first paint is the declared state.** The server has no worker, so `state.ticks` is `0` in the
  served HTML and the first message arrives after hydration — which is the correct first paint for a
  live counter (the alternative, painting "no data" until hydration, is a parity failure).
- **The other worker is DECLARED.** The offline shell is `serviceWorker: { entry, cacheName }`, and it
  is the one `build`/`dev`/`serve` stamp and check (R33, 01 §1c). The two do not replace each other:
  this worker has no cache and no version, so it must not be the thing that serves the app offline.

R42, R43 and R44 are compiled by the suite: a recipe check reads this
file, extracts these three recipes' samples and compiles them, so a sample that stops being a shape
the core accepts fails there instead of in a project (06 §5).
