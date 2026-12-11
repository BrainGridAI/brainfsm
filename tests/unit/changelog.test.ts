import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  type ChangelogEntry,
  type ChangelogRelease,
  entryProblems,
  releaseProblems,
  renderChangelogMd,
  renderDocsChangelogMd,
} from "../../changelog/changelog-data.js";
import {
  check,
  checkRelease,
  formatReleases,
  preview,
  RELEASES_PATH,
  readReleases,
  release,
} from "../../scripts/changelog.mjs";
import {
  entrySourceProblem,
  readTrackedForGuard,
  sharedChangelogProblems,
} from "../../scripts/gen-changelog-index.mjs";

/**
 * FSM-6: the committed `CHANGELOG.md` and `docs/changelog.md` are rendered from RELEASED entries
 * only, so a pull request that adds an entry never touches them; `pnpm changelog release` is the
 * one step that changes them, and `pnpm changelog check` refuses a hand edit or a hand-kept
 * changelog. `changelog-index.test.ts` pins the entry format and the index.
 */

const ROOT = resolve(import.meta.dirname, "..", "..");
const SCRATCH = resolve(ROOT, ".context", "test-changelog");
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

const LOGO_STEM = "2026-12-10-01-readme-logo-renders-on-npm";

describe("FSM-6 AC3: the guard refuses a tracked hand-kept changelog file", () => {
  const md = (path: string, text: string) => ({ path, mode: "100644", text });
  const file = (path: string, mode = "100644") => ({ path, mode });
  const cases: ReadonlyArray<
    readonly [string, { path: string; mode: string; text?: string }[], string | null]
  > = [
    ["1", [file("README.md"), file("changelog/entries/2026-12-10-01-a.ts")], null],
    ["2", [md("CHANGELOG.md", "# Changelog\n\n## 0.1.2 - 2026-12-12\n")], null],
    ["3", [md("docs/changelog.md", "# BrainFSM Changelog\n\n## 0.1.2 (2026-12-12)\n")], null],
    ["4", [file("café/HISTORY.md")], "café/HISTORY.md"],
    ["5", [file("docs/release-notes.md")], "docs/release-notes.md"],
    ["6", [md("changelog/README.md", "# Notes\n\n## 0.1.2 - 2026-12-12\n")], "changelog/README.md"],
    ["7", [md("changelog/README.md", "# Changelog entries\n\nSee entries.\n")], null],
    ["8", [md("changelog/README.md", "# Example\n\n```md\n## 0.1.2\n```\n")], null],
    ["9", [md("docs/a.md", "# A\n\n~~~~\n## 0.1.2\n~~~~\n")], null],
    ["10", [md("docs/a.md", "# A\n\n   ## 0.1.2\n")], "docs/a.md"],
    ["11", [md("docs/a.md", "# A\n\n0.1.2\n---\n")], "docs/a.md"],
    ["12", [md("docs/release-history.md", "# H\n\n## Release 0.1.2\n")], "docs/release-history.md"],
    ["13", [md("docs/comparison.md", "### 2. `xstate` v5 (`5.33.5`)\n")], null],
    ["14", [md("docs/history-notes.md", "## [0.1.2]\n")], "docs/history-notes.md"],
    ["15", [md("docs/notes.md", "## Unreleased\n")], "docs/notes.md"],
    [
      "16",
      [file("changelog/entries/2026-12-10-01-a.ts", "120000")],
      "changelog/entries/2026-12-10-01-a.ts",
    ],
    [
      "17",
      [file("changelog/entries/archive/2026-12-10-01-a.ts")],
      "changelog/entries/archive/2026-12-10-01-a.ts",
    ],
    ["18", [file("changelog/entries/notes.md")], "changelog/entries/notes.md"],
    ["19", [file("changelog/index.generated.ts")], "changelog/index.generated.ts"],
  ];

  it.each(cases)("FSM-6 AC3.%s: the guard reads %j", (_id, tracked, refused) => {
    const problems = sharedChangelogProblems(tracked);
    if (refused === null) {
      expect(problems).toEqual([]);
    } else {
      expect(problems).toEqual([expect.stringContaining(`${refused}: `)]);
      expect(problems[0]).toContain("Add a file to changelog/entries/ instead");
    }
  });

  it("FSM-6 AC3: a changelog name with no extension is refused, and the tools are not", () => {
    expect(sharedChangelogProblems([file("NEWS")])).toEqual([expect.stringContaining("NEWS: ")]);
    expect(
      sharedChangelogProblems([file("changelog/releases.json"), file("scripts/changelog.mjs")]),
    ).toEqual([]);
  });

  it("FSM-6 AC3: the guard reads git's tracked text, and a tracked file deleted from disk passes", () => {
    const dir = mkdtempSync(join(SCRATCH, "git-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    git("init", "-q");
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs", "notes.md"), "# Notes\n\n## 0.1.2 - 2026-12-12\n");
    writeFileSync(join(dir, "docs", "gone.md"), "# Gone\n\n## 0.1.2 - 2026-12-12\n");
    git("add", "docs");
    rmSync(join(dir, "docs", "gone.md"));
    const tracked = readTrackedForGuard(dir);
    expect(tracked.map((t) => t.path).sort()).toEqual(["docs/gone.md", "docs/notes.md"]);
    expect(tracked.find((t) => t.path === "docs/gone.md")?.text).toBeUndefined();
    expect(sharedChangelogProblems(tracked)).toEqual([expect.stringContaining("docs/notes.md: ")]);
  });
});

describe("FSM-6 AC4: the repository as committed passes `pnpm changelog check`", () => {
  it("FSM-6 AC4: no problem in the entries, releases.json, the two files or the tracked paths", async () => {
    const tracked = readTrackedForGuard();
    expect(tracked.some((t: { path: string }) => t.path === "package.json")).toBe(true);
    expect(await check()).toEqual([]);
  });

  it("FSM-6 AC4: a hand edit of CHANGELOG.md, and a tracked HISTORY.md, are refused by name", async () => {
    const paths = scratch();
    copyFileSync(RELEASES_PATH, paths.releasesPath);
    copyFileSync(join(ROOT, "docs", "changelog.md"), paths.outputs.docs);
    writeFileSync(
      paths.outputs.changelog,
      readFileSync(join(ROOT, "CHANGELOG.md"), "utf8").replace(
        "## 0.1.1 - 2026-12-10",
        "## 0.1.2 - 2026-12-12\n\n### Fix\n\n- **Hand edit.** Added by hand.\n\n## 0.1.1 - 2026-12-10",
      ),
    );
    const problems = await check({
      outputs: paths.outputs,
      releasesPath: paths.releasesPath,
      tracked: [{ path: "HISTORY.md", mode: "100644", text: undefined }],
    });
    expect(problems).toEqual([expect.stringContaining("HISTORY.md: is a hand-kept changelog")]);
    const edited = await check({
      outputs: paths.outputs,
      releasesPath: paths.releasesPath,
      tracked: [],
    });
    expect(edited).toEqual([expect.stringContaining("CHANGELOG.md: differs from what")]);
  });
});

const fixture = (over: Partial<ChangelogEntry>): ChangelogEntry =>
  entry(over as Partial<Record<keyof ChangelogEntry, unknown>>) as ChangelogEntry;

describe("FSM-6 AC5: the entries of today render the baseline files byte for byte", () => {
  // CHANGELOG.md and docs/changelog.md at origin/dev a50e1c5, before they became generated.
  // Editing either entry changes this text in the same pull request.
  const BASE_CHANGELOG = `# Changelog

All notable changes to \`brainfsm\` are documented in this file.

## 0.1.1 - 2026-12-10

### Fix

- **README logo renders on npm.** The package now ships \`docs/assets/logo.png\` and \`docs/assets/logo.svg\`, and the README loads the logo from the published package, so it shows on npmjs.com and GitHub.

## 0.1.0 - 2026-12-06

### Feature

**Define, verify, and run fast TypeScript state machines with \`brainfsm\`.** Install \`@braingrid/brainfsm\` from npm (\`0\` runtime dependencies, \`2,324\` B tree-shaken gzip, \`3,065\` B bundled ESM closure, \`3,067\` B \`dist/\` closure, budget \`<= 3,072\` B) to run one pure state machine across React client components, Edge handlers, and backend services while keeping database queries in your own app adapter.

- **Constant-time transitions with conditional branch arrays.** Declare initial and terminal states, shared multi-state edges, typed event payloads, and ordered guarded branches with \`defineMachine\`, resolved through a flat integer table with frozen pre-built results.
- **Atomic Compare-And-Set runner and post-commit effects.** Plug Prisma, Supabase, Drizzle, \`pg\`, or \`node:sqlite\` into \`@braingrid/brainfsm/runner\` (\`load\` and \`compareAndSet\`) to check ownership fences before writes, run compile-time-checked effects only after the write commits, and stage multi-machine transactions with \`deferEffects\`.
- **Static trap-state checks and Mermaid diagrams.** Catch unreachable states, dead-end trap states, shadowed guards, and missing or leaky log correlation in CI with \`@braingrid/brainfsm/testing\`, and export valid \`stateDiagram-v2\` charts from live code with \`@braingrid/brainfsm/mermaid\`.
`;
  const BASE_DOCS = `# BrainFSM Changelog

Release history for \`brainfsm\`. [CHANGELOG.md](../CHANGELOG.md) at the repository root ships in npm tarballs.

## 0.1.1 (2026-12-10)

**Fix: README logo renders on npm.** The package now ships \`docs/assets/logo.png\` and \`docs/assets/logo.svg\`, and the README loads the logo from the published package, so it shows on npmjs.com and GitHub.

## 0.1.0 (2026-12-06)

**Feature: Define, verify, and run fast TypeScript state machines with \`brainfsm\`.** Install \`@braingrid/brainfsm\` from npm (\`0\` runtime dependencies, \`2,324\` B tree-shaken gzip, \`3,065\` B bundled ESM closure, \`3,067\` B \`dist/\` closure, budget \`<= 3,072\` B) to run one pure state machine across React client components, Edge handlers, and backend services while keeping database queries in your own app adapter.

- **Constant-time transitions with conditional branch arrays.** Declare initial and terminal states, shared multi-state edges, typed event payloads, and ordered guarded branches with \`defineMachine\`, resolved through a flat integer table with frozen pre-built results.
- **Atomic Compare-And-Set runner and post-commit effects.** Plug Prisma, Supabase, Drizzle, \`pg\`, or \`node:sqlite\` into \`@braingrid/brainfsm/runner\` (\`load\` and \`compareAndSet\`) to check ownership fences before writes, run compile-time-checked effects only after the write commits, and stage multi-machine transactions with \`deferEffects\`.
- **Static trap-state checks and Mermaid diagrams.** Catch unreachable states, dead-end trap states, shadowed guards, and missing or leaky log correlation in CI with \`@braingrid/brainfsm/testing\`, and export valid \`stateDiagram-v2\` charts from live code with \`@braingrid/brainfsm/mermaid\`.
`;
  const released = (readReleases() as ChangelogRelease[]).filter((r) =>
    ["0.1.1", "0.1.0"].includes(r.version),
  );

  it("FSM-6 AC5.1: CHANGELOG.md", () => {
    expect(released).toHaveLength(2);
    expect(renderChangelogMd({ releases: released })).toBe(BASE_CHANGELOG);
  });

  it("FSM-6 AC5.2: docs/changelog.md", () => {
    expect(released).toHaveLength(2);
    expect(renderDocsChangelogMd({ releases: released })).toBe(BASE_DOCS);
  });
});

describe("FSM-6 AC6: releases render newest first, kinds in order, unreleased only in the preview", () => {
  const two = [
    { title: "One", body: "First item." },
    { title: "Two", body: "Second item." },
  ];
  // Newest first, as the generated index holds them.
  const pairs: Array<[string, ChangelogEntry]> = [
    [
      "2026-12-13-01-u.ts",
      fixture({ slug: "u", date: "2026-12-13", kind: "improvement", title: "U" }),
    ],
    ["2026-12-12-03-c.ts", fixture({ slug: "c", date: "2026-12-12", kind: "fix", title: "C" })],
    [
      "2026-12-12-02-a.ts",
      fixture({ slug: "a", date: "2026-12-12", kind: "feature", title: "A", items: two }),
    ],
    ["2026-12-12-01-b.ts", fixture({ slug: "b", date: "2026-12-12", kind: "fix", title: "B" })],
    ["2026-12-11-02-f.ts", fixture({ slug: "f", date: "2026-12-11", kind: "feature", title: "F" })],
    [
      "2026-12-11-01-d.ts",
      fixture({ slug: "d", date: "2026-12-11", kind: "improvement", title: "D" }),
    ],
    ["2026-12-01-01-e.ts", fixture({ slug: "e", date: "2026-12-01", kind: "fix", title: "E" })],
  ];
  const files = pairs.map(([f]) => f);
  const entries = pairs.map(([, e]) => e);
  const releases: ChangelogRelease[] = [
    {
      version: "0.10.0",
      date: "2026-12-12",
      entries: ["2026-12-12-01-b", "2026-12-12-02-a", "2026-12-12-03-c"],
    },
    {
      version: "0.9.0",
      date: "2026-12-11",
      entries: ["2026-12-11-01-d", "2026-12-01-01-e", "2026-12-11-02-f"],
    },
  ];

  it("FSM-6 AC6.1: CHANGELOG.md groups by release and kind, and leaves the unreleased entry out", () => {
    expect(releaseProblems(releases, files)).toEqual([]);
    const md = renderChangelogMd({ releases, entries, files });
    expect(md.split("\n").filter((l) => /^#{2,3} /.test(l))).toEqual([
      "## 0.10.0 - 2026-12-12",
      "### Feature",
      "### Fix",
      "## 0.9.0 - 2026-12-11",
      "### Feature",
      "### Improvement",
      "### Fix",
    ]);
    expect(md).toContain(
      "**A.** It is faster.\n\n- **One.** First item.\n- **Two.** Second item.\n\n### Fix\n\n- **C.** It is faster.\n- **B.** It is faster.\n",
    );
    expect(md).not.toContain("**U.**");
  });

  it("FSM-6 AC6.2: docs/changelog.md has the same order with the kind in each lead", () => {
    const docs = renderDocsChangelogMd({ releases, entries, files });
    const leads = docs
      .split("\n")
      .filter((l) => l.startsWith("## ") || l.startsWith("**"))
      .map((l) => (l.startsWith("## ") ? l : l.slice(0, l.indexOf(".**") + 3)));
    expect(leads).toEqual([
      "## 0.10.0 (2026-12-12)",
      "**Feature: A.**",
      "**Fix: C.**",
      "**Fix: B.**",
      "## 0.9.0 (2026-12-11)",
      "**Feature: F.**",
      "**Improvement: D.**",
      "**Fix: E.**",
    ]);
  });

  it("FSM-6 AC6.3: the preview puts an Unreleased section first", () => {
    const md = renderChangelogMd({ releases, entries, files, unreleased: true });
    expect(
      md
        .split("\n")
        .filter((l) => /^#{2,3} /.test(l))
        .slice(0, 3),
    ).toEqual(["## Unreleased", "### Improvement", "## 0.10.0 - 2026-12-12"]);
    expect(md).toContain("- **U.** It is faster.");
  });

  it("FSM-6 AC6.4: releases.json must list releases newest first, by exact version", () => {
    const one = (version: string, date: string, stem: string): ChangelogRelease => ({
      version,
      date,
      entries: [stem],
    });
    const f = ["2026-12-01-01-e.ts", "2026-12-11-01-d.ts"];
    expect(
      releaseProblems(
        [
          one("9007199254740993.0.0", "2026-12-11", "2026-12-11-01-d"),
          one("9007199254740992.0.0", "2026-12-01", "2026-12-01-01-e"),
        ],
        f,
      ),
    ).toEqual([]);
    expect(
      releaseProblems(
        [
          one("9007199254740992.0.0", "2026-12-11", "2026-12-11-01-d"),
          one("9007199254740993.0.0", "2026-12-01", "2026-12-01-01-e"),
        ],
        f,
      ),
    ).toEqual([
      expect.stringContaining("9007199254740993.0.0 is not lower than 9007199254740992.0.0"),
    ]);
    expect(releaseProblems([one("0.01.0", "2026-12-11", "2026-12-11-01-d")], f)).toEqual([
      expect.stringContaining("0.01.0: version is not"),
    ]);
    expect(releaseProblems([one("0.1.0", "2026-02-30", "2026-12-11-01-d")], f)).toEqual([
      expect.stringContaining("date '2026-02-30' is not a real calendar date"),
    ]);
    expect(releaseProblems([one("0.1.0", "2026-12-11", "2026-12-11-01-gone")], f)).toEqual([
      expect.stringContaining("entry '2026-12-11-01-gone' is not a file"),
    ]);
    expect(
      releaseProblems(
        [
          one("0.2.0", "2026-12-11", "2026-12-11-01-d"),
          one("0.1.0", "2026-12-01", "2026-12-11-01-d"),
        ],
        f,
      ),
    ).toEqual([expect.stringContaining("entry '2026-12-11-01-d' is also in 0.2.0")]);
  });
});

describe("FSM-6 AC7: `pnpm changelog release` moves the unreleased entries into a release", () => {
  /** A releases.json without 0.1.1, so the 0.1.1 entry is unreleased again. */
  function before011() {
    const paths = scratch();
    const all = readReleases() as ChangelogRelease[];
    writeFileSync(paths.releasesPath, formatReleases(all.filter((r) => r.version !== "0.1.1")));
    return paths;
  }

  it("FSM-6 AC7.1: releasing 0.1.1 again rebuilds today's three files byte for byte", async () => {
    const paths = before011();
    const r = await release("0.1.1", {
      date: "2026-12-10",
      outputs: paths.outputs,
      releasesPath: paths.releasesPath,
      packageVersion: "0.1.1",
    });
    expect(r.entries).toEqual([LOGO_STEM]);
    expect(readFileSync(paths.outputs.changelog, "utf8")).toBe(
      readFileSync(join(ROOT, "CHANGELOG.md"), "utf8"),
    );
    expect(readFileSync(paths.outputs.docs, "utf8")).toBe(
      readFileSync(join(ROOT, "docs", "changelog.md"), "utf8"),
    );
    expect(readFileSync(paths.releasesPath, "utf8")).toBe(readFileSync(RELEASES_PATH, "utf8"));
  });

  it("FSM-6 AC6: the preview shows the unreleased entry under Unreleased", async () => {
    const paths = before011();
    const text = await preview({ releasesPath: paths.releasesPath });
    expect(text).toMatch(/^## Unreleased\n\n### Fix\n\n- \*\*README logo renders on npm\.\*\*/m);
  });

  it.each([
    ["2", "0.1.0", "2026-12-10", "0.1.0", /is not above the newest release 0\.1\.0/],
    ["3", "0.1.1", "2026-12-10", "0.1.2", /is not package\.json's version 0\.1\.2/],
    ["4", "0.1.1", "2026-12-32", "0.1.1", /is not a calendar day/],
    ["5", "0.1.1", "2026-12-01", "0.1.1", /is before 0\.1\.0's 2026-12-06/],
    ["6", "v0.1.1", "2026-12-10", "0.1.1", /is not <major>\.<minor>\.<patch>/],
  ])("FSM-6 AC7.%s: release %s dated %s (package.json %s) is refused and writes nothing", async (_id, version, date, pkg, fault) => {
    const paths = before011();
    const releasesBefore = readFileSync(paths.releasesPath, "utf8");
    await expect(
      release(version, {
        date,
        outputs: paths.outputs,
        releasesPath: paths.releasesPath,
        packageVersion: pkg,
      }),
    ).rejects.toThrow(fault);
    expect(readFileSync(paths.releasesPath, "utf8")).toBe(releasesBefore);
    expect(() => statSync(paths.outputs.changelog)).toThrow();
  });

  it("FSM-6 AC7: a release with every entry already released is refused", async () => {
    const paths = scratch();
    copyFileSync(RELEASES_PATH, paths.releasesPath);
    await expect(
      release("0.1.2", {
        date: "2026-12-12",
        outputs: paths.outputs,
        releasesPath: paths.releasesPath,
        packageVersion: "0.1.2",
      }),
    ).rejects.toThrow(/holds no entry/);
  });

  it("FSM-6 AC7: check-release passes the newest release's tag and refuses another", async () => {
    expect(await checkRelease("v0.1.1", { packageVersion: "0.1.1" })).toEqual([]);
    expect(await checkRelease("0.1.1", { packageVersion: "0.1.1" })).toEqual([]);
    expect(await checkRelease("v0.1.2", { packageVersion: "0.1.2" })).toEqual([
      expect.stringContaining("the newest release is 0.1.1, not 0.1.2"),
    ]);
  });

  it("FSM-6 AC7: package.json, the release workflow and vitest.config.ts run the changelog tools", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
      files: string[];
    };
    expect(pkg.scripts.changelog).toBe("node scripts/changelog.mjs");
    expect(pkg.scripts["gen:changelog"]).toBe("node scripts/gen-changelog-index.mjs");
    expect(pkg.scripts["type-check"]).toMatch(/^node scripts\/gen-changelog-index\.mjs && /);
    expect(pkg.files).toContain("CHANGELOG.md");
    const releaseYml = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8");
    expect(releaseYml).toMatch(/node scripts\/changelog\.mjs check-release "\$TAG"/);
    const checksYml = readFileSync(join(ROOT, ".github", "workflows", "checks.yml"), "utf8");
    expect(checksYml).toContain("- run: pnpm changelog check");
    const config = readFileSync(join(ROOT, "vitest.config.ts"), "utf8");
    expect(config).toMatch(/^generateChangelogIndex\(\{ lenient: true \}\);$/m);
  });
});

describe("FSM-6 AC8: the docs name the entry format and the links resolve", () => {
  const guide = readFileSync(join(ROOT, "changelog", "README.md"), "utf8");
  const example = /```ts\n([\s\S]*?)```/.exec(guide)?.[1] ?? "";

  it("FSM-6 AC8.1: changelog/README.md, CLAUDE.md and README.md agree", () => {
    expect(guide).toContain("changelog/entries/<YYYY-MM-DD>-<nn>-<slug>.ts");
    expect(entrySourceProblem(example)).toBeNull();
    for (const kind of ["`feature`", "`improvement`", "`fix`"]) expect(guide).toContain(kind);
    expect(guide).toMatch(/`<nn>` is two digits: take the next free number for that date/);
    expect(guide).toContain("Never edit `CHANGELOG.md` or `docs/changelog.md`");
    expect(guide).toContain("pnpm changelog preview");
    expect(guide).toContain("pnpm changelog release <version>");
    expect(guide).toMatch(/internal-only change gets no entry/i);

    const claude = readFileSync(join(ROOT, "CLAUDE.md"), "utf8");
    expect(claude).toContain("[changelog/README.md](changelog/README.md)");
    expect(claude).toMatch(/^\| changelog-index \|/m);

    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    expect(readme).toContain("[Changelog](./CHANGELOG.md)");
  });

  it("FSM-6 AC8.2: the example entry in the guide passes the entry checks of R1", () => {
    const start = example.indexOf("export default {") + "export default ".length;
    const objectText = example.slice(start, example.lastIndexOf("} satisfies") + 1);
    const parsed = Function(`"use strict"; return (${objectText});`)() as ChangelogEntry;
    expect(entryProblems([parsed], [`${parsed.date}-01-${parsed.slug}.ts`])).toEqual([]);
  });
});
