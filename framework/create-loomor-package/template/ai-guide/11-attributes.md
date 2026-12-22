# 11 — The `data-loomor-*` reference

**What this page is:** the complete namespace, one row per name, with its owner, where it lives, its
closed values, and the check that rejects it. It answers "may I write this, and where?" in one look,
so the namespace never has to be rediscovered from the compiler.

**How to read it:** the four owners in §1, then the row in §2. For whether a capability exists at all,
[08-status.md](08-status.md). A name you find absent here is not unsupported-by-omission: the table
is generated from the four sets, so `MARKER_ATTRS` containing a name means it can EXIST on a marker
(the compiler writes it), never that a page may author it — authoring one is `E_COMPILE_ISLAND_ATTR`
with a message naming the root tag, and a bare key (`<Island lazy>`) is an error on both sides because
the grammar has no valueless flag.

---

## 1. One namespace, four owners

The compiler declares the namespace as four sets. Every name belongs to exactly one, and **only two of
the four are things an author types**: `AUTHOR_ATTRS` is the permission list a page writes from, and
the others exist because the compiler or the runtime wrote them there.

| Owner | Who writes it | Where it appears | Your job |
|---|---|---|---|
| island declaration | **you** | the island's root tag: `<Island name="X" priority="high">` | write the setting once, on the island |
| page marker | **you** (3 names only) | a page's empty boundary `<div data-loomor-island="X">` | name the boundary and pass data |
| document attributes | **you** (13 names) | anywhere in `<html>` / `<body>` | opt a page into behaviour |
| compiler output | **never you** (15 names) | codegen, runtime, dev server | read them, never write them |

**The rule the whole page hangs on:** settings are *declared* on the island and *appear* on the
marker only because the compiler wrote them there. A marker is a **name**, not a configuration.

---

## 2. Every name in the family

### 2.1 You author, on a page marker — three names, nothing else

| Name | Meaning | Rejected by |
|---|---|---|
| `data-loomor-island="Name"` | the island boundary. The value is a **name only** — letters, digits, `_`, `-`, matching `<Name>.island.loomor`. The marker must be **empty**: children silently suppress SSR | `E_COMPILE_ISLAND_ATTR`, `readMarker` |
| `data-loomor-props='{"…":…}'` | JSON props for that boundary. **Single-quoted** — the JSON contains double quotes. It is a PAGE attribute: on a marker inside an island's or a layout's TEMPLATE it is `E_COMPILE_JSX_ATTR` (a plain attribute whose value is `{…}` is the JSX form there) — a shell takes its props on the `data-loomor-header`/`-footer`/`-head` region tag instead (03 R35). **It is an INPUT, and the served marker never carries it**: SSR reads it, strips it, and writes ONE page-level `<script type="application/json" data-loomor-props>` — a map `{ "<data-loomor-id>": {...} }` — which hydration reads by instance id (the compiler writes it, the runtime reads it). So `grep`ing a served marker for props proves nothing, and a marker without that attribute is the normal output rather than a dropped prop: look the marker's `data-loomor-id` up in that one script (05 §5) | `readMarker` |
| `data-loomor-id="…"` | instance id, when one page mounts several boundaries of the same island. Absent → the compiler generates one | `readMarker`, duplicate-id scan |

### 2.2 The island declares; the compiler writes it on the marker

Written on `<Island …>` next to `name`. A value outside the enum is `E_COMPILE_ISLAND_DECL`
(root tag) or `E_COMPILE_ISLAND_ATTR` (page marker).

| Root tag | Emitted as | Closed values | Default |
|---|---|---|---|
| `priority="high"` | `data-loomor-priority` | `high` \| `medium` \| `low` | `medium` — **not emitted** |
| `preload="visible"` | `data-loomor-preload` | `immediate` \| `visible` \| `interaction` \| `idle` \| `manual` | `immediate` — **not emitted** |
| `lazy="true"` | `data-loomor-lazy` | `true` \| `false` | `false` |
| `ssr="false"` | `data-loomor-ssr` | `true` \| `false` | `true` |
| `preserve="true"` | `data-loomor-preserve` | `true` \| `false` | `false` |
| `host-of="Host:slot"` | `data-loomor-host-of` | `<Feature>:<slot>` | — |

No valueless shorthand: `<Island lazy>` and `<div data-loomor-lazy>` are both errors — the grammar
has no flags. The retired sugar spelling (`name=X; priority=high`) is refused by name.

**`data-loomor-ssr` is the one name whose PRESENCE is not a deviation** — and it means two different
things depending on who wrote it. From the declaration it is emitted only off the default
(`ssr="false"`, an opt-out the parity gate reads). But `data-loomor-ssr="true"` is written by the
INJECTOR on every marker whose body it server-rendered (measured: 18 of 18 markers on a reference
app's home), because hydration reads exactly that attribute to choose adopt-over-mount for that
body — it is a fact about the markup the browser received, not a setting the author asked for. So: a
served page with `ssr="true"` everywhere says nothing about the island's declaration; a marker whose
`ssr` is ABSENT was either not server-rendered or is an older install, and `ssr="false"` is the
author's own opt-out (05 §5).

**`lazy` and `preload` are independent**: `lazy` is code-splitting, the trigger is
`preload`. A lazy island with no trigger still hydrates on `immediate`; write `preload="visible"`
when you want to wait for the viewport.

`preload` names the trigger, and this is what each value actually waits for (measured — 08 §2,
09 row 92):

| `preload` | waits for |
|---|---|
| `immediate` | nothing — enqueued at schedule time (the default) |
| `visible` | an `IntersectionObserver` on the marker — so a marker inside a `display:none` subtree never intersects and NEVER hydrates: a closed mobile drawer's island (measured: `hydrated=false` at 1199px where the drawer is `display:none`) needs `preload="manual"` plus the opener calling the hydrate API, or plain `immediate` |
| `interaction` | a `mouseenter` OR a `focusin` on the marker — **never a click**. On touch the tap's `focusin` starts hydration, and that tap's `click` is HELD and replayed after the handlers are bound (`el.click()`, so a link still navigates once) — the first tap works, and waits for the import it caused |
| `idle` | `requestIdleCallback` |
| `manual` | the manual-hydrate API — nothing else activates the marker |

### 2.3 You author, anywhere in the document — `AUTHOR_ATTRS`

| Name | On | Meaning |
|---|---|---|
| `data-loomor-navigation` | `<html>` or `<body>` | soft navigation, **opt-in**: `basic` \| `preserve` (enhanced) \| `prefetch` (enhanced + link prefetch) |
| `data-loomor-mode` | `<body>` | page render strategy: `ssr` \| `ssg` \| `isr` \| `csr` |
| `data-loomor-ttl` | `<body>` | seconds, `isr` only; must be positive (`E_COMPILE_PAGE_TTL`) |
| `data-loomor-pagedata` | `<body>` | **NAMES** the page's server loader(s) instead of writing one beside the page: `shared/pageData/<name>[#export]`, and SEVERAL comma-separated (`identity,tenant#load`) run in that order and merge one level deep, later winning (03 R39). One word, like the folder; the 1.100 spelling `data-loomor-page-data` is refused by name (`E_COMPILE_PAGE_DATA_RENAMED`). A target that does not parse, or a name nothing resolves, is `E_COMPILE_PAGE_DATA_TARGET`; a page with both a name and a sibling file is `E_COMPILE_PAGE_DATA_DUPLICATE` (03 R36) |
| `data-loomor-head` / `-header` / `-footer` | `<head>`, `<header>`, `<footer>` | fill a shared layout island's slot |
| `data-loomor-focus` | the element | where focus lands after a soft navigation; `tabindex="-1"` accompanies it |
| `data-loomor-permanent` | a **non-island** element | keep it across a soft swap — the runtime moves it |
| `data-loomor-safe` | `<script>` | keep that script when the page swaps (explicit opt-in) |
| `data-loomor-module` | a marker | the module that hydrates this boundary, read **before** the generated manifest map |
| `data-loomor-host` | an island's template | bind a template to a host slot |
| `data-loomor-target` | an element in an island template | your own selector's handle — the one authored hook |

### 2.4 Codegen, the runtime and dev-server output — never authored

| Name | Written by | Why you must not write it |
|---|---|---|
| `-ref`, `-iref` | codegen | the mount path finds bound elements by it |
| `-item`, `-arm` | codegen | the reconciler's item identity — a hand-written one breaks updates |
| `-sandbox`, `-sandbox-profile`, `-sandbox-lazy` | `<Sandbox>` codegen | host/container contract |
| `-hydrated` | runtime | the mount stamp; the DOM says an island is live |
| `-island-error`, `-sandbox-error` | runtime | markup the runtime writes on failure |
| `-dev`, `-error`, `-error-message`, `-error-overlay`, `-missing-page` | `dev` / `serve` | diagnostics |

Writing any of them in a template is `E_COMPILE_RESERVED_ATTR`; writing one in a page is a name
collision the compiler will win. Name your element with `data-loomor-target` instead.

---

## 3. "May I write this attribute?" — five questions

1. Is it `-island`, `-props` or `-id`, on a page's **empty** marker? → yes, that is yours.
2. Is it one of the six settings (`priority`, `preload`, `lazy`, `ssr`, `preserve`, `host-of`)?
   → only on `<Island …>`; on a page it is `E_COMPILE_ISLAND_ATTR`.
3. Is it in §2.3? → yes, anywhere in the document.
4. Is it in §2.4? → no; use `data-loomor-target`.
5. Anything else spelled `data-loomor-*`? → it does not exist. Do not use it (README rule 10).

---

## 4. Six traps this table exists to prevent

1. **`MARKER_ATTRS` is not an allowlist.** It holds the six settings because the compiler copies
   them onto the marker; the set is a *namespace* file, not a permission list (11 §2: the four owners).
2. **Reading `data-loomor-priority` back gets you `null`** for most islands: the default `medium`
   is never written. The DECLARATION writes a setting only when it DIFFERS from `MARKER_DEFAULTS`,
   so an island declared `preload="immediate"` (the default) ships no `data-loomor-preload`
   attribute at all while `priority="high"` does ship one. "Absent" means `medium`, not "not
   interactive" — and a gate that greps a served page for the attribute a correct build omits
   fails against that build: assert the island's own declaration, or the ABSENCE of a later
   trigger, instead (11 §2.2).
3. **`lazy` is code splitting, not a trigger.** Expecting a lazy island to wait for the viewport is
   a runtime bug with no compile error; write `preload` for that.
4. **A bound handle is not a static name.** `:data-loomor-target="state.id"` is refused — a handle
   identifies an element, and the template cannot re-point it.
5. **A marker inside a template or a layout cannot take props.** `data-loomor-props='{...}'` is an
   attribute of the PAGE (and of a layout's region tag); written on a marker inside an island's or a
   layout's template it is `E_COMPILE_JSX_ATTR`, because a plain attribute whose value is wrapped in
   `{ }` is the JSX form there. The shell's own props arrive on the region tag
   (`<header data-loomor-header="siteHeader" data-loomor-props='{"site":"Store"}'>`), and a marker
   in the shell renders with its island's defaults (03 R35).
6. **A DOM property is not always state you can bind.** `:value` on an `<input>` is text the DOM shows;
   `:value` on a `<select>` is a property the BROWSER owns (its selected option is state, not markup),
   so the server cannot mark the matching `<option>` and the two frames disagree. That is why a bound
   choice is a radio group or an `aria-pressed` button group (03 R11) — and why the caret is restored
   only on a control that has one (`<input>`, `<textarea>`; 05 §4).

`data-module` is still read as a legacy fallback by the entry scanner, but do not author it in new
code: the manifest map is the contract.

---

## 5. Not in this family

`data-loomor-stream`, `data-loomor-hydration-budget` and friends are **not attributes of this
namespace** — the budget is a PROJECT key (`dev.hydrationBudget`) carried on the page
manifest, the stream is a decision in specs, and the rest are decisions too. Before writing anything
new in the family, check [08-status.md](08-status.md) for implemented / planned / removed.
