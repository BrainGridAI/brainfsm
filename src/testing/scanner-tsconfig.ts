export interface TsPathMapping {
  readonly prefix: string;
  readonly suffix: string;
  readonly hasWildcard: boolean;
  readonly targets: readonly string[];
}

export interface ResolvedTsConfigPaths {
  readonly configDir: string;
  readonly baseUrlDir: string | null;
  readonly baseUrlDirs?: readonly string[];
  readonly mappings: readonly TsPathMapping[];
  readonly configErrors?: readonly string[];
  /** Every `jsxFactory`, `jsxFragmentFactory` and `jsxImportSource` value in the config chain. */
  readonly jsxOptions?: JsxConfigOptions;
}

export interface JsxConfigOptions {
  readonly factories: readonly string[];
  readonly fragmentFactories: readonly string[];
  readonly importSources: readonly string[];
}

const DIRECT_FILE_EXTENSIONS: readonly string[] = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
];

const DIR_INDEX_EXTENSIONS: readonly string[] = [
  "/index.ts",
  "/index.tsx",
  "/index.mts",
  "/index.cts",
  "/index.js",
  "/index.jsx",
  "/index.mjs",
  "/index.cjs",
];

const SOURCE_RESOLVE_EXTENSIONS: readonly string[] = [
  ...DIRECT_FILE_EXTENSIONS,
  ...DIR_INDEX_EXTENSIONS,
];

/**
 * Strip UTF-8 BOM, `//` and `/* ... * /` comments, and trailing commas from `tsconfig.json` text
 * while leaving string literals intact.
 */
export function stripJsonCommentsAndTrailingCommas(raw: string): string {
  const src = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  let out = "";
  let i = 0;
  const n = src.length;
  let inString = false;

  while (i < n) {
    const ch = src[i] ?? "";
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < n) {
        out += src[i + 1] ?? "";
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

    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < n && src[i] !== "\n" && src[i] !== "\r") {
        i++;
      }
      continue;
    }

    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        i++;
      }
      i += 2;
      continue;
    }

    if (ch === ",") {
      let look = i + 1;
      while (look < n) {
        const lc = src[look] ?? "";
        if (lc === " " || lc === "\t" || lc === "\r" || lc === "\n") {
          look++;
          continue;
        }
        if (lc === "/" && src[look + 1] === "/") {
          look += 2;
          while (look < n && src[look] !== "\n" && src[look] !== "\r") look++;
          continue;
        }
        if (lc === "/" && src[look + 1] === "*") {
          look += 2;
          while (look < n && !(src[look] === "*" && src[look + 1] === "/")) look++;
          look += 2;
          continue;
        }
        break;
      }
      const nextSig = src[look];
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

const CONFIG_DIR_TOKEN = `\${${"configDir"}}`;

function substituteConfigDir(value: string, leafConfigDir: string): string {
  return value.includes(CONFIG_DIR_TOKEN)
    ? value.split(CONFIG_DIR_TOKEN).join(leafConfigDir)
    : value;
}

function splitBarePackageSpec(spec: string): {
  readonly pkgName: string;
  readonly subpath: string;
} {
  if (spec.startsWith("@")) {
    const parts = spec.split("/");
    const pkgName = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec;
    return { pkgName, subpath: spec.slice(pkgName.length) };
  }
  const pkgName = spec.split("/")[0] ?? spec;
  return { pkgName, subpath: spec.slice(pkgName.length) };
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
  const isFileOk = async (p: string): Promise<boolean> => {
    try {
      return (await fsOps.stat(p)).isFile();
    } catch {
      return false;
    }
  };

  const resolveExtendsSpec = async (
    fromConfigDir: string,
    extSpec: string,
  ): Promise<{ readonly path: string | null; readonly isLocalRelative: boolean }> => {
    const isLocal =
      extSpec.startsWith(".") || extSpec.startsWith("/") || /^[A-Za-z]:[\\/]/.test(extSpec);
    if (isLocal) {
      const base = pathOps.resolve(fromConfigDir, extSpec);
      const candidates = base.endsWith(".json")
        ? [base]
        : [base, `${base}.json`, pathOps.join(base, "tsconfig.json")];
      for (const c of candidates) {
        if (await isFileOk(c)) return { path: c, isLocalRelative: true };
      }
      return { path: null, isLocalRelative: true };
    }

    // Package `extends` (e.g. `"@tsconfig/node22/tsconfig.json"`, `"@acme/tsconfig/base"`, `"@acme/tsconfig"`)
    const { pkgName, subpath } = splitBarePackageSpec(extSpec);
    let searchDir = fromConfigDir;
    for (let hop = 0; hop < 8; hop++) {
      const nmPkgDir = pathOps.join(searchDir, "node_modules", pkgName);
      if (subpath.length > 0) {
        const subTarget = pathOps.join(nmPkgDir, subpath);
        const candidates = subTarget.endsWith(".json")
          ? [subTarget]
          : [subTarget, `${subTarget}.json`, pathOps.join(subTarget, "tsconfig.json")];
        for (const c of candidates) {
          if (await isFileOk(c)) return { path: c, isLocalRelative: false };
        }
      } else {
        const pkgJsonPath = pathOps.join(nmPkgDir, "package.json");
        if (await isFileOk(pkgJsonPath)) {
          try {
            const pkgRaw = await fsOps.readFile(pkgJsonPath, "utf8");
            const pkgObj = JSON.parse(stripJsonCommentsAndTrailingCommas(pkgRaw)) as {
              readonly tsconfig?: unknown;
              readonly exports?: unknown;
            };
            if (typeof pkgObj.tsconfig === "string") {
              const target = pathOps.resolve(nmPkgDir, pkgObj.tsconfig);
              if (await isFileOk(target)) return { path: target, isLocalRelative: false };
            }
            if (pkgObj.exports && typeof pkgObj.exports === "object") {
              const expRec = pkgObj.exports as Record<string, unknown>;
              for (const k of [".", "./tsconfig.json"]) {
                if (typeof expRec[k] === "string") {
                  const target = pathOps.resolve(nmPkgDir, expRec[k] as string);
                  if (await isFileOk(target)) return { path: target, isLocalRelative: false };
                }
              }
            }
          } catch {
            // fall through to tsconfig.json probe
          }
          const defaultTsConfig = pathOps.join(nmPkgDir, "tsconfig.json");
          if (await isFileOk(defaultTsConfig)) {
            return { path: defaultTsConfig, isLocalRelative: false };
          }
        }
      }
      const parent = pathOps.dirname(searchDir);
      if (parent === searchDir) break;
      searchDir = parent;
    }

    return { path: null, isLocalRelative: false };
  };

  interface InheritedChainState {
    readonly configDir: string;
    readonly rawBaseUrl: string | null;
    readonly baseUrlDeclDir: string | null;
    readonly pathsObj: Record<string, readonly string[]>;
    readonly pathsDeclDir: string;
    readonly references: readonly string[];
  }

  const configErrors: string[] = [];
  const jsxFactories = new Set<string>();
  const jsxFragmentFactories = new Set<string>();
  const jsxImportSources = new Set<string>();
  const jsxOptions = (): JsxConfigOptions => ({
    factories: [...jsxFactories],
    fragmentFactories: [...jsxFragmentFactories],
    importSources: [...jsxImportSources],
  });

  const parseConfigChain = async (
    configPath: string,
    leafConfigDir: string,
    depth: number,
    seenChain: ReadonlySet<string>,
  ): Promise<InheritedChainState | null> => {
    if (depth > 10 || seenChain.has(configPath)) return null;
    const nextSeen = new Set(seenChain);
    nextSeen.add(configPath);

    let raw: string;
    try {
      raw = await fsOps.readFile(configPath, "utf8");
    } catch {
      configErrors.push(`unreadable tsconfig file "${configPath}"`);
      return null;
    }

    let parsed: Record<string, unknown>;
    try {
      const cleaned = stripJsonCommentsAndTrailingCommas(raw);
      const val: unknown = JSON.parse(cleaned);
      if (val === null || typeof val !== "object" || Array.isArray(val)) {
        configErrors.push(`invalid non-object tsconfig JSON in "${configPath}"`);
        return null;
      }
      parsed = val as Record<string, unknown>;
    } catch {
      configErrors.push(`malformed JSON in tsconfig file "${configPath}"`);
      return null;
    }

    const cfgDir = pathOps.dirname(configPath);
    const rawExtendsList: string[] = [];
    if (typeof parsed.extends === "string") {
      rawExtendsList.push(parsed.extends);
    } else if (Array.isArray(parsed.extends)) {
      for (const item of parsed.extends) {
        if (typeof item === "string") rawExtendsList.push(item);
      }
    }

    let rawBaseUrl: string | null = null;
    let baseUrlDeclDir: string | null = null;
    let pathsObj: Record<string, readonly string[]> = {};
    let pathsDeclDir = cfgDir;

    for (const extSpec of rawExtendsList) {
      const resolvedExt = await resolveExtendsSpec(
        cfgDir,
        substituteConfigDir(extSpec, leafConfigDir),
      );
      if (resolvedExt.path === null) {
        if (resolvedExt.isLocalRelative) {
          configErrors.push(`unresolved relative extends "${extSpec}" in "${configPath}"`);
        }
        continue;
      }
      const baseChain = await parseConfigChain(
        resolvedExt.path,
        leafConfigDir,
        depth + 1,
        nextSeen,
      );
      if (baseChain) {
        if (baseChain.rawBaseUrl !== null) {
          rawBaseUrl = baseChain.rawBaseUrl;
          baseUrlDeclDir = baseChain.baseUrlDeclDir;
        }
        if (Object.keys(baseChain.pathsObj).length > 0) {
          pathsObj = baseChain.pathsObj;
          pathsDeclDir = baseChain.pathsDeclDir;
        }
      }
    }

    const co =
      parsed.compilerOptions !== null &&
      typeof parsed.compilerOptions === "object" &&
      !Array.isArray(parsed.compilerOptions)
        ? (parsed.compilerOptions as Record<string, unknown>)
        : {};

    // Collect JSX options from every config in the chain: a bundler may honor any of them.
    if (typeof co.jsxFactory === "string") jsxFactories.add(co.jsxFactory);
    if (typeof co.jsxFragmentFactory === "string") jsxFragmentFactories.add(co.jsxFragmentFactory);
    if (typeof co.jsxImportSource === "string") jsxImportSources.add(co.jsxImportSource);

    if (typeof co.baseUrl === "string") {
      rawBaseUrl = co.baseUrl;
      baseUrlDeclDir = cfgDir;
    }

    if (co.paths !== null && typeof co.paths === "object" && !Array.isArray(co.paths)) {
      const nextPaths: Record<string, readonly string[]> = {};
      for (const [pat, arr] of Object.entries(co.paths as Record<string, unknown>)) {
        if (Array.isArray(arr)) {
          const strs = arr.filter((x): x is string => typeof x === "string");
          if (strs.length > 0) nextPaths[pat] = strs;
        }
      }
      pathsObj = nextPaths;
      pathsDeclDir = cfgDir;
    }

    const references: string[] = [];
    if (Array.isArray(parsed.references)) {
      for (const refItem of parsed.references) {
        if (
          refItem !== null &&
          typeof refItem === "object" &&
          typeof (refItem as { readonly path?: unknown }).path === "string"
        ) {
          const refRaw = substituteConfigDir(
            (refItem as { readonly path: string }).path,
            leafConfigDir,
          );
          const refBase = pathOps.resolve(cfgDir, refRaw);
          const refCandidates = refBase.endsWith(".json")
            ? [refBase]
            : [pathOps.join(refBase, "tsconfig.json"), `${refBase}.json`];
          let matchedRef: string | null = null;
          for (const rc of refCandidates) {
            if (await isFileOk(rc)) {
              matchedRef = rc;
              break;
            }
          }
          if (matchedRef !== null) {
            references.push(matchedRef);
          }
        }
      }
    }

    return {
      configDir: cfgDir,
      rawBaseUrl,
      baseUrlDeclDir,
      pathsObj,
      pathsDeclDir,
      references,
    };
  };

  const visitedRootConfigs = new Set<string>();
  const evaluateRootConfigGraph = async (
    rootConfigPath: string,
    depth: number,
  ): Promise<{
    readonly configDir: string;
    readonly baseUrlDirs: readonly string[];
    readonly mappings: readonly TsPathMapping[];
  } | null> => {
    if (depth > 8 || visitedRootConfigs.has(rootConfigPath)) return null;
    visitedRootConfigs.add(rootConfigPath);

    const leafDir = pathOps.dirname(rootConfigPath);
    const chain = await parseConfigChain(rootConfigPath, leafDir, 0, new Set());
    if (!chain) return null;

    const baseUrlDirs: string[] = [];
    const mappings: TsPathMapping[] = [];

    const effectiveBaseUrlDir =
      chain.rawBaseUrl !== null && chain.baseUrlDeclDir !== null
        ? pathOps.resolve(chain.baseUrlDeclDir, substituteConfigDir(chain.rawBaseUrl, leafDir))
        : null;
    if (effectiveBaseUrlDir !== null) {
      baseUrlDirs.push(effectiveBaseUrlDir);
    }

    // In TypeScript, relative `paths` entries resolve against `baseUrl` when `baseUrl` is active
    // and was declared at or after `paths`, or against the directory of the config declaring `paths`.
    const targetResolutionBase = effectiveBaseUrlDir ?? chain.pathsDeclDir;
    for (const [pattern, rawTargets] of Object.entries(chain.pathsObj)) {
      const starIdx = pattern.indexOf("*");
      const resolvedTargets = rawTargets.map((t) =>
        pathOps.resolve(targetResolutionBase, substituteConfigDir(t, leafDir)),
      );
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

    for (const refConfigPath of chain.references) {
      const subGraph = await evaluateRootConfigGraph(refConfigPath, depth + 1);
      if (subGraph) {
        for (const b of subGraph.baseUrlDirs) {
          if (!baseUrlDirs.includes(b)) baseUrlDirs.push(b);
        }
        mappings.push(...subGraph.mappings);
      }
    }

    return {
      configDir: leafDir,
      baseUrlDirs,
      mappings,
    };
  };

  let dir = startDir;
  for (let hop = 0; hop < 8; hop++) {
    for (const configFileName of ["tsconfig.json", "jsconfig.json"]) {
      const candidate = pathOps.join(dir, configFileName);
      if (await isFileOk(candidate)) {
        const evaluated = await evaluateRootConfigGraph(candidate, 0);
        if (evaluated) {
          return {
            configDir: evaluated.configDir,
            baseUrlDir: evaluated.baseUrlDirs[0] ?? null,
            baseUrlDirs: evaluated.baseUrlDirs,
            mappings: evaluated.mappings,
            configErrors,
            jsxOptions: jsxOptions(),
          };
        }
        if (configErrors.length > 0) {
          return {
            configDir: dir,
            baseUrlDir: null,
            baseUrlDirs: [],
            mappings: [],
            configErrors,
            jsxOptions: jsxOptions(),
          };
        }
      }
    }
    const parent = pathOps.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return null;
}

function joinDirPkgTarget(cleanBase: string, pkgTarget: string): string {
  if (pkgTarget.startsWith("/") || /^[A-Za-z]:[\\/]/.test(pkgTarget)) {
    return pkgTarget.replace(/\/+$/, "");
  }
  return `${cleanBase}/${pkgTarget.replace(/^\.\//, "").replace(/\/+$/, "")}`;
}

export async function probeAllModuleFileCandidates(
  baseTarget: string,
  statFn: (p: string) => Promise<{ isFile(): boolean }>,
  realpathFn: (p: string) => Promise<string>,
  readFileFn?: (p: string, enc: "utf8") => Promise<string>,
  directoryOnly = false,
): Promise<readonly string[]> {
  const cleanBase = directoryOnly ? baseTarget.replace(/\/+$/, "") : baseTarget;
  const candidates: string[] = [];

  if (!directoryOnly) {
    if (/\.mjs$/i.test(cleanBase)) {
      const stem = cleanBase.slice(0, -4);
      candidates.push(cleanBase, `${stem}.mts`);
    } else if (/\.cjs$/i.test(cleanBase)) {
      const stem = cleanBase.slice(0, -4);
      candidates.push(cleanBase, `${stem}.cts`);
    } else if (/\.jsx$/i.test(cleanBase)) {
      const stem = cleanBase.slice(0, -4);
      candidates.push(cleanBase, `${stem}.tsx`, `${stem}.ts`, `${stem}.js`);
    } else if (/\.js$/i.test(cleanBase)) {
      const stem = cleanBase.slice(0, -3);
      candidates.push(cleanBase, `${stem}.ts`, `${stem}.tsx`, `${stem}.jsx`);
    }
    for (const ext of DIRECT_FILE_EXTENSIONS) {
      candidates.push(`${cleanBase}${ext}`);
    }
  }

  if (readFileFn !== undefined) {
    try {
      const dirPkgRaw = await readFileFn(`${cleanBase}/package.json`, "utf8");
      const dirPkg = JSON.parse(dirPkgRaw) as {
        exports?: unknown;
        main?: unknown;
        module?: unknown;
      };
      if (typeof dirPkg.main === "string" && dirPkg.main.length > 0) {
        const mainBase = joinDirPkgTarget(cleanBase, dirPkg.main);
        for (const ext of SOURCE_RESOLVE_EXTENSIONS) {
          candidates.push(`${mainBase}${ext}`);
        }
      }
      if (dirPkg.exports !== undefined) {
        for (const expTarget of collectPackageExportCandidates(dirPkg.exports)) {
          const expBase = joinDirPkgTarget(cleanBase, expTarget);
          for (const ext of SOURCE_RESOLVE_EXTENSIONS) {
            candidates.push(`${expBase}${ext}`);
          }
        }
      }
      if (typeof dirPkg.module === "string" && dirPkg.module.length > 0) {
        const modBase = joinDirPkgTarget(cleanBase, dirPkg.module);
        for (const ext of SOURCE_RESOLVE_EXTENSIONS) {
          candidates.push(`${modBase}${ext}`);
        }
      }
    } catch {
      // no readable directory package.json
    }
  }
  for (const ext of DIR_INDEX_EXTENSIONS) {
    candidates.push(`${cleanBase}${ext}`);
  }

  const found: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    try {
      const st = await statFn(candidate);
      if (st.isFile()) {
        const rp = await realpathFn(candidate);
        if (!seen.has(rp)) {
          seen.add(rp);
          found.push(rp);
        }
      }
    } catch {
      // try next candidate
    }
  }
  return found;
}

export async function probeModuleFileCandidates(
  baseTarget: string,
  statFn: (p: string) => Promise<{ isFile(): boolean }>,
  realpathFn: (p: string) => Promise<string>,
  readFileFn?: (p: string, enc: "utf8") => Promise<string>,
  directoryOnly = false,
): Promise<string | null> {
  const all = await probeAllModuleFileCandidates(
    baseTarget,
    statFn,
    realpathFn,
    readFileFn,
    directoryOnly,
  );
  return all[0] ?? null;
}

export interface EnclosingSelfPackage {
  readonly name: string;
  readonly dirReal: string;
  readonly hasExports: boolean;
  readonly exportsField: unknown;
  readonly main?: unknown;
  readonly module?: unknown;
  readonly browser?: unknown;
}

function collectPackageExportCandidates(val: unknown, starReplacement?: string): string[] {
  const results: string[] = [];
  const visit = (cur: unknown): void => {
    if (typeof cur === "string") {
      const resolvedStr =
        starReplacement !== undefined ? cur.split("*").join(starReplacement) : cur;
      if (!/\.d\.[cm]?ts$/i.test(resolvedStr)) {
        results.push(resolvedStr);
      }
    } else if (Array.isArray(cur)) {
      for (const item of cur) visit(item);
    } else if (cur !== null && typeof cur === "object") {
      const rec = cur as Record<string, unknown>;
      for (const preferred of ["import", "require", "node", "browser", "default"]) {
        if (preferred in rec) visit(rec[preferred]);
      }
      for (const [condKey, sub] of Object.entries(rec)) {
        if (condKey === "types") continue;
        visit(sub);
      }
    }
  };
  visit(val);
  return Array.from(new Set(results));
}

export async function resolvePathAliasOrSubpathSpecifier(
  spec: string,
  fromDir: string,
  rootReal: string,
  tsPaths: ResolvedTsConfigPaths | null,
  subpathImports: ReadonlyMap<string, readonly string[]>,
  statFn: (p: string) => Promise<{ isFile(): boolean }>,
  realpathFn: (p: string) => Promise<string>,
  resolveFn: (...parts: string[]) => string,
  selfPackages?: readonly EnclosingSelfPackage[],
  readFileFn?: (p: string, enc: "utf8") => Promise<string>,
): Promise<{
  readonly realPath: string | null;
  readonly extraRealPaths?: readonly string[] | undefined;
  readonly bareTargets?: readonly string[] | undefined;
  readonly matchedRule: boolean;
}> {
  const isDirSpec = (s: string): boolean => s === "." || s === ".." || s.endsWith("/");
  const comparePatternSpecificity = (aKey: string, bKey: string): number => {
    const aStar = aKey.indexOf("*");
    const bStar = bKey.indexOf("*");
    if (aStar !== bStar) return bStar - aStar;
    return bKey.length - aKey.length;
  };

  // 1. Node `package.json#imports` (`#shim`, `#internal/*`)
  if (spec.startsWith("#") && subpathImports.size > 0) {
    const evalSubpathTargets = async (
      targets: readonly string[],
    ): Promise<{
      readonly realPath: string | null;
      readonly extraRealPaths?: readonly string[] | undefined;
      readonly bareTargets?: readonly string[] | undefined;
      readonly matchedRule: boolean;
    }> => {
      const resolvedAll: string[] = [];
      const bareTargets: string[] = [];
      for (const target of targets) {
        if (target.startsWith("bare:")) {
          const bt = target.slice(5);
          if (bt.length > 0 && !bareTargets.includes(bt)) bareTargets.push(bt);
          continue;
        }
        const foundList = await probeAllModuleFileCandidates(
          target,
          statFn,
          realpathFn,
          readFileFn,
          isDirSpec(target),
        );
        for (const found of foundList) {
          if (!resolvedAll.includes(found)) resolvedAll.push(found);
        }
      }
      return {
        realPath: resolvedAll[0] ?? null,
        extraRealPaths: resolvedAll.length > 1 ? resolvedAll.slice(1) : undefined,
        bareTargets: bareTargets.length > 0 ? bareTargets : undefined,
        matchedRule: true,
      };
    };

    const directTargets = subpathImports.get(spec);
    if (directTargets !== undefined) {
      return evalSubpathTargets(directTargets);
    }
    const matchingWildcards: Array<{
      readonly pat: string;
      readonly mid: string;
      readonly targetTpls: readonly string[];
    }> = [];
    for (const [pat, targetTpls] of subpathImports) {
      const star = pat.indexOf("*");
      if (star !== -1) {
        const pre = pat.slice(0, star);
        const suf = pat.slice(star + 1);
        if (spec.startsWith(pre) && spec.endsWith(suf) && spec.length >= pre.length + suf.length) {
          matchingWildcards.push({
            pat,
            mid: spec.slice(pre.length, spec.length - suf.length),
            targetTpls,
          });
        }
      }
    }
    if (matchingWildcards.length > 0) {
      matchingWildcards.sort((a, b) => comparePatternSpecificity(a.pat, b.pat));
      const winner = matchingWildcards[0];
      if (winner !== undefined) {
        const expanded = winner.targetTpls.map((tpl) => tpl.split("*").join(winner.mid));
        return evalSubpathTargets(expanded);
      }
    }
    return { realPath: null, matchedRule: true };
  }

  // 1b. Node.js package own-name self-reference (`import { build } from "my-app/fsm"`)
  if (selfPackages && spec !== "brainfsm" && !spec.startsWith("brainfsm/")) {
    for (const selfPkg of selfPackages) {
      if (spec !== selfPkg.name && !spec.startsWith(`${selfPkg.name}/`)) continue;
      const subpath = spec.slice(selfPkg.name.length);
      const relCandidates = new Set<string>();
      if (selfPkg.hasExports) {
        const expVal = selfPkg.exportsField;
        if (subpath === "") {
          if (expVal !== null && typeof expVal === "object" && !Array.isArray(expVal)) {
            const expObj = expVal as Record<string, unknown>;
            const hasSubpathKeys = Object.keys(expObj).some((k) => k.startsWith("."));
            if (hasSubpathKeys) {
              if ("." in expObj) {
                for (const c of collectPackageExportCandidates(expObj["."])) relCandidates.add(c);
              }
            } else {
              for (const c of collectPackageExportCandidates(expObj)) relCandidates.add(c);
            }
          } else {
            for (const c of collectPackageExportCandidates(expVal)) relCandidates.add(c);
          }
        } else {
          const dotSubpath = `.${subpath}`;
          if (expVal !== null && typeof expVal === "object" && !Array.isArray(expVal)) {
            const expObj = expVal as Record<string, unknown>;
            if (dotSubpath in expObj) {
              for (const c of collectPackageExportCandidates(expObj[dotSubpath])) {
                relCandidates.add(c);
              }
            } else {
              const matchingExpPatterns: Array<{
                readonly expKey: string;
                readonly captured: string;
                readonly expSub: unknown;
              }> = [];
              for (const [expKey, expSub] of Object.entries(expObj)) {
                if (!expKey.startsWith(".") || !expKey.includes("*")) continue;
                const starIdx = expKey.indexOf("*");
                const prefix = expKey.slice(0, starIdx);
                const suffix = expKey.slice(starIdx + 1);
                if (
                  dotSubpath.startsWith(prefix) &&
                  dotSubpath.endsWith(suffix) &&
                  dotSubpath.length >= prefix.length + suffix.length
                ) {
                  matchingExpPatterns.push({
                    expKey,
                    captured: dotSubpath.slice(prefix.length, dotSubpath.length - suffix.length),
                    expSub,
                  });
                }
              }
              matchingExpPatterns.sort((a, b) => comparePatternSpecificity(a.expKey, b.expKey));
              const bestExp = matchingExpPatterns[0];
              if (bestExp !== undefined) {
                for (const c of collectPackageExportCandidates(bestExp.expSub, bestExp.captured)) {
                  relCandidates.add(c);
                }
              }
            }
          }
        }
        const resolvedAll: string[] = [];
        for (const relTarget of relCandidates) {
          const foundList = await probeAllModuleFileCandidates(
            resolveFn(selfPkg.dirReal, relTarget),
            statFn,
            realpathFn,
            readFileFn,
            isDirSpec(relTarget),
          );
          for (const found of foundList) {
            if (!resolvedAll.includes(found)) resolvedAll.push(found);
          }
        }
        return {
          realPath: resolvedAll[0] ?? null,
          extraRealPaths: resolvedAll.length > 1 ? resolvedAll.slice(1) : undefined,
          matchedRule: true,
        };
      }
      // Package without `exports`: resolve if a matching source/entry file exists inside `selfPkg.dirReal`
      if (subpath === "") {
        if (typeof selfPkg.main === "string") relCandidates.add(selfPkg.main);
        if (typeof selfPkg.module === "string") relCandidates.add(selfPkg.module);
        if (typeof selfPkg.browser === "string") relCandidates.add(selfPkg.browser);
        if (relCandidates.size === 0) relCandidates.add("./index");
      } else {
        relCandidates.add(`.${subpath}`);
      }
      const resolvedAll: string[] = [];
      for (const relTarget of relCandidates) {
        const foundList = await probeAllModuleFileCandidates(
          resolveFn(selfPkg.dirReal, relTarget),
          statFn,
          realpathFn,
          readFileFn,
          isDirSpec(relTarget) || subpath === "",
        );
        for (const found of foundList) {
          if (!resolvedAll.includes(found)) resolvedAll.push(found);
        }
      }
      if (resolvedAll.length > 0) {
        return {
          realPath: resolvedAll[0] ?? null,
          extraRealPaths: resolvedAll.length > 1 ? resolvedAll.slice(1) : undefined,
          matchedRule: true,
        };
      }
    }
  }

  // 2. `tsconfig.json` / `jsconfig.json` `compilerOptions.paths` (including referenced configs)
  // Evaluate matching rules in TypeScript specificity order: exact match first, then longest prefix before `*`,
  // then longest suffix after `*`, preserving config/declaration order on ties.
  if (tsPaths !== null) {
    const matchedMappings: Array<{
      readonly idx: number;
      readonly m: (typeof tsPaths.mappings)[number];
      readonly wildcardValue: string | null;
    }> = [];
    for (let idx = 0; idx < tsPaths.mappings.length; idx++) {
      const m = tsPaths.mappings[idx];
      if (!m) continue;
      if (!m.hasWildcard) {
        if (spec === m.prefix) {
          matchedMappings.push({ idx, m, wildcardValue: null });
        }
      } else if (
        spec.startsWith(m.prefix) &&
        spec.endsWith(m.suffix) &&
        spec.length >= m.prefix.length + m.suffix.length
      ) {
        matchedMappings.push({
          idx,
          m,
          wildcardValue: spec.slice(m.prefix.length, spec.length - m.suffix.length),
        });
      }
    }
    if (matchedMappings.length > 0) {
      matchedMappings.sort((a, b) => {
        if (a.m.hasWildcard !== b.m.hasWildcard) return a.m.hasWildcard ? 1 : -1;
        if (a.m.prefix.length !== b.m.prefix.length) return b.m.prefix.length - a.m.prefix.length;
        if (a.m.suffix.length !== b.m.suffix.length) return b.m.suffix.length - a.m.suffix.length;
        return a.idx - b.idx;
      });
      const resolvedAll: string[] = [];
      for (const entry of matchedMappings) {
        for (const targetTpl of entry.m.targets) {
          const candidateTarget =
            entry.wildcardValue !== null ? targetTpl.replace("*", entry.wildcardValue) : targetTpl;
          const foundList = await probeAllModuleFileCandidates(
            candidateTarget,
            statFn,
            realpathFn,
            readFileFn,
            isDirSpec(candidateTarget),
          );
          for (const found of foundList) {
            if (!resolvedAll.includes(found)) resolvedAll.push(found);
          }
        }
        if (resolvedAll.length > 0) {
          return {
            realPath: resolvedAll[0] ?? null,
            extraRealPaths: resolvedAll.length > 1 ? resolvedAll.slice(1) : undefined,
            matchedRule: true,
          };
        }
      }
      return { realPath: null, matchedRule: true };
    }

    // 3. `compilerOptions.baseUrl` non-relative lookup across active and referenced baseUrl dirs
    if (!spec.startsWith(".") && !spec.startsWith("#")) {
      const candidateBaseDirs =
        tsPaths.baseUrlDirs && tsPaths.baseUrlDirs.length > 0
          ? tsPaths.baseUrlDirs
          : tsPaths.baseUrlDir !== null
            ? [tsPaths.baseUrlDir]
            : [];
      for (const bDir of candidateBaseDirs) {
        const baseCandidate = resolveFn(bDir, spec);
        const foundList = await probeAllModuleFileCandidates(
          baseCandidate,
          statFn,
          realpathFn,
          readFileFn,
          isDirSpec(spec),
        );
        if (foundList.length > 0) {
          return {
            realPath: foundList[0] ?? null,
            extraRealPaths: foundList.length > 1 ? foundList.slice(1) : undefined,
            matchedRule: true,
          };
        }
      }
    }
  }

  if (spec.startsWith("#")) {
    return { realPath: null, matchedRule: true };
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
      const foundList = await probeAllModuleFileCandidates(
        resolveFn(base, sub),
        statFn,
        realpathFn,
        readFileFn,
        isDirSpec(sub),
      );
      if (foundList.length > 0) {
        return {
          realPath: foundList[0] ?? null,
          extraRealPaths: foundList.length > 1 ? foundList.slice(1) : undefined,
          matchedRule: true,
        };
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
