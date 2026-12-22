# __PACKAGE_NAME__

A Loomor island package: `__ISLAND_NAME__`, its `__CABIN_NAME__` cabin, and one
sibling helper module.

## Install

```bash
npm install __PACKAGE_NAME__
```

That is the whole wiring. A direct dependency that declares a `loomor` section is
mounted by the install itself, so a project's `loomor.config.js` needs no
`thirdParty` line. (A package that is *not* a direct dependency — a linked workspace
package, a hoisted transitive — is listed under `thirdParty` instead.)

## Use

```html
<div data-loomor-island="__ISLAND_NAME__"
     data-loomor-props='{"title":"Hello","noun":"item","start":0}'></div>
```

| Prop | Meaning |
|---|---|
| `title` | Heading text. Defaults to the island's name. |
| `noun` | What is being counted (`item`, `line`, …). |
| `start` | Where the count starts. Defaults to `0`. |

The island is **SSR-safe by construction**: no bridge, no DOM, no lifecycle. The
server renders the heading, the count and the cabin, so a visitor without JavaScript
sees the real numbers; the `+1` and `reset` buttons work after hydration.

## AI guide

This package carries its model guide in `ai-guide/` and an `AGENTS.md` entry file at
the root. Point any coding model at `AGENTS.md`; it reads `ai-guide/README.md` and
the chapter its task needs. Refresh the copy with `npx loomor ai-guide --write`.

## Preview

```bash
npm run preview
```

That installs `preview/` (a real Loomor project that depends on this package from
`file:..`) and runs `loomor dev` on port 4455. The preview is a contract check, not a
mockup: it scans this package the way a consumer would, so a declared island path
that does not exist, an incompatible `loomor.api`, or an island that cannot render on
the server fails there — before you publish.

```bash
npm --prefix preview run doctor   # the same verdict, without a server
```

## What the contract is

```json
"loomor": {
  "api": 2,
  "islands": { "__ISLAND_NAME__": "loomor/islands/__ISLAND_NAME__.island.loomor" },
  "cabins": { "__CABIN_NAME__": "loomor/cabins/__CABIN_NAME__/__CABIN_NAME__.cabin.loomor" },
  "requires": { "bridges": [] }
}
```

- **`api`** is the package-contract version. A package built for another `api` is
  refused at scan time with both numbers in the message.
- **`islands` / `cabins`** are name → path inside the package. Island names are
  global; two packages claiming one name is a scan error that names both.
- **`requires.bridges`** is what the island needs from the host app. A bridge is
  declared and owned by the application, never by a package — this one needs none,
  which is what lets it mount on any page.
- A package may not ship a bridge, a server service, data, or a page of its own.

`loomor/lib/count.js` is imported by the island and used inside `computed`. The
browser loads it from the package's `/vendor/…` URL; the server inlines it. That is
why it is plain ES module code with named exports and no npm import.

## Publish

```bash
npm publish
```

The `files` list ships `loomor/`, `README.md` and `LICENSE` only — no preview
project, no `node_modules`. After publishing, a consumer's `npm install` is all it
takes.

## License

MIT
