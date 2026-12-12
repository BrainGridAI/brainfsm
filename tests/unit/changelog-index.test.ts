import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  CHANGELOG,
  CHANGELOG_FILES,
  type ChangelogEntry,
  ENTRY_FILE_RE as DATA_ENTRY_FILE_RE,
  entryProblems,
} from "../../changelog/changelog-data.js";
import { GENERATED_CHANGELOG } from "../../changelog/index.generated.js";
import {
  byChars,
  checkIndex,
  ENTRIES_DIR,
  ENTRY_FILE_RE,
  entrySourceProblem,
  generateChangelogIndex,
  INDEX_PATH,
  parseEntryFileName,
  REGENERATE_HINT,
  readEntryFileNames,
  renderIndex,
  sortEntryFiles,
} from "../../scripts/gen-changelog-index.mjs";

/**
 * FSM-6: each changelog entry is its own typed file, and the list of them is GENERATED
 * (gitignored). These tests pin the entry format and the index (Plansmith's changelog-index
 * test, adapted). `changelog.test.ts` pins the rendering, the release and the check.
 *
 * The index checks run on the index's TEXT and on fixture lists, never by importing a possibly
 * stale index: `vitest.config.ts` regenerates the real index before any test loads.
 */

const ROOT = resolve(import.meta.dirname, "..", "..");
const SCRATCH = resolve(ROOT, ".context", "test-changelog-index");
rmSync(SCRATCH, { recursive: true, force: true });
mkdirSync(SCRATCH, { recursive: true });
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

function scratch() {
  const dir = mkdtempSync(join(SCRATCH, "case-"));
  const entriesDir = join(dir, "entries");
  mkdirSync(entriesDir);
  return {
    dir,
    entriesDir,
    indexPath: join(dir, "index.generated.ts"),
    releasesPath: join(dir, "releases.json"),
    outputs: { changelog: join(dir, "CHANGELOG.md"), docs: join(dir, "docs-changelog.md") },
  };
}

const entry = (over: Partial<Record<keyof ChangelogEntry, unknown>> = {}) => ({
  slug: "x",
  kind: "fix",
  title: "Faster",
  date: "2026-12-11",
  summary: "It is faster.",
  items: [],
  ...over,
});

const LOGO = "2026-12-10-01-readme-logo-renders-on-npm.ts";
const logoEntry = entry({
  slug: "readme-logo-renders-on-npm",
  title: "README logo renders on npm",
  date: "2026-12-10",
});

const entrySource = (body: string) =>
  `import type { ChangelogEntry } from "../changelog-data.js";\n\n${body}\n`;

describe("FSM-6 AC1: an entry that disagrees with its name or the format fails the check run", () => {
  const cases: ReadonlyArray<readonly [string, string, unknown, RegExp]> = [
    [
      "1",
      "2026-12-11-01-x.ts",
      entry({ date: "2026-12-12" }),
      /date '2026-12-12' is not the file name's/,
    ],
    ["2", "2026-12-11-01-x.ts", entry({ slug: "y" }), /slug 'y' is not the file name's 'x'/],
    [
      "3",
      "2026-12-11-01-readme-logo-renders-on-npm.ts",
      entry({ slug: "readme-logo-renders-on-npm" }),
      /slug 'readme-logo-renders-on-npm' is also the slug of 2026-12-10-01/,
    ],
    ["4", "2026-12-11-01-x.ts", entry({ title: "Faster." }), /title ends with a period/],
    ["5", "2026-12-11-01-x.ts", entry({ kind: "breaking" }), /kind 'breaking' is not one of/],
    ["6", "2026-12-11-01-x.ts", entry({ summary: "" }), /summary is empty/],
    [
      "7",
      "2026-02-31-01-x.ts",
      entry({ date: "2026-02-31" }),
      /'2026-02-31' is not a real calendar date/,
    ],
    [
      "8",
      "2026-12-11-01-x.ts",
      entry({ summary: "One.\n\n## 0.2.0" }),
      /summary spans more than one line/,
    ],
    ["11", "2026-12-11-01-x.ts", entry({ summary: "   " }), /summary is empty/],
    ["12", "2026-12-11-01-x.ts", entry({ summary: 42 }), /summary is not a string/],
  ];

  it.each(cases)("FSM-6 AC1.%s: %s is refused and named", (_id, file, bad, fault) => {
    const problems = entryProblems([logoEntry, bad], [LOGO, file]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`changelog entry ${file}:`);
    expect(problems[0]).toMatch(fault);
  });

  it("FSM-6 AC1: an item title that ends with a period is refused and named", () => {
    const file = "2026-12-11-01-x.ts";
    const problems = entryProblems(
      [logoEntry, entry({ items: [{ title: "Two.", body: "B." }] })],
      [LOGO, file],
    );
    expect(problems).toEqual([expect.stringContaining(`changelog entry ${file}:`)]);
    expect(problems[0]).toMatch(/item 1 title ends with a period/);
  });

  it("FSM-6 AC1: an unknown field, such as version, is refused and named", () => {
    const file = "2026-12-11-01-x.ts";
    const problems = entryProblems(
      [logoEntry, { ...entry(), version: "1.0.0", items: [{ title: "T", body: "B.", url: "u" }] }],
      [LOGO, file],
    );
    expect(problems).toEqual([
      expect.stringContaining(`${file}: 'version' is not an entry field`),
      expect.stringContaining(`${file}: item 1: 'url' is not an item field`),
    ]);
  });

  it("FSM-6 AC1: `satisfies ChangelogEntry` on another object than the default export is refused", () => {
    const text = entrySource(
      `export default {\n  slug: "x",\n} as const;\n\nconst other = {\n} satisfies ChangelogEntry;`,
    );
    expect(entrySourceProblem(text)).toMatch(/satisfies ChangelogEntry/);
  });

  it("FSM-6 AC1: the generator and the entry checks use one file-name pattern", () => {
    expect(DATA_ENTRY_FILE_RE.source).toBe(ENTRY_FILE_RE.source);
    expect(DATA_ENTRY_FILE_RE.flags).toBe(ENTRY_FILE_RE.flags);
  });

  it("FSM-6 AC1: a sparse items list is refused, not skipped", () => {
    const file = "2026-12-11-01-x.ts";
    const problems = entryProblems([logoEntry, { ...entry(), items: new Array(1) }], [LOGO, file]);
    expect(problems).toEqual([expect.stringContaining(`${file}: item 1 is missing`)]);
    const huge = entryProblems([{ ...entry(), items: new Array(100_000_000) }], [file]);
    expect(huge).toEqual([expect.stringContaining("item 1 is missing")]);
  });

  it("FSM-6 AC1: the source check reads code, not strings, comments or CRLF line ends", () => {
    const valid = entrySource(`export default {\n  slug: "x",\n} satisfies ChangelogEntry;`);
    expect(entrySourceProblem(valid)).toBeNull();
    expect(entrySourceProblem(valid.replace(/\n/g, "\r\n"))).toBeNull();
    const template = entrySource(
      "export default {\n  summary: `\n} satisfies ChangelogEntry;\n`.trim(),\n} as const;",
    );
    expect(entrySourceProblem(template)).toMatch(/satisfies ChangelogEntry/);
    const slashStar = entrySource(
      `const a = "/*";\nexport default {\n  title: "a } b",\n} satisfies ChangelogEntry;\nconst b = "*/";`,
    );
    expect(entrySourceProblem(slashStar)).toBeNull();
    const regexTick = entrySource(
      'export default {\n  summary: "abc".replace(/[`]/g, "") + `\n} satisfies ChangelogEntry;\n`.trim(),\n} as const;',
    );
    expect(entrySourceProblem(regexTick)).toMatch(/satisfies ChangelogEntry/);
    const regexBrace = entrySource(
      'export default {\n  summary: "OK}".replace(/[}]/g, ""),\n} satisfies ChangelogEntry;',
    );
    expect(entrySourceProblem(regexBrace)).toBeNull();
    const twoDefaults = entrySource(
      "export default {\n} satisfies ChangelogEntry;\nexport { a as default };",
    );
    expect(entrySourceProblem(twoDefaults)).toMatch(/one `export default \{` line/);
    const namespaceDefault = entrySource(
      'export default {\n} satisfies ChangelogEntry;\nexport * as default from "./other.js";',
    );
    expect(entrySourceProblem(namespaceDefault)).toMatch(/one `export default \{` line/);
  });

  it("FSM-6 AC1.9: an entry with no `satisfies ChangelogEntry` is refused", () => {
    const text = entrySource(`export default {\n  slug: "x",\n};`);
    expect(entrySourceProblem(text)).toMatch(
      /must be an object literal that ends with `\} satisfies ChangelogEntry;`/,
    );
  });

  it("FSM-6 AC1.10: `satisfies ChangelogEntry` only inside a comment is refused", () => {
    const text = entrySource(
      `/*\nexport default {\n} satisfies ChangelogEntry;\n*/\nexport default {\n  slug: "x",\n};`,
    );
    expect(entrySourceProblem(text)).toMatch(/satisfies ChangelogEntry/);
  });

  it("FSM-6 AC1: a well-formed entry and its source pass; `<nn>` 00 is allowed", () => {
    expect(entryProblems([logoEntry, entry()], [LOGO, "2026-12-11-00-x.ts"])).toEqual([]);
    expect(
      entrySourceProblem(
        entrySource(`export default {\n  slug: "x",\n} satisfies ChangelogEntry;`),
      ),
    ).toBeNull();
  });

  it("FSM-6 AC1: every entry in changelog/entries/ passes, and its source has the typed default export", () => {
    const files = readEntryFileNames();
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(f, f).toMatch(ENTRY_FILE_RE);
    expect(CHANGELOG_FILES).toEqual(sortEntryFiles(files));
    expect(entryProblems(CHANGELOG, CHANGELOG_FILES)).toEqual([]);
    for (const f of files) {
      expect(entrySourceProblem(readFileSync(join(ENTRIES_DIR, f), "utf8")), f).toBeNull();
    }
  });
});

describe("FSM-6 AC2: the index lists every entry in newest-first order", () => {
  it("FSM-6 AC2.1: date descending, then the higher `<nn>`, then slug ascending", () => {
    expect(
      sortEntryFiles([
        "2026-09-01-01-b-tie.ts",
        "2026-09-01-01-a-tie.ts",
        "2026-09-01-02-top.ts",
        "2026-08-14-03-x.ts",
      ]),
    ).toEqual([
      "2026-09-01-02-top.ts",
      "2026-09-01-01-a-tie.ts",
      "2026-09-01-01-b-tie.ts",
      "2026-08-14-03-x.ts",
    ]);
  });

  it("FSM-6 AC2.2: a slug tie breaks in plain character order, the same on every machine", () => {
    expect(sortEntryFiles(["2026-09-01-01-ab.ts", "2026-09-01-01-a-z.ts"])).toEqual([
      "2026-09-01-01-a-z.ts",
      "2026-09-01-01-ab.ts",
    ]);
    // `B` before `a` is character order, which no locale collation gives.
    expect(["a", "B"].sort(byChars)).toEqual(["B", "a"]);
  });

  const body = (slug: string) =>
    entrySource(`export default {\n  slug: "${slug}",\n} satisfies ChangelogEntry;`);

  it("FSM-6 AC2.3: strict (the npm scripts) throws on a misnamed file and names it", () => {
    const paths = scratch();
    writeFileSync(join(paths.entriesDir, "2026-09-01-01-one.ts"), body("one"));
    writeFileSync(join(paths.entriesDir, "bad_name.ts"), body("bad"));
    expect(() => generateChangelogIndex(paths)).toThrow(/bad_name\.ts/);
    expect(() => sortEntryFiles(["2026-9-22-01-x.ts"])).toThrow(/<YYYY-MM-DD>-<nn>-<slug>\.ts/);
  });

  it("FSM-6 AC2.4: lenient (vitest.config.ts) skips a misnamed file and warns once", () => {
    const paths = scratch();
    writeFileSync(join(paths.entriesDir, "2026-09-01-01-one.ts"), body("one"));
    writeFileSync(join(paths.entriesDir, "bad_name.ts"), body("bad"));
    const warnings: string[] = [];
    expect(
      generateChangelogIndex({ ...paths, lenient: true, warn: (m: string) => warnings.push(m) }),
    ).toBe(true);
    expect(warnings).toEqual([expect.stringContaining("bad_name.ts")]);
    const text = readFileSync(paths.indexPath, "utf8");
    expect(text).toContain('import e0 from "./entries/2026-09-01-01-one.js";');
    expect(text).not.toContain("bad_name");
  });

  it("FSM-6 AC2.5: an unchanged run returns false and leaves the file's mtime alone", () => {
    const paths = scratch();
    writeFileSync(join(paths.entriesDir, "2026-09-01-01-one.ts"), body("one"));
    writeFileSync(join(paths.entriesDir, ".DS_Store"), "");
    mkdirSync(join(paths.entriesDir, "2026-09-01-02-a-folder.ts"));
    symlinkSync(
      join(paths.entriesDir, "2026-09-01-01-one.ts"),
      join(paths.entriesDir, "2026-09-01-03-link.ts"),
    );
    expect(generateChangelogIndex(paths)).toBe(true);
    const before = statSync(paths.indexPath);
    expect(generateChangelogIndex(paths)).toBe(false);
    // A rewrite renames a temp file over the index, which gives it a new inode.
    expect(statSync(paths.indexPath).ino).toBe(before.ino);
    expect(statSync(paths.indexPath).mtimeMs).toBe(before.mtimeMs);
    expect(readEntryFileNames(paths.entriesDir)).toEqual(["2026-09-01-01-one.ts"]);
    expect(readFileSync(paths.indexPath, "utf8")).not.toContain("link");
  });

  const A = "2026-09-23-02-a.ts";
  const B = "2026-09-23-01-b.ts";
  const C = "2026-09-22-01-c.ts";

  it("FSM-6 AC2.6: checkIndex refuses a missing, extra, repeated or reordered entry, and a reordered file list", () => {
    const good = renderIndex([A, B, C]);
    expect(checkIndex([C, A, B], good)).toEqual([]);
    expect(checkIndex([A, B, C], renderIndex([A, C]))).toEqual([
      expect.stringContaining(`${B} is missing from the index`),
    ]);
    expect(checkIndex([A, C], good)).toEqual([
      expect.stringContaining(`lists ${B}, which no longer exists`),
    ]);
    expect(checkIndex([A, B, C], renderIndex([A, A, B, C]))).toEqual([
      expect.stringContaining(`lists ${A} more than once`),
    ]);
    expect(checkIndex([A, B, C], good.replace("[e0, e1, e2]", "[e1, e0, e2]"))).toEqual([
      expect.stringContaining("not in newest-first order"),
    ]);
    const filesReordered = good.replace(`["${A}", "${B}"`, `["${B}", "${A}"`);
    expect(filesReordered).not.toBe(good);
    expect(checkIndex([A, B, C], filesReordered)).toEqual([
      expect.stringContaining("GENERATED_CHANGELOG_FILES does not name its entries in order"),
    ]);
    expect(checkIndex([A, B, C], renderIndex([A, C]))[0]).toContain(REGENERATE_HINT);
  });

  it("FSM-6 AC2.7: no entries folder is an empty changelog, never a crash", () => {
    const paths = scratch();
    rmSync(paths.entriesDir, { recursive: true });
    expect(generateChangelogIndex(paths)).toBe(true);
    const text = readFileSync(paths.indexPath, "utf8");
    expect(text).toContain("GENERATED_CHANGELOG: readonly ChangelogEntry[] = [];");
    expect(text).toContain("GENERATED_CHANGELOG_FILES: readonly string[] = [];");
  });

  it("FSM-6 AC2: the index on disk is current, and changelog-data.ts holds no entry of its own", () => {
    expect(checkIndex(readEntryFileNames(), readFileSync(INDEX_PATH, "utf8"))).toEqual([]);
    expect(CHANGELOG).toBe(GENERATED_CHANGELOG);
    const source = readFileSync(join(ROOT, "changelog", "changelog-data.ts"), "utf8");
    expect(source).not.toMatch(/\bslug:\s*["']/);
    for (const name of readEntryFileNames()) expect(parseEntryFileName(name), name).not.toBeNull();
  });
});
