#!/usr/bin/env node
/**
 * `pnpm changelog <command>`: the changelog of `@braingrid/brainfsm`, rendered from one typed file
 * per entry in `changelog/entries/` (how to add one: `changelog/README.md`).
 *
 * `CHANGELOG.md` (it ships in the npm package) and `docs/changelog.md` are GENERATED, committed,
 * and list RELEASED versions only, so a pull request that adds an entry never changes them and
 * two such pull requests never conflict. `changelog/releases.json` says which entries each release
 * holds; only `release` writes it, in the version pull request.
 *
 *   generate                      the index, then both markdown files, from the entries
 *   check                         every entry, releases.json, both files current, no shared
 *                                 changelog file in git; exit 1 with one problem per line
 *   preview                       print CHANGELOG.md with an `## Unreleased` section on top
 *   release <version> [--date D]  move every unreleased entry into release <version>, dated D
 *                                 (today, UTC, when absent), and render both files
 *   check-release <tag>           the release workflow's check: <tag> (`v0.1.2` or `0.1.2`) is
 *                                 the newest release and package.json's version, and both files
 *                                 are current
 *
 * It loads `changelog/changelog-data.ts` through esbuild in memory, so no Node type stripping is
 * needed. Every write goes to a temp file named for the process, then a rename. `release` renders
 * both files before it writes any, and writes `releases.json` last: a crash in between leaves a
 * state that a rerun of the same command (with the same `--date`) completes, and that `check`
 * reports until then.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import {
  CHANGELOG_DIR,
  entrySourceProblem,
  generateChangelogIndex,
  readTrackedForGuard,
  sharedChangelogProblems,
  writeAtomic,
} from "./gen-changelog-index.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const RELEASES_PATH = join(CHANGELOG_DIR, "releases.json");
export const OUTPUTS = Object.freeze({
  changelog: join(ROOT, "CHANGELOG.md"),
  docs: join(ROOT, "docs", "changelog.md"),
});

/** `package.json`'s version. */
export const packageJsonVersion = () =>
  JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;

/**
 * Regenerates the index (strict), then loads `changelog-data.ts` as a module. `changelogDir` holds
 * `changelog-data.ts` and `entries/`; tests pass a copy with fixed entries.
 * @param {string} [changelogDir]
 */
export async function loadChangelogData(changelogDir = CHANGELOG_DIR) {
  generateChangelogIndex({
    entriesDir: join(changelogDir, "entries"),
    indexPath: join(changelogDir, "index.generated.ts"),
  });
  const result = buildSync({
    entryPoints: [join(changelogDir, "changelog-data.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    logLevel: "silent",
  });
  const code = result.outputFiles[0].text;
  const data = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  return { ...data, entriesDir: join(changelogDir, "entries") };
}

/**
 * The parsed `releases.json`. Throws an error that names the file when it is not JSON.
 * @param {string} [path]
 */
export function readReleases(path = RELEASES_PATH) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(
      `changelog/releases.json: is not valid JSON (${err instanceof Error ? err.message : err})`,
    );
  }
}

/** `releases.json` as the repository formats it: two-space JSON and a final newline. */
export function formatReleases(releases) {
  return `${JSON.stringify(releases, null, 2)}\n`;
}

/** Problems with the entries and releases, each on its own line. Empty means valid. */
function dataProblems(data, releases) {
  const problems = [
    ...data.entryProblems(data.CHANGELOG, data.CHANGELOG_FILES),
    ...data.releaseProblems(releases, data.CHANGELOG_FILES),
  ];
  for (const name of data.CHANGELOG_FILES) {
    const fault = entrySourceProblem(readFileSync(join(data.entriesDir, name), "utf8"));
    if (fault) problems.push(`changelog entry ${name}: ${fault}`);
  }
  return problems;
}

/** Both files' text for these releases. */
export function render(data, releases, unreleased = false) {
  return {
    changelog: data.renderChangelogMd({ releases, unreleased }),
    docs: data.renderDocsChangelogMd({ releases, unreleased }),
  };
}

/**
 * Writes both markdown files from releases.json. Throws on a bad entry or release. Returns the
 * paths it changed. It never writes releases.json: only `release` does.
 */
export async function generate({
  outputs = OUTPUTS,
  releasesPath = RELEASES_PATH,
  changelogDir = CHANGELOG_DIR,
} = {}) {
  const data = await loadChangelogData(changelogDir);
  const releases = readReleases(releasesPath);
  const problems = dataProblems(data, releases);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  const text = render(data, releases);
  const wrote = [];
  if (writeAtomic(outputs.changelog, text.changelog)) wrote.push(outputs.changelog);
  if (writeAtomic(outputs.docs, text.docs)) wrote.push(outputs.docs);
  return wrote;
}

/** Every problem `check` reports. Empty means the repository follows the model. */
export async function check({
  outputs = OUTPUTS,
  releasesPath = RELEASES_PATH,
  changelogDir = CHANGELOG_DIR,
  tracked = readTrackedForGuard(ROOT),
} = {}) {
  const data = await loadChangelogData(changelogDir);
  let releases;
  try {
    releases = readReleases(releasesPath);
  } catch (err) {
    return [/** @type {Error} */ (err).message, ...sharedChangelogProblems(tracked)];
  }
  const problems = [...dataProblems(data, releases), ...sharedChangelogProblems(tracked)];
  if (problems.length > 0) return problems;
  if (readFileSync(releasesPath, "utf8") !== formatReleases(releases)) {
    problems.push(
      "changelog/releases.json: is not in the format pnpm changelog release writes (two-space JSON, each key once, a final newline). Restore the file the release wrote; never edit it by hand",
    );
  }
  const text = render(data, releases);
  for (const [key, rel] of [
    ["changelog", "CHANGELOG.md"],
    ["docs", "docs/changelog.md"],
  ]) {
    const path = outputs[key];
    const onDisk = existsSync(path) ? readFileSync(path, "utf8") : null;
    if (onDisk !== text[key]) {
      problems.push(
        `${rel}: differs from what changelog/entries/ and changelog/releases.json render. It is generated: run pnpm changelog generate to restore it. A new change goes in a file in changelog/entries/ (changelog/README.md)`,
      );
    }
  }
  return problems;
}

/**
 * CHANGELOG.md with an `## Unreleased` section for the entries no release holds yet, and how many
 * entries that section lists. Throws on a bad entry or release, as `generate` does.
 */
export async function preview({ releasesPath = RELEASES_PATH, changelogDir = CHANGELOG_DIR } = {}) {
  const data = await loadChangelogData(changelogDir);
  const releases = readReleases(releasesPath);
  const problems = dataProblems(data, releases);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  const pending = data.unreleasedFiles(releases, data.CHANGELOG_FILES);
  return { text: render(data, releases, true).changelog, unreleased: pending.length };
}

const todayUtc = () => new Date().toISOString().slice(0, 10);

/**
 * Moves every unreleased entry into release `version`, renders both files, then writes
 * releases.json. Refuses, writing nothing, a bad version or date, a version that is not above the
 * newest release or not package.json's, and a release with no unreleased entry.
 */
export async function release(
  version,
  {
    date = todayUtc(),
    outputs = OUTPUTS,
    releasesPath = RELEASES_PATH,
    changelogDir = CHANGELOG_DIR,
    packageVersion = packageJsonVersion(),
  } = {},
) {
  const data = await loadChangelogData(changelogDir);
  const releases = readReleases(releasesPath);
  const problems = dataProblems(data, releases);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  if (!data.VERSION_RE.test(version ?? "")) {
    throw new Error(`release version '${version}' is not <major>.<minor>.<patch>`);
  }
  if (!data.isCalendarDate(date)) throw new Error(`release date '${date}' is not a calendar day`);
  if (version !== packageVersion) {
    throw new Error(
      `release ${version} is not package.json's version ${packageVersion}: bump package.json first`,
    );
  }
  const newest = releases[0];
  if (newest && data.compareVersions(version, newest.version) <= 0) {
    throw new Error(`release ${version} is not above the newest release ${newest.version}`);
  }
  if (newest && date < newest.date) {
    throw new Error(`release date ${date} is before ${newest.version}'s ${newest.date}`);
  }
  const pending = data
    .unreleasedFiles(releases, data.CHANGELOG_FILES)
    .map((f) => f.replace(/\.ts$/, ""));
  if (pending.length === 0) {
    throw new Error(`release ${version} holds no entry: every entry is already released`);
  }
  // A release holds no change made after it: entry files are named for their date.
  const late = pending.find((stem) => stem.slice(0, 10) > date);
  if (late) {
    throw new Error(`release date ${date} is before entry ${late}'s date ${late.slice(0, 10)}`);
  }
  const next = [{ version, date, entries: pending }, ...releases];
  const text = render(data, next);
  writeAtomic(outputs.changelog, text.changelog);
  writeAtomic(outputs.docs, text.docs);
  writeAtomic(releasesPath, formatReleases(next));
  return { version, date, entries: pending };
}

/** The release workflow's check for tag `v<version>`. Empty means the release may publish. */
export async function checkRelease(tag, { packageVersion, ...options } = {}) {
  const version = String(tag ?? "").replace(/^v/, "");
  const pkgVersion = packageVersion ?? packageJsonVersion();
  const problems = await check(options);
  if (problems.length > 0) return problems;
  const releases = readReleases(options.releasesPath);
  if (releases[0]?.version !== version) {
    problems.push(
      `changelog/releases.json: the newest release is ${releases[0]?.version ?? "none"}, not ${version}: run pnpm changelog release ${version} in the version pull request`,
    );
  }
  if (pkgVersion !== version) {
    problems.push(`package.json version ${pkgVersion} is not the tag's ${version}`);
  }
  return problems;
}

/**
 * The arguments of `release`: one version, and `--date D` or `--date=D` at most once. Throws on
 * anything else, so a mistyped flag never runs a release with today's date.
 * @param {string[]} args
 */
export function parseReleaseArgs(args) {
  const usage = "usage: pnpm changelog release <version> [--date YYYY-MM-DD]";
  let version;
  let date;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--date" || arg.startsWith("--date=")) {
      if (date !== undefined) throw new Error(`--date is given twice. ${usage}`);
      date = arg === "--date" ? args[++i] : arg.slice("--date=".length);
      if (date === undefined || date === "" || date.startsWith("--")) {
        throw new Error(`--date needs a YYYY-MM-DD value. ${usage}`);
      }
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option ${arg}. ${usage}`);
    } else if (version !== undefined) {
      throw new Error(`one version only, not ${version} and ${arg}. ${usage}`);
    } else version = arg;
  }
  if (version === undefined) throw new Error(`no version. ${usage}`);
  return date === undefined ? { version } : { version, date };
}

async function main(argv) {
  const [command, ...rest] = argv;
  const fail = (lines) => {
    process.stderr.write(`${lines.join("\n")}\n`);
    process.exit(1);
  };
  switch (command) {
    case "generate": {
      const wrote = await generate();
      process.stdout.write(wrote.length ? `wrote ${wrote.length} file(s)\n` : "up to date\n");
      return;
    }
    case "check": {
      const problems = await check();
      if (problems.length > 0) fail(problems);
      process.stdout.write("changelog: ok\n");
      return;
    }
    case "preview": {
      const { text, unreleased } = await preview();
      process.stdout.write(text);
      if (unreleased === 0) {
        process.stderr.write("no unreleased entry: every file in changelog/entries/ is released\n");
      }
      return;
    }
    case "release": {
      const { version, date } = parseReleaseArgs(rest);
      const r = await release(version, date === undefined ? {} : { date });
      process.stdout.write(`released ${r.version} (${r.date}) with ${r.entries.length} entries\n`);
      return;
    }
    case "check-release": {
      if (rest.length !== 1) fail(["usage: pnpm changelog check-release <tag>"]);
      const problems = await checkRelease(rest[0]);
      if (problems.length > 0) fail(problems);
      process.stdout.write(`changelog: release ${rest[0]} ok\n`);
      return;
    }
    default:
      fail([
        "usage: pnpm changelog <generate | check | preview | release <version> [--date YYYY-MM-DD] | check-release <tag>>",
      ]);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
