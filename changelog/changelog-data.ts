/**
 * The typed changelog: one entry per change a user of `@braingrid/brainfsm` can see, newest first.
 *
 * Each entry is its OWN FILE: `entries/<YYYY-MM-DD>-<nn>-<slug>.ts`, default-exporting one entry
 * with `satisfies ChangelogEntry`. Add a file; never add an array here. The list is GENERATED
 * (`scripts/gen-changelog-index.mjs` writes `index.generated.ts`, gitignored).
 *
 * `releases.json` says which entries each release holds; only `pnpm changelog release` writes it.
 * `CHANGELOG.md` (it ships in the npm package) and `docs/changelog.md` are rendered from released
 * entries only, so a pull request that adds an entry never changes them. `pnpm changelog preview`
 * shows the unreleased entries. How to add an entry: `changelog/README.md`.
 */

import { GENERATED_CHANGELOG, GENERATED_CHANGELOG_FILES } from "./index.generated.js";

export type ChangelogKind = "feature" | "improvement" | "fix";

/** The kinds in the order a release shows them, with the label each heading prints. */
export const KIND_LABELS: Readonly<Record<ChangelogKind, string>> = Object.freeze({
  feature: "Feature",
  improvement: "Improvement",
  fix: "Fix",
});

/** The kinds in release order: `KIND_LABELS`'s keys, so a new kind is added in one place. */
const KIND_ORDER = Object.freeze(Object.keys(KIND_LABELS) as ChangelogKind[]);

/** A detail bullet on an entry. */
export interface ChangelogItem {
  /** The aspect's name. Rendered bold, followed by a period: write it without one. */
  readonly title: string;
  /** One to three sentences of what the reader gets. Backticks mark inline code. */
  readonly body: string;
}

export interface ChangelogEntry {
  /** Stable kebab-case id, unique across all entries; the `<slug>` of the file name. */
  readonly slug: string;
  readonly kind: ChangelogKind;
  /** What the reader can now do. Rendered bold, followed by a period: write it without one. */
  readonly title: string;
  /** ISO date, `YYYY-MM-DD`; the `<YYYY-MM-DD>` of the file name. */
  readonly date: string;
  /** One paragraph, in plain words for a user of the package. Backticks mark inline code. */
  readonly summary: string;
  readonly items: readonly ChangelogItem[];
}

/** One release in `releases.json`: its version, its date and the entry files it holds. */
export interface ChangelogRelease {
  /** `<major>.<minor>.<patch>`. */
  readonly version: string;
  /** ISO date, `YYYY-MM-DD`. */
  readonly date: string;
  /** Entry file names without `.ts`, e.g. `2026-12-10-01-readme-logo-renders-on-npm`. */
  readonly entries: readonly string[];
}

/** Every entry, newest first: by date, then the higher `<nn>` of the file name within a day. */
export const CHANGELOG: readonly ChangelogEntry[] = GENERATED_CHANGELOG;

/** The entry file each entry of `CHANGELOG` came from, in the same order. */
export const CHANGELOG_FILES: readonly string[] = GENERATED_CHANGELOG_FILES;

/**
 * `<YYYY-MM-DD>-<nn>-<slug>.ts`; the slug is kebab-case. The generator's copy must be equal:
 * `changelog-index.test.ts` compares the two.
 */
export const ENTRY_FILE_RE = /^(\d{4}-\d{2}-\d{2})-(\d{2})-([a-z0-9]+(?:-[a-z0-9]+)*)\.ts$/;
/** `<major>.<minor>.<patch>`, each a whole number with no leading zero, of any length. */
export const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

const stemOf = (file: string) => file.replace(/\.ts$/, "");

/**
 * The fields an entry, an item and a release may have; any other key is a problem. Each record
 * must name every field of its interface, so a new field fails the type check until it is added.
 */
const fieldsOf = <T>(fields: Record<keyof T, true>): ReadonlySet<string> =>
  new Set(Object.keys(fields));
const ENTRY_KEYS = fieldsOf<ChangelogEntry>({
  slug: true,
  kind: true,
  title: true,
  date: true,
  summary: true,
  items: true,
});
const ITEM_KEYS = fieldsOf<ChangelogItem>({ title: true, body: true });
const RELEASE_KEYS = fieldsOf<ChangelogRelease>({ version: true, date: true, entries: true });

/**
 * The entry files no release in `releases` holds, in the order of `files`. The preview shows
 * them under Unreleased, and `pnpm changelog release` moves them into the new release.
 */
export function unreleasedFiles(
  releases: readonly ChangelogRelease[],
  files: readonly string[],
): string[] {
  const released = new Set(releases.flatMap((r) => r.entries));
  return files.filter((file) => !released.has(stemOf(file)));
}

/** The keys of `value` that `allowed` does not hold. */
const extraKeys = (value: object, allowed: ReadonlySet<string>) =>
  Object.keys(value).filter((key) => !allowed.has(key));

/** `YYYY-MM-DD` that names a day the calendar has. */
export function isCalendarDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

/**
 * Every way the entries break the format, each naming its file. Empty means valid. It reads each
 * entry as untrusted data, so a field of the wrong type is a problem, never a crash.
 * @param entries the entries, in the order of `files`
 * @param files the entry file names
 */
export function entryProblems(entries: readonly unknown[], files: readonly string[]): string[] {
  const problems: string[] = [];
  const slugOwner = new Map<string, string>();
  entries.forEach((raw, i) => {
    const file = files[i] ?? `<entry ${i}>`;
    const say = (fault: string) => problems.push(`changelog entry ${file}: ${fault}`);
    if (typeof raw !== "object" || raw === null) {
      say("the default export is not an object");
      return;
    }
    const entry = raw as Record<string, unknown>;
    // A `version` key would say the entry is released; only releases.json says that.
    for (const key of extraKeys(entry, ENTRY_KEYS)) say(`'${key}' is not an entry field`);
    /** A one-line, non-blank string field; returns it, or undefined after saying why not. */
    const line = (field: string, value: unknown): string | undefined => {
      if (typeof value !== "string") {
        say(`${field} is not a string`);
        return undefined;
      }
      if (value.trim() === "") say(`${field} is empty`);
      // One line each: a line break could smuggle a second note or a release heading in.
      else if (/[\r\n]/.test(value)) say(`${field} spans more than one line`);
      return value;
    };
    const slug = line("slug", entry.slug);
    const date = line("date", entry.date);
    const title = line("title", entry.title);
    line("summary", entry.summary);
    const named = ENTRY_FILE_RE.exec(file);
    if (!named) say("the name does not match <YYYY-MM-DD>-<nn>-<slug>.ts");
    else {
      if (date !== undefined && date !== named[1]) {
        say(`date '${date}' is not the file name's '${named[1]}'`);
      }
      if (slug !== undefined && slug !== named[3]) {
        say(`slug '${slug}' is not the file name's '${named[3]}'`);
      }
    }
    if (date !== undefined && !isCalendarDate(date)) {
      say(`date '${date}' is not a real calendar date`);
    }
    if (slug !== undefined) {
      const owner = slugOwner.get(slug);
      if (owner) say(`slug '${slug}' is also the slug of ${owner}`);
      else slugOwner.set(slug, file);
    }
    if (typeof entry.kind !== "string" || !Object.hasOwn(KIND_LABELS, entry.kind)) {
      say(`kind '${String(entry.kind)}' is not one of ${KIND_ORDER.join(", ")}`);
    }
    if (title?.endsWith(".")) say("title ends with a period (the renderer adds it)");
    if (!Array.isArray(entry.items)) {
      say("items is not a list");
      return;
    }
    // An index loop, not forEach: forEach skips the holes of a sparse list like `new Array(1)`.
    for (let n = 0; n < entry.items.length; n++) {
      // A hole is reported once: a list like `new Array(100000000)` holds no item to check.
      if (!(n in entry.items)) {
        say(`item ${n + 1} is missing: items is a sparse list`);
        break;
      }
      const item: unknown = entry.items[n];
      const it = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
      for (const key of extraKeys(it, ITEM_KEYS))
        say(`item ${n + 1}: '${key}' is not an item field`);
      const itemTitle = line(`item ${n + 1} title`, it.title);
      line(`item ${n + 1} body`, it.body);
      if (itemTitle?.endsWith(".")) say(`item ${n + 1} title ends with a period`);
    }
  });
  return problems;
}

/** Whole numbers with no leading zero, compared exactly at any length: longer is larger. */
function compareWhole(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Compares two versions `VERSION_RE` accepts, part by part as exact whole numbers. */
export function compareVersions(a: string, b: string): number {
  const pa = VERSION_RE.exec(a);
  const pb = VERSION_RE.exec(b);
  if (!pa || !pb) {
    throw new Error(`changelog version '${pa ? b : a}' is not <major>.<minor>.<patch>`);
  }
  for (let i = 1; i <= 3; i++) {
    const c = compareWhole(pa[i] ?? "0", pb[i] ?? "0");
    if (c !== 0) return c;
  }
  return 0;
}

/**
 * Every way `releases.json` breaks the format or disagrees with the entries. Empty means valid.
 * @param releases the parsed `releases.json`, untrusted
 * @param files the entry file names on disk
 */
export function releaseProblems(releases: unknown, files: readonly string[]): string[] {
  const problems: string[] = [];
  const say = (fault: string) => problems.push(`changelog/releases.json: ${fault}`);
  if (!Array.isArray(releases)) {
    say("is not a list of releases");
    return problems;
  }
  const stems = new Set(files.map(stemOf));
  const owner = new Map<string, string>();
  let previous: { version: string; date: string } | undefined;
  releases.forEach((raw: unknown, i) => {
    const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    const { version, date, entries } = r;
    const name = typeof version === "string" ? version : `release ${i + 1}`;
    for (const key of extraKeys(r, RELEASE_KEYS)) say(`${name}: '${key}' is not a release field`);
    if (typeof version !== "string" || !VERSION_RE.test(version)) {
      say(`${name}: version is not <major>.<minor>.<patch> with no leading zero`);
      return;
    }
    if (typeof date !== "string" || !isCalendarDate(date)) {
      say(`${name}: date '${String(date)}' is not a real calendar date`);
      return;
    }
    if (previous) {
      if (compareVersions(version, previous.version) >= 0) {
        say(`${name} is not lower than ${previous.version}, the release listed before it`);
      }
      if (date > previous.date) say(`${name} is dated after ${previous.version}`);
    }
    previous = { version, date };
    if (!Array.isArray(entries) || entries.length === 0) {
      say(`${name}: entries is not a non-empty list`);
      return;
    }
    for (const stem of entries) {
      if (typeof stem !== "string" || !stems.has(stem)) {
        say(`${name}: entry '${String(stem)}' is not a file in changelog/entries/`);
        continue;
      }
      const first = owner.get(stem);
      if (first) say(`${name}: entry '${stem}' is also in ${first}`);
      else owner.set(stem, name);
      // The stem starts with the entry's date; a release holds no change made after it.
      if (stem.slice(0, 10) > date) say(`${name}: entry '${stem}' is dated after the release`);
    }
  });
  return problems;
}

/** A section of the rendered changelog: a release, or the unreleased entries. */
interface Section {
  /** `undefined` for the unreleased entries. */
  readonly release?: ChangelogRelease;
  readonly entries: readonly ChangelogEntry[];
}

/** Entries in kind order (feature, improvement, fix), and within a kind in the order given. */
function inKindOrder(entries: readonly ChangelogEntry[]): ChangelogEntry[] {
  return KIND_ORDER.flatMap((kind) => entries.filter((e) => e.kind === kind));
}

/**
 * The sections to render: the releases in `releases.json` order (newest first), and first, when
 * `unreleased` is set and an entry is in no release, an Unreleased section.
 */
function sections(input: Required<RenderInput>): Section[] {
  const { releases, entries, files, unreleased } = input;
  const stems = entries.map((_, i) => stemOf(files[i] ?? ""));
  const out: Section[] = [];
  if (unreleased) {
    const pendingFiles = new Set(unreleasedFiles(releases, files));
    const pending = entries.filter((_, i) => pendingFiles.has(files[i] ?? ""));
    if (pending.length > 0) out.push({ entries: inKindOrder(pending) });
  }
  for (const release of releases) {
    // In index order (newest first), whatever order releases.json lists them in.
    const held = new Set(release.entries);
    const list = entries.filter((_, i) => held.has(stems[i] ?? ""));
    out.push({ release, entries: inKindOrder(list) });
  }
  return out;
}

const bullet = (item: ChangelogItem) => `- **${item.title}.** ${item.body}`;

function withItems(lead: string, entry: ChangelogEntry): string {
  if (entry.items.length === 0) return lead;
  return `${lead}\n\n${entry.items.map(bullet).join("\n")}`;
}

/** What to render: the releases, the entries newest first with their file names, and options. */
export interface RenderInput {
  readonly releases: readonly ChangelogRelease[];
  readonly entries?: readonly ChangelogEntry[];
  readonly files?: readonly string[];
  /** Adds an `## Unreleased` section for entries in no release (the preview). */
  readonly unreleased?: boolean;
}

function withDefaults(input: RenderInput): Required<RenderInput> {
  return {
    releases: input.releases,
    entries: input.entries ?? CHANGELOG,
    files: input.files ?? CHANGELOG_FILES,
    unreleased: input.unreleased ?? false,
  };
}

/** `CHANGELOG.md`: the file that ships in the npm package. */
export function renderChangelogMd(input: RenderInput): string {
  const out = ["# Changelog", "", "All notable changes to `brainfsm` are documented in this file."];
  for (const section of sections(withDefaults(input))) {
    const { release } = section;
    out.push("", release ? `## ${release.version} - ${release.date}` : "## Unreleased");
    for (const kind of KIND_ORDER) {
      const ofKind = section.entries.filter((e) => e.kind === kind);
      if (ofKind.length === 0) continue;
      // An entry with no items is one bullet; adjacent ones form one list.
      const blocks: string[] = [];
      let bullets: string[] = [];
      for (const entry of ofKind) {
        if (entry.items.length === 0) {
          bullets.push(`- **${entry.title}.** ${entry.summary}`);
          continue;
        }
        if (bullets.length > 0) blocks.push(bullets.join("\n"));
        bullets = [];
        blocks.push(withItems(`**${entry.title}.** ${entry.summary}`, entry));
      }
      if (bullets.length > 0) blocks.push(bullets.join("\n"));
      out.push("", `### ${KIND_LABELS[kind]}`, "", blocks.join("\n\n"));
    }
  }
  return `${out.join("\n")}\n`;
}

/** `docs/changelog.md`: the release history page of the docs. */
export function renderDocsChangelogMd(input: RenderInput): string {
  const out = [
    "# BrainFSM Changelog",
    "",
    "Release history for `brainfsm`. [CHANGELOG.md](../CHANGELOG.md) at the repository root ships in npm tarballs.",
  ];
  for (const section of sections(withDefaults(input))) {
    const { release } = section;
    out.push("", release ? `## ${release.version} (${release.date})` : "## Unreleased");
    for (const entry of section.entries) {
      out.push(
        "",
        withItems(`**${KIND_LABELS[entry.kind]}: ${entry.title}.** ${entry.summary}`, entry),
      );
    }
  }
  return `${out.join("\n")}\n`;
}
