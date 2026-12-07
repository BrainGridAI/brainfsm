import {
  FORBIDDEN_LOADER_MODULES,
  FORBIDDEN_REFLECTION_STRINGS,
  GLOBAL_CONTAINER_ROOTS,
  isDirectBrainfsmModuleSpecifier,
  isForbiddenSourceImportSpecifier,
  isForbiddenUrlModuleSpecifier,
  isLikelyPathAliasSpecifier,
  isStaticAssetSpecifier,
} from "./scanner-rules.js";
import { type CodeToken, findMatchingIndex, skipBalancedAngleBrackets } from "./scanner-tokens.js";

export interface AliasScanOptions {
  readonly knownMachineSpecifiers?: ReadonlySet<string> | undefined;
}

export interface AliasCollection {
  readonly directNames: ReadonlySet<string>;
  readonly namespaceNames: ReadonlySet<string>;
  readonly starNamespaceNames: ReadonlySet<string>;
  readonly defaultImportNames: ReadonlySet<string>;
  readonly globalContainerAliases: ReadonlySet<string>;
  readonly declarationTokenIndices: ReadonlySet<number>;
  readonly localModuleSpecifiers: ReadonlySet<string>;
  readonly bareModuleSpecifiers: ReadonlySet<string>;
  readonly evasionReasons: readonly string[];
}

function skipImportAttributesAfterSpecifier(
  tokens: readonly CodeToken[],
  afterSpecIdx: number,
): {
  readonly nextIdx: number;
  readonly isJsonAttribute: boolean;
} {
  const kw = tokens[afterSpecIdx]?.text;
  if ((kw === "with" || kw === "assert") && tokens[afterSpecIdx + 1]?.text === "{") {
    const closeAttr = findMatchingIndex(tokens, afterSpecIdx + 1, "{", "}");
    if (closeAttr !== -1) {
      let isJson = false;
      for (let k = afterSpecIdx + 2; k < closeAttr; k++) {
        if (
          (tokens[k]?.text === "type" || tokens[k]?.kind === "str") &&
          tokens[k + 1]?.text === ":" &&
          tokens[k + 2]?.kind === "str" &&
          tokens[k + 2]?.text === "json"
        ) {
          isJson = true;
        }
      }
      return { nextIdx: closeAttr + 1, isJsonAttribute: isJson };
    }
  }
  return { nextIdx: afterSpecIdx, isJsonAttribute: false };
}

export function collectDefineMachineAliases(
  tokens: readonly CodeToken[],
  typeIndices: ReadonlySet<number>,
  options?: AliasScanOptions,
): AliasCollection {
  const directNames = new Set<string>(["defineMachine"]);
  const namespaceNames = new Set<string>();
  const starNamespaceNames = new Set<string>();
  const defaultImportNames = new Set<string>();
  const globalContainerAliases = new Set<string>(GLOBAL_CONTAINER_ROOTS);
  globalContainerAliases.add("process");
  const declarationIndices = new Set<number>();
  const localModuleSpecifiers = new Set<string>();
  const bareModuleSpecifiers = new Set<string>();
  const evasionReasons: string[] = [];
  const knownMachineSpecs = options?.knownMachineSpecifiers;

  const isKnownMachineSpecifier = (spec: string): boolean =>
    isDirectBrainfsmModuleSpecifier(spec) || (knownMachineSpecs?.has(spec) ?? false);

  const recordSpecifier = (spec: string, contextLabel: string): boolean => {
    if (spec.length === 0) return false;
    if (isForbiddenUrlModuleSpecifier(spec)) {
      evasionReasons.push(
        `URL-scheme module specifier "${spec}" in ${contextLabel} refused; use static package or relative module specifiers`,
      );
      return false;
    }
    if (FORBIDDEN_LOADER_MODULES.has(spec)) {
      evasionReasons.push(
        `dynamic loader module "${spec}" in ${contextLabel} refused in correlation-audited source`,
      );
      return false;
    }
    if (isForbiddenSourceImportSpecifier(spec)) {
      evasionReasons.push(
        `import from excluded test or node_modules path "${spec}" in ${contextLabel} refused`,
      );
      return false;
    }
    if (isStaticAssetSpecifier(spec)) {
      return false;
    }
    if (spec.startsWith("./") || spec.startsWith("../") || isLikelyPathAliasSpecifier(spec)) {
      localModuleSpecifiers.add(spec);
    } else if (!spec.startsWith("node:") && !isDirectBrainfsmModuleSpecifier(spec)) {
      bareModuleSpecifiers.add(spec);
    }
    return true;
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]?.text;

    // Detect ESM re-exports and TypeScript `export import x = require(...)`
    if (t === "export") {
      let idx = i + 1;
      const isExportType = tokens[idx]?.text === "type";
      if (isExportType && tokens[idx + 1]?.text === "{") {
        const closeTypeExport = findMatchingIndex(tokens, idx + 1, "{", "}");
        if (closeTypeExport !== -1) {
          for (let k = idx + 2; k < closeTypeExport; k++) {
            if (tokens[k]?.kind === "id") declarationIndices.add(k);
          }
        }
      }
      if (!isExportType && tokens[idx]?.text === "import" && tokens[idx + 1]?.kind === "id") {
        evasionReasons.push(
          `TypeScript "export import ${tokens[idx + 1]?.text} = ..." re-export refused; import defineMachine directly where used`,
        );
        continue;
      }
      if (!isExportType && tokens[idx]?.text === "*") {
        idx++;
        if (tokens[idx]?.text === "as" && tokens[idx + 1]?.kind === "id") {
          idx += 2;
        }
        if (tokens[idx]?.text === "from" && tokens[idx + 1]?.kind === "str") {
          const spec = tokens[idx + 1]?.text ?? "";
          recordSpecifier(spec, "export *");
          if (knownMachineSpecs === undefined || isKnownMachineSpecifier(spec)) {
            evasionReasons.push(
              `wildcard re-export from "${spec}" refused; re-export explicit named symbols instead of barrel star exports`,
            );
          }
          continue;
        }
      }
      if (!isExportType && tokens[idx]?.text === "{") {
        const closeBrace = findMatchingIndex(tokens, idx, "{", "}");
        if (closeBrace !== -1) {
          let reExportsDm = false;
          for (let k = idx + 1; k < closeBrace; k++) {
            const tok = tokens[k];
            if (!tok || tok.text === ",") continue;
            if (
              tok.text === "type" &&
              (tokens[k + 1]?.kind === "id" || tokens[k + 1]?.kind === "str")
            ) {
              declarationIndices.add(k + 1);
              k++;
              if (tokens[k + 1]?.text === "as") {
                declarationIndices.add(k + 2);
                k += 2;
              }
              continue;
            }
            if ((tok.kind === "id" || tok.kind === "str") && directNames.has(tok.text)) {
              reExportsDm = true;
            }
          }
          if (tokens[closeBrace + 1]?.text === "from" && tokens[closeBrace + 2]?.kind === "str") {
            const spec = tokens[closeBrace + 2]?.text ?? "";
            recordSpecifier(spec, "named export from");
          }
          if (reExportsDm) {
            evasionReasons.push(
              're-exporting defineMachine from a barrel/helper module is refused; import defineMachine directly from "brainfsm" where machines are declared',
            );
          }
        }
      }
    }

    // Track `import ... from "<spec>"` (and `import type` ignored)
    if (t === "import" && tokens[i + 1]?.text !== "(" && tokens[i + 1]?.text !== ".") {
      let idx = i + 1;
      if (tokens[idx]?.text === "type" && tokens[idx + 1]?.text !== "from") {
        // Record all identifiers in `import type ... from "..."` so `import type { defineMachine }` is accounted
        let scanTypeImp = idx + 1;
        while (
          scanTypeImp < tokens.length &&
          tokens[scanTypeImp]?.text !== "from" &&
          tokens[scanTypeImp]?.text !== ";"
        ) {
          if (tokens[scanTypeImp]?.kind === "id") {
            declarationIndices.add(scanTypeImp);
          }
          scanTypeImp++;
        }
        continue;
      }
      if (tokens[idx]?.kind === "str") {
        const sideEffectSpec = tokens[idx]?.text ?? "";
        recordSpecifier(sideEffectSpec, "side-effect import");
        continue;
      }

      let defaultImportIdx = -1;
      let starImportIdx = -1;
      let braceOpenIdx = -1;
      let braceCloseIdx = -1;

      if (tokens[idx]?.kind === "id") {
        if (tokens[idx + 1]?.text === "=" && tokens[idx + 2]?.text === "require") {
          const openReq = idx + 3;
          if (tokens[openReq]?.text === "(") {
            const closeReq = findMatchingIndex(tokens, openReq, "(", ")");
            if (closeReq === openReq + 2 && tokens[openReq + 1]?.kind === "str") {
              const reqSpec = tokens[openReq + 1]?.text ?? "";
              recordSpecifier(reqSpec, "import = require(...)");
              if (isKnownMachineSpecifier(reqSpec)) {
                namespaceNames.add(tokens[idx]?.text ?? "");
              } else if (!isStaticAssetSpecifier(reqSpec)) {
                defaultImportNames.add(tokens[idx]?.text ?? "");
              }
              declarationIndices.add(idx);
            } else {
              evasionReasons.push(
                "computed or non-literal require(...) specifier in import = require(...) refused",
              );
            }
          }
          continue;
        }
        defaultImportIdx = idx;
        idx++;
        if (tokens[idx]?.text === ",") idx++;
      }

      if (
        tokens[idx]?.text === "*" &&
        tokens[idx + 1]?.text === "as" &&
        tokens[idx + 2]?.kind === "id"
      ) {
        starImportIdx = idx + 2;
        idx += 3;
      } else if (tokens[idx]?.text === "{") {
        braceOpenIdx = idx;
        braceCloseIdx = findMatchingIndex(tokens, idx, "{", "}");
        if (braceCloseIdx !== -1) {
          idx = braceCloseIdx + 1;
        }
      }

      let spec = "";
      let isJsonImport = false;
      if (tokens[idx]?.text === "from" && tokens[idx + 1]?.kind === "str") {
        spec = tokens[idx + 1]?.text ?? "";
        const attrInfo = skipImportAttributesAfterSpecifier(tokens, idx + 2);
        isJsonImport = attrInfo.isJsonAttribute || isStaticAssetSpecifier(spec);
        if (!isJsonImport) {
          recordSpecifier(spec, "import declaration");
        }
      }

      const isDirectBrainfsm = !isJsonImport && isDirectBrainfsmModuleSpecifier(spec);
      const isWrapperMachineMod =
        !isJsonImport && !isDirectBrainfsm && (knownMachineSpecs?.has(spec) ?? false);
      const isMachineMod = isDirectBrainfsm || isWrapperMachineMod;

      if (defaultImportIdx !== -1) {
        const defName = tokens[defaultImportIdx]?.text ?? "";
        declarationIndices.add(defaultImportIdx);
        if (isMachineMod) {
          namespaceNames.add(defName);
        } else if (!isJsonImport) {
          defaultImportNames.add(defName);
        }
      }

      if (starImportIdx !== -1) {
        const starName = tokens[starImportIdx]?.text ?? "";
        declarationIndices.add(starImportIdx);
        if (isMachineMod) {
          namespaceNames.add(starName);
        } else if (!isJsonImport) {
          starNamespaceNames.add(starName);
        }
      }

      if (braceOpenIdx !== -1 && braceCloseIdx !== -1) {
        for (let k = braceOpenIdx + 1; k < braceCloseIdx; k++) {
          const tok = tokens[k];
          if (!tok || tok.text === ",") continue;
          if (
            tok.text === "type" &&
            (tokens[k + 1]?.kind === "id" || tokens[k + 1]?.kind === "str")
          ) {
            declarationIndices.add(k + 1);
            k++;
            if (tokens[k + 1]?.text === "as") {
              declarationIndices.add(k + 2);
              k += 2;
            }
            continue;
          }
          if ((tok.kind === "id" || tok.kind === "str") && tok.text === "defineMachine") {
            if (tokens[k + 1]?.text === "as" && tokens[k + 2]?.kind === "id") {
              const aliasTarget = tokens[k + 2]?.text ?? "";
              if (aliasTarget.length > 0) directNames.add(aliasTarget);
              declarationIndices.add(k);
              declarationIndices.add(k + 2);
              k += 2;
            } else if (tok.kind === "id") {
              directNames.add("defineMachine");
              declarationIndices.add(k);
            }
          } else if (isWrapperMachineMod && (tok.kind === "id" || tok.kind === "str")) {
            // Re-exported alias from a known machine wrapper (e.g. `import { buildMachine } from "my-fsm-shim"`)
            if (tokens[k + 1]?.text === "as" && tokens[k + 2]?.kind === "id") {
              const aliasTarget = tokens[k + 2]?.text ?? "";
              if (aliasTarget.length > 0) directNames.add(aliasTarget);
              declarationIndices.add(k);
              declarationIndices.add(k + 2);
              k += 2;
            } else if (tok.kind === "id" && tok.text.length > 0) {
              directNames.add(tok.text);
              declarationIndices.add(k);
            }
          }
        }
      }
    }

    // Refuse computed or loader `require(...)`, and track `require("brainfsm")`
    if (
      t === "require" &&
      tokens[i - 1]?.text !== "." &&
      tokens[i - 1]?.text !== "?." &&
      !typeIndices.has(i)
    ) {
      if (tokens[i + 1]?.text !== "(") {
        if (tokens[i + 1]?.text !== ":" && tokens[i - 1]?.text !== "typeof") {
          evasionReasons.push("aliasing or passing bare require reference refused");
        }
      } else {
        const closeP = findMatchingIndex(tokens, i + 1, "(", ")");
        if (closeP === -1 || closeP !== i + 3 || tokens[i + 2]?.kind !== "str") {
          evasionReasons.push("dynamic or concatenated require(...) specifier refused");
        } else {
          const spec = tokens[i + 2]?.text ?? "";
          recordSpecifier(spec, "require(...)");
          if (isKnownMachineSpecifier(spec)) {
            const assignedToVar = tokens[i - 1]?.text === "=";
            const directDotCall =
              (tokens[closeP + 1]?.text === "." || tokens[closeP + 1]?.text === "?.") &&
              tokens[closeP + 2]?.text === "defineMachine" &&
              tokens[closeP + 3]?.text === "(";
            if (!assignedToVar && !directDotCall) {
              evasionReasons.push(
                `untracked inline require("${spec}") expression refused; assign to a local binding or call .defineMachine({...}) directly`,
              );
            }
          }
        }
      }
    }

    // Dynamic `import(...)`
    if (t === "import" && tokens[i + 1]?.text === "(" && !typeIndices.has(i)) {
      const closeP = findMatchingIndex(tokens, i + 1, "(", ")");
      if (closeP === -1) {
        evasionReasons.push("malformed dynamic import(...) refused");
      } else {
        // Allow optional second options argument ONLY if first argument is a plain string literal and no `+` concat
        const argTok = tokens[i + 2];
        const afterArg = tokens[i + 3]?.text;
        const isPlainLiteralSpec = argTok?.kind === "str" && (closeP === i + 3 || afterArg === ",");
        if (!isPlainLiteralSpec) {
          evasionReasons.push("dynamic or concatenated import(...) specifier refused");
        } else {
          const spec = argTok?.text ?? "";
          recordSpecifier(spec, "dynamic import(...)");
          if (isKnownMachineSpecifier(spec)) {
            const prevAwait = tokens[i - 1]?.text === "await";
            const assignEq = prevAwait ? tokens[i - 2]?.text === "=" : false;
            const directDotCall =
              tokens[closeP + 1]?.text === ")" &&
              (tokens[closeP + 2]?.text === "." || tokens[closeP + 2]?.text === "?.") &&
              tokens[closeP + 3]?.text === "defineMachine" &&
              tokens[closeP + 4]?.text === "(";
            if (!assignEq && !directDotCall) {
              evasionReasons.push(
                `untracked dynamic import("${spec}") expression refused; await into a local binding or import defineMachine statically`,
              );
            }
          }
        }
      }
    }
  }

  // Fixed-point propagation of local aliases, destructuring, and `.default` interop hops
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]?.text;

      // 1. `const x = ...` / `x = ...`
      if (tokens[i]?.kind === "id" && tokens[i + 1]?.text === "=" && tokens[i + 2]?.text !== "=") {
        const lhs = tokens[i]?.text ?? "";
        const prevLhs = tokens[i - 1]?.text;
        if (prevLhs === "." || prevLhs === "?.") continue;
        let rhs = i + 2;
        if (tokens[rhs]?.text === "await") rhs++;

        if (
          tokens[rhs]?.text === "require" &&
          tokens[rhs + 1]?.text === "(" &&
          tokens[rhs + 2]?.kind === "str" &&
          tokens[rhs + 3]?.text === ")"
        ) {
          const reqSpec = tokens[rhs + 2]?.text ?? "";
          if (isKnownMachineSpecifier(reqSpec)) {
            if (!namespaceNames.has(lhs)) {
              namespaceNames.add(lhs);
              changed = true;
            }
          } else if (!isStaticAssetSpecifier(reqSpec) && !defaultImportNames.has(lhs)) {
            defaultImportNames.add(lhs);
            changed = true;
          }
          declarationIndices.add(i);
          continue;
        }

        if (
          tokens[rhs]?.text === "import" &&
          tokens[rhs + 1]?.text === "(" &&
          tokens[rhs + 2]?.kind === "str" &&
          tokens[rhs + 3]?.text === ")"
        ) {
          const impSpec = tokens[rhs + 2]?.text ?? "";
          if (isKnownMachineSpecifier(impSpec)) {
            if (!namespaceNames.has(lhs)) {
              namespaceNames.add(lhs);
              changed = true;
            }
          } else if (!isStaticAssetSpecifier(impSpec) && !starNamespaceNames.has(lhs)) {
            starNamespaceNames.add(lhs);
            changed = true;
          }
          declarationIndices.add(i);
          continue;
        }

        const rhsTok = tokens[rhs];
        const afterRhs = tokens[rhs + 1]?.text;
        const simpleEnd =
          afterRhs === undefined ||
          afterRhs === ";" ||
          afterRhs === "," ||
          afterRhs === ")" ||
          afterRhs === "}" ||
          afterRhs === "as" ||
          afterRhs === "satisfies";

        if (rhsTok?.kind === "id" && simpleEnd) {
          if (directNames.has(rhsTok.text) && !directNames.has(lhs)) {
            const isExportedVar =
              (prevLhs === "const" || prevLhs === "let" || prevLhs === "var") &&
              tokens[i - 2]?.text === "export";
            if (!isExportedVar) {
              directNames.add(lhs);
              declarationIndices.add(i);
              declarationIndices.add(rhs);
              changed = true;
            }
            continue;
          }
          if (namespaceNames.has(rhsTok.text) && !namespaceNames.has(lhs)) {
            const isExportedVar =
              (prevLhs === "const" || prevLhs === "let" || prevLhs === "var") &&
              tokens[i - 2]?.text === "export";
            if (!isExportedVar) {
              namespaceNames.add(lhs);
              declarationIndices.add(i);
              declarationIndices.add(rhs);
              changed = true;
            }
            continue;
          }
          if (starNamespaceNames.has(rhsTok.text) && !starNamespaceNames.has(lhs)) {
            starNamespaceNames.add(lhs);
            changed = true;
            continue;
          }
          if (defaultImportNames.has(rhsTok.text) && !defaultImportNames.has(lhs)) {
            defaultImportNames.add(lhs);
            changed = true;
            continue;
          }
        }

        // Propagate global/reflection container aliases (`const g = globalThis`, `const g = (0, globalThis)`, `const g = globalThis as any`)
        if (lhs.length > 0 && !globalContainerAliases.has(lhs)) {
          let pd = 0;
          let bd = 0;
          let kd = 0;
          for (let gIdx = rhs; gIdx < tokens.length; gIdx++) {
            const gt = tokens[gIdx];
            if (!gt) break;
            if (pd === 0 && bd === 0 && kd === 0) {
              if (gt.text === ";" || gt.text === "," || gt.text === ")" || gt.text === "}") break;
            }
            if (gt.text === "(") pd++;
            else if (gt.text === ")") {
              if (pd === 0) break;
              pd--;
            } else if (gt.text === "{") bd++;
            else if (gt.text === "}") {
              if (bd === 0) break;
              bd--;
            } else if (gt.text === "[") kd++;
            else if (gt.text === "]") {
              if (kd === 0) break;
              kd--;
            } else if (
              gt.kind === "id" &&
              !typeIndices.has(gIdx) &&
              globalContainerAliases.has(gt.text)
            ) {
              const prevG = tokens[gIdx - 1]?.text;
              if (prevG === "." || prevG === "?.") continue;
              const nextG = tokens[gIdx + 1]?.text;
              if (nextG === "." || nextG === "?.") {
                const memberG = tokens[gIdx + 2]?.text ?? "";
                if (GLOBAL_CONTAINER_ROOTS.has(memberG) || memberG === "process") {
                  globalContainerAliases.add(lhs);
                  changed = true;
                  break;
                }
                continue;
              }
              if (nextG === "(") continue;
              globalContainerAliases.add(lhs);
              changed = true;
              break;
            }
          }
        }

        // `const dm = fsm.defineMachine` or `const d = cjsNs.default`
        if (
          rhsTok?.kind === "id" &&
          (afterRhs === "." || afterRhs === "?.") &&
          tokens[rhs + 2]?.kind === "id"
        ) {
          const propName = tokens[rhs + 2]?.text ?? "";
          const afterProp = tokens[rhs + 3]?.text;
          const propEnd =
            afterProp === undefined ||
            afterProp === ";" ||
            afterProp === "," ||
            afterProp === ")" ||
            afterProp === "}" ||
            afterProp === "as" ||
            afterProp === "satisfies";
          if (propEnd) {
            if (
              namespaceNames.has(rhsTok.text) &&
              propName === "defineMachine" &&
              !directNames.has(lhs)
            ) {
              const isExportedVar =
                (prevLhs === "const" || prevLhs === "let" || prevLhs === "var") &&
                tokens[i - 2]?.text === "export";
              if (!isExportedVar) {
                directNames.add(lhs);
                declarationIndices.add(i);
                declarationIndices.add(rhs);
                declarationIndices.add(rhs + 2);
                changed = true;
              }
              continue;
            }
            if (propName === "default") {
              if (namespaceNames.has(rhsTok.text) && !namespaceNames.has(lhs)) {
                namespaceNames.add(lhs);
                declarationIndices.add(i);
                declarationIndices.add(rhs);
                changed = true;
              } else if (
                (starNamespaceNames.has(rhsTok.text) || defaultImportNames.has(rhsTok.text)) &&
                !starNamespaceNames.has(lhs)
              ) {
                starNamespaceNames.add(lhs);
                changed = true;
              }
            }
          }
        }
      }

      // 2. Object destructuring (`const { defineMachine: dm } = fsm` or `({ defineMachine: dm } = fsm)`)
      if (t === "{") {
        const prev = tokens[i - 1]?.text;
        const isDeclDestruct = prev === "const" || prev === "let" || prev === "var";
        const isAssignDestruct = prev === "(" || prev === ";" || prev === undefined;
        if (!isDeclDestruct && !isAssignDestruct) continue;

        const closeBrace = findMatchingIndex(tokens, i, "{", "}");
        if (closeBrace === -1) continue;

        let eqIdx = closeBrace + 1;
        if (isDeclDestruct && tokens[eqIdx]?.text === ":") {
          while (
            eqIdx < tokens.length &&
            tokens[eqIdx]?.text !== "=" &&
            tokens[eqIdx]?.text !== ";"
          ) {
            eqIdx++;
          }
        }
        if (tokens[eqIdx]?.text !== "=") continue;

        let rhs = eqIdx + 1;
        if (tokens[rhs]?.text === "await") rhs++;

        let isNsSource = false;
        const isGlobalSource =
          tokens[rhs]?.kind === "id" && globalContainerAliases.has(tokens[rhs]?.text ?? "");
        if (tokens[rhs]?.kind === "id" && namespaceNames.has(tokens[rhs]?.text ?? "")) {
          isNsSource = true;
          declarationIndices.add(rhs);
        } else if (
          tokens[rhs]?.text === "require" &&
          tokens[rhs + 1]?.text === "(" &&
          tokens[rhs + 2]?.kind === "str" &&
          isKnownMachineSpecifier(tokens[rhs + 2]?.text ?? "")
        ) {
          isNsSource = true;
        } else if (
          tokens[rhs]?.text === "import" &&
          tokens[rhs + 1]?.text === "(" &&
          tokens[rhs + 2]?.kind === "str" &&
          isKnownMachineSpecifier(tokens[rhs + 2]?.text ?? "")
        ) {
          isNsSource = true;
        }
        if (isGlobalSource) {
          for (let k = i + 1; k < closeBrace; k++) {
            const tok = tokens[k];
            if (!tok || tok.text === ",") continue;
            if (tok.text === "..." || tok.text === "[") {
              evasionReasons.push(
                "rest or computed destructuring of global/reflection container refused",
              );
              break;
            }
            if (tok.kind === "id" || tok.kind === "str") {
              if (FORBIDDEN_REFLECTION_STRINGS.has(tok.text)) {
                evasionReasons.push(
                  `destructuring "${tok.text}" from global/reflection container refused`,
                );
                break;
              }
              if (GLOBAL_CONTAINER_ROOTS.has(tok.text) || tok.text === "process") {
                const target =
                  tokens[k + 1]?.text === ":" && tokens[k + 2]?.kind === "id"
                    ? (tokens[k + 2]?.text ?? "")
                    : tok.kind === "id"
                      ? tok.text
                      : "";
                if (target.length > 0 && !globalContainerAliases.has(target)) {
                  globalContainerAliases.add(target);
                  changed = true;
                }
              }
              if (tokens[k + 1]?.text === ":" && tokens[k + 2]?.kind === "id") {
                k += 2;
              }
            }
          }
        }
        if (!isNsSource) continue;

        const isExportedDestruct = isDeclDestruct && tokens[i - 2]?.text === "export";
        for (let k = i + 1; k < closeBrace; k++) {
          const tok = tokens[k];
          if (!tok || tok.text === ",") continue;
          if (tok.text === "...") {
            evasionReasons.push(
              "object rest destructuring (`...rest`) of brainfsm module namespace refused",
            );
            break;
          }
          if (tok.text === "[") {
            evasionReasons.push(
              "computed destructuring (`{ [key]: fn }`) of brainfsm module namespace refused",
            );
            break;
          }
          if ((tok.kind === "id" || tok.kind === "str") && tok.text === "defineMachine") {
            if (isExportedDestruct) {
              evasionReasons.push("exporting destructured defineMachine alias refused");
              break;
            }
            if (tokens[k + 1]?.text === ":" && tokens[k + 2]?.kind === "id") {
              const target = tokens[k + 2]?.text ?? "";
              if (!directNames.has(target)) {
                directNames.add(target);
                changed = true;
              }
              declarationIndices.add(k);
              declarationIndices.add(k + 2);
              k += 2;
            } else if (tok.kind === "id") {
              if (!directNames.has("defineMachine")) {
                directNames.add("defineMachine");
                changed = true;
              }
              declarationIndices.add(k);
            }
          }
        }
      }

      // 3. Function/arrow parameter destructuring `({ defineMachine: dm }) => ...`
      if (t === "(") {
        const prev = tokens[i - 1]?.text;
        const prevPrev = tokens[i - 2]?.text;
        const isFnParams =
          prev === "function" ||
          (tokens[i - 1]?.kind === "id" && prevPrev === "function") ||
          prev === ">" ||
          prev === "=" ||
          prev === ":" ||
          prev === "," ||
          prev === "(" ||
          prev === "return" ||
          prev === undefined;
        if (!isFnParams) continue;

        const closeParen = findMatchingIndex(tokens, i, "(", ")");
        if (closeParen === -1) continue;

        let afterParams = closeParen + 1;
        if (tokens[afterParams]?.text === ":") {
          while (
            afterParams < tokens.length &&
            tokens[afterParams]?.text !== "=>" &&
            tokens[afterParams]?.text !== "{" &&
            tokens[afterParams]?.text !== ";"
          ) {
            afterParams = skipBalancedAngleBrackets(tokens, afterParams + 1);
          }
        }
        if (tokens[afterParams]?.text !== "=>" && tokens[afterParams]?.text !== "{") {
          continue;
        }

        for (let p = i + 1; p < closeParen; p++) {
          if (tokens[p]?.text !== "{") continue;
          const pClose = findMatchingIndex(tokens, p, "{", "}");
          if (pClose === -1 || pClose > closeParen) break;
          for (let k = p + 1; k < pClose; k++) {
            const tok = tokens[k];
            if (!tok || tok.text === ",") continue;
            if ((tok.kind === "id" || tok.kind === "str") && tok.text === "defineMachine") {
              if (tokens[k + 1]?.text === ":" && tokens[k + 2]?.kind === "id") {
                const target = tokens[k + 2]?.text ?? "";
                if (!directNames.has(target)) {
                  directNames.add(target);
                  changed = true;
                }
                declarationIndices.add(k);
                declarationIndices.add(k + 2);
                k += 2;
              } else if (tok.kind === "id") {
                declarationIndices.add(k);
              }
            }
          }
          p = pClose;
        }
      }
    }
  }

  return {
    directNames,
    namespaceNames,
    starNamespaceNames,
    defaultImportNames,
    globalContainerAliases,
    declarationTokenIndices: declarationIndices,
    localModuleSpecifiers,
    bareModuleSpecifiers,
    evasionReasons,
  };
}
