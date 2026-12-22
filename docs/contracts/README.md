# Loomor Contracts — Machine-readable contract layer

**Status:** Normative
**Audience:** implementers (human or AI) and tooling

This folder is the "exact ruler" of Loomor's rules: everything stated as a rule is locked here in
a machine-referenceable form (TypeScript / JSON Schema / EBNF). If a rule and this folder
disagree, **this folder wins** (both must be updated together).

| File | Content |
|---|---|
| [loomor.d.ts](loomor.d.ts) | All types: IslandConfig, IslandContext, BridgeConfig/BridgeInstance (core + sugar levels), DerivedBridge, RuntimeApi, Manifest |
| [hydration-manifest.schema.json](hydration-manifest.schema.json) | Full JSON Schema for the compiler output (page manifest) |
| [ldt.ebnf](ldt.ebnf) | Full LDT grammar (tags, attributes, expressions, events) |
| [errors.json](errors.json) | Error code catalogue with message template, phase and severity; `"builtInSource": true` means the same template is also used in the source |

## How an implementer uses this folder

1. Take signatures and types from this folder (not from guesses).
2. Take error codes and message templates from `errors.json`.
3. Treat a disagreement between this folder and any other text as a bug in that text.

## The message comes from the catalogue, not from a second copy

`errors.json` is normative, but it is not shipped in the published package (the package sends only `dist/`), so it cannot be read at runtime. `npm run build` generates a TypeScript module from it (`src/compiler/errorCatalog.generated.ts`, via `scripts/gen-errors.mjs`), and a code with `"builtInSource": true` builds its message through `codedMessage(code, params)`:

- If you change a message text, change only this JSON — the error site updates automatically.
- If you migrate a new code gradually, set `builtInSource` there so the source uses the template from the catalogue.
- For `runtime` codes this is not yet possible: the browser loads only `dist/runtime` and `dist/utils`, so those codes keep their text and do not get `builtInSource`.

Moving a message is a contract decision, not a mechanical move: if the text at the throw site has details the catalogue template does not have (which attribute is missing, the current number of tags), either extend the template or drop those details.

## References in message templates

A message template in `errors.json` can end with a reference to an internal design document, which
is not part of this repository. `scripts/gen-errors.mjs` removes that reference (`stripCitation`)
when it builds the module, so the published message states the rule without the reference. A
reference that a reader can open (for example the cookie standard, `(RFC 6265 §4.1.1)`) stays.
