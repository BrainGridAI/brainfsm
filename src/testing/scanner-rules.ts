import { MAX_CORRELATION_KEYS, PROTECTED_KEYS } from "../core/correlate.js";

export { MAX_CORRELATION_KEYS };

export const PROTECTED_SET: ReadonlySet<string> = new Set<string>(PROTECTED_KEYS);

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
]);

export const FORBIDDEN_REFLECTION_STRINGS: ReadonlySet<string> = new Set([
  ...FORBIDDEN_DYNAMIC_EXEC_IDS,
  "_load",
  "_compile",
  "Function",
  "constructor",
  "__proto__",
  "require",
]);

export const FORBIDDEN_PROCESS_PROPS: ReadonlySet<string> = new Set([
  "binding",
  "dlopen",
  "_linkedBinding",
  "getBuiltinModule",
  "mainModule",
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

export function isForbiddenUrlModuleSpecifier(spec: string): boolean {
  return /^(?:data|file|https?|blob):/i.test(spec);
}

export function isForbiddenSourceImportSpecifier(spec: string): boolean {
  return (
    /(?:^|[\\/])__(?:tests|evals)__(?:$|[\\/])/.test(spec) ||
    /\.(?:test|spec)(?:\.[cm]?[jt]sx?)?$/i.test(spec) ||
    /(?:^|[\\/])node_modules[\\/].*brainfsm/i.test(spec)
  );
}

export function isStaticAssetSpecifier(spec: string): boolean {
  return /\.(?:json|css|scss|sass|less|svg|png|jpg|jpeg|gif|webp|avif|ico|wasm|txt|md)(?:$|\?)/i.test(
    spec,
  );
}

export function isDirectBrainfsmModuleSpecifier(spec: string): boolean {
  return (
    spec === "brainfsm" ||
    spec.startsWith("brainfsm/") ||
    /(?:^|[\\/])node_modules[\\/].*brainfsm/i.test(spec)
  );
}

export function isLikelyPathAliasSpecifier(spec: string): boolean {
  return (
    spec.startsWith("@/") ||
    spec.startsWith("~/") ||
    spec.startsWith("#") ||
    spec.startsWith("src/")
  );
}
