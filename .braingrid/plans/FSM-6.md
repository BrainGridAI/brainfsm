# FSM-6: Two contributors can add changelog entries in parallel without a merge conflict

**Type:** improvement · **Size (predicted):** medium (T2: ≤12 files, lines unknown at plan time, 5 subsystems (>6 planned paths ⇒ at least T2)) · **Parent:** FSM-6

## Goal

A maintainer adds a customer-facing changelog entry as one new file, so two pull requests that
each add an entry never conflict. Today every note is a hand edit at the top of two files,
`CHANGELOG.md` and `docs/changelog.md`, so two such pull requests always conflict. Both files stay
committed, list released versions only, and are rendered from the entries; only the version pull
request changes them. A user of the npm package reads the same `CHANGELOG.md`, byte for byte. The
model is Plansmith's changelog (one typed file per entry, a generated index, markdown rendered from
the entries) with the brainfs BFS-38 release step.

**Fails if:**

- the `CHANGELOG.md` in the npm tarball of the next release does not list that release.
- a pull request that edits `CHANGELOG.md` by hand, or keeps notes in another single file, passes
  the checks.

**Prototype:** skipped. No UI surface: the change is a file format, two scripts and the
maintainer commands, each shown as a contract in Technical design.

## Actors

| Actor | Test login | Jobs in this plan |
|---|---|---|
| Maintainer | none (a git checkout) | J1 Add a release note |
| Application Developer | none (the npm tarball) | J2 Read what changed |

## Surfaces

| Job | Core Engine | Persistence Runner | Graph Verifier and Mermaid |
|---|---|---|---|
| J1 Add a release note | no change | no change | no change |
| J2 Read what changed | no change | no change | no change |

No library surface changes. The jobs use the repository and the npm tarball: AC1 to AC8 prove
them with `@unit` and `@integration` scenarios.

## Maintainer

### J1 Add a release note

When I ship a change a developer can see, I want to add its note as one new file, so my pull
request never conflicts with another one that adds a note.

#### R1 One typed file per entry

The app must read each release note from its own file `changelog/entries/<YYYY-MM-DD>-<nn>-<slug>.ts`,
which default-exports one object with `satisfies ChangelogEntry`: `slug`, `kind`
(`feature`, `improvement` or `fix`), `title`, `date`, `summary` and `items` (each a `title` and a
`body`). An entry names no version: `changelog/releases.json` holds which release lists it (D3).
If an entry's source, as the TypeScript parser reads it (D12), does not default-export one object
literal with `satisfies ChangelogEntry`, its
`slug` or `date` differs from its file name, its date is not a real calendar date, its slug is the
slug of another entry, a field has the wrong type, its `title`, `summary` or an item field is
empty, only white space, or spans more than one line,
its `kind` is not one of the three, or its `title` or an item title ends with a period, then the
check run must fail and name the file. The same checks stop every `pnpm changelog` command. `<nn>` is any two digits, `00` to `99`; the slug is lowercase ASCII
kebab-case.

**Scope:** each file in `changelog/entries/`. Out: a misnamed file (R2) · a path under the folder
that is not a top-level file (R3).

```gherkin
@AC1 @unit
Scenario Outline: An entry that disagrees with its name or the format fails the check run
  Given the entries folder holds "2026-12-10-01-readme-logo-renders-on-npm.ts" and <file>
  When the changelog test reads the entries
  Then it fails and names <file> and <fault>

  Examples:
    | file                                               | fault             |
    | "2026-12-11-01-x.ts" with `date: '2026-12-12'`     | the date          |
    | "2026-12-11-01-x.ts" with `slug: 'y'`              | the slug          |
    | "2026-12-11-01-readme-logo-renders-on-npm.ts"      | the repeated slug |
    | "2026-12-11-01-x.ts" with `title: 'Faster.'`       | the title         |
    | "2026-12-11-01-x.ts" with `kind: 'breaking'`        | the kind          |
    | "2026-12-11-01-x.ts" with `summary: ''`            | the summary       |
    | "2026-02-31-01-x.ts" with `date: '2026-02-31'`     | the date          |
    | "2026-12-11-01-x.ts" with a summary holding "\n\n## 0.2.0" | the summary |
    | "2026-12-11-01-x.ts" with no `satisfies ChangelogEntry` | the export   |
    | "2026-12-11-01-x.ts" with `satisfies ChangelogEntry` only in a comment | the export |
    | "2026-12-11-01-x.ts" with `summary: '   '`          | the summary       |
    | "2026-12-11-01-x.ts" with `summary: 42`              | the summary       |
```

#### R2 A generated index nobody edits

When the type check, a test run or any `pnpm changelog` command starts, the app must list the
entries folder and write the gitignored `changelog/index.generated.ts`: newest date first, a
higher `<nn>` first within a day, a slug tie in plain character order. It must write a temporary
file named for the process and rename it, and skip the write when the text is unchanged.
If a file name breaks the pattern, then `pnpm gen:changelog` and every `pnpm changelog` command
must stop and name the file (strict), and the load of `vitest.config.ts` must skip the file with
a warning (lenient), while the changelog test still fails on it. A missing entries folder is an
empty changelog, never a crash.

**Scope:** regular files that end in `.ts` at the top of `changelog/entries/`. Out: a nested path,
a symbolic link or another extension (R3).

```gherkin
@AC2 @unit
Scenario Outline: The index lists every entry in newest-first order
  Given the entry files <files>
  When the generator runs <mode>
  Then <result>

  Examples:
    | files                                                                                              | mode    | result                                                              |
    | "2026-09-01-01-b-tie.ts", "2026-09-01-01-a-tie.ts", "2026-09-01-02-top.ts", "2026-08-14-03-x.ts"   | strict  | the index exports top, a-tie, b-tie, x in that order                |
    | "2026-09-01-01-ab.ts", "2026-09-01-01-a-z.ts"                                                      | strict  | the index exports a-z before ab                                     |
    | "2026-09-01-01-one.ts", "bad_name.ts"                                                              | strict  | it throws and names "bad_name.ts"                                   |
    | "2026-09-01-01-one.ts", "bad_name.ts"                                                              | lenient | it writes an index of one and warns once, naming "bad_name.ts"      |
    | "2026-09-01-01-one.ts", run twice                                                                  | strict  | the second run returns false and leaves the file's mtime unchanged  |
    | an index whose `GENERATED_CHANGELOG_FILES` alone is reordered                                      | check   | `checkIndex` reports the order                                      |
    | no entries folder                                                                                  | strict  | the index exports two empty lists                                   |
```

#### R3 The check refuses a hand edit and a hand-kept changelog

When `pnpm changelog check` runs (a CI step on each pull request into `dev` and `main`, and a
unit test, so also the release workflow and the kit check run through `pnpm verify`), the app must
fail and name the file if: `CHANGELOG.md` or `docs/changelog.md` differs from what the entries and
`changelog/releases.json` render; `releases.json` is malformed, out of order, names a missing
entry, lists an entry twice, or is not in the format the release command writes; git tracks any
other file whose name is a changelog name (K1); git tracks a regular markdown file (K2's
extensions) other than the two generated ones whose working-tree text has a release heading (K2); git tracks a path under `changelog/entries/` that is not a top-level regular
entry file; or git tracks `changelog/index.generated.ts`.
While none of these holds, the check must pass.

**Scope:** the paths and modes `git ls-files -s -z` lists, gitignored or not, with the
working-tree text of each markdown file (a tracked file missing from the working tree has no text
to read), and the two generated files and `releases.json` on disk. Out: an untracked file (Q2).

```gherkin
@AC3 @unit
Scenario Outline: The guard refuses a tracked shared changelog file
  Given the tracked paths and contents <tracked>
  When the guard reads them
  Then it refuses <refused>

  Examples:
    | tracked                                                 | refused                          |
    | "README.md", "changelog/entries/2026-12-10-01-a.ts"     | nothing                          |
    | "CHANGELOG.md" holding "## 0.1.2 - 2026-12-12"          | nothing (D7)                     |
    | "docs/changelog.md" holding "## 0.1.2 (2026-12-12)"     | nothing (D7)                     |
    | "café/HISTORY.md"                                       | "café/HISTORY.md"                |
    | "docs/release-notes.md"                                 | "docs/release-notes.md"          |
    | "changelog/README.md" holding "## 0.1.2 - 2026-12-12"   | "changelog/README.md"            |
    | "changelog/README.md" holding no version heading        | nothing                          |
    | "changelog/README.md" holding "## 0.1.2" in a fence     | nothing                          |
    | "docs/a.md" holding "## 0.1.2" in a `~~~~` fence        | nothing                          |
    | "docs/a.md" holding "   ## 0.1.2"                       | "docs/a.md"                      |
    | "docs/a.md" holding "0.1.2" over a "---" line           | "docs/a.md"                      |
    | "docs/release-history.md" holding "## Release 0.1.2"   | "docs/release-history.md"        |
    | "docs/comparison.md" holding "### 2. `xstate` v5 (`5.33.5`)" | nothing                     |
    | "docs/history-notes.md" holding "## [0.1.2]"            | "docs/history-notes.md"          |
    | "docs/notes.md" holding "## Unreleased"                 | "docs/notes.md"                  |
    | "changelog/entries/2026-12-10-01-a.ts" as a symlink     | that path                        |
    | "changelog/entries/archive/2026-12-10-01-a.ts"          | that path                        |
    | "changelog/entries/notes.md"                            | "changelog/entries/notes.md"     |
    | "changelog/index.generated.ts"                          | "changelog/index.generated.ts"   |

@AC4 @unit
Scenario: The repository passes, and a hand edit is refused by name
  Given the checkout of this pull request
  When `pnpm changelog check` runs
  Then it reports nothing
  And with a section added by hand to a copy of CHANGELOG.md it reports "CHANGELOG.md: differs from what"
  And with "HISTORY.md" tracked it reports "HISTORY.md: is a hand-kept changelog"
```

## Application Developer

### J2 Read what changed

When I upgrade `@braingrid/brainfsm`, I want the changelog in the package to read as it does
today, so the move changes nothing I see.

#### R4 Byte-identical markdown

When the renderer renders releases 0.1.1 and 0.1.0 of `changelog/releases.json` from the two
entries that exist today, the app must produce `CHANGELOG.md` and `docs/changelog.md` byte for
byte equal to those files at the baseline. The committed files stay byte for byte the same.

```gherkin
@AC5 @unit
Scenario Outline: The entries of today render the baseline files
  Given the two entry files of today in changelog/entries/, read by slug
  When the renderer renders <file>
  Then the bytes equal <file> at origin/dev a50e1c5, held in the test as text, so a later edit of
    either entry updates this text in the same pull request

  Examples:
    | file              |
    | CHANGELOG.md      |
    | docs/changelog.md |
```

#### R5 Release order and grouping

The app must render one section per release in `releases.json` order, which must be newest first
by exact integer comparison of each version part (any length) and by date. In `CHANGELOG.md` the
kinds of a release go in the order Feature, Improvement, Fix, each under its `### <Kind>` heading;
in `docs/changelog.md` the entries of a release go in the same order with the kind in each entry's
bold lead. Within a kind the order is the index's (R2). An entry with no items renders in
`CHANGELOG.md` as one bullet under its kind heading; an entry with items renders as a paragraph
and its bullets. An entry in no release appears only in `pnpm changelog preview`, under
`## Unreleased` above the newest release.

**Scope:** releases, versions, kinds, dates, `<nn>` and slugs. Out: none.

```gherkin
@AC6 @unit
Scenario: Seven entries, two releases and one unreleased entry render in order
  Given entries b, a (two items) and c in release 0.10.0, f, d and e in release 0.9.0, and u in no release
  When the renderer renders both files, and the preview
  Then CHANGELOG.md has "## 0.10.0 - 2026-12-12", "### Feature", "### Fix", "## 0.9.0 - 2026-12-11", "### Feature", "### Improvement", "### Fix" and no u
  And the 0.10.0 fixes read "- **C.** ..." then "- **B.** ..." as two adjacent bullets
  And docs/changelog.md leads read A, C, B under 0.10.0 and F, D, E under 0.9.0
  And the preview starts "## Unreleased", "### Improvement" with u
  And releases.json listing 9007199254740992.0.0 above 9007199254740993.0.0 is refused
```

#### R6 A release lists the unreleased entries

When a maintainer runs `pnpm changelog release <version>` (with a date option, or today in UTC)
in the version pull request, the app must move every entry in no release into a new newest release
in `changelog/releases.json`, render both markdown files first and write `releases.json` last.
If the version is not `<major>.<minor>.<patch>`, is not above the newest release, is not
`package.json`'s version, the date is not a calendar day or is before the newest release's or an
unreleased entry's (D10), an option is unknown, or no entry is unreleased, then it must refuse and
write nothing but the gitignored index (R2).
When the release workflow runs for tag `v<version>`, it must run `check-release`, which fails
unless that version is the newest release, `package.json`'s version, and the check passes.

**Scope:** the version, the date, the unreleased entries, the tag. Out: none.

```gherkin
@AC7 @unit
Scenario Outline: A release rebuilds the files, and a bad one writes nothing
  Given a copy of releases.json without 0.1.1, so its entry is unreleased
  When the maintainer releases <version> dated <date> with package.json at <pkg>
  Then <result>

  Examples:
    | version | date       | pkg   | result                                                                                   |
    | 0.1.1   | 2026-12-10 | 0.1.1 | CHANGELOG.md, docs/changelog.md and releases.json equal the committed ones byte for byte |
    | 0.1.0   | 2026-12-10 | 0.1.0 | refused: not above the newest release; nothing written                                   |
    | 0.1.1   | 2026-12-10 | 0.1.2 | refused: not package.json's version; nothing written                                     |
    | 0.1.1   | 2026-12-32 | 0.1.1 | refused: not a calendar day; nothing written                                             |
    | 0.1.1   | 2026-12-01 | 0.1.1 | refused: before 0.1.0's date; nothing written                                            |
    | v0.1.1  | 2026-12-10 | 0.1.1 | refused: not major.minor.patch; nothing written                                          |
```

## Always

#### R7 Contributor docs

The app must document, in `changelog/README.md`, the file name, an example entry, the three kinds,
how to choose `<nn>`, that entries are written for users of the package and an internal-only
change gets no entry, the preview, the release step, and that `CHANGELOG.md` and
`docs/changelog.md` are generated; `CLAUDE.md` must point to it and list the guard; `README.md`'s
Changelog link stays `./CHANGELOG.md`.

**Scope:** `changelog/README.md`, `CLAUDE.md`, `README.md`, and the links the docs link check
(`package-and-docs.test.ts` AC20) parses. Out: none.

```gherkin
@AC8 @unit
Scenario: The docs name the entry format and the release step
  Given the repository
  When the docs check reads README.md, CLAUDE.md and changelog/README.md
  Then changelog/README.md holds "changelog/entries/<YYYY-MM-DD>-<nn>-<slug>.ts" and a fenced example entry that passes the entry checks of R1
  And it names the three kinds, how to take `<nn>`, "pnpm changelog preview", "pnpm changelog release <version>" and that an internal-only change gets no entry
  And it says never to edit CHANGELOG.md or docs/changelog.md
  And CLAUDE.md links changelog/README.md with a guard row "changelog-index", and README.md links ./CHANGELOG.md
```

## Docs and changelog

**Changelog:** none, internal. The rendered changelog stays byte for byte the same.

**Docs:** `CLAUDE.md` (where entries live and the guard row), new `changelog/README.md` (how to add
an entry, preview, release). `README.md` does not change.

## Constraints

- **K1 Changelog names:** a basename, case ignored, of `changelog`, `changes`, `history`, `news`,
  `releases`, `release-notes`, `release_notes` or `releasenotes`, with no extension or one of
  `.md`, `.mdx`, `.markdown`, `.mkd`, `.mdown`, `.txt`, `.rst`, `.adoc`, `.org` (D10). The two generated files are exempt (R3);
  `changelog/releases.json` and `scripts/changelog.mjs` are not changelog names. Source: brainfs
  BFS-38 K4, the planner's list of the names of hand-kept changelogs.
- **K2 Release heading:** in a `.md`, `.mdx`, `.markdown`, `.mkd` or `.mdown` file, a heading
  read two ways, either one counts (D12): an ATX or Setext heading that the CommonMark and GFM
  lexer of `marked` finds (also in a block quote or a list item, never in code), rendered alone so
  that no stray `<!--` elsewhere hides it; or an HTML heading (`<h1>` to `<h6>`) in the whole file
  as `marked` renders it and the HTML parser `parse5` reads it as a browser does, never in code, a
  comment, an attribute value or image text. A heading's text is its visible text, outside
  `script`, `style`, `template`, `title`, `iframe`, `noscript`, `noembed`, `noframes`, ruby
  annotations (`rt`, `rp`) and any element with the `hidden` attribute (except
  `hidden="until-found"`), with a space for each `<br>`, image or block element between words; CSS
  is not read. A markdown file nested too deeply for `marked` to read is refused, never passed.
  A heading counts when its text starts with
  `<major>.<minor>.<patch>`, `v<major>.<minor>.<patch>`, `[<major>.<minor>.<patch>`,
  `Release <version>`, `Version <version>` or `Unreleased`, the version not followed by another
  `.<n>` (`1.2.3.4` is not one). A version inside other heading text
  (`### 2. xstate v5 (5.33.5)`) is not one. Source: Planner's call over the Keep a Changelog forms
  and the headings this repository has.

## Assumptions

- npm puts every path of `files` in the tarball when it exists at pack time, tracked or not.
  Checked: `npm pack --dry-run` reads the working tree.
- The release workflow runs `pnpm build` and the unit tests before `npm publish`. Checked:
  `.github/workflows/release.yml` at the baseline.
- esbuild (a devDependency) bundles a `.ts` module without Node type stripping. Checked:
  `scripts/build.mjs` already uses it.

## Decisions

- **D1** (made): every hand-edited changelog moves to one file per entry. "we want to move all
  changelogs to a plansmith style changelog so we reduce conflicts" (Nico, 2026-12-11).
- **D2** (made): the model is Plansmith's: a typed `.ts` file per entry, a generated gitignored
  index, markdown rendered from the entries. "they should all follow the plansmith changelog model"
  (Nico, 2026-12-11).
- **D3** (made): `CHANGELOG.md` and `docs/changelog.md` stay committed and list released versions
  only, so an entry pull request never touches them; the version pull request regenerates them
  with `pnpm changelog release <version>`; `pnpm changelog preview` prints the Unreleased section;
  the README link keeps working. "Go, released-only committed (all 3)" (Nico, 2026-12-11).
- **D4** (made): entries are written for users of the npm package, in plain words, with no issue
  ids or internal process; an internal-only change gets no entry. "its the customer facing
  changelogs" (Nico, 2026-12-11).
- **D7** (made): AC3 rows 2 and 3 expect nothing for the two generated files, even with a release
  heading: the guard exempts them and AC4 refuses a hand edit by comparing bytes. Advised during
  the build.
- **D9** (made): `package-and-docs.test.ts` AC18 and AC20 no longer pin the live bundle sizes in
  `CHANGELOG.md` and `docs/changelog.md`: a released changelog is history, and a hand edit to
  follow a size change is what AC4 refuses. README and the docs keep the live pins. Advised during
  the review.
- **D10** (made): K1 adds `.mkd`, `.mdown` and `.org`, and K2 reads `.mkd` and `.mdown` files, HTML
  comments, block quotes, list items, HTML headings and emphasis, and a release may not be dated
  before an entry it holds. Advised during the review.
- **D12** (made): K2 and the entry source check use real parsers, `marked` and `parse5` (new
  exact dev dependencies, no runtime dependency) and the TypeScript compiler already in the dev
  dependencies, in place of hand-written scanners that each review pass found new gaps in.
  Advised during the review.
- **Q2** (open): should the preview and a local release leave out untracked entry files? Default:
  no, they read every entry on disk so a maintainer previews a new note before `git add`; CI and
  the release workflow check a clean checkout, so an untracked entry never ships.

## Technical design

**Approach.** Plansmith's layout under a root `changelog/` folder, with the BFS-38 release step.
`changelog/changelog-data.ts` holds the `ChangelogEntry` and `ChangelogRelease` types, the
`CHANGELOG` re-export of the generated list, the entry and release checks, and the two pure
render functions. `scripts/gen-changelog-index.mjs` is Plansmith's script with this repository's
paths (strict and `--lenient`, `checkIndex`, temp file and rename) plus the tracked-path guard.
`scripts/changelog.mjs` holds the commands; it bundles `changelog/changelog-data.ts` with esbuild
in memory (a devDependency), so it needs no Node type stripping. `changelog/releases.json` lists
each release with its entry files, newest first; only `release` writes it.

Planner's call: release membership lives in `releases.json`, not in the entries, as in BFS-38: an
author writes no version.

Planner's call: entries keep Plansmith's `title`, `summary` and `items` (not BFS-38's markdown
`body`), since today's history fits that shape byte for byte and it carries a title plus a
customer summary.

Planner's call: `tsconfig.json` includes `changelog/**/*.ts` and gains `allowJs` with `checkJs`
off, so `tsc` checks every entry against `ChangelogEntry` and the tests import the `.mjs` scripts;
the source check strips block comments before it looks for the `satisfies` line.

Planner's call: Biome skips the generated index and `releases.json`, which the release command
writes in its own format.

Planner's call: two pull requests repeat a file name only with the same date, `<nn>` and slug, and
AC1 refuses a repeated slug.

**Data and state.** Entry file:

```ts
import type { ChangelogEntry } from "../changelog-data.js";

export default {
  slug: "readme-logo-renders-on-npm",
  kind: "fix",
  title: "README logo renders on npm",
  date: "2026-12-10",
  summary: "The package now ships `docs/assets/logo.png` and ...",
  items: [],
} satisfies ChangelogEntry;
```

`changelog/releases.json`, newest first: a list of `{ "version", "date", "entries" }`, where
`entries` names entry files without `.ts`.

**Contracts.** No library contract changes. The maintainer contract:

| Command | Does | Exit |
|---|---|---|
| `pnpm gen:changelog` | writes `changelog/index.generated.ts` (R2), strict | 0, or 1 naming the file |
| `pnpm changelog generate` | both markdown files from the released entries | 0, or 1 with the problems |
| `pnpm changelog check` | R1, R3 | 0, or 1 with each problem on a line |
| `pnpm changelog preview` | prints `CHANGELOG.md` with `## Unreleased` on top | 0 |
| `pnpm changelog release <version>` (optional date) | R6 | 0, or 1 and no write |
| `node scripts/changelog.mjs check-release <tag>` | R6, run by `release.yml` | 0, or 1 |

`CHANGELOG.md`: `# Changelog`, the intro line, then per release `## <version> - <date>`, per kind
`### <Kind>`, per entry `- **<title>.** <summary>` (no items) or `**<title>.** <summary>` and its
`- **<item title>.** <body>` bullets. `docs/changelog.md`: `# BrainFSM Changelog`, the intro line,
then per release `## <version> (<date>)`, per entry `**<Kind>: <title>.** <summary>` and its
bullets.

**Service boundaries.** Repository files only. `src/`, `tsconfig.build.json` and `pnpm build` do
not change, so the tarball's `dist/` and RB1 to RB4 hold unchanged; the tarball keeps shipping the
committed `CHANGELOG.md`.

**Replace or coexist.** Replace: the two hand-edited files become rendered files in this pull
request, byte for byte the same; no hand-kept changelog remains.

**UI library.** no UI surface.

**Events.** none.

**Proof needs.** none: no live write.

**Rollout.** none: the next version pull request runs `pnpm changelog release <version>`, and the
release workflow's `check-release` refuses a tag the changelog does not list.

**Files.**

- modify: `package.json`, `.gitignore`, `tsconfig.json`, `biome.json`, `vitest.config.ts`,
  `.github/workflows/checks.yml`, `.github/workflows/release.yml`, `CLAUDE.md`,
  `.braingrid/actors.md`, `tests/unit/package-and-docs.test.ts`
- create: `tests/unit/changelog.test.ts`, `changelog/README.md`, `changelog/changelog-data.ts`, `changelog/releases.json`,
  `changelog/entries/2026-12-06-01-define-verify-and-run-state-machines.ts`,
  `changelog/entries/2026-12-10-01-readme-logo-renders-on-npm.ts`,
  `scripts/gen-changelog-index.mjs`, `scripts/changelog.mjs`, `tests/unit/changelog-index.test.ts`

## Record

- Agent: Claude Code (Opus 5.5). Session ID: f05c43a9-6bed-4b83-b51d-9ba9a3b8a269. Orca task
  task_5162ea8b1608.
- Build agent: Claude Code (Opus 5.5). Build session: f05c43a9-6bed-4b83-b51d-9ba9a3b8a269.
- Baseline: `origin/dev @ a50e1c570c435aa4cb1d3a528a5730afa841ca46 fetched 2026-12-11T22:26:15Z`
- Inputs checked: hand-edited changelogs (`CHANGELOG.md`, `docs/changelog.md`, AC5); other
  changelog names in git (none; AC4); tarball contents (`files` lists `CHANGELOG.md`, AC7); release
  workflow (`pnpm build` and unit tests before publish, AC7 and AC3); tests that read the
  changelogs (`package-and-docs.test.ts` AC18 and AC20: their live size pins leave the changelogs, D9); README link (AC8).
- Plan review: B1 → AC1 · B2 → AC3 · B3 → Q2 · B4 → not a problem (entries stay editable) · B5 → D3 · B6 → R7 · B7 → AC1 · B8 → AC1 · B9 → Q2 · B10 → K2 · B11 → AC5 · B12 → D3 · B13 → R7 · B14 → Planner's call · B15 → AC1 · B16 → K2 · B17 → D3 · B18 → R7 · P1 → not a problem (a repeated file name needs the same date, `<nn>` and slug; git then shows one add/add conflict on that file) · P2 → R1 · P3 → AC3 · P4 → AC1 · P5 → K2 · P6 → R3 · P7 → R3 · P8 → Q2 · P9 → Planner's call · P10 → AC5 · P11 → AC5 · P12 → AC5 · P13 → AC6 · P14 → AC6 · P15 → not a problem (gitignored outputs, rewritten by every build and by prepack before each pack) · P16 → not a problem (one pack per checkout; the release packs once on its own runner) · P17 → R6 · P18 → Planner's call · P19 → Planner's call · P20 → AC8 · P21 → AC8 · P22 → R7 · P23 → not a problem (pre-existing checker, outside this goal) · P24 → R7 · P25 → R7 · P26 → Planner's call · P27 → R2 · P28 → AC4 · P29 → K2 · P30 → R3 · P31 → R5 · P32 → AC1 · P33 → AC2 · P34 → Planner's call · P35 → R3 · P36 → Q2 · P37 → K2 · P38 → AC5

## Tree

| ID | Title | Proves | Needs |
|---|---|---|---|
| FSM-7 | Each changelog entry is its own typed file, listed newest first | AC1, AC2 | none |
| FSM-8 | The changelog files list released versions only, and a hand edit fails the checks | AC3, AC4, AC5, AC6, AC7, AC8 | FSM-7 |

| Scenario | Child |
|---|---|
| AC1 | FSM-7 |
| AC2 | FSM-7 |
| AC3 | FSM-8 |
| AC4 | FSM-8 |
| AC5 | FSM-8 |
| AC6 | FSM-8 |
| AC7 | FSM-8 |
| AC8 | FSM-8 |
| Files, Surfaces (no change) | FSM-7, FSM-8 |
| Changelog (none, internal) | FSM-8 |
