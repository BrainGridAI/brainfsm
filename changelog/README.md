# Changelog entries

The changelog is for people who use `@braingrid/brainfsm`. Every note is its own file in
[`entries/`](./entries), so two pull requests that each add a note add two files and never
conflict.

`CHANGELOG.md` (it ships in the npm package) and `docs/changelog.md` are generated from those
files and list released versions only. A pull request that adds an entry does not change them; the
version pull request of the next release does. Never edit `CHANGELOG.md` or `docs/changelog.md` by
hand: `pnpm changelog check` fails a pull request that does, or that keeps release notes in any
other single file.

## Add an entry

Add an entry for each change a user of the package can see. An internal-only change gets no entry:
tests, CI, tooling, refactors, and docs for contributors.

1. Create `changelog/entries/<YYYY-MM-DD>-<nn>-<slug>.ts`:
   - `<YYYY-MM-DD>` is the day you write the note.
   - `<nn>` is two digits: take the next free number for that date in `entries/`, starting at
     `01`. Within a day a higher number shows first.
   - `<slug>` is lowercase kebab-case, unique across all entries.
2. Default-export one entry with `satisfies ChangelogEntry`:

```ts
import type { ChangelogEntry } from "../changelog-data.js";

export default {
  slug: "faster-guarded-branches",
  kind: "improvement",
  title: "Guarded branches resolve in one table lookup",
  date: "2026-12-14",
  summary:
    "A transition with ordered guarded branches now reads its candidates from the dispatch table, so `can` and `transition` stay constant time.",
  items: [
    {
      title: "No change to your machines",
      body: "Existing `defineMachine` definitions compile to the same table.",
    },
  ],
} satisfies ChangelogEntry;
```

3. Run `pnpm changelog preview` to see the entry under `## Unreleased`.

The fields:

- `slug` and `date` repeat the file name's `<slug>` and `<YYYY-MM-DD>`.
- `kind` is `feature`, `improvement` or `fix`. A release lists its features first, then
  improvements, then fixes.
- `title` says what the reader can now do. `summary` is one paragraph in plain words: what changed
  for someone who uses the package, with no issue ids and no internal process. Write titles
  without a final period: the renderer adds it. Backticks mark inline code.
- `items` holds detail bullets, or `[]`. In `CHANGELOG.md` an entry with no items renders as one
  bullet under its kind.
- `title`, `summary` and each item's `title` and `body` are one line each.
- Any other field, such as `version`, is refused: `changelog/releases.json` says which release
  holds an entry.

## Release

In the version pull request, after `package.json` has the new version:

```sh
pnpm changelog release <version>   # e.g. pnpm changelog release 0.1.2; --date YYYY-MM-DD to set the day
```

It moves every unreleased entry into that release in `changelog/releases.json` and renders both
markdown files. The release date is today in UTC, or the day `--date` gives: use the day the
version goes out. It refuses a version that is not
above the newest release or not `package.json`'s, a date before the newest release's or before
an entry's, an unknown option, and a release with no unreleased entry. Commit `changelog/releases.json`, `CHANGELOG.md`
and `docs/changelog.md` together in the version pull request.

The release workflow runs `node scripts/changelog.mjs check-release <tag>` before it publishes; a
manual run of the workflow checks `package.json`'s version.

## Commands

| Command | Does |
|---|---|
| `pnpm changelog preview` | prints `CHANGELOG.md` with an `## Unreleased` section on top |
| `pnpm changelog check` | checks every entry, `releases.json`, both generated files and the tracked paths |
| `pnpm changelog generate` | renders both markdown files from the released entries |
| `pnpm changelog release <version>` | releases the unreleased entries (above) |
| `pnpm changelog check-release <tag>` | the release workflow's check: the tag is the newest release and `package.json`'s version |
| `pnpm gen:changelog` | writes the gitignored index `changelog/index.generated.ts` |

`tests/unit/changelog-index.test.ts` pins the format, the order, the rendering, the release and
the guard. It runs in CI, in the release workflow and in the kit check run.
