# Model combos

A model combo is a named bundle of model routing: role assignments, a default
thinking level, per-role fallback chains, and a retry ceiling. Saving one under
a name makes a whole routing setup reproducible — `/combo use coding` puts the
session on exactly those roles, chains, and effort, and leaving it restores
what the user had.

Combos are data, not code: they live in `combos.json` files, validate through
`packages/coding-agent/src/combos/schema.ts`, and every operation (CLI, slash
commands, launcher) goes through the same store in
`packages/coding-agent/src/combos/store.ts`.

## Schema

A `combos.json` document is `{ "version": 1, "combos": [...] }` (a bare array
is also accepted on read). Each combo:

| Field                 | Required | Rules                                                                                       |
| --------------------- | -------- | ------------------------------------------------------------------------------------------- |
| `name`                | yes      | `/^[a-z0-9][a-z0-9_-]{0,39}$/` — lowercase, digits, `-`, `_`                                |
| `description`         | yes      | non-empty prose; the list views show it verbatim                                            |
| `modelRoles`          | yes      | object mapping role names to model selectors; must not be empty                             |
| `defaultThinkingLevel`| no       | a configured thinking selector (`off`, `auto`, or an effort the target model accepts)       |
| `fallbackChains`      | no       | object mapping role names to arrays of model selectors; entries must be non-empty           |
| `maxRetries`          | no       | a non-negative integer, or `"unlimited"` (stored as `retry.maxRetries = -1`)                |
| `tags`                | no       | array of strings                                                                            |

Duplicate names within one file are a validation error. A file that fails
validation (bad JSON, bad entries, duplicates) is reported by
`mars combo validate` and blocks `save`/`delete`/`rename` in that scope rather
than being silently rewritten, which would drop the entries the validator
rejected.

## Storage and precedence

| Scope   | Path                                              |
| ------- | ------------------------------------------------- |
| global  | `<agentDir>/combos.json` (default `~/.mars/agent/`)|
| project | `<cwd>/.mars/combos.json`                          |

Project wins on a name collision. Pre-rebrand `combos.json` files under
`<cwd>/.omp/` are still read, canonical-first: a name present in both files
takes the `.mars` definition, a legacy-only combo still resolves, and writes
always target `.mars`. Deleting a project combo removes it from both files
when both hold the name, so a shadowed legacy copy cannot resurface. The
global scope has no legacy fallback.

Within one scope, writes are serialized per file in-process, and `save` is an
upsert: re-saving a name replaces that entry and keeps the others.

## Activation semantics

Activating a combo is session-scoped. The roles, fallback chains, thinking
level, and retry ceiling are applied as runtime overrides on top of the
user's settings; nothing is written to `config.yml`. Leaving the combo (by
activating another, or restoring by hand) puts back exactly the effective
values the combo replaced, so a stopped combo cannot leave a fallback chain
behind.

Switching combos replaces rather than layers: the previous combo's overrides
are dropped first, so a combo that declares no thinking level does not inherit
the previous combo's.

`/combo use <name>` in the TUI activates against the live session and shows a
statusline pill. `mars combo use <name>` outside a session prints a dry-run
preview and a pointer to the slash command; `--dry-run` (`-n`) prints the
preview and stops, in both surfaces.

## CLI

```
mars combo                                  # list (project first, then global)
mars combo list --json
mars combo show <name> [--json]
mars combo validate [--json]                # both files; exit 1 on any error
mars combo use <name> [--dry-run] [--json]
mars combo create <name> <primary> [fallback...] [--scope global|project]
                          [--description <text>]
mars combo delete <name> [--scope global|project]
mars combo export <name>|--all [--scope global|project] [--out <file>]
mars combo import <file|-> [--scope global|project] [--dry-run] [--json]
```

`create` builds a combo from model selectors: the first selector becomes the
`default` role, the rest become its fallback chain, and the description
defaults to a summary of them. Re-creating a name upserts.

`delete` exits 1 without deleting anything when the name is absent from the
scope, so scripts can tell "already gone" from "deleted".

`export` writes the portable document (single combo, or every combo in scope
with `--all`) to stdout or `--out`. `import` accepts the same document, a bare
array, or a single combo object; `-` reads stdin. Import is all-or-nothing —
one invalid entry rejects the whole import and writes nothing. Re-importing
an existing name updates it in place, which makes export → edit → import a
safe round trip; the summary distinguishes new from updated combos.

## Slash commands

`/combo` covers the same ground interactively: a launcher (no arguments),
`list`, `show`, `use`, `save` (snapshot the session's current effective
routing under a name), `create`, `edit`, `retries <name> <n|unlimited>`,
`test` (probe every selector against the registry and credentials), `rename`,
`delete`, and `export <name> <file>` / `import <file> [--dry-run]` — each
accepting `--project` to target the project store explicitly.
`/combo test <name>` is the quickest way to learn that a selector no longer
resolves before a session depends on it.

## Programmatic use

The store, schema, and runner are exported from
`@marsai-org/coding-agent/combos` (`export * from` each module): `listCombos`,
`getCombo`, `getComboInScope`, `listCombosInScope`, `saveCombo`, `deleteCombo`,
`renameCombo`, `importCombos`, `exportComboDocument`, `validateComboFile`,
`buildModelComboFromSelectors`, and the session activation helpers
(`applyModelComboToSession`, `restoreModelComboSession`,
`snapshotCurrentModelCombo`). Hosts embedding the SDK can layer a combo onto a
session's settings the same way the TUI does.
