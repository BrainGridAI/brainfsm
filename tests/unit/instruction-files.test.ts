import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");

describe("the instruction files", () => {
  it("CLAUDE.md only imports AGENTS.md", () => {
    expect(readFileSync(join(ROOT, "CLAUDE.md"), "utf8").trim()).toBe("@AGENTS.md");
  });

  it("AGENTS.md has one title and no pointer back to CLAUDE.md", () => {
    const agents = readFileSync(join(ROOT, "AGENTS.md"), "utf8");
    expect(agents.match(/^# /gm)).toHaveLength(1);
    expect(agents).not.toContain("Read `CLAUDE.md` first");
  });

  it("no other test reads the rules from CLAUDE.md, which holds only the import", () => {
    const dir = join(ROOT, "tests", "unit");
    const readers = readdirSync(dir)
      .filter((name) => name.endsWith(".test.ts") && name !== "instruction-files.test.ts")
      .filter((name) => readFileSync(join(dir, name), "utf8").includes('"CLAUDE.md"'));
    expect(readers).toEqual([]);
  });

  it("AGENTS.md stays below the 32 KiB that Codex reads", () => {
    expect(Buffer.byteLength(readFileSync(join(ROOT, "AGENTS.md")))).toBeLessThan(32 * 1024);
  });
});
