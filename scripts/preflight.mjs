#!/usr/bin/env node

const [major, minor] = process.versions.node.split(".").map(Number);
const gaps = [];

if (major < 22 || (major === 22 && minor < 5)) {
  gaps.push(`Node >= 22.5.0 required for node:sqlite tests (found ${process.versions.node})`);
}

if (gaps.length > 0) {
  process.stderr.write(`release preflight: ${gaps.length} gap(s)\n- ${gaps.join("\n- ")}\n`);
  process.exit(1);
}

process.stdout.write("release preflight: no gaps\n");
