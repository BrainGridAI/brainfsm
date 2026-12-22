import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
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
  generate,
  parseReleaseArgs,
  preview,
  RELEASES_PATH,
  readReleases,
  release,
} from "../../scripts/changelog.mjs";
import {
  entrySourceProblem,
  gitEnvFor,
  hasReleaseHeading,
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
const DEFINE_STEM = "2026-12-06-01-define-verify-and-run-state-machines";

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
      // Each refusal says what to do next, and points to the guide.
      expect(problems[0]).toMatch(/\. [A-Z].* \(changelog\/README\.md\)$/);
    }
  });

  it("FSM-6 AC3: a changelog name with no extension is refused, and the tools are not", () => {
    expect(sharedChangelogProblems([file("NEWS")])).toEqual([expect.stringContaining("NEWS: ")]);
    expect(
      sharedChangelogProblems([file("changelog/releases.json"), file("scripts/changelog.mjs")]),
    ).toEqual([]);
  });

  it("FSM-6 AC3: a git hook's GIT_DIR never points the guard at another repository", () => {
    const dir = mkdtempSync(join(SCRATCH, "git-"));
    execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "pipe", env: gitEnvFor() });
    writeFileSync(join(dir, "a.md"), "# A\n");
    execFileSync("git", ["add", "a.md"], { cwd: dir, stdio: "pipe", env: gitEnvFor() });
    const hookEnv = { ...process.env, GIT_DIR: join(ROOT, ".git"), GIT_INDEX_FILE: "/nowhere" };
    expect(gitEnvFor(hookEnv).GIT_DIR).toBeUndefined();
    expect(gitEnvFor(hookEnv).GIT_INDEX_FILE).toBeUndefined();
    const saved = { dir: process.env.GIT_DIR, index: process.env.GIT_INDEX_FILE };
    process.env.GIT_DIR = hookEnv.GIT_DIR;
    process.env.GIT_INDEX_FILE = hookEnv.GIT_INDEX_FILE;
    try {
      expect(readTrackedForGuard(dir).map((t) => t.path)).toEqual(["a.md"]);
    } finally {
      if (saved.dir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved.dir;
      if (saved.index === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = saved.index;
    }
  });

  it("FSM-6 AC3: a submodule named like markdown is not read as text, and K1 knows .mkd and .org", () => {
    const dir = mkdtempSync(join(SCRATCH, "git-"));
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: dir, stdio: "pipe", env: gitEnvFor() });
    git("init", "-q");
    mkdirSync(join(dir, "docs", "x.md"), { recursive: true });
    git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},docs/x.md`);
    const tracked = readTrackedForGuard(dir);
    expect(tracked).toEqual([{ path: "docs/x.md", mode: "160000", text: undefined }]);
    expect(sharedChangelogProblems(tracked)).toEqual([]);
    expect(sharedChangelogProblems([file("docs/HISTORY.mkd"), file("NEWS.org")])).toEqual([
      expect.stringContaining("docs/HISTORY.mkd: "),
      expect.stringContaining("NEWS.org: "),
    ]);
    expect(sharedChangelogProblems([md("docs/notes.mdown", "## 0.1.2 - 2026-12-12\n")])).toEqual([
      expect.stringContaining("docs/notes.mdown: "),
    ]);
  });

  it("FSM-6 AC3: a gitlink or other non-regular entry path is refused", () => {
    const path = "changelog/entries/2026-12-10-01-a.ts";
    expect(sharedChangelogProblems([file(path, "160000")])).toEqual([
      expect.stringContaining(`${path}: has git mode 160000, not a regular file`),
    ]);
    expect(sharedChangelogProblems([file(path, "100755")])).toEqual([]);
  });

  it("FSM-6 AC3: each refusal names its own fix", () => {
    const [index] = sharedChangelogProblems([file("changelog/index.generated.ts")]);
    expect(index).toContain("Untrack it with git rm --cached changelog/index.generated.ts");
    expect(index).not.toContain("Add a file");
    const [nested] = sharedChangelogProblems([
      file("changelog/entries/archive/2026-12-10-01-a.ts"),
    ]);
    expect(nested).toContain("Move or rename it to changelog/entries/<YYYY-MM-DD>-<nn>-<slug>.ts");
    const [link] = sharedChangelogProblems([
      file("changelog/entries/2026-12-10-01-a.ts", "120000"),
    ]);
    expect(link).toContain("is a symbolic link. Replace it with a regular entry file");
    const [kept] = sharedChangelogProblems([file("HISTORY.md")]);
    expect(kept).toContain("Add a file to changelog/entries/ instead (changelog/README.md)");
  });

  it.each([
    ["a byte order mark before the heading", "\uFEFF## 0.1.2 - 2026-12-12\n", true],
    ["a backtick opener whose info string holds a backtick", "``` a`b\n\n## 0.1.2\n", true],
    [
      "a fence closer with text after it, then the heading",
      "~~~md\n~~~js\n~~~\n\n## 0.1.2\n",
      true,
    ],
    [
      "a heading inside a fence whose inner line looks like a fence",
      "~~~md\n~~~js\n## 0.1.2\n~~~\n",
      false,
    ],
    ["a Setext heading of two lines", "0.1.2\nChanges since the last release\n---\n", true],
    ["indented code over a thematic break", "    0.1.2\n---\n", false],
    ["a CRLF ATX heading", "# Notes\r\n\r\n## 0.1.2\r\n", true],
    ["a heading after lone CR line ends", "# Notes\r\r## 0.1.2\r", true],
    ["a Setext heading after a thematic break", "***\n0.1.2\n---\n", true],
    ["a heading after a fence opener inside an HTML comment", "<!--\n```\n-->\n## 0.1.2\n", true],
    ["a heading inside an HTML comment", "<!--\n## 0.1.2\n-->\n", false],
    ["a heading in a block quote", "> ## 0.1.2\n", true],
    ["a heading in a list item", "- ## 0.1.2\n", true],
    ["a Setext heading in a block quote", "> 0.1.2\n> ---\n", true],
    ["an HTML heading", "<h2>0.1.2</h2>\n", true],
    ["a heading in bold", "## **0.1.2**\n", true],
    ["a thematic break of spaced stars", "Text\n\n* * *\n", false],
    ["a heading in an HTML heading of three lines", "<h2>\n  0.1.2\n</h2>\n", true],
    ["an indented heading in a list item", "- item\n\n    ## 0.1.2\n", true],
    ["a heading in a fence in a block quote", "> ```md\n> ## 0.1.2\n> ```\n", false],
    ["a heading in a fence in a list item", "- ```md\n  ## 0.1.2\n  ```\n", false],
    ["a heading in an HTML comment in a block quote", "> <!--\n> ## 0.1.2\n> -->\n", false],
    ["a quoted line over an unquoted underline", "> 0.1.2\n---\n", false],
    ["a four-part number", "## 1.2.3.4 configuration\n", false],
    ["a heading after a block quote whose fence never closed", "> ```\n## 0.1.2\n", true],
    ["a heading after a list item whose fence never closed", "- ```\n## 0.1.2\n", true],
    ["a heading after a block quote whose comment never closed", "> <!--\n## 0.1.2\n", true],
    ["a heading in a list item's fence, indented", "- ```\n  ## 0.1.2\n  ```\n## Notes\n", false],
    ["a Setext heading after a spaced thematic break", "* * *\n0.1.2\n---\n", true],
    ["a Setext heading after a dashed thematic break", "- - -\n0.1.2\n---\n", true],
    ["a Setext heading in a block quote after prose", "Intro\n> 0.1.2\n> ---\n", true],
    ["a Setext heading in a second list item", "- intro\n- 0.1.2\n  ---\n", true],
    ["a version followed by a period", "## 1.2.3. Notes\n", true],
    ["a release word over a bold version", "## Release **1.2.3**\n", true],
    ["an HTML heading over nested tags", "<h2>\n<strong>\n1.2.3\n</strong>\n</h2>\n", true],
    ["a heading indented as code", "    ## 0.1.2\n", false],
    ["an empty HTML heading over prose", "<h2></h2>\n1.2.3 is supported\n", false],
    ["a quoted fence line inside a top-level fence", "```md\n> ```\n## 0.1.2\n```\n", false],
    ["an HTML heading whose attribute holds a >", '<h2 title=">">1.2.3</h2>\n', true],
    ["a heading inside an HTML attribute", '<div title="<h2>1.2.3</h2>">Notes</div>\n', false],
    ["a heading inside a script", "<script>\nconst s = '<h2>1.2.3</h2>';\n</script>\n", false],
    ["an HTML heading inside a paragraph", "Notes <h2>0.1.2</h2>\n", true],
    ["an HTML heading in a tight list item", "- foo <h2>1.2.3</h2>\n", true],
    ["an HTML heading in a code span", "Use `<h2>0.1.2</h2>` for a heading.\n", false],
    [
      "a heading whose inline tag holds a quoted >",
      '## Release <span title=">">1.2.3</span>\n',
      true,
    ],
    [
      "an HTML heading after a script tag in an attribute",
      '<div data-x="<script>"><h2>1.2.3</h2></div>\n',
      true,
    ],
    [
      "an HTML heading after a comment opener in a script",
      "<script>'<!--'</script><h2>1.2.3</h2>\n",
      true,
    ],
    ["a literal tilde before the version", "## ~1.2.3 support\n", false],
    ["an escaped star before the version", "## \\*1.2.3 notes\n", false],
    ["a literal star in an HTML heading", "<h2>*1.2.3</h2>\n", false],
    ["an HTML heading in a table cell", "| a |\n| - |\n| <h2>1.2.3</h2> |\n", true],
    [
      "a heading inside an inline script",
      'Notes <script>const s = "<h2>1.2.3</h2>";</script>\n',
      false,
    ],
    ["a version after an inline script", "## <script>ignore</script>1.2.3\n", true],
    ["a heading in an image description", "Notes ![<h2>1.2.3</h2>](badge.svg)\n", false],
    ["an HTML heading inside a markdown heading", "## Notes <h2>1.2.3</h2>\n", true],
    ["an HTML heading with a stray quote in an attribute name", '<h2 a"b>1.2.3</h2>\n', true],
    ["an HTML heading with a stray quote in an unquoted value", '<h2 class=a"b>0.1.2</h2>\n', true],
    ["an HTML heading whose version is a character reference", "<h2>&#49;.2.3</h2>\n", true],
    ["a Setext heading after an unclosed comment", "Intro <!--\n\n0.1.2\n---\n", true],
    ["a version in a title inside an HTML heading", "<h2><title>1.2.3</title></h2>\n", false],
    ["a version in an iframe inside an HTML heading", "<h2><iframe>1.2.3</iframe></h2>\n", false],
    [
      "a version in a noscript inside an HTML heading",
      "<h2><noscript>1.2.3</noscript></h2>\n",
      false,
    ],
    [
      "a version in a textarea inside an HTML heading",
      "<h2><textarea>1.2.3</textarea></h2>\n",
      true,
    ],
    ["an upper-case HTML heading", "<H2>1.2.3</H2>\n", true],
    ["an HTML heading in a details block", "<details>\n<h3>1.2.3</h3>\n</details>\n", true],
    ["a Setext heading with a hard line break", "Release  \n1.2.3\n---\n", true],
    ["an Unreleased Setext heading with a hard line break", "Unreleased  \nChanges\n---\n", true],
    ["an HTML heading over two blocks", "<h2><div>Release</div><div>1.2.3</div></h2>\n", true],
    ["a version after hidden text", "## <span hidden>Updates</span>1.2.3\n", true],
    ["a version in hidden text", "## <span hidden>1.2.3</span>Notes\n", false],
    ["a hidden HTML heading", "<h2 hidden>1.2.3</h2>\n", false],
    ["an HTML heading in a hidden block", "<div hidden><h2>1.2.3</h2></div>\n", false],
    ["an HTML heading hidden until found", '<h2 hidden="until-found">1.2.3</h2>\n', true],
    ["a version split by an image", '<h2>1.<img src="x.png">2.3</h2>\n', false],
    ["a version split by a block", "<h2>1.<div>2.3</div></h2>\n", false],
    ["a version in a ruby base", "<h2><ruby>1.2.3<rt>one</rt></ruby> notes</h2>\n", true],
    ["a version in a ruby annotation", "<h2><ruby>Notes<rt>1.2.3</rt></ruby></h2>\n", false],
    ["a version split by an output element", "## 1.<output>2</output>.3\n", true],
    ["a version split by a big element", "<h2>Release 1.2.<big>3</big></h2>\n", true],
    ["a version split by a custom element", "<h2>1.<my-tag>2.3</my-tag></h2>\n", true],
    ["a version after a center block", "<h2>Release<center>1.2.3</center></h2>\n", true],
    ["a version split by a center block", "<h2>1.<center>2.3</center></h2>\n", false],
    ["a version after a search block", "<h2>Release<search>1.2.3</search></h2>\n", true],
    ["a version after a dir block", "<h2>Release<dir><li>1.2.3</li></dir></h2>\n", true],
    ["a version after an xmp block", "<h2>Release<xmp>1.2.3</xmp></h2>\n", true],
    [
      "a version after text hidden by a padded value",
      '## <span hidden=" until-found ">Notes</span>1.2.3\n',
      true,
    ],
    ["an HTML heading hidden by a padded value", '<h2 hidden="until-found ">1.2.3</h2>\n', false],
    [
      "an HTML heading hidden until found, upper case",
      '<h2 hidden="UNTIL-FOUND">1.2.3</h2>\n',
      true,
    ],
  ])("FSM-6 AC3: K2 reads %s as %s", (_name, text, heading) => {
    expect(hasReleaseHeading(text)).toBe(heading);
  });

  it("FSM-6 AC3: K2 reads HTML nested 20,000 deep", () => {
    const deep = `${"<div>".repeat(20_000)}Notes${"</div>".repeat(20_000)}\n`;
    expect(hasReleaseHeading(deep)).toBe(false);
    const spans = `<h2>${"<span>".repeat(20_000)}1.2.3${"</span>".repeat(20_000)}</h2>\n`;
    expect(hasReleaseHeading(spans)).toBe(true);
  });

  it("FSM-6 AC3: K2 reads past its cap to the end of a version", () => {
    const long = `1.2.${"3".repeat(300)}`;
    expect(hasReleaseHeading(`<h2>Release ${long}<span>.4</span></h2>\n`)).toBe(false);
    expect(hasReleaseHeading(`<h2>Release ${long}<span> notes</span></h2>\n`)).toBe(true);
  });

  it("FSM-6 AC3: the guard refuses markdown nested too deeply to read", () => {
    const text = `${">".repeat(20_000)} 1.2.3\n`;
    expect(sharedChangelogProblems([{ path: "docs/deep.md", mode: "100644", text }])).toEqual([
      expect.stringContaining("docs/deep.md: is nested too deeply to read as markdown"),
    ]);
  });

  it("FSM-6 AC3: K2 reads an HTML block of 200,000 headings", () => {
    const many = "<h2>Notes</h2>".repeat(200_000);
    expect(hasReleaseHeading(`${many}\n`)).toBe(false);
    expect(hasReleaseHeading(`${many}<h2>1.2.3</h2>\n`)).toBe(true);
  });

  it("FSM-6 AC3: the guard reads git's tracked text, and a tracked file deleted from disk passes", () => {
    const dir = mkdtempSync(join(SCRATCH, "git-"));
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: dir, stdio: "pipe", env: gitEnvFor() });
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
  it("FSM-6 AC4: a releases.json that is not JSON, or not in the release format, is named", async () => {
    const paths = fixtureChangelog();
    writeFileSync(paths.outputs.changelog, BASE_CHANGELOG);
    writeFileSync(paths.outputs.docs, BASE_DOCS);
    const options = {
      outputs: paths.outputs,
      releasesPath: paths.releasesPath,
      changelogDir: paths.changelogDir,
      tracked: [],
    };
    expect(await check(options)).toEqual([]);
    writeFileSync(paths.releasesPath, JSON.stringify(BASE_RELEASES));
    expect(await check(options)).toEqual([
      expect.stringContaining(
        "changelog/releases.json: is not in the format pnpm changelog release writes",
      ),
    ]);
    writeFileSync(paths.releasesPath, formatReleases(BASE_RELEASES));
    expect(await check(options)).toEqual([]);
    writeFileSync(paths.releasesPath, "[");
    expect(await check(options)).toEqual([
      expect.stringContaining("changelog/releases.json: is not valid JSON"),
    ]);
    expect(() => readReleases(paths.releasesPath)).toThrow(/^changelog\/releases\.json: /);
  });

  it("FSM-6 AC4: generate never rewrites releases.json, so a duplicate key stays for check to refuse", async () => {
    const paths = fixtureChangelog();
    const text = formatReleases(BASE_RELEASES).replace(
      `"entries": [\n      "${LOGO_STEM}"\n    ]`,
      `"entries": [],\n    "entries": [\n      "${LOGO_STEM}"\n    ]`,
    );
    expect(text).toContain('"entries": [],');
    writeFileSync(paths.releasesPath, text);
    const options = {
      outputs: paths.outputs,
      releasesPath: paths.releasesPath,
      changelogDir: paths.changelogDir,
    };
    expect(await generate(options)).toEqual([paths.outputs.changelog, paths.outputs.docs]);
    expect(readFileSync(paths.releasesPath, "utf8")).toBe(text);
    expect(await check({ ...options, tracked: [] })).toEqual([
      expect.stringContaining("changelog/releases.json: is not in the format"),
    ]);
  });
});

const fixture = (over: Partial<ChangelogEntry>): ChangelogEntry =>
  entry(over as Partial<Record<keyof ChangelogEntry, unknown>>) as ChangelogEntry;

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
/** releases.json at the same baseline. */
const BASE_RELEASES: ChangelogRelease[] = [
  { version: "0.1.1", date: "2026-12-10", entries: [LOGO_STEM] },
  { version: "0.1.0", date: "2026-12-06", entries: [DEFINE_STEM] },
];

/**
 * A changelog folder with fixed contents: a copy of changelog-data.ts and today's two entries,
 * and releases.json as `releases` gives it. Entries added later, and later releases, never reach
 * it, so the release tests stay true as the changelog grows.
 */
function fixtureChangelog(releases: ChangelogRelease[] = BASE_RELEASES) {
  const paths = scratch();
  const changelogDir = join(paths.dir, "changelog");
  mkdirSync(join(changelogDir, "entries"), { recursive: true });
  copyFileSync(
    join(ROOT, "changelog", "changelog-data.ts"),
    join(changelogDir, "changelog-data.ts"),
  );
  for (const stem of [LOGO_STEM, DEFINE_STEM]) {
    copyFileSync(
      join(ROOT, "changelog", "entries", `${stem}.ts`),
      join(changelogDir, "entries", `${stem}.ts`),
    );
  }
  writeFileSync(paths.releasesPath, formatReleases(releases));
  return { ...paths, changelogDir };
}

describe("FSM-6 AC5: the entries of today render the baseline files byte for byte", () => {
  const released = BASE_RELEASES;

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
          one("0.1.0", "2026-12-11", "2026-12-11-01-d"),
        ],
        f,
      ),
    ).toEqual([expect.stringContaining("entry '2026-12-11-01-d' is also in 0.2.0")]);
    expect(releaseProblems({ version: "0.1.0" }, f)).toEqual([
      "changelog/releases.json: is not a list of releases",
    ]);
    expect(releaseProblems([{ version: "0.1.0", date: "2026-12-11", entries: [] }], f)).toEqual([
      expect.stringContaining("0.1.0: entries is not a non-empty list"),
    ]);
    expect(
      releaseProblems(
        [
          one("0.2.0", "2026-12-01", "2026-12-01-01-e"),
          one("0.1.0", "2026-12-11", "2026-12-11-01-d"),
        ],
        f,
      ),
    ).toEqual([expect.stringContaining("0.1.0 is dated after 0.2.0")]);
    expect(
      releaseProblems(
        [{ ...one("0.1.0", "2026-12-11", "2026-12-11-01-d"), notes: "Hand notes." }],
        f,
      ),
    ).toEqual([expect.stringContaining("0.1.0: 'notes' is not a release field")]);
  });
});

describe("FSM-6 AC7: `pnpm changelog release` moves the unreleased entries into a release", () => {
  /** The baseline without 0.1.1, so the 0.1.1 entry is unreleased again. */
  const before011 = () => fixtureChangelog(BASE_RELEASES.filter((r) => r.version !== "0.1.1"));

  it("FSM-6 AC7.1: releasing 0.1.1 again rebuilds the baseline's three files byte for byte", async () => {
    const paths = before011();
    const r = await release("0.1.1", {
      date: "2026-12-10",
      outputs: paths.outputs,
      releasesPath: paths.releasesPath,
      changelogDir: paths.changelogDir,
      packageVersion: "0.1.1",
    });
    expect(r.entries).toEqual([LOGO_STEM]);
    expect(readFileSync(paths.outputs.changelog, "utf8")).toBe(BASE_CHANGELOG);
    expect(readFileSync(paths.outputs.docs, "utf8")).toBe(BASE_DOCS);
    expect(readFileSync(paths.releasesPath, "utf8")).toBe(formatReleases(BASE_RELEASES));
  });

  it("FSM-6 AC6: the preview shows the unreleased entry under Unreleased", async () => {
    const paths = before011();
    const { text, unreleased } = await preview({
      releasesPath: paths.releasesPath,
      changelogDir: paths.changelogDir,
    });
    expect(unreleased).toBe(1);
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
        changelogDir: paths.changelogDir,
        packageVersion: pkg,
      }),
    ).rejects.toThrow(fault);
    expect(readFileSync(paths.releasesPath, "utf8")).toBe(releasesBefore);
    expect(() => statSync(paths.outputs.changelog)).toThrow();
    expect(() => statSync(paths.outputs.docs)).toThrow();
  });

  it("FSM-6 AC7: a release dated before one of its entries is refused, and releases.json too", async () => {
    const paths = before011();
    await expect(
      release("0.1.1", {
        date: "2026-12-09",
        outputs: paths.outputs,
        releasesPath: paths.releasesPath,
        changelogDir: paths.changelogDir,
        packageVersion: "0.1.1",
      }),
    ).rejects.toThrow(`release date 2026-12-09 is before entry ${LOGO_STEM}'s date 2026-12-10`);
    expect(() => statSync(paths.outputs.changelog)).toThrow();
    expect(
      releaseProblems(
        [{ version: "0.1.1", date: "2026-12-09", entries: [LOGO_STEM] }],
        [`${LOGO_STEM}.ts`],
      ),
    ).toEqual([expect.stringContaining(`0.1.1: entry '${LOGO_STEM}' is dated after the release`)]);
  });

  it("FSM-6 AC7: a release with no --date is dated today in UTC", async () => {
    const paths = before011();
    const today = () => new Date().toISOString().slice(0, 10);
    const before = today();
    const r = await release("0.1.1", {
      outputs: paths.outputs,
      releasesPath: paths.releasesPath,
      changelogDir: paths.changelogDir,
      packageVersion: "0.1.1",
    });
    // Read the clock on both sides, so a run across UTC midnight still passes.
    expect([before, today()]).toContain(r.date);
    expect(readFileSync(paths.outputs.changelog, "utf8")).toContain(`## 0.1.1 - ${r.date}`);
  });

  it("FSM-6 AC7: a release with every entry already released is refused", async () => {
    const paths = fixtureChangelog();
    await expect(
      release("0.1.2", {
        date: "2026-12-12",
        outputs: paths.outputs,
        releasesPath: paths.releasesPath,
        changelogDir: paths.changelogDir,
        packageVersion: "0.1.2",
      }),
    ).rejects.toThrow(/holds no entry/);
  });

  it("FSM-6 AC7: check-release passes the newest release's tag and refuses another", async () => {
    const paths = fixtureChangelog();
    writeFileSync(paths.outputs.changelog, BASE_CHANGELOG);
    writeFileSync(paths.outputs.docs, BASE_DOCS);
    const at = (packageVersion: string) => ({
      packageVersion,
      outputs: paths.outputs,
      releasesPath: paths.releasesPath,
      changelogDir: paths.changelogDir,
      tracked: [],
    });
    expect(await checkRelease("v0.1.1", at("0.1.1"))).toEqual([]);
    expect(await checkRelease("0.1.1", at("0.1.1"))).toEqual([]);
    expect(await checkRelease("v0.1.2", at("0.1.2"))).toEqual([
      expect.stringContaining("the newest release is 0.1.1, not 0.1.2"),
    ]);
    expect(await checkRelease("v0.1.1", at("0.1.2"))).toEqual([
      expect.stringContaining("package.json version 0.1.2 is not the tag's 0.1.1"),
    ]);
    writeFileSync(paths.outputs.docs, `${BASE_DOCS}\nAdded by hand.\n`);
    expect(await checkRelease("v0.1.1", at("0.1.1"))).toEqual([
      expect.stringContaining("docs/changelog.md: differs from what"),
    ]);
  });

  it("FSM-6 AC6: the preview refuses a bad entry, and counts no unreleased entry", async () => {
    const paths = fixtureChangelog();
    const clean = await preview({
      releasesPath: paths.releasesPath,
      changelogDir: paths.changelogDir,
    });
    expect(clean.unreleased).toBe(0);
    expect(clean.text).not.toContain("## Unreleased");
    writeFileSync(
      join(paths.changelogDir, "entries", "2026-12-11-01-x.ts"),
      'export default {\n  slug: "x",\n  kind: "fix",\n  title: "X",\n  date: "2026-12-11",\n  summary: "",\n  items: [],\n} satisfies ChangelogEntry;\n',
    );
    await expect(
      preview({ releasesPath: paths.releasesPath, changelogDir: paths.changelogDir }),
    ).rejects.toThrow(/2026-12-11-01-x\.ts: summary is empty/);
  });

  it.each([
    [["0.1.2"], { version: "0.1.2" }],
    [["0.1.2", "--date", "2026-12-12"], { version: "0.1.2", date: "2026-12-12" }],
    [["--date", "2026-12-12", "0.1.2"], { version: "0.1.2", date: "2026-12-12" }],
    [["0.1.2", "--date=2026-12-12"], { version: "0.1.2", date: "2026-12-12" }],
  ])("FSM-6 AC7: release arguments %j parse to %j", (args, parsed) => {
    expect(parseReleaseArgs(args)).toEqual(parsed);
  });

  it.each([
    [["0.1.2", "--date"], /--date needs a YYYY-MM-DD value/],
    [["0.1.2", "--date", ""], /--date needs a YYYY-MM-DD value/],
    [["0.1.2", "--date", "--dry-run"], /--date needs a YYYY-MM-DD value/],
    [["0.1.2", "--dry-run"], /unknown option --dry-run/],
    [["0.1.2", "0.1.3"], /one version only/],
    [["0.1.2", "--date=2026-12-12", "--date", "2026-12-13"], /--date is given twice/],
    [[], /no version/],
  ])("FSM-6 AC7: release arguments %j are refused", (args, fault) => {
    expect(() => parseReleaseArgs(args)).toThrow(fault);
  });

  it("FSM-6 AC7: the CLI parses a release with no --date, and refuses a bad flag before any write", () => {
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [join(ROOT, "scripts", "changelog.mjs"), ...args], {
        cwd: ROOT,
        encoding: "utf8",
      });
    const pkgVersion = (
      JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }
    ).version;
    // A version that is not package.json's is refused after parsing, so nothing is written.
    const other = run("release", "999.0.0");
    expect(other.status).toBe(1);
    expect(other.stderr).toContain(`release 999.0.0 is not package.json's version ${pkgVersion}`);
    const flag = run("release", "999.0.0", "--dry-run");
    expect(flag.status).toBe(1);
    expect(flag.stderr).toContain("unknown option --dry-run");
    const noTag = run("check-release");
    expect(noTag.status).toBe(1);
    expect(noTag.stderr).toContain("usage: pnpm changelog check-release <tag>");
  });

  /**
   * A scratch copy of the repository's changelog tools and files, with package.json at
   * `version`, as its own git repository. The CLI finds its root from the script's path, so a
   * run here never writes a real file.
   */
  function cliRepo(version: string, releases: ChangelogRelease[]) {
    const dir = mkdtempSync(join(SCRATCH, "cli-"));
    const fixture = fixtureChangelog(releases);
    mkdirSync(join(dir, "scripts"));
    mkdirSync(join(dir, "docs"));
    for (const name of ["changelog.mjs", "gen-changelog-index.mjs"]) {
      copyFileSync(join(ROOT, "scripts", name), join(dir, "scripts", name));
    }
    cpSync(fixture.changelogDir, join(dir, "changelog"), { recursive: true });
    rmSync(join(dir, "changelog", "index.generated.ts"), { force: true });
    copyFileSync(fixture.releasesPath, join(dir, "changelog", "releases.json"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "cli-fixture", version }));
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
    writeFileSync(join(dir, ".gitignore"), "node_modules\nchangelog/index.generated.ts\n");
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: dir, stdio: "pipe", env: gitEnvFor() });
    git("init", "-q");
    git("add", ".");
    const run = (script: string, ...args: string[]) =>
      spawnSync(process.execPath, [join(dir, "scripts", script), ...args], {
        cwd: dir,
        encoding: "utf8",
        env: gitEnvFor(),
      });
    return { dir, run, read: (path: string) => readFileSync(join(dir, path), "utf8") };
  }

  it("FSM-6 AC7: the CLI releases, generates, checks and previews in a repository", () => {
    const repo = cliRepo(
      "0.1.1",
      BASE_RELEASES.filter((r) => r.version !== "0.1.1"),
    );
    const before = repo.run("changelog.mjs", "preview");
    expect(before.status).toBe(0);
    expect(before.stdout).toContain("## Unreleased");
    expect(before.stderr).toBe("");
    const released = repo.run("changelog.mjs", "release", "0.1.1", "--date", "2026-12-10");
    expect(released.stderr).toBe("");
    expect(released.stdout).toBe("released 0.1.1 (2026-12-10) with 1 entries\n");
    expect(repo.read("CHANGELOG.md")).toBe(BASE_CHANGELOG);
    expect(repo.read("docs/changelog.md")).toBe(BASE_DOCS);
    expect(repo.read("changelog/releases.json")).toBe(formatReleases(BASE_RELEASES));
    expect(repo.run("changelog.mjs", "generate").stdout).toBe("up to date\n");
    const checked = repo.run("changelog.mjs", "check");
    expect([checked.status, checked.stdout]).toEqual([0, "changelog: ok\n"]);
    const after = repo.run("changelog.mjs", "preview");
    expect(after.stdout).not.toContain("## Unreleased");
    expect(after.stderr).toBe(
      "no unreleased entry: every file in changelog/entries/ is released\n",
    );
    const tag = repo.run("changelog.mjs", "check-release", "v0.1.1");
    expect([tag.status, tag.stdout]).toEqual([0, "changelog: release v0.1.1 ok\n"]);
  });

  it("FSM-6 AC7: the CLI refuses a bad entry, and the generator's --lenient flag skips it", () => {
    const repo = cliRepo("0.1.1", BASE_RELEASES);
    writeFileSync(join(repo.dir, "changelog", "entries", "bad_name.ts"), "export default {};\n");
    const strict = repo.run("gen-changelog-index.mjs");
    expect(strict.status).toBe(1);
    expect(strict.stderr).toContain("bad_name.ts");
    const lenient = repo.run("gen-changelog-index.mjs", "--lenient");
    expect(lenient.status).toBe(0);
    expect(lenient.stderr).toContain("WARNING: ");
    expect(lenient.stderr).toContain("bad_name.ts");
    rmSync(join(repo.dir, "changelog", "entries", "bad_name.ts"));
    const entry = join(repo.dir, "changelog", "entries", `${LOGO_STEM}.ts`);
    const emptied = readFileSync(entry, "utf8").replace(/summary:\s*"[^"]*"/, 'summary: ""');
    expect(emptied).toContain('summary: ""');
    writeFileSync(entry, emptied);
    const generated = repo.run("changelog.mjs", "generate");
    expect(generated.status).toBe(1);
    expect(generated.stderr).toContain(`changelog entry ${LOGO_STEM}.ts: summary is empty`);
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
    // A manual run (workflow_dispatch) publishes too, so the check has no event condition.
    const step = releaseYml.slice(
      releaseYml.indexOf("- name: Check the changelog lists the release"),
    );
    expect(step.slice(0, step.indexOf("check-release"))).not.toContain("if:");
    expect(step).toContain(`TAG="v$(node -p 'require("./package.json").version')"`);
    // A manual run on a tag checks that tag, never package.json's version in its place.
    expect(step).toContain(
      "github.event.release.tag_name || (github.ref_type == 'tag' && github.ref_name) || ''",
    );
    const checksYml = readFileSync(join(ROOT, ".github", "workflows", "checks.yml"), "utf8");
    expect(checksYml).toContain("- run: pnpm changelog check");
    const config = readFileSync(join(ROOT, "vitest.config.ts"), "utf8");
    expect(config).toMatch(/^generateChangelogIndex\(\{ lenient: true \}\);$/m);
  });
});

describe("FSM-6 AC8: the docs name the entry format and the links resolve", () => {
  const guide = readFileSync(join(ROOT, "changelog", "README.md"), "utf8");
  const example = /```ts\n([\s\S]*?)```/.exec(guide)?.[1] ?? "";

  it("FSM-6 AC8.1: changelog/README.md, AGENTS.md and README.md agree", () => {
    expect(guide).toContain("changelog/entries/<YYYY-MM-DD>-<nn>-<slug>.ts");
    expect(entrySourceProblem(example)).toBeNull();
    for (const kind of ["`feature`", "`improvement`", "`fix`"]) expect(guide).toContain(kind);
    expect(guide).toMatch(/`<nn>` is two digits: take the next free number for that date/);
    expect(guide).toContain("Never edit `CHANGELOG.md` or `docs/changelog.md`");
    expect(guide).toContain("pnpm changelog preview");
    expect(guide).toContain("pnpm changelog release <version>");
    expect(guide).toMatch(/internal-only change gets no entry/i);

    const agents = readFileSync(join(ROOT, "AGENTS.md"), "utf8");
    expect(agents).toContain("[changelog/README.md](changelog/README.md)");
    expect(agents).toMatch(/^\| changelog-index \|/m);
    // CLAUDE.md only imports AGENTS.md, so the rules live in one file.
    const claude = readFileSync(join(ROOT, "CLAUDE.md"), "utf8");
    expect(claude.split("\n")[0]).toBe("@AGENTS.md");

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
