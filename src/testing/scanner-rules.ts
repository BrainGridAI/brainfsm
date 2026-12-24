import { MAX_CORRELATION_KEYS, PROTECTED_KEYS } from "../core/correlate.js";

export { MAX_CORRELATION_KEYS };

export const PROTECTED_SET: ReadonlySet<string> = new Set<string>(PROTECTED_KEYS);
export const RUNNER_RESERVED_KEY_SET: ReadonlySet<string> = new Set<string>([
  "error",
  "effect",
  "rule",
  "branch",
  "__proto__",
  ...Object.getOwnPropertyNames(Object.prototype),
]);

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function decodeCodePointEscapes(raw: string): string {
  if (!raw.includes("\\")) return raw;
  return raw
    .replace(/\\u\{([0-9A-Fa-f]{1,6})\}/g, (full, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    })
    .replace(/\\u([0-9A-Fa-f]{4})/g, (_full, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
    .replace(/\\x([0-9A-Fa-f]{2})/g, (_full, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
    .replace(/\\([0-3][0-7]{0,2}|[4-7][0-7]?)/g, (_full, oct: string) =>
      String.fromCharCode(Number.parseInt(oct, 8)),
    );
}

export const FORBIDDEN_LOADER_MODULES: ReadonlySet<string> = new Set([
  "module",
  "node:module",
  "vm",
  "node:vm",
  "repl",
  "node:repl",
  "inspector",
  "node:inspector",
  "v8",
  "node:v8",
]);

export const FORBIDDEN_DYNAMIC_EXEC_IDS: ReadonlySet<string> = new Set([
  "eval",
  "AsyncFunction",
  "GeneratorFunction",
  "AsyncGeneratorFunction",
  "createRequire",
  "getBuiltinModule",
  "dlopen",
  "_linkedBinding",
  "mainModule",
  "runInThisContext",
  "runInNewContext",
  "runInContext",
  "compileFunction",
  "__lookupGetter__",
  "__defineGetter__",
  "__lookupSetter__",
  "__defineSetter__",
  "getOwnPropertySymbols",
]);

export const DYNAMIC_MODULE_OR_CODE_LOADER_IDS: ReadonlySet<string> = new Set([
  "eval",
  "Function",
  "AsyncFunction",
  "GeneratorFunction",
  "AsyncGeneratorFunction",
  "createRequire",
  "getBuiltinModule",
  "dlopen",
  "_linkedBinding",
  "mainModule",
  "runInThisContext",
  "runInNewContext",
  "runInContext",
  "compileFunction",
  "_load",
  "_compile",
]);

export const BUILTIN_PROTOTYPE_OWNERS: ReadonlySet<string> = new Set([
  "Object",
  "Function",
  "WeakSet",
  "WeakMap",
  "Set",
  "Map",
  "Array",
  "Promise",
  "Symbol",
  "Reflect",
]);

export const SAFE_DIRECT_BRAINFSM_NAMESPACE_MEMBERS: ReadonlySet<string> = new Set([
  "context",
  "payload",
  "safeCorrelate",
  "PROTECTED_KEYS",
  "MAX_CORRELATION_KEYS",
  "BrainFsmError",
  "InvalidMachineDefinitionError",
  "InvalidRunnerConfigError",
  "NoTransitionError",
  "GuardBlockedError",
  "GuardFaultError",
  "MissingPayloadError",
  "UnknownStateError",
  "UnknownEventError",
  "RunnerAttemptError",
  "EntityNotFoundError",
  "TransitionConflictError",
  "OwnershipLostError",
  "EffectsFailedError",
  "MachineVerificationError",
  "MachineCorrelationError",
  "createRunner",
  "MAX_RUNNER_ATTEMPTS",
  "verifyMachine",
  "analyzeMachine",
  "exploreMachine",
  "lexTypeScriptNonCode",
  "scanCorrelatedMachines",
  "scanCorrelatedMachinesInSource",
  "assertCorrelatedMachines",
  "inspectGraph",
  "toMermaid",
]);

export const FORBIDDEN_REFLECTION_STRINGS: ReadonlySet<string> = new Set([
  ...FORBIDDEN_DYNAMIC_EXEC_IDS,
  "_load",
  "_compile",
  "Function",
  "constructor",
  "__proto__",
  "require",
  "defineMachine",
  "ownKeys",
  "getOwnPropertyDescriptors",
  "getOwnPropertyDescriptor",
  "getPrototypeOf",
  "setPrototypeOf",
  "defineProperty",
  "defineProperties",
]);

export const FORBIDDEN_PROCESS_PROPS: ReadonlySet<string> = new Set([
  "binding",
  "dlopen",
  "_linkedBinding",
  "getBuiltinModule",
  "mainModule",
]);

export const FORBIDDEN_MODULE_PROPS: ReadonlySet<string> = new Set([
  "parent",
  "children",
  "_load",
  "_compile",
]);

export const GLOBAL_CONTAINER_ROOTS: ReadonlySet<string> = new Set([
  "globalThis",
  "global",
  "window",
  "self",
  "module",
  "exports",
  "require",
  "Reflect",
  "Object",
  "Function",
  "arguments",
]);

export const EXPRESSION_PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
  "const",
  "let",
  "var",
  "return",
  "throw",
  "yield",
  "await",
  "typeof",
  "void",
  "delete",
  "new",
  "in",
  "of",
  "case",
  "else",
  "do",
  "extends",
  "implements",
  "keyof",
  "readonly",
  "infer",
  "unique",
  "asserts",
  "is",
  "as",
  "satisfies",
  "type",
  "export",
  "import",
  "from",
  "default",
]);

export function stripModuleQueryAndHash(spec: string): string {
  if (spec.startsWith("#")) {
    const qIdx = spec.indexOf("?");
    const secondHash = spec.indexOf("#", 1);
    const cut = qIdx === -1 ? secondHash : secondHash === -1 ? qIdx : Math.min(qIdx, secondHash);
    return cut === -1 ? spec : spec.slice(0, cut);
  }
  return spec.split(/[?#]/, 1)[0] ?? "";
}

export function isForbiddenUrlModuleSpecifier(spec: string): boolean {
  return /^(?:data|file|https?|blob):/i.test(spec);
}

export function isForbiddenSourceImportSpecifier(spec: string): boolean {
  const clean = stripModuleQueryAndHash(spec);
  return (
    /(?:^|[\\/])__tests__(?:$|[\\/])/.test(clean) ||
    /\.(?:test|spec)(?:\.[cm]?[jt]sx?)?$/i.test(clean) ||
    /(?:^|[\\/])node_modules[\\/].*brainfsm/i.test(clean)
  );
}

export function isJsonModuleSpecifier(spec: string, preserveRawCjsQueryAndHash = false): boolean {
  const clean = preserveRawCjsQueryAndHash ? spec : stripModuleQueryAndHash(spec);
  // Node uses the JSON loader only for the exact `.json` extension; `d.JSON` runs as JavaScript.
  return /\.json$/.test(clean);
}

export function isStaticAssetSpecifier(spec: string): boolean {
  const clean = stripModuleQueryAndHash(spec);
  return /\.(?:json|css|scss|sass|less|svg|png|jpg|jpeg|gif|webp|avif|ico|wasm|txt|mdx?|html|sql|graphql|gql|woff2?|ttf|otf|mp4|webm|mp3|wav)$/i.test(
    clean,
  );
}

/** The npm name this package publishes under; every scanner name check reads it from here. */
export const BRAINFSM_PACKAGE_NAME = "@braingrid/brainfsm";

/** True for the package name itself or one of its subpaths (`@braingrid/brainfsm/runner`). */
export function isBrainfsmPackageSpecifier(spec: string): boolean {
  return spec === BRAINFSM_PACKAGE_NAME || spec.startsWith(`${BRAINFSM_PACKAGE_NAME}/`);
}

export function isDirectBrainfsmModuleSpecifier(spec: string): boolean {
  const clean = stripModuleQueryAndHash(spec);
  return isBrainfsmPackageSpecifier(clean) || /(?:^|[\\/])node_modules[\\/].*brainfsm/i.test(clean);
}

export function isLikelyPathAliasSpecifier(spec: string): boolean {
  return (
    spec.startsWith("@/") ||
    spec.startsWith("~/") ||
    spec.startsWith("#") ||
    spec.startsWith("src/")
  );
}

export function isRelativeModuleSpecifier(spec: string): boolean {
  const clean = stripModuleQueryAndHash(spec).split("\\").join("/");
  return clean === "." || clean === ".." || clean.startsWith("./") || clean.startsWith("../");
}

const KNOWN_MODULE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;

export function isSelfModuleSpecifier(rawSpec: string, filePath: string): boolean {
  if (isJsonModuleSpecifier(rawSpec) || isStaticAssetSpecifier(rawSpec)) return false;
  const cleanSpec = stripModuleQueryAndHash(rawSpec).split("\\").join("/").replace(/\/+$/, "");
  if (cleanSpec.length === 0) return false;
  if (!cleanSpec.startsWith(".")) return false;

  const normFile = filePath.split("\\").join("/").replace(/^\.\//, "").replace(/^\/+/, "");
  if (normFile.length === 0) return true;

  const fileSegs = normFile.split("/").filter(Boolean);
  const fileBase = fileSegs[fileSegs.length - 1] ?? "";
  const fileBaseNoExt = fileBase.replace(KNOWN_MODULE_EXT_RE, "");

  if (cleanSpec === ".") return fileBaseNoExt === "index";
  if (cleanSpec === "..") return false;

  const dirSegs = fileSegs.slice(0, -1);
  let climbedAboveKnownPrefix = false;
  const resolvedSegs = [...dirSegs];
  for (const part of cleanSpec.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (resolvedSegs.length === 0) {
        climbedAboveKnownPrefix = true;
      } else {
        resolvedSegs.pop();
      }
    } else {
      resolvedSegs.push(part);
    }
  }

  if (climbedAboveKnownPrefix) {
    const specBase = resolvedSegs[resolvedSegs.length - 1] ?? "";
    const specBaseNoExt = specBase.replace(KNOWN_MODULE_EXT_RE, "");
    if (fileBaseNoExt === "index") {
      const parentDirName = dirSegs[dirSegs.length - 1] ?? "";
      return (
        (specBaseNoExt === "index" &&
          resolvedSegs.length >= 2 &&
          (parentDirName.length === 0 ||
            resolvedSegs[resolvedSegs.length - 2] === parentDirName)) ||
        (parentDirName.length > 0 && specBaseNoExt === parentDirName)
      );
    }
    return specBaseNoExt === fileBaseNoExt;
  }

  const resolvedPath = resolvedSegs.join("/");
  const resolvedNoExt = resolvedPath.replace(KNOWN_MODULE_EXT_RE, "");
  const normFileNoExt = normFile.replace(KNOWN_MODULE_EXT_RE, "");
  return (
    resolvedPath === normFile ||
    resolvedNoExt === normFileNoExt ||
    `${resolvedPath}/index` === normFileNoExt
  );
}
