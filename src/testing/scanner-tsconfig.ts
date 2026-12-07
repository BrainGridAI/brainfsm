export interface TsPathMapping {
  readonly prefix: string;
  readonly suffix: string;
  readonly hasWildcard: boolean;
  readonly targets: readonly string[];
}

export interface ResolvedTsConfigPaths {
  readonly configDir: string;
  readonly baseUrlDir: string | null;
  readonly mappings: readonly TsPathMapping[];
}

const SOURCE_RESOLVE_EXTENSIONS: readonly string[] = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  "/index.ts",
  "/index.tsx",
  "/index.mts",
  "/index.js",
  "/index.mjs",
  "/index.cjs",
];

/**
 * Strip `//` and `/* ... * /` comments plus trailing commas from `tsconfig.json` text
 * while leaving string literals intact.
 */
export function stripJsonCommentsAndTrailingCommas(raw: string): string {
  let out = "";
  let i = 0;
  const n = raw.length;
  let inString = false;

  while (i < n) {
    const ch = raw[i] ?? "";
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < n) {
        out += raw[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }

    if (ch === "/" && raw[i + 1] === "/") {
      i += 2;
      while (i < n && raw[i] !== "\n" && raw[i] !== "\r") {
        i++;
      }
      continue;
    }

    if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < n && !(raw[i] === "*" && raw[i + 1] === "/")) {
        i++;
      }
      i += 2;
      continue;
    }

    if (ch === ",") {
      let look = i + 1;
      while (look < n) {
        const lc = raw[look] ?? "";
        if (lc === " " || lc === "\t" || lc === "\r" || lc === "\n") {
          look++;
          continue;
        }
        if (lc === "/" && raw[look + 1] === "/") {
          look += 2;
          while (look < n && raw[look] !== "\n" && raw[look] !== "\r") look++;
          continue;
        }
        if (lc === "/" && raw[look + 1] === "*") {
          look += 2;
          while (look < n && !(raw[look] === "*" && raw[look + 1] === "/")) look++;
          look += 2;
          continue;
        }
        break;
      }
      const nextSig = raw[look];
      if (nextSig === "}" || nextSig === "]") {
        i++;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out;
}

export async function loadNearestTsConfigPaths(
  startDir: string,
  fsOps: {
    readonly readFile: (p: string, enc: "utf8") => Promise<string>;
    readonly stat: (p: string) => Promise<{ isFile(): boolean }>;
  },
  pathOps: {
    readonly dirname: (p: string) => string;
    readonly resolve: (...parts: string[]) => string;
    readonly join: (...parts: string[]) => string;
  },
): Promise<ResolvedTsConfigPaths | null> {
  const parseConfigChain = async (
    configPath: string,
    depth: number,
  ): Promise<{
    configDir: string;
    baseUrlDir: string | null;
    pathsObj: Record<string, readonly string[]>;
    pathsBaseDir: string;
  } | null> => {
    if (depth > 6) return null;
    let raw: string;
    try {
      raw = await fsOps.readFile(configPath, "utf8");
    } catch {
      return null;
    }
    let parsed: Record<string, unknown>;
    try {
      const cleaned = stripJsonCommentsAndTrailingCommas(raw);
      const val: unknown = JSON.parse(cleaned);
      if (val === null || typeof val !== "object" || Array.isArray(val)) return null;
      parsed = val as Record<string, unknown>;
    } catch {
      return null;
    }

    const cfgDir = pathOps.dirname(configPath);
    let inherited: {
      configDir: string;
      baseUrlDir: string | null;
      pathsObj: Record<string, readonly string[]>;
      pathsBaseDir: string;
    } | null = null;

    if (typeof parsed.extends === "string" && parsed.extends.startsWith(".")) {
      let extPath = pathOps.resolve(cfgDir, parsed.extends);
      if (!extPath.endsWith(".json")) extPath += ".json";
      inherited = await parseConfigChain(extPath, depth + 1);
    }

    const co =
      parsed.compilerOptions !== null &&
      typeof parsed.compilerOptions === "object" &&
      !Array.isArray(parsed.compilerOptions)
        ? (parsed.compilerOptions as Record<string, unknown>)
        : {};

    const baseUrlDir =
      typeof co.baseUrl === "string"
        ? pathOps.resolve(cfgDir, co.baseUrl)
        : (inherited?.baseUrlDir ?? null);

    let pathsObj = inherited?.pathsObj ?? {};
    let pathsBaseDir = inherited?.pathsBaseDir ?? baseUrlDir ?? cfgDir;
    if (co.paths !== null && typeof co.paths === "object" && !Array.isArray(co.paths)) {
      const nextPaths: Record<string, readonly string[]> = {};
      for (const [pat, arr] of Object.entries(co.paths as Record<string, unknown>)) {
        if (Array.isArray(arr)) {
          const strs = arr.filter((x): x is string => typeof x === "string");
          if (strs.length > 0) nextPaths[pat] = strs;
        }
      }
      pathsObj = nextPaths;
      pathsBaseDir = typeof co.baseUrl === "string" ? pathOps.resolve(cfgDir, co.baseUrl) : cfgDir;
    }

    return { configDir: cfgDir, baseUrlDir, pathsObj, pathsBaseDir };
  };

  let dir = startDir;
  for (let hop = 0; hop < 8; hop++) {
    const candidate = pathOps.join(dir, "tsconfig.json");
    try {
      const st = await fsOps.stat(candidate);
      if (st.isFile()) {
        const chain = await parseConfigChain(candidate, 0);
        if (chain) {
          const mappings: TsPathMapping[] = [];
          for (const [pattern, rawTargets] of Object.entries(chain.pathsObj)) {
            const starIdx = pattern.indexOf("*");
            const resolvedTargets = rawTargets.map((t) => pathOps.resolve(chain.pathsBaseDir, t));
            if (starIdx === -1) {
              mappings.push({
                prefix: pattern,
                suffix: "",
                hasWildcard: false,
                targets: resolvedTargets,
              });
            } else {
              mappings.push({
                prefix: pattern.slice(0, starIdx),
                suffix: pattern.slice(starIdx + 1),
                hasWildcard: true,
                targets: resolvedTargets,
              });
            }
          }
          return {
            configDir: chain.configDir,
            baseUrlDir: chain.baseUrlDir,
            mappings,
          };
        }
      }
    } catch {
      // keep walking upward
    }
    const parent = pathOps.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return null;
}

export async function probeModuleFileCandidates(
  baseTarget: string,
  statFn: (p: string) => Promise<{ isFile(): boolean }>,
  realpathFn: (p: string) => Promise<string>,
): Promise<string | null> {
  const stripped = baseTarget.replace(/\.(?:[cm]?js|jsx)$/i, "");
  const bases = stripped !== baseTarget ? [stripped, baseTarget] : [baseTarget];

  for (const b of bases) {
    for (const ext of SOURCE_RESOLVE_EXTENSIONS) {
      const candidate = `${b}${ext}`;
      try {
        const st = await statFn(candidate);
        if (st.isFile()) {
          return await realpathFn(candidate);
        }
      } catch {
        // try next extension
      }
    }
  }
  return null;
}

export async function resolvePathAliasOrSubpathSpecifier(
  spec: string,
  fromDir: string,
  rootReal: string,
  tsPaths: ResolvedTsConfigPaths | null,
  subpathImports: ReadonlyMap<string, string>,
  statFn: (p: string) => Promise<{ isFile(): boolean }>,
  realpathFn: (p: string) => Promise<string>,
  resolveFn: (...parts: string[]) => string,
): Promise<{ readonly realPath: string | null; readonly matchedRule: boolean }> {
  // 1. Node `package.json#imports` (`#shim`, `#internal/*`)
  if (spec.startsWith("#")) {
    const directTarget = subpathImports.get(spec);
    if (directTarget !== undefined) {
      const found = await probeModuleFileCandidates(directTarget, statFn, realpathFn);
      return { realPath: found, matchedRule: true };
    }
    for (const [pat, targetTpl] of subpathImports) {
      const star = pat.indexOf("*");
      if (star !== -1) {
        const pre = pat.slice(0, star);
        const suf = pat.slice(star + 1);
        if (spec.startsWith(pre) && spec.endsWith(suf) && spec.length >= pre.length + suf.length) {
          const mid = spec.slice(pre.length, spec.length - suf.length);
          const expanded = targetTpl.replace("*", mid);
          const found = await probeModuleFileCandidates(expanded, statFn, realpathFn);
          return { realPath: found, matchedRule: true };
        }
      }
    }
    return { realPath: null, matchedRule: true };
  }

  // 2. `tsconfig.json` `compilerOptions.paths`
  if (tsPaths !== null) {
    for (const m of tsPaths.mappings) {
      if (!m.hasWildcard) {
        if (spec === m.prefix) {
          for (const target of m.targets) {
            const found = await probeModuleFileCandidates(target, statFn, realpathFn);
            if (found !== null) return { realPath: found, matchedRule: true };
          }
          return { realPath: null, matchedRule: true };
        }
      } else if (
        spec.startsWith(m.prefix) &&
        spec.endsWith(m.suffix) &&
        spec.length >= m.prefix.length + m.suffix.length
      ) {
        const matched = spec.slice(m.prefix.length, spec.length - m.suffix.length);
        for (const targetTpl of m.targets) {
          const expanded = targetTpl.replace("*", matched);
          const found = await probeModuleFileCandidates(expanded, statFn, realpathFn);
          if (found !== null) return { realPath: found, matchedRule: true };
        }
        return { realPath: null, matchedRule: true };
      }
    }

    // 3. `compilerOptions.baseUrl` non-relative lookup
    if (tsPaths.baseUrlDir !== null && !spec.startsWith(".")) {
      const baseCandidate = resolveFn(tsPaths.baseUrlDir, spec);
      const found = await probeModuleFileCandidates(baseCandidate, statFn, realpathFn);
      if (found !== null) {
        return { realPath: found, matchedRule: true };
      }
    }
  }

  // 4. Conventional `@/...` or `~/...` fallback (`<tsconfigDir>/src/...`, `<rootReal>/src/...`, `<rootReal>/...`)
  if (spec.startsWith("@/") || spec.startsWith("~/")) {
    const sub = spec.slice(2);
    const searchBases = [
      ...(tsPaths ? [resolveFn(tsPaths.configDir, "src"), tsPaths.configDir] : []),
      resolveFn(rootReal, "src"),
      rootReal,
      fromDir,
    ];
    for (const base of searchBases) {
      const found = await probeModuleFileCandidates(resolveFn(base, sub), statFn, realpathFn);
      if (found !== null) {
        return { realPath: found, matchedRule: true };
      }
    }
    return { realPath: null, matchedRule: true };
  }

  return { realPath: null, matchedRule: false };
}

/**
 * Resolve the exact canonical `realpath` of THIS running `brainfsm` installation root
 * in both ESM (`.mjs` / Vitest `.ts`) and CommonJS (`.cjs`) without `import.meta` syntax,
 * preventing spoofed nested `package.json` directories from bypassing scanning.
 */
export async function resolveOwnBrainfsmPackageRoot(
  realpathFn: (p: string) => Promise<string>,
  dirnameFn: (p: string) => string,
  resolveFn: (...parts: string[]) => string,
  fileURLToPathFn: (u: string) => string,
  readFileFn: (p: string, enc: "utf8") => Promise<string>,
): Promise<string | null> {
  const verifyCandidateRoot = async (selfFile: string): Promise<string | null> => {
    try {
      const candidateRoot = resolveFn(dirnameFn(selfFile), "..", "..");
      const pkgRaw = await readFileFn(resolveFn(candidateRoot, "package.json"), "utf8");
      const parsed = JSON.parse(pkgRaw) as { readonly name?: unknown };
      if (parsed && parsed.name === "brainfsm") {
        return await realpathFn(candidateRoot);
      }
    } catch {
      // not a valid brainfsm package root
    }
    return null;
  };

  // Evaluate stack frames for either `file://...` URLs (ESM) or filesystem paths (CJS/Vitest),
  // never trusting writable `globalThis.__dirname` and verifying `package.json` `name === "brainfsm"`.
  const stack = new Error().stack ?? "";
  for (const rawLine of stack.split("\n")) {
    const fileUrlMatch = /file:\/\/[^\s)]+/.exec(rawLine);
    if (fileUrlMatch) {
      const rawUrl = fileUrlMatch[0].replace(/:\d+:\d+$/, "");
      try {
        const selfFile = fileURLToPathFn(rawUrl);
        if (selfFile.includes("scanner-tsconfig.") || selfFile.includes("correlate-scanner.")) {
          const verified = await verifyCandidateRoot(selfFile);
          if (verified !== null) return verified;
        }
      } catch {
        // continue scanning frames
      }
    }
    const absMatch =
      /\(((?:\/|[A-Za-z]:[\\/])[^():\r\n]+):\d+:\d+\)/.exec(rawLine) ??
      /\bat\s+((?:\/|[A-Za-z]:[\\/])[^():\r\n]+):\d+:\d+/.exec(rawLine);
    if (absMatch?.[1]) {
      const selfFile = absMatch[1].trim();
      if (selfFile.includes("scanner-tsconfig.") || selfFile.includes("correlate-scanner.")) {
        const verified = await verifyCandidateRoot(selfFile);
        if (verified !== null) return verified;
      }
    }
  }

  return null;
}
