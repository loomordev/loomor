# 10 — Settling a claim: the verification loop

This page holds **no rules**. A rule lives in [01](01-contract.md) (the contract), [03](03-recipes.md)
(the shapes), [05](05-failures.md) (the symptoms) or [08](08-status.md) (what exists). If a question
you bring here ends as an answer a reader must obey, it belongs in the chapter that owns it, and this
page keeps only the technique that found it.

What this page is: the **method** the [golden rule](README.md) assumes but does not teach. That rule says a pattern is not supported "until the running framework
confirms it — the compiler's own error, the compiler's source, a conformance test". Three ways in, no
procedure. This is the procedure, taken from the passes that found the `host-of` chain defect, the
page-marker hole and the dead `<Await>` bridge dependency. Every technique below is one of those
sessions, reduced.

The habit it replaces is the expensive one: reading `generateControlFlowHelpers` for an hour and then
writing the answer down as if the code had said it. The compiler is a program. Run it.

---

## 1. A twenty-line project answers most "does it accept X" questions

The scan and the island compiler are ordinary functions in the built package. Point them at a
throwaway tree and read what comes back — no dev server, no page, no browser.

```js
// a throwaway probe in the project root — write it, then run it with node
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { scanProject } from 'loomor/compiler'

const root = mkdtempSync(join(tmpdir(), 'probe-'))
const page = '<!DOCTYPE html><html><head><title>x</title></head><body>' +
  '<div data-loomor-island="Host"></div></body></html>\n'
for (const [rel, body] of Object.entries({
  'apps/app/features/x/pages/index.html': page,
  'apps/app/shared/islands/Host.island.loomor':
    '<Island name="Host"><Template><p>h</p></Template></Island>\n',
})) {
  const file = join(root, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, body)
}
try {
  try {
    console.log(scanProject({ rootDir: root, write: false }))
  } catch (error) {
    console.log('REFUSED', error.code, '—', error.message)
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
```

`write: false` matters: the real scan writes `.loomor/` artifacts, and a probe that writes them into
the project is a probe that changed the thing it was measuring. Two things to read off the result:
`error.code` (the code is the contract — a refusal with no `E_*` is itself a finding) and
`manifest.pages[…].islandNames` (what the page actually mounts, in document order). The page-marker
hole of 1.65 was found exactly here: a marker inside a template produced **no error and no entry**,
while the client still scheduled a module the build never published.

A single island needs even less — `compileIslandFile(source, { fineGrained: true, mode: 'csr', name })`
from the package's compiler entry (`loomor/compiler`) returns `{ code }`, the generated module as a string.
`mode: 'csr'` skips the hydration half; `name` is the island name the module reports in errors.

## 2. Read the refusal as carefully as the answer

The first route in the golden rule is `the compiler's own error`, and it is the cheapest one —
but only if the refusal is legible. Three questions, in order.

**Is it a code at all?** A refusal with no `E_*` is a defect, not a stricter check: the code is what
a reader searches for, what a test asserts on, and what a doc row names. Every code comes from a closed
catalogue, one entry per code with its `phase`, its `severity` and a message carrying `{placeholders}`. 71 of them today. Read the entry before you interpret a failure:
the message is the contract, not the string that happened to print.

**Does the message name the fix?** `E_COMPILE_NESTED_ISLAND` says what is forbidden, what to write
instead (`data-loomor-host`) and why the rule exists. A message that only restates the rule sends
the reader back to the source. This guide's own history has the counter-example: `<For key="id">`
was **not** refused at all — it compiled, and the loop's first reconcile threw
`ReferenceError: id is not defined` from generated code. The failure named the emitter instead of
the attribute, which is the most expensive kind of message there is.

**Is the throw site where the doc says it is?** One grep settles it:

```bash
grep -rn "E_COMPILE_NESTED_ISLAND" node_modules/loomor/dist   # the raise site, not a comment about it
```

If the code is thrown from two places, one of them is a path no doc mentions — the page-marker hole
of 1.65 was exactly that: the same code had to be raised by the scan for a cabin body, because
`expandCabins` inlines a cabin *after* validation and no layer had judged it. When you add a check,
add its catalogue entry in the same change: a code the catalogue does not carry is a refusal nobody
can search for, and an entry whose message names nothing a reader can look up — a tag, an attribute,
a code, a `name` — is the same defect one step later. Write the remedy into the message, not the rule
it is derived from.

**Then do not write the sentence again.** The catalogue entry is the only copy: the build generates
the module the raise sites call, so editing the entry edits the error, and a graduated code has no
literal message left in the package. Graduating is per code, and it is a contract decision:
if the site's sentence carries detail the template does not (which attribute is missing, how many
tags exist today), widen the template or drop the detail — the build does not let both survive.

## 3. Run the emitted module; do not read it

A generated module is executable JavaScript. Writing it to a temp file and importing it (with the
framework's own resolver registered, so `loomor/runtime/…` resolves the way the CLI resolves it) tests
**behaviour**; reading it tests your attention. A conformance test is the full form of
this: compile, write, `import()`, drive it against a DOM double, assert on nodes.

The half-measure is often enough and much cheaper: **slice the wiring block you care about and run it
with a stub `ctx`.** That is how a dead dependency is proven dead in ten lines.

```js
const at = code.indexOf('  // Declarative bridge subscriptions')
const end = code.indexOf('  // <Await> sources', at)
const snippet = code.slice(at, end)

let fired = 0
const ctx = {
  __updates: { 'bridge.probe.result': () => { fired++ } },  // the registrar's entry
  __cleanups: [],
  bridge: () => getBridge('probe'),
}
new Function('ctx', 'getBridge', 'reportError', `"use strict";\n${snippet}\n`)(
  ctx, getBridge, () => {},
)
// one initial apply, then one per write — a count that stays at 1 is a dead channel
```

Two rules for this technique. **Read the slice's boundaries from the emitted comments, not from line
numbers** — the labels are part of the output and survive a refactor that moves the block. And **assert
a count, not a shape**: `fired === 2` fails when the channel dies; `assert.match(code, /subscribe/)`
passes on a subscription that nobody dispatches to.

## 4. Print the list; never trust your impression of it

Nearly every compiler finding in this guide is a list that was shorter than it should have been:
`__bridgeDeps` missing an effect's key, `islandNames` missing a layout's marker, `deps` missing a
bridge path. So print the list.

```bash
node -e "const {compileIslandFile}=await import('loomor/compiler'); …
  console.log(code.split('\n').filter(l=>l.includes('__bridgeDeps')).join('\n'))"
```

Three printed values answer most "is this wired" questions: the emitted dependency array (`__bridgeDeps`,
`__effectDeps`, `__awaitSources`), the size of the module (`code.length` — a *measured* byte claim is
worth ten adjectives), and the count of `data-loomor-island` markers in the SSR string.

## 5. Order is its own class of bug: a registrar needs a dispatcher

Two defects in the same generator, from two different passes, with one shape between them. A callback is
registered in `ctx.__updates[key]`, and something else has to **dispatch** that key. If the dispatcher
is a subscription, it must be emitted *before* the registrar — because a bridge subscription fires one
initial apply, and a registrar that is already in place when that apply happens runs twice at mount.

- Effect deps: registered, subscription missing → the effect was dead.
- `<Await>` reading only a bridge: registered, subscription missing → the source ran once at mount
  and kept that value.

So when you touch a block that registers a callback, ask two questions in this order. **Who dispatches
this key, and where is that code emitted relative to me?** Then: **is the dispatcher's first call
allowed to reach me?** A state key needs no dispatcher — the state proxy calls every entry of
`ctx.__updates[key]` on write — which is why a state-only source never shows either bug and why the two
looked fine in every example.

## 6. The two halves are separate measurements

The package's page renderer (from `loomor/compiler`) gives the server's string; the compiled module
against a DOM double gives the client's behaviour. A claim about **SSR** is a string assertion; a claim about **hydration** is the same
node objects before and after `hydrate()`. Do not test one and report the other: the page-marker hole
passed every server test it had, because the server half was never asked whether a *client-scheduled*
island had an entry.

**Measure the delivery fact on the artifact that delivers it.** A `dev` page carries the dev server's
own client (`<script src="/__loomor/client.js">`, plus its two inline scripts), so "zero JS" cannot be
counted there: a genuinely zero-JS page reads as 2 scripts in `dev` and 0 in `dist/` (measured on a
built home page). Count on the BUILT artifact or on a `serve` response, and name the artifact the
number came from — the same rule the cache headers follow in 01 §7d.

**A parity pass has two blind spots, and both of them make it green.**

*The compiler's marker comments are not content.* `<!--loomor:loop:loop_0_0-->` and
`<!--loomor:branch:...-->` sit INSIDE list and branch output, so a pass that compares raw text reports
every keyed row as diverged at character 0. Strip comments before reading text, and skip `<script>`
and `<style>` bodies — the page's own JSON payload is not text a reader sees.

*The subset compare cannot see a value the SERVER lost.* "Everything the server painted is still
there" is the right compare, because a client-only arm ADDS text — but a server that painted
`حالت جاری:` where the client paints `حالت جاری: comfortable` is a PREFIX: the pass is green and the
record's value is gone (measured on a field project whose editor's server arm was empty). The honest
companion check is the other direction: a marker whose server text is EMPTY where the client has text
is a client-only paint and must be REPORTED. Report both directions, or the gate protects the cheap
half of the property it names.

**A parity pass compares the server to the CLIENT, so it cannot see a shared staleness.** Both sides
read the same snapshot, so a page painted from a record the owner no longer has AGREES with itself and
the gate is green about a wrong page — and one class of value never reaches a text compare at all: the
canvas frame is a `viewBox` ATTRIBUTE. A project's gate therefore needs TWO passes: parity for "the
client kept the server's paint", and a RECORD pass for "the paint was the owner's" — read the owner,
compare the served bytes with it, and name the value that differs. On a field project the parity pass
caught a stale record only through the revision number printed in a meta line, while the record pass
named the sentence AND the frame (`STALE: <namespace>: frame 16 36 868 254 vs owner 16 36 868 294`).
Adding the record pass is what makes `dev.mocks: false` worth setting: without it, turning the fixture
layer off only moves the staleness into the file the server boots.

## 7. Prove an absence with the pattern that would have been there

A status row that says "not implemented" is worth exactly the command that would have found the
implementation. [08](08-status.md) writes those commands into the row — `grep -rn 'iframe\|Worker('
node_modules/loomor/dist` comes back empty, and that emptiness is the evidence for the `<Sandbox>`
boundary — and so should you.

Three habits make negative evidence mean something.

**Pick the pattern the feature could not exist without.** Not its marketing word: the API name the
runtime would export, the constructor it would call, the config key the scanner would read. Grepping
`streaming` finds the comment saying streaming was removed and tells you nothing; grepping `toReadable`
or the response-writer call would find a stream.

**Look in both halves of the package.** A name absent from the built modules is absent from what you
run; a name the source has and the build does not is a build that never emitted it. `node -e "import('loomor').then(m
=> console.log(Object.keys(m)))"` closes the third door — the export a project would import.

**Say which pattern, not "I looked".** A row that records the command can be re-run next month by
someone who doubts it; "checked — not there" cannot, and is the sentence that lets a planned feature
ship in a doc for a year.

## 8. When the finding is "the doc is wrong"

A claim is read against the package the same way a recipe is, and the shapes that break it are these:
a `loomor/…` specifier the package does not export, a named import the module does not have, an `E_*`/`W_*` code nothing raises, a tag outside the grammar, a `data-loomor-*` name no table reads, and a citation this guide does not define — (`01 §6`, `03 R27`) — each of those
is a claim the tree contradicts. That is a defect whether or not anything catches it.

The fix belongs to the same change, and it goes where a reader looks (05 §7):

| What you measured | Where the answer goes |
|---|---|
| the tree refuses something a doc allows | the doc's rule — [01](01-contract.md) or [03](03-recipes.md) |
| the tree does something no doc says | a recipe in [03](03-recipes.md), or a row in [08](08-status.md) |
| a user-visible symptom with a cause | a row in [05](05-failures.md) |
| a capability that is missing or bounded | a row in [08](08-status.md), with the command that proves it |

An answer that fits none of those four is not a doc question. It is a code question — go back to §1.

## 9. Close the loop with a file, not a paragraph

Every finding above ended as a conformance file named after its claim, and the file asserts the
**measured** fact: a count, a node, a byte string, an error code. That is the difference between a
finding and a memory. Before you write your summary, ask what a future model would run to catch this
again; if the answer is "read the diff", the finding is not closed.

Two properties to keep in the file. **A negative half** — "the source that writes no `signal` behaves
exactly as before" catches the fix that broke the old shape; every lock in this guide has one. And
**the message, not just the code** — `assert.match(error.message, /host-of="<Host>:<slot>"/)` pins the
sentence that tells the next reader how to fix it, which `assert.equal(error.code, …)` alone does not.
