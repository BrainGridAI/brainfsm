import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The library stays general purpose (FSM-10 R10). Each word below names one host's workflow
 * tooling, not a state machine concept, so none of them may appear in the library's code, docs,
 * changelog or the tests FSM-10 added, except where an allow-list entry names the file, the exact
 * text of the occurrence and the general meaning that makes it fit.
 */
const HOST_WORDS = [
  "kit",
  "factory",
  "stage",
  "review",
  "round",
  "finding",
  "shard",
  "approval",
  "consent",
  "merge",
  "release",
  "sandbox",
  "task",
  "braingrid",
  "check run",
] as const;

const ROOT = resolve(import.meta.dirname, "..", "..");
const GUARDED_DIRS = ["src", "docs", "changelog/entries"];
const GUARDED_FILES = [
  "README.md",
  "tests/unit/transition-diagnostics.test.ts",
  "tests/unit/guard-promise-getter.test.ts",
  "tests/integration/runner-diagnostics.test.ts",
  "tests/unit/docs-examples.test.ts",
  "tests/fixtures/legacy-transitions-0.1.1.json",
  "tests/unit/core-machine.test.ts",
  "tests/unit/context-update.test.ts",
  "tests/integration/runner-context-update.test.ts",
  "tests/support/results-recorder.ts",
  "tests/support/require-scan.ts",
  "tests/unit/guard-reproductions.test.ts",
  "tests/unit/flow-replay.test.ts",
  "tests/unit/context-update-types.test.ts",
  "tests/unit/flow-all.test.ts",
  "tests/unit/flow-deadlines.test.ts",
  "tests/unit/package-surface.test.ts",
  "tests/unit/own-descriptor-fields.test.ts",
  "tests/unit/workflow-receipt-keys.test.ts",
  "tests/support/runner-diagnostics-calls.ts",
  "tests/unit/package-and-docs.test.ts",
  "tests/support/order-runner.ts",
  "tests/unit/runner-log-context.test.ts",
  "tests/integration/runner-log-context.test.ts",
  "tests/integration/runner-lost-write-reload.test.ts",
  "tests/unit/flow-expire-many.test.ts",
  "tests/unit/testing-settled.test.ts",
  "tests/unit/write-once-machine.test.ts",
  "tests/unit/testing-settled-types.test.ts",
  "tests/unit/package-rules-fsm-39.test.ts",
  "tests/unit/testing-explore.test.ts",
  "tests/unit/testing-explore-types.test.ts",
  "tests/unit/testing-explore-rr1.test.ts",
  "tests/unit/testing-explore-rr2.test.ts",
  "tests/unit/testing-explore-gaps.test.ts",
  "tests/unit/generated-machines.ts",
  "tests/unit/core-differential.test.ts",
  "tests/unit/explore-generated.test.ts",
  "tests/integration/testing-explore-dist.test.ts",
  "tests/unit/testing-generated.test.ts",
  "tests/unit/testing-generated-types.test.ts",
  "tests/unit/testing-generated-no-peer.test.ts",
];
/** The text of a file, or null when its bytes are not UTF-8 (an image, a font). A NUL is text. */
const textOf = (bytes: Uint8Array): string | null => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
};

/** The guarded files that hold the npm package name. */
const PACKAGE_NAME_FILES = [
  "README.md",
  "changelog/entries/2026-12-06-01-define-verify-and-run-state-machines.ts",
  "changelog/entries/2026-12-21-01-context-updates-replay-all-or-none-deadlines.ts",
  "docs/adapters.md",
  "docs/api.md",
  "docs/architecture.md",
  "docs/changelog.md",
  "docs/comparison.md",
  "docs/examples/order-workflow.ts",
  "docs/examples/payment-retry.ts",
  "docs/examples/order-cancel-all.ts",
  "docs/examples/document-deadline.ts",
  "docs/testing.md",
  "src/testing/scanner-aliases.ts",
  "src/testing/scanner-rules.ts",
  "src/testing/scanner-tsconfig.ts",
  "tests/unit/package-and-docs.test.ts",
  "changelog/entries/2026-12-24-01-explore-a-machine.ts",
  "docs/examples/payment-explore.ts",
  "docs/examples/payment-generated.ts",
  "docs/examples/stock-generated.ts",
  "changelog/entries/2026-12-24-03-battle-test-with-fast-check.ts",
];

/** The package tests: they install the package under its scope and probe the host-package check. */
const PACKAGE_TESTS = "tests/unit/package-and-docs.test.ts";

interface AllowEntry {
  /** The guarded path that holds the occurrence. */
  readonly file: string;
  readonly word: (typeof HOST_WORDS)[number];
  /** The exact text of the allowed occurrence; only a word inside this text is allowed. */
  readonly text: string;
  /** The general meaning that makes the word fit a general-purpose library. */
  readonly reason: string;
}

const ALLOW: readonly AllowEntry[] = [
  ...PACKAGE_NAME_FILES.map((file) => ({
    file,
    word: "braingrid" as const,
    text: "@braingrid/brainfsm",
    reason: "the npm package name and its subpaths, which users must type to install and import",
  })),
  {
    file: "tests/fixtures/legacy-transitions-0.1.1.json",
    word: "sandbox",
    text: '"sandbox"',
    reason:
      "the name of a 0.1.1 test machine for an isolated compute environment; the fixture records its old results byte for byte",
  },
  {
    file: "tests/fixtures/legacy-transitions-0.1.1.json",
    word: "release",
    text: '"RELEASE_VM"',
    reason:
      "an event of that 0.1.1 test machine that frees a virtual machine, recorded byte for byte",
  },
  {
    file: "tests/fixtures/legacy-transitions-0.1.1.json",
    word: "review",
    text: '"IN_REVIEW"',
    reason: "a document state of a 0.1.1 test machine, recorded byte for byte",
  },
  {
    file: PACKAGE_TESTS,
    word: "braingrid",
    text: '"@braingrid"',
    reason: "the npm scope folder that a consumer's node_modules holds the package in",
  },
  {
    file: PACKAGE_TESTS,
    word: "release",
    text: "are release history",
    reason: "the published version history of the package, which any npm package keeps",
  },
  {
    file: PACKAGE_TESTS,
    word: "release",
    text: "each release shipped",
    reason: "a published version of the package and the sizes it went out with",
  },
  {
    file: PACKAGE_TESTS,
    word: "braingrid",
    text: "Every braingrid.ai link",
    reason: "the publisher credit link that the README names, checked for its tags",
  },
  {
    file: PACKAGE_TESTS,
    word: "braingrid",
    text: "(?:www\\.)?braingrid\\.ai",
    reason: "the pattern that finds the publisher credit link in the README",
  },
  ...(["kit", "braingrid"] as const).map((word) => ({
    file: PACKAGE_TESTS,
    word,
    text: 'new Set(["kit", "skills", "braingrid"])',
    reason: "the host tool names that the package test refuses as a dependency",
  })),
  {
    file: PACKAGE_TESTS,
    word: "kit",
    text: "@acme/kit-runner",
    reason: "a probe dependency that the package test must refuse",
  },
  {
    file: PACKAGE_TESTS,
    word: "braingrid",
    text: '"@braingrid/x"',
    reason: "a probe dependency that the package test must refuse",
  },
  {
    file: "README.md",
    word: "braingrid",
    text: "%40braingrid%2Fbrainfsm",
    reason: "the npm package name, URL-encoded in the version badge",
  },
  {
    file: "README.md",
    word: "braingrid",
    text: "[BrainGrid](https://www.braingrid.ai/?utm_source=github&utm_medium=readme&utm_campaign=brainfsm)",
    reason: "the publisher credit that an open-source package names",
  },
  {
    file: "README.md",
    word: "round",
    text: "A database round trip",
    reason: "a round trip is a general network term for one request and its response",
  },
  {
    file: "README.md",
    word: "task",
    text: "afterResponse: (task: () => Promise<void>) => void",
    reason: "a callback parameter name of a general web framework hook",
  },
  {
    file: "docs/adapters.md",
    word: "round",
    text: "SELECT round-trip",
    reason: "a round trip is a general network term for one request and its response",
  },
  {
    file: "changelog/entries/2026-12-06-01-define-verify-and-run-state-machines.ts",
    word: "stage",
    text: "stage multi-machine transactions",
    reason: "the general verb (prepare in steps), in a released entry that must stay byte for byte",
  },
  {
    file: "docs/changelog.md",
    word: "stage",
    text: "stage multi-machine transactions",
    reason: "the general verb, generated from the released entry",
  },
  {
    file: "docs/changelog.md",
    word: "release",
    text: "Release history for `brainfsm`",
    reason: "a software version release, the heading the changelog generator writes",
  },
  {
    file: "src/testing/correlate-scanner.ts",
    word: "merge",
    text: "const merge = (",
    reason: "an array union helper",
  },
  {
    file: "src/testing/correlate-scanner.ts",
    word: "merge",
    text: ": merge(a.",
    reason: "calls of the array union helper",
  },
  {
    file: "src/testing/scanner-ts-erase.ts",
    word: "release",
    text: "every Node 22 release",
    reason: "a Node.js version release",
  },
  {
    file: "src/testing/scanner-ts-erase.ts",
    word: "factory",
    text: "classic (default factory",
    reason: "the JSX factory function of the classic JSX transform",
  },
  {
    file: "src/testing/scanner-ts-erase.ts",
    word: "factory",
    text: "with the default factory.",
    reason: "the JSX factory function of the classic JSX transform",
  },
  {
    file: "src/testing/scanner-ts-erase.ts",
    word: "factory",
    text: "const factory of",
    reason: "a loop variable over JSX factory names",
  },
  {
    file: "src/testing/scanner-ts-erase.ts",
    word: "factory",
    text: "jsxFactory: factory",
    reason: "the TypeScript jsxFactory compiler option and its value",
  },
];

const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const HOST_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${HOST_WORDS.map((w) => escapeRe(w).replace(" ", "\\s+")).join("|")})(?![\\p{L}\\p{N}])`,
  "giu",
);
/** An allow text covers only a whole name: no letter, digit, `-` or `_` may extend it. */
const NAME_CHAR = /[\p{L}\p{N}_-]/u;
const extendsName = (content: string, at: number, text: string) =>
  (NAME_CHAR.test(text.at(-1) ?? "") && NAME_CHAR.test(content[at + text.length] ?? "")) ||
  (NAME_CHAR.test(text[0] ?? "") && NAME_CHAR.test(content[at - 1] ?? ""));

/** Returns one problem line per host word with no allow-list entry, and per entry with no reason. */
function findHostWords(files: ReadonlyMap<string, string>, allow: readonly AllowEntry[]): string[] {
  const problems: string[] = [];
  for (const [index, entry] of allow.entries()) {
    if (!entry.reason.trim() || !entry.text.trim()) {
      problems.push(
        `allow-list entry #${index} ${entry.file} "${entry.text}" has no reason or text`,
      );
    }
  }
  const valid = allow.filter((e) => e.reason.trim() && e.text.trim());
  for (const [file, content] of files) {
    const spans: Array<[number, number, string]> = [];
    for (const entry of valid) {
      if (entry.file !== file) continue;
      for (
        let at = content.indexOf(entry.text);
        at >= 0;
        at = content.indexOf(entry.text, at + 1)
      ) {
        if (!extendsName(content, at, entry.text)) {
          spans.push([at, at + entry.text.length, entry.word]);
        }
      }
    }
    for (const m of content.matchAll(HOST_RE)) {
      const start = m.index;
      const end = start + m[0].length;
      const word = m[0].toLowerCase().replace(/\s+/g, " ");
      if (spans.some(([a, b, w]) => a <= start && end <= b && w === word)) continue;
      const line = content.slice(0, start).split("\n").length;
      problems.push(`${file}:${line}: "${word}"`);
    }
  }
  return problems;
}

const walk = (dir: string): string[] =>
  readdirSync(join(ROOT, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    return statSync(join(ROOT, rel)).isDirectory() ? walk(rel) : [rel];
  });

const readGuardedTree = (): Map<string, string> => {
  const files = new Map<string, string>();
  for (const rel of [...GUARDED_DIRS.flatMap(walk), ...GUARDED_FILES]) {
    // A listed file that is missing fails its own test below, so the word scan still runs.
    if (!existsSync(join(ROOT, rel))) continue;
    const content = textOf(readFileSync(join(ROOT, rel)));
    if (content !== null) files.set(rel, content);
  }
  return files;
};

describe("FSM-10 R10: the library stays general purpose", () => {
  it("FSM-10 AC22.1: every listed file exists", () => {
    for (const rel of GUARDED_FILES) expect(existsSync(join(ROOT, rel)), rel).toBe(true);
  });

  it("FSM-10 AC22.1: the tree of this plan with no change passes", () => {
    expect(findHostWords(readGuardedTree(), ALLOW)).toEqual([]);
  });

  it("FSM-10 AC22.2: a host word in a code comment fails, naming the file, the line and the word", () => {
    const tree = readGuardedTree();
    const file = "src/core/machine.ts";
    const before = tree.get(file) ?? "";
    tree.set(file, `${before}// run the next kit stage\n`);
    const line = `${before}x`.split("\n").length;
    expect(findHostWords(tree, ALLOW)).toEqual([
      `${file}:${line}: "kit"`,
      `${file}:${line}: "stage"`,
    ]);
  });

  it("FSM-10 AC22.3: host words in the docs fail, check run across a line break included", () => {
    const tree = readGuardedTree();
    const file = "docs/api.md";
    const before = tree.get(file) ?? "";
    tree.set(file, `${before}a sandbox for each check\nrun\n`);
    const line = `${before}x`.split("\n").length;
    expect(findHostWords(tree, ALLOW)).toEqual([
      `${file}:${line}: "sandbox"`,
      `${file}:${line}: "check run"`,
    ]);
  });

  it("FSM-10 AC22.4: host words in the README fail in any letter case", () => {
    const tree = readGuardedTree();
    const before = tree.get("README.md") ?? "";
    tree.set("README.md", `${before}Approval and consent flow\n`);
    const line = `${before}x`.split("\n").length;
    expect(findHostWords(tree, ALLOW)).toEqual([
      `README.md:${line}: "approval"`,
      `README.md:${line}: "consent"`,
    ]);
  });

  it("FSM-10 AC22.5: an allow-list entry with an empty reason fails, naming the entry and its index", () => {
    const entry: AllowEntry = { file: "README.md", word: "round", text: "round trip", reason: " " };
    expect(findHostWords(new Map(), [...ALLOW, entry])).toEqual([
      `allow-list entry #${ALLOW.length} README.md "round trip" has no reason or text`,
    ]);
  });

  it("FSM-10 AC22.6: the package name in a docs import passes, and only that exact text", () => {
    const tree = readGuardedTree();
    const before = tree.get("docs/api.md") ?? "";
    tree.set("docs/api.md", `${before}import { defineMachine } from "@braingrid/brainfsm";\n`);
    expect(findHostWords(tree, ALLOW)).toEqual([]);
    tree.set("docs/api.md", `${before}see braingrid.ai\n`);
    expect(findHostWords(tree, ALLOW)).toEqual([
      `docs/api.md:${`${before}x`.split("\n").length}: "braingrid"`,
    ]);
  });

  it("FSM-10 AC22.6b: the package name covers no longer package name, and only in a listed file", () => {
    const tree = readGuardedTree();
    const before = tree.get("docs/api.md") ?? "";
    tree.set("docs/api.md", `${before}npm i @braingrid/brainfsm-private\n`);
    const line = `${before}x`.split("\n").length;
    expect(findHostWords(tree, ALLOW)).toEqual([`docs/api.md:${line}: "braingrid"`]);
    const unlisted = new Map([["docs/new-page.md", 'import "@braingrid/brainfsm";\n']]);
    expect(findHostWords(unlisted, ALLOW)).toEqual(['docs/new-page.md:1: "braingrid"']);
  });

  it("FSM-10 AC22.6c: a guarded file is read whatever its extension or NUL, and only a file that is not UTF-8 is skipped", () => {
    const utf8 = (text: string) => new TextEncoder().encode(text);
    expect(textOf(utf8("\u0000 the kit stage"))).toBe("\u0000 the kit stage");
    expect(textOf(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff]))).toBeNull();
    expect(textOf(readFileSync(join(ROOT, "docs", "assets", "logo.png")))).toBeNull();
    const files = new Map([["docs/example.mdx", "the kit stage\n"]]);
    expect(findHostWords(files, ALLOW)).toEqual([
      'docs/example.mdx:1: "kit"',
      'docs/example.mdx:1: "stage"',
    ]);
    const entry: AllowEntry = {
      file: "README.md",
      word: "check run",
      text: "a check run",
      reason: "a typed entry for the two-word host term",
    };
    expect(findHostWords(new Map([["README.md", "a check run"]]), [entry])).toEqual([]);
  });

  it("FSM-10 AC22.7: a word counts only when no letter or digit touches it", () => {
    const files = new Map([["x.md", "kitchen kit_stage kit-stage Kit. roundabout tasks"]]);
    expect(findHostWords(files, [])).toEqual([
      'x.md:1: "kit"',
      'x.md:1: "stage"',
      'x.md:1: "kit"',
      'x.md:1: "stage"',
      'x.md:1: "kit"',
    ]);
  });
});

/** The files FSM-27 created that the guard must read. */
const FSM27_CREATED = [
  "src/flow/index.ts",
  "src/flow/replay.ts",
  "src/flow/all.ts",
  "src/flow/deadlines.ts",
  "docs/examples/payment-retry.ts",
  "docs/examples/order-cancel-all.ts",
  "docs/examples/document-deadline.ts",
  "changelog/entries/2026-12-21-01-context-updates-replay-all-or-none-deadlines.ts",
  "tests/unit/context-update.test.ts",
  "tests/unit/context-update-types.test.ts",
  "tests/unit/flow-replay.test.ts",
  "tests/unit/flow-all.test.ts",
  "tests/unit/flow-deadlines.test.ts",
  "tests/unit/package-surface.test.ts",
  "tests/unit/own-descriptor-fields.test.ts",
  "tests/unit/workflow-receipt-keys.test.ts",
  "tests/support/runner-diagnostics-calls.ts",
  "tests/integration/runner-context-update.test.ts",
  "tests/support/results-recorder.ts",
  "tests/support/require-scan.ts",
];

describe("FSM-27 R12: the word guard covers the new files and every extension", () => {
  (["src/flow/index.ts", "docs/examples/payment-retry.ts"] as const).forEach((rel, i) => {
    it(`FSM-27 AC18.${i + 1}: ${rel} passes as shipped`, () => {
      const tree = readGuardedTree();
      expect(tree.has(rel), rel).toBe(true);
      expect(findHostWords(new Map([[rel, tree.get(rel) ?? ""]]), ALLOW)).toEqual([]);
    });
  });

  const withTempFile = (rel: string, text: string) => {
    const file = join(ROOT, rel);
    expect(existsSync(file), rel).toBe(false);
    writeFileSync(file, text);
    try {
      return findHostWords(readGuardedTree(), ALLOW);
    } finally {
      rmSync(file, { force: true });
    }
  };

  it('FSM-27 AC18.3: a temporary docs/notes.txt with "each kit sends" fails, naming the file and "kit"', () => {
    expect(withTempFile("docs/notes.txt", "each kit sends\n")).toEqual(['docs/notes.txt:1: "kit"']);
  });

  it('FSM-27 AC18.4: a temporary docs/notes.weird-ext with "a merge of rows" fails, naming the file and "merge"', () => {
    expect(withTempFile("docs/notes.weird-ext", "a merge of rows\n")).toEqual([
      'docs/notes.weird-ext:1: "merge"',
    ]);
  });

  it("FSM-27 AC18.5: each file this plan created is read by the guard, and passes", () => {
    const tree = readGuardedTree();
    for (const rel of FSM27_CREATED) {
      expect(tree.has(rel), rel).toBe(true);
      expect(findHostWords(new Map([[rel, tree.get(rel) ?? ""]]), ALLOW), rel).toEqual([]);
    }
  });

  it('FSM-27 AC18.6: docs/examples/order-cancel-all.ts plus "the kit" fails, naming "kit" only', () => {
    const rel = "docs/examples/order-cancel-all.ts";
    const tree = readGuardedTree();
    const before = tree.get(rel) ?? "";
    expect(before).toContain("@braingrid/brainfsm");
    tree.set(rel, `${before}// the kit\n`);
    const line = `${before}x`.split("\n").length;
    expect(findHostWords(tree, ALLOW)).toEqual([`${rel}:${line}: "kit"`]);
  });
});
