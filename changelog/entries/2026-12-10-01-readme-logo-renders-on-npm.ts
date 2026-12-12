import type { ChangelogEntry } from "../changelog-data.js";

export default {
  slug: "readme-logo-renders-on-npm",
  kind: "fix",
  title: "README logo renders on npm",
  date: "2026-12-10",
  summary:
    "The package now ships `docs/assets/logo.png` and `docs/assets/logo.svg`, and the README loads the logo from the published package, so it shows on npmjs.com and GitHub.",
  items: [],
} satisfies ChangelogEntry;
