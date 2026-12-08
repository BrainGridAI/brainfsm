import { isAssignmentOrUpdateAfter } from "./scanner-projection.js";
import {
  FORBIDDEN_LOADER_MODULES,
  FORBIDDEN_REFLECTION_STRINGS,
  GLOBAL_CONTAINER_ROOTS,
  isDirectBrainfsmModuleSpecifier,
  isForbiddenSourceImportSpecifier,
  isForbiddenUrlModuleSpecifier,
  isJsonModuleSpecifier,
  isLikelyPathAliasSpecifier,
  isSelfModuleSpecifier,
  isStaticAssetSpecifier,
  stripModuleQueryAndHash,
} from "./scanner-rules.js";
import {
  type CodeToken,
  findMatchingIndex,
  skipBalancedAngleBrackets,
  tokenStringValue,
} from "./scanner-tokens.js";

export interface AliasScanOptions {
  readonly filePath?: string | undefined;
  readonly knownMachineSpecifiers?: ReadonlySet<string> | undefined;
  readonly directBrainfsmSpecifiers?: ReadonlySet<string> | undefined;
}

export interface AliasCollection {
  readonly directNames: ReadonlySet<string>;
  readonly namespaceNames: ReadonlySet<string>;
  readonly directBrainfsmNamespaceNames: ReadonlySet<string>;
  readonly starNamespaceNames: ReadonlySet<string>;
  readonly defaultImportNames: ReadonlySet<string>;
  readonly globalContainerAliases: ReadonlySet<string>;
  readonly pureGlobalRootAliases: ReadonlySet<string>;
  readonly shadowedGlobalTokenIndices: ReadonlySet<number>;
  readonly taintedCallableNames: ReadonlySet<string>;
  readonly localFunctionNames: ReadonlySet<string>;
  readonly declarationTokenIndices: ReadonlySet<number>;
  readonly localModuleSpecifiers: ReadonlySet<string>;
  readonly escapedLocalModuleSpecifiers: ReadonlySet<string>;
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
          (tokens[k]?.kind === "id" || tokens[k]?.kind === "str") &&
          tokenStringValue(tokens[k]) === "type" &&
          tokens[k + 1]?.text === ":" &&
          tokens[k + 2]?.kind === "str" &&
          tokenStringValue(tokens[k + 2]) === "json"
        ) {
          isJson = true;
        }
      }
      return { nextIdx: closeAttr + 1, isJsonAttribute: isJson };
    }
  }
  return { nextIdx: afterSpecIdx, isJsonAttribute: false };
}

function functionExprReturnsThis(tokens: readonly CodeToken[], fnIdx: number): boolean {
  if (tokens[fnIdx]?.text !== "function") return false;
  let k = fnIdx + 1;
  if (tokens[k]?.text === "*") k++;
  if (tokens[k]?.kind === "id") k++;
  k = skipBalancedAngleBrackets(tokens, k);
  if (tokens[k]?.text !== "(") return false;
  const closeParams = findMatchingIndex(tokens, k, "(", ")");
  if (closeParams === -1) return false;
  let openBrace = closeParams + 1;
  while (
    openBrace < tokens.length &&
    tokens[openBrace]?.text !== "{" &&
    tokens[openBrace]?.text !== ";"
  ) {
    openBrace++;
  }
  if (tokens[openBrace]?.text !== "{") return false;
  const closeBrace = findMatchingIndex(tokens, openBrace, "{", "}");
  if (closeBrace === -1) return false;
  for (let p = openBrace + 1; p < closeBrace; p++) {
    const pt = tokens[p];
    if (!pt) continue;
    if (pt.text === "function" || pt.text === "class") {
      let nestedOpen = p + 1;
      while (
        nestedOpen < closeBrace &&
        tokens[nestedOpen]?.text !== "{" &&
        tokens[nestedOpen]?.text !== ";"
      ) {
        if (tokens[nestedOpen]?.text === "(") {
          const nc = findMatchingIndex(tokens, nestedOpen, "(", ")");
          if (nc === -1) break;
          nestedOpen = nc + 1;
        } else {
          nestedOpen++;
        }
      }
      if (tokens[nestedOpen]?.text === "{") {
        const nestedClose = findMatchingIndex(tokens, nestedOpen, "{", "}");
        if (nestedClose !== -1) {
          p = nestedClose;
          continue;
        }
      }
    }
    if (pt.text === "return") {
      let r = p + 1;
      while (tokens[r]?.text === "(") r++;
      if (tokens[r]?.text === "this") return true;
    }
  }
  return false;
}

export function collectDefineMachineAliases(
  tokens: readonly CodeToken[],
  typeIndices: ReadonlySet<number>,
  options?: AliasScanOptions,
): AliasCollection {
  const directNames = new Set<string>(["defineMachine"]);
  const namespaceNames = new Set<string>();
  const directBrainfsmNamespaceNames = new Set<string>();
  const starNamespaceNames = new Set<string>();
  const defaultImportNames = new Set<string>();
  const globalContainerAliases = new Set<string>(GLOBAL_CONTAINER_ROOTS);
  globalContainerAliases.add("process");
  globalContainerAliases.add("module");
  const pureGlobalRootAliases = new Set<string>(["globalThis", "global", "window", "self"]);
  const returnsThisFnNames = new Set<string>();
  const shadowedGlobalTokenIndices = new Set<number>();
  const taintedCallableNames = new Set<string>();
  const localFunctionNames = new Set<string>();
  const declarationIndices = new Set<number>();
  const localModuleSpecifiers = new Set<string>();
  const escapedLocalModuleSpecifiers = new Set<string>();
  const localRequiredBindingToSpec = new Map<string, string>();
  const bareModuleSpecifiers = new Set<string>();
  const evasionReasons: string[] = [];
  const knownMachineSpecs = options?.knownMachineSpecifiers;
  const directBrainfsmSpecs = options?.directBrainfsmSpecifiers;

  const isDirectSpec = (spec: string): boolean =>
    isDirectBrainfsmModuleSpecifier(spec) ||
    (directBrainfsmSpecs?.has(spec) ?? false) ||
    (directBrainfsmSpecs?.has(stripModuleQueryAndHash(spec)) ?? false);

  const isKnownMachineSpecifier = (spec: string): boolean =>
    isDirectSpec(spec) || (knownMachineSpecs?.has(spec) ?? false);

  const recordSpecifier = (
    spec: string,
    contextLabel: string,
    isCommonJsRequire = false,
  ): boolean => {
    if (spec.length === 0) return false;
    if (isForbiddenUrlModuleSpecifier(spec)) {
      evasionReasons.push(
        `URL-scheme module specifier "${spec}" in ${contextLabel} refused; use static package or relative module specifiers`,
      );
      return false;
    }
    if (FORBIDDEN_LOADER_MODULES.has(stripModuleQueryAndHash(spec))) {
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
    if (isCommonJsRequire ? isJsonModuleSpecifier(spec) : isStaticAssetSpecifier(spec)) {
      return false;
    }
    if (spec.startsWith("./") || spec.startsWith("../") || isLikelyPathAliasSpecifier(spec)) {
      localModuleSpecifiers.add(spec);
    } else if (!spec.startsWith("node:") && !isDirectBrainfsmModuleSpecifier(spec)) {
      bareModuleSpecifiers.add(spec);
    }
    return true;
  };

  const pushEvasion = (reason: string): void => {
    if (!evasionReasons.includes(reason)) {
      evasionReasons.push(reason);
    }
  };

  const isLocalVarDeclarator = (idIdx: number): boolean => {
    if (tokens[idIdx]?.kind !== "id") return false;
    const kw = tokens[idIdx - 1]?.text;
    if (kw !== "const" && kw !== "let" && kw !== "var") return false;
    return tokens[idIdx - 2]?.text !== "export";
  };

  const isLocalBindingBeforeEq = (eqIdx: number): boolean => {
    if (tokens[eqIdx]?.text !== "=") return false;
    let lhsEnd = eqIdx - 1;
    while (lhsEnd >= 0 && typeIndices.has(lhsEnd)) {
      lhsEnd--;
    }
    if (tokens[lhsEnd]?.text === ":") {
      lhsEnd--;
      if (tokens[lhsEnd]?.text === "!" || tokens[lhsEnd]?.text === "?") {
        lhsEnd--;
      }
    }
    if (isLocalVarDeclarator(lhsEnd)) return true;
    if (tokens[lhsEnd]?.text === "}") {
      let bd = 1;
      let p = lhsEnd - 1;
      while (p >= 0 && bd > 0) {
        if (tokens[p]?.text === "}") bd++;
        else if (tokens[p]?.text === "{") bd--;
        p--;
      }
      const openBrace = p + 1;
      const kw = tokens[openBrace - 1]?.text;
      if (kw === "const" || kw === "let" || kw === "var") {
        return tokens[openBrace - 2]?.text !== "export";
      }
    }
    return false;
  };

  // Pre-collect single-declaration, unshadowed, non-reassigned `const <id> = "<literal>"` bindings
  const constStringCandidates = new Map<string, string>();
  const bindingDeclCount = new Map<string, number>();
  const reassignedIds = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok?.kind !== "id" || typeIndices.has(i)) continue;
    const prev = tokens[i - 1]?.text;
    if (prev === "." || prev === "?.") continue;
    if (
      prev === "const" ||
      prev === "let" ||
      prev === "var" ||
      prev === "function" ||
      prev === "class" ||
      prev === "catch"
    ) {
      bindingDeclCount.set(tok.text, (bindingDeclCount.get(tok.text) ?? 0) + 1);
      if (prev === "function" && functionExprReturnsThis(tokens, i - 1)) {
        returnsThisFnNames.add(tok.text);
      }
      if (prev === "const") {
        let eqIdx = i + 1;
        if (tokens[eqIdx]?.text === ":") {
          while (eqIdx < tokens.length && typeIndices.has(eqIdx)) eqIdx++;
        }
        if (tokens[eqIdx]?.text === "=" && tokens[eqIdx + 1]?.kind === "str") {
          const afterStr = tokens[eqIdx + 2]?.text;
          if (
            afterStr === undefined ||
            afterStr === ";" ||
            afterStr === "," ||
            afterStr === "as" ||
            afterStr === "satisfies" ||
            typeIndices.has(eqIdx + 2)
          ) {
            constStringCandidates.set(tok.text, tokenStringValue(tokens[eqIdx + 1]));
          }
        }
      }
    } else if (prev === "(" || prev === "," || prev === "...") {
      const next = tokens[i + 1]?.text;
      if (next === ":" || next === "?" || next === "=") {
        bindingDeclCount.set(tok.text, (bindingDeclCount.get(tok.text) ?? 0) + 1);
      } else if (next === "," || next === ")") {
        let p = i + 1;
        while (p < tokens.length && tokens[p]?.text !== ")") {
          if (tokens[p]?.text === "(") {
            const subClose = findMatchingIndex(tokens, p, "(", ")");
            if (subClose === -1) break;
            p = subClose + 1;
          } else {
            p++;
          }
        }
        const afterClose = tokens[p + 1]?.text;
        if (afterClose === "=>" || afterClose === "{" || afterClose === ":") {
          bindingDeclCount.set(tok.text, (bindingDeclCount.get(tok.text) ?? 0) + 1);
        }
      }
    } else if (
      (tokens[i + 1]?.text === "=" && tokens[i + 2]?.text !== "=") ||
      tokens[i + 1]?.text === "++" ||
      tokens[i + 1]?.text === "--" ||
      prev === "++" ||
      prev === "--"
    ) {
      reassignedIds.add(tok.text);
    }
  }
  const constStringLiterals = new Map<string, string>();
  for (const [id, lit] of constStringCandidates) {
    if ((bindingDeclCount.get(id) ?? 0) === 1 && !reassignedIds.has(id)) {
      constStringLiterals.set(id, lit);
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.kind !== "id") continue;
    const t = tokens[i]?.text;
    const prevDotTok = tokens[i - 1]?.text;
    const afterDotMember = prevDotTok === "." || prevDotTok === "?.";

    if (t === "function" && !afterDotMember && !typeIndices.has(i)) {
      let fnNameIdx = i + 1;
      if (tokens[fnNameIdx]?.text === "*") fnNameIdx++;
      if (tokens[fnNameIdx]?.kind === "id") {
        localFunctionNames.add(tokens[fnNameIdx]?.text ?? "");
      }
    }

    // Detect ESM re-exports and TypeScript `export import x = require(...)`
    if (t === "export" && !afterDotMember) {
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
          const spec = tokenStringValue(tokens[idx + 1]);
          recordSpecifier(spec, "export *");
          if (isKnownMachineSpecifier(spec)) {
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
          let hasValueSpecifier = false;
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
            if (tok.kind === "id" || tok.kind === "str") {
              hasValueSpecifier = true;
              const specName = tokenStringValue(tok);
              if (directNames.has(specName) || namespaceNames.has(specName)) {
                reExportsDm = true;
              }
            }
          }
          if (tokens[closeBrace + 1]?.text === "from" && tokens[closeBrace + 2]?.kind === "str") {
            const spec = tokenStringValue(tokens[closeBrace + 2]);
            recordSpecifier(spec, "named export from");
            if (hasValueSpecifier && isKnownMachineSpecifier(spec)) {
              reExportsDm = true;
            }
          }
          if (reExportsDm) {
            evasionReasons.push(
              're-exporting defineMachine from a barrel/helper module is refused; import defineMachine directly from "brainfsm" where machines are declared',
            );
          }
        }
      }
      if (!isExportType && tokens[idx]?.text === "=") {
        const rhsTok = tokens[idx + 1];
        if (
          rhsTok?.kind === "id" &&
          (directNames.has(rhsTok.text) || namespaceNames.has(rhsTok.text))
        ) {
          evasionReasons.push(
            're-exporting defineMachine from a barrel/helper module is refused; import defineMachine directly from "brainfsm" where machines are declared',
          );
        } else if (rhsTok?.text === "{") {
          const closeEqBrace = findMatchingIndex(tokens, idx + 1, "{", "}");
          if (closeEqBrace !== -1) {
            for (let k = idx + 2; k < closeEqBrace; k++) {
              const kt = tokens[k];
              if (
                kt?.kind === "id" &&
                (directNames.has(kt.text) || namespaceNames.has(kt.text)) &&
                !(tokens[k + 1]?.text === ":" && tokens[k - 1]?.text !== ":")
              ) {
                evasionReasons.push(
                  're-exporting defineMachine from a barrel/helper module is refused; import defineMachine directly from "brainfsm" where machines are declared',
                );
                break;
              }
            }
          }
        }
      }
    }

    // Track `import ... from "<spec>"` (and `import type` ignored)
    if (
      t === "import" &&
      !afterDotMember &&
      tokens[i + 1]?.text !== "(" &&
      tokens[i + 1]?.text !== "."
    ) {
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
        const sideEffectSpec = tokenStringValue(tokens[idx]);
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
              const reqSpec = tokenStringValue(tokens[openReq + 1]);
              recordSpecifier(reqSpec, "import = require(...)", true);
              if (isKnownMachineSpecifier(reqSpec)) {
                const targetName = tokens[idx]?.text ?? "";
                namespaceNames.add(targetName);
                if (isDirectSpec(reqSpec)) {
                  directBrainfsmNamespaceNames.add(targetName);
                }
              } else if (!isJsonModuleSpecifier(reqSpec)) {
                defaultImportNames.add(tokens[idx]?.text ?? "");
              }
              declarationIndices.add(idx);
            } else {
              evasionReasons.push(
                "computed or non-literal require(...) specifier in import = require(...) refused",
              );
            }
            if (closeReq !== -1) i = closeReq;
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
        spec = tokenStringValue(tokens[idx + 1]);
        const attrInfo = skipImportAttributesAfterSpecifier(tokens, idx + 2);
        isJsonImport = attrInfo.isJsonAttribute || isStaticAssetSpecifier(spec);
        if (!isJsonImport) {
          recordSpecifier(spec, "import declaration");
        }
      }

      const isDirectBrainfsm = !isJsonImport && isDirectSpec(spec);
      const isWrapperMachineMod =
        !isJsonImport && !isDirectBrainfsm && (knownMachineSpecs?.has(spec) ?? false);
      const isMachineMod = isDirectBrainfsm || isWrapperMachineMod;

      if (defaultImportIdx !== -1) {
        const defName = tokens[defaultImportIdx]?.text ?? "";
        declarationIndices.add(defaultImportIdx);
        if (isMachineMod) {
          namespaceNames.add(defName);
          if (isDirectBrainfsm) directBrainfsmNamespaceNames.add(defName);
        } else if (!isJsonImport) {
          defaultImportNames.add(defName);
        }
      }

      if (starImportIdx !== -1) {
        const starName = tokens[starImportIdx]?.text ?? "";
        declarationIndices.add(starImportIdx);
        if (isMachineMod) {
          namespaceNames.add(starName);
          if (isDirectBrainfsm) directBrainfsmNamespaceNames.add(starName);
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
          if (
            (tok.kind === "id" || tok.kind === "str") &&
            tokenStringValue(tok) === "defineMachine"
          ) {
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

    // Refuse computed or loader `require(...)` / `module.require(...)`, and track `require("brainfsm")`
    const prevReqText = tokens[i - 1]?.text;
    const isAmbientFnRequire =
      prevReqText === "function" &&
      (tokens[i - 2]?.text === "declare" ||
        (tokens[i - 2]?.text === "async" && tokens[i - 3]?.text === "declare"));
    const prevIsDotBeforeReq = prevReqText === "." || prevReqText === "?.";
    const reqReceiver = prevIsDotBeforeReq ? tokens[i - 2] : undefined;
    const isModuleDotRequire =
      prevIsDotBeforeReq &&
      reqReceiver?.kind === "id" &&
      (reqReceiver.text === "module" ||
        reqReceiver.text === "main" ||
        globalContainerAliases.has(reqReceiver.text));
    if (
      t === "require" &&
      !isAmbientFnRequire &&
      (!prevIsDotBeforeReq || isModuleDotRequire) &&
      !typeIndices.has(i)
    ) {
      if (tokens[i + 1]?.text !== "(") {
        const afterMetaProp = tokens[i + 3]?.text;
        const isSafeRequireMeta =
          !isModuleDotRequire &&
          (tokens[i + 1]?.text === "." || tokens[i + 1]?.text === "?.") &&
          ((tokens[i + 2]?.text === "main" &&
            afterMetaProp !== "." &&
            afterMetaProp !== "?." &&
            afterMetaProp !== "[") ||
            tokens[i + 2]?.text === "resolve");
        if (!isSafeRequireMeta && tokens[i + 1]?.text !== ":" && tokens[i - 1]?.text !== "typeof") {
          evasionReasons.push("aliasing or passing bare require reference refused");
        }
      } else {
        const closeP = findMatchingIndex(tokens, i + 1, "(", ")");
        if (closeP === -1 || closeP !== i + 3 || tokens[i + 2]?.kind !== "str") {
          evasionReasons.push("dynamic or concatenated require(...) specifier refused");
        } else {
          const spec = tokenStringValue(tokens[i + 2]);
          if (
            options?.filePath !== undefined &&
            options.filePath.length > 0 &&
            isSelfModuleSpecifier(spec, options.filePath)
          ) {
            pushEvasion(`self-require "${spec}" of current module refused`);
          }
          recordSpecifier(spec, "require(...)", true);
          if (spec.startsWith("./") || spec.startsWith("../") || isLikelyPathAliasSpecifier(spec)) {
            const eqLookupIdx = isModuleDotRequire ? i - 3 : i - 1;
            const isAssignedBinding = isLocalBindingBeforeEq(eqLookupIdx);
            const isDestructuredObj =
              tokens[eqLookupIdx]?.text === "=" &&
              tokens[eqLookupIdx - 1]?.text === "}" &&
              (() => {
                for (let b = eqLookupIdx - 2; b >= 0; b--) {
                  if (tokens[b]?.text === "}") break;
                  if (tokens[b]?.text === "...") return false;
                  if (tokens[b]?.text === "{") {
                    const kw = tokens[b - 1]?.text;
                    return kw === "const" || kw === "let" || kw === "var";
                  }
                }
                return false;
              })();
            let afterReqCall = closeP + 1;
            let beforeReqStart = isModuleDotRequire ? i - 3 : i - 1;
            while (tokens[beforeReqStart]?.text === "(" && tokens[afterReqCall]?.text === ")") {
              beforeReqStart--;
              afterReqCall++;
            }
            const isPlainDotRead =
              tokens[afterReqCall]?.text === "." &&
              tokens[afterReqCall + 1]?.kind === "id" &&
              !isAssignmentOrUpdateAfter(tokens, afterReqCall + 1) &&
              tokens[beforeReqStart]?.text !== "delete";
            const prevStmtTok = tokens[beforeReqStart]?.text;
            const nextStmtTok = tokens[afterReqCall]?.text;
            const isStandaloneSideEffectRequire =
              (prevStmtTok === undefined ||
                prevStmtTok === ";" ||
                prevStmtTok === "{" ||
                prevStmtTok === "}") &&
              (nextStmtTok === undefined ||
                nextStmtTok === ";" ||
                nextStmtTok === "}" ||
                nextStmtTok === "const" ||
                nextStmtTok === "let" ||
                nextStmtTok === "var" ||
                nextStmtTok === "function" ||
                nextStmtTok === "class" ||
                nextStmtTok === "export" ||
                nextStmtTok === "import" ||
                nextStmtTok === "exports" ||
                nextStmtTok === "module");
            if (
              !isAssignedBinding &&
              !isDestructuredObj &&
              !isPlainDotRead &&
              !isStandaloneSideEffectRequire
            ) {
              escapedLocalModuleSpecifiers.add(spec);
            }
          }
          if (isKnownMachineSpecifier(spec)) {
            const eqLookupIdx = isModuleDotRequire ? i - 3 : i - 1;
            const assignedToVar = isLocalBindingBeforeEq(eqLookupIdx);
            let afterCall = closeP + 1;
            let openBefore = isModuleDotRequire ? i - 3 : i - 1;
            while (tokens[openBefore]?.text === "(" && tokens[afterCall]?.text === ")") {
              openBefore--;
              afterCall++;
            }
            const dotTok = tokens[afterCall]?.text;
            const memberTok = tokens[afterCall + 1];
            const openCallAfterMember = skipBalancedAngleBrackets(tokens, afterCall + 2);
            const directDotCall =
              (dotTok === "." || dotTok === "?.") &&
              memberTok?.kind === "id" &&
              memberTok.text === "defineMachine" &&
              tokens[openCallAfterMember]?.text === "(";
            if (!assignedToVar && !directDotCall) {
              pushEvasion(
                `untracked inline require("${spec}") expression refused; assign to a local binding or call .defineMachine({...}) directly`,
              );
            }
          }
        }
      }
    }

    // Dynamic `import(...)`
    if (t === "import" && !afterDotMember && tokens[i + 1]?.text === "(" && !typeIndices.has(i)) {
      const closeP = findMatchingIndex(tokens, i + 1, "(", ")");
      if (closeP === -1) {
        pushEvasion("malformed dynamic import(...) refused");
      } else {
        // Allow optional second options argument ONLY if first argument is a plain string literal, an unshadowed `const` string literal binding, or explicit JSON import attribute `{ with: { type: "json" } }`
        const argTok = tokens[i + 2];
        const afterArg = tokens[i + 3]?.text;
        const resolvedSpec =
          argTok?.kind === "str"
            ? tokenStringValue(argTok)
            : argTok?.kind === "id"
              ? constStringLiterals.get(argTok.text)
              : undefined;
        const isPlainLiteralSpec =
          resolvedSpec !== undefined && (closeP === i + 3 || afterArg === ",");
        let hasJsonTypeAttribute = false;
        const topCommas: number[] = [];
        let dp = 0;
        let db = 0;
        let dc = 0;
        for (let k = i + 2; k < closeP; k++) {
          const kt = tokens[k]?.text ?? "";
          if (kt === "(") dp++;
          else if (kt === ")") dp = Math.max(0, dp - 1);
          else if (kt === "[") db++;
          else if (kt === "]") db = Math.max(0, db - 1);
          else if (kt === "{") dc++;
          else if (kt === "}") dc = Math.max(0, dc - 1);
          else if (kt === "," && dp === 0 && db === 0 && dc === 0) {
            topCommas.push(k);
          }
        }
        if (
          tokens[i + 2]?.text !== "..." &&
          (topCommas.length === 1 || (topCommas.length === 2 && topCommas[1] === closeP - 1))
        ) {
          const commaIdx = topCommas[0] ?? -1;
          const arg2End = topCommas.length === 2 ? closeP - 2 : closeP - 1;
          if (commaIdx > i + 2 && commaIdx < arg2End) {
            const p = commaIdx + 1;
            const withKey = tokens[p + 1];
            const typeKey = tokens[p + 4];
            const jsonVal = tokens[p + 6];
            if (
              tokens[p]?.text === "{" &&
              (withKey?.kind === "id" || withKey?.kind === "str") &&
              tokenStringValue(withKey) === "with" &&
              tokens[p + 2]?.text === ":" &&
              tokens[p + 3]?.text === "{" &&
              (typeKey?.kind === "id" || typeKey?.kind === "str") &&
              tokenStringValue(typeKey) === "type" &&
              tokens[p + 5]?.text === ":" &&
              jsonVal?.kind === "str" &&
              tokenStringValue(jsonVal) === "json"
            ) {
              let cursor = p + 7;
              if (tokens[cursor]?.text === ",") cursor++;
              if (tokens[cursor]?.text === "}") {
                cursor++;
                if (tokens[cursor]?.text === ",") cursor++;
                if (cursor === arg2End && tokens[cursor]?.text === "}") {
                  hasJsonTypeAttribute = true;
                }
              }
            }
          }
        }
        if (!isPlainLiteralSpec && !hasJsonTypeAttribute) {
          pushEvasion("dynamic or concatenated import(...) specifier refused");
        } else if (isPlainLiteralSpec) {
          const spec = resolvedSpec;
          recordSpecifier(spec, "dynamic import(...)");
          if (isKnownMachineSpecifier(spec)) {
            const prevAwait = tokens[i - 1]?.text === "await";
            const assignEq = prevAwait ? isLocalBindingBeforeEq(i - 2) : false;
            let afterImp = closeP + 1;
            let openBeforeImp = prevAwait ? i - 2 : i - 1;
            while (tokens[openBeforeImp]?.text === "(" && tokens[afterImp]?.text === ")") {
              openBeforeImp--;
              afterImp++;
            }
            const dotTok = tokens[afterImp]?.text;
            const memberTok = tokens[afterImp + 1];
            const openCallAfterMember = skipBalancedAngleBrackets(tokens, afterImp + 2);
            const directDotCall =
              prevAwait &&
              (dotTok === "." || dotTok === "?.") &&
              memberTok?.kind === "id" &&
              memberTok.text === "defineMachine" &&
              tokens[openCallAfterMember]?.text === "(";
            if (!assignEq && !directDotCall) {
              pushEvasion(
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

      // 1. `const x = ...` / `const x: T = ...` / `x = ...`
      if (tokens[i]?.kind === "id" && !typeIndices.has(i)) {
        let eqIdx = i + 1;
        if (tokens[eqIdx]?.text === "?" || tokens[eqIdx]?.text === "!") {
          if (tokens[eqIdx + 1]?.text === ":") eqIdx++;
        }
        if (tokens[eqIdx]?.text === ":") {
          eqIdx++;
          while (eqIdx < tokens.length && typeIndices.has(eqIdx)) {
            eqIdx++;
          }
        }
        if (tokens[eqIdx]?.text !== "=" || tokens[eqIdx + 1]?.text === "=") {
          eqIdx = -1;
        }
        if (eqIdx !== -1) {
          const lhs = tokens[i]?.text ?? "";
          const prevLhs = tokens[i - 1]?.text;
          if (prevLhs === "." || prevLhs === "?.") continue;
          const isVarBinding = isLocalVarDeclarator(i);
          let rhs = eqIdx + 1;
          if (tokens[rhs]?.text === "await") rhs++;
          if (
            tokens[rhs]?.kind === "id" &&
            (tokens[rhs]?.text === "module" ||
              globalContainerAliases.has(tokens[rhs]?.text ?? "")) &&
            (tokens[rhs + 1]?.text === "." || tokens[rhs + 1]?.text === "?.") &&
            tokens[rhs + 2]?.text === "require"
          ) {
            rhs += 2;
          }

          if (
            isVarBinding &&
            tokens[rhs]?.text === "require" &&
            tokens[rhs + 1]?.text === "(" &&
            tokens[rhs + 2]?.kind === "str" &&
            tokens[rhs + 3]?.text === ")"
          ) {
            const reqSpec = tokenStringValue(tokens[rhs + 2]);
            if (
              reqSpec.startsWith("./") ||
              reqSpec.startsWith("../") ||
              isLikelyPathAliasSpecifier(reqSpec)
            ) {
              localRequiredBindingToSpec.set(lhs, reqSpec);
            }
            if (isKnownMachineSpecifier(reqSpec)) {
              if (!namespaceNames.has(lhs)) {
                namespaceNames.add(lhs);
                changed = true;
              }
              if (isDirectSpec(reqSpec) && !directBrainfsmNamespaceNames.has(lhs)) {
                directBrainfsmNamespaceNames.add(lhs);
                changed = true;
              }
            } else if (!isJsonModuleSpecifier(reqSpec) && !defaultImportNames.has(lhs)) {
              defaultImportNames.add(lhs);
              changed = true;
            }
            declarationIndices.add(i);
            continue;
          }

          if (
            isVarBinding &&
            tokens[rhs]?.text === "import" &&
            tokens[rhs + 1]?.text === "(" &&
            tokens[rhs + 2]?.kind === "str" &&
            tokens[rhs + 3]?.text === ")"
          ) {
            const impSpec = tokenStringValue(tokens[rhs + 2]);
            if (isKnownMachineSpecifier(impSpec)) {
              if (!namespaceNames.has(lhs)) {
                namespaceNames.add(lhs);
                changed = true;
              }
              if (isDirectSpec(impSpec) && !directBrainfsmNamespaceNames.has(lhs)) {
                directBrainfsmNamespaceNames.add(lhs);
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

          if (isVarBinding && rhsTok?.kind === "id" && simpleEnd) {
            if (directNames.has(rhsTok.text) && !directNames.has(lhs)) {
              directNames.add(lhs);
              declarationIndices.add(i);
              declarationIndices.add(rhs);
              changed = true;
              continue;
            }
            if (namespaceNames.has(rhsTok.text) && !namespaceNames.has(lhs)) {
              namespaceNames.add(lhs);
              if (directBrainfsmNamespaceNames.has(rhsTok.text)) {
                directBrainfsmNamespaceNames.add(lhs);
              }
              declarationIndices.add(i);
              declarationIndices.add(rhs);
              changed = true;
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

          if (lhs.length > 0 && !localFunctionNames.has(lhs)) {
            if (
              rhsTok?.text === "function" ||
              (rhsTok?.text === "async" && tokens[rhs + 1]?.text === "function")
            ) {
              localFunctionNames.add(lhs);
              changed = true;
            } else if (
              rhsTok?.text === "(" ||
              (rhsTok?.text === "async" && tokens[rhs + 1]?.text === "(")
            ) {
              const pIdx = rhsTok.text === "async" ? rhs + 1 : rhs;
              const cIdx = findMatchingIndex(tokens, pIdx, "(", ")");
              if (
                cIdx !== -1 &&
                (tokens[cIdx + 1]?.text === "=>" || tokens[cIdx + 1]?.text === ":")
              ) {
                localFunctionNames.add(lhs);
                changed = true;
              }
            } else if (rhsTok?.kind === "id" && afterRhs === "=>") {
              localFunctionNames.add(lhs);
              changed = true;
            } else if (rhsTok?.kind === "id" && simpleEnd && localFunctionNames.has(rhsTok.text)) {
              localFunctionNames.add(lhs);
              changed = true;
            }
          }

          if (
            lhs.length > 0 &&
            rhsTok?.kind === "id" &&
            simpleEnd &&
            taintedCallableNames.has(rhsTok.text) &&
            !taintedCallableNames.has(lhs)
          ) {
            taintedCallableNames.add(lhs);
            changed = true;
          }

          // Propagate `taintedCallableNames` through `const F = fn[k]`, `const F = tainted[k]`, or `const F = expr["..." + k]`
          if (lhs.length > 0 && !taintedCallableNames.has(lhs)) {
            let pd = 0;
            let bd = 0;
            let kd = 0;
            for (let gIdx = rhs; gIdx < tokens.length; gIdx++) {
              const gt = tokens[gIdx];
              if (!gt) break;
              if (pd === 0 && bd === 0 && kd === 0) {
                if (gt.text === ";" || gt.text === "," || gt.text === ")" || gt.text === "}") break;
              }
              if (typeIndices.has(gIdx)) continue;
              if (gt.text === "(") pd++;
              else if (gt.text === ")") {
                if (pd === 0) break;
                pd--;
              } else if (gt.text === "{") bd++;
              else if (gt.text === "}") {
                if (bd === 0) break;
                bd--;
              } else if (gt.text === "[") {
                const closeK = findMatchingIndex(tokens, gIdx, "[", "]");
                const baseIdx = tokens[gIdx - 1]?.text === "?." ? gIdx - 2 : gIdx - 1;
                let baseMatchesFnOrTainted = false;
                if (tokens[baseIdx]?.kind === "id" && tokens[baseIdx - 1]?.text !== ".") {
                  const bn = tokens[baseIdx]?.text ?? "";
                  baseMatchesFnOrTainted =
                    localFunctionNames.has(bn) || taintedCallableNames.has(bn);
                } else if (tokens[baseIdx]?.text === ")") {
                  let bpd = 1;
                  let bp = baseIdx - 1;
                  while (bp >= rhs && bpd > 0) {
                    if (tokens[bp]?.text === ")") bpd++;
                    else if (tokens[bp]?.text === "(") bpd--;
                    bp--;
                  }
                  const openGroup = bp + 1;
                  const callBefore = tokens[openGroup - 1];
                  if (callBefore?.kind !== "id") {
                    for (let m = openGroup + 1; m < baseIdx; m++) {
                      const mt = tokens[m];
                      if (
                        mt?.kind === "id" &&
                        (localFunctionNames.has(mt.text) || taintedCallableNames.has(mt.text))
                      ) {
                        baseMatchesFnOrTainted = true;
                        break;
                      }
                    }
                  }
                }
                if (baseMatchesFnOrTainted) {
                  taintedCallableNames.add(lhs);
                  changed = true;
                  break;
                }
                if (closeK !== -1) {
                  let hasStrConcat = false;
                  for (let s = gIdx + 1; s < closeK; s++) {
                    if (
                      tokens[s]?.text === "+" &&
                      (tokens[s - 1]?.kind === "str" || tokens[s + 1]?.kind === "str")
                    ) {
                      hasStrConcat = true;
                      break;
                    }
                  }
                  if (hasStrConcat) {
                    taintedCallableNames.add(lhs);
                    changed = true;
                    break;
                  }
                }
                kd++;
              } else if (gt.text === "]") {
                if (kd === 0) break;
                kd--;
              }
            }
          }

          // Propagate global/reflection container aliases (`const g = globalThis`, `const g: any = globalThis`, `const g = (0, globalThis)`)
          // Only match value-passthrough positions (never `typeof window`, function bodies `() => ...`, call arguments `fn(g)`, or property reads `(globalThis as T)[SYM]`).
          const isShadowableGlobalLhs =
            isVarBinding &&
            (lhs === "window" || lhs === "self" || lhs === "global" || lhs === "module");
          if (lhs.length > 0 && (!globalContainerAliases.has(lhs) || isShadowableGlobalLhs)) {
            let pd = 0;
            let bd = 0;
            let kd = 0;
            const groupOpenStack: number[] = [];
            let foundGlobalAlias = false;
            let foundPureGlobalRoot = false;
            // Track sloppy-mode unbound `function () { return this; }` helpers and IIFEs (`const g = (function () { return this; })()`)
            {
              let fIdx = rhs;
              let wrapParens = 0;
              while (tokens[fIdx]?.text === "(") {
                wrapParens++;
                fIdx++;
              }
              if (tokens[fIdx]?.text === "function" && functionExprReturnsThis(tokens, fIdx)) {
                if (wrapParens === 0) {
                  if (!returnsThisFnNames.has(lhs)) {
                    returnsThisFnNames.add(lhs);
                    changed = true;
                  }
                } else {
                  let closeOuter = -1;
                  let curOpen = rhs;
                  for (let w = 0; w < wrapParens; w++) {
                    const c = findMatchingIndex(tokens, curOpen, "(", ")");
                    if (c === -1) break;
                    if (w === 0) closeOuter = c;
                    curOpen++;
                  }
                  if (closeOuter !== -1 && tokens[closeOuter + 1]?.text === "(") {
                    foundGlobalAlias = true;
                    foundPureGlobalRoot = true;
                  }
                }
              } else if (
                tokens[fIdx]?.kind === "id" &&
                returnsThisFnNames.has(tokens[fIdx]?.text ?? "")
              ) {
                const afterIdIdx =
                  wrapParens > 0 ? findMatchingIndex(tokens, rhs, "(", ")") + 1 : fIdx + 1;
                if (afterIdIdx > 0 && tokens[afterIdIdx]?.text === "(") {
                  foundGlobalAlias = true;
                  foundPureGlobalRoot = true;
                }
              }
            }
            for (let gIdx = rhs; !foundGlobalAlias && gIdx < tokens.length; gIdx++) {
              const gt = tokens[gIdx];
              if (!gt) break;
              if (pd === 0 && bd === 0 && kd === 0) {
                if (gt.text === ";" || gt.text === "," || gt.text === ")" || gt.text === "}") break;
              }
              if (typeIndices.has(gIdx)) continue;
              // Do not step into arrow/function bodies on the RHS (`const fn = () => { if (typeof window ...) }`)
              if (gt.text === "=>" || gt.text === "function") break;
              if (gt.text === "(") {
                // If `(` belongs to a call `callee(...)`, skip the entire call arguments; a call result is not a bare global alias
                let calleeCheck = gIdx - 1;
                if (tokens[calleeCheck]?.text === ">") {
                  let ad = 0;
                  for (let q = calleeCheck; q >= rhs; q--) {
                    if (tokens[q]?.text === ">") ad++;
                    else if (tokens[q]?.text === "<") {
                      ad--;
                      if (ad === 0) {
                        if (skipBalancedAngleBrackets(tokens, q) === gIdx) calleeCheck = q - 1;
                        break;
                      }
                    }
                  }
                }
                if (tokens[calleeCheck]?.text === "?.") calleeCheck--;
                const ct = tokens[calleeCheck];
                const isCallOpen =
                  ct !== undefined &&
                  ((ct.kind === "id" &&
                    ct.text !== "typeof" &&
                    ct.text !== "void" &&
                    ct.text !== "delete" &&
                    ct.text !== "new" &&
                    ct.text !== "return" &&
                    ct.text !== "await") ||
                    ct.text === ")" ||
                    ct.text === "]");
                if (isCallOpen) {
                  const closeCall = findMatchingIndex(tokens, gIdx, "(", ")");
                  if (closeCall === -1) break;
                  gIdx = closeCall;
                  continue;
                }
                groupOpenStack.push(gIdx);
                pd++;
              } else if (gt.text === ")") {
                if (pd === 0) break;
                groupOpenStack.pop();
                pd--;
              } else if (gt.text === "{") {
                // Skip object literals (`{ a: window }` is not itself `globalThis`)
                const closeObj = findMatchingIndex(tokens, gIdx, "{", "}");
                if (closeObj === -1) break;
                gIdx = closeObj;
              } else if (gt.text === "}") {
                if (bd === 0) break;
                bd--;
              } else if (gt.text === "[") {
                const closeArr = findMatchingIndex(tokens, gIdx, "[", "]");
                if (closeArr === -1) break;
                gIdx = closeArr;
              } else if (gt.text === "]") {
                if (kd === 0) break;
                kd--;
              } else if (
                gt.kind === "id" &&
                !typeIndices.has(gIdx) &&
                !shadowedGlobalTokenIndices.has(gIdx) &&
                (!isShadowableGlobalLhs || gt.text !== lhs) &&
                globalContainerAliases.has(gt.text)
              ) {
                const prevTok = tokens[gIdx - 1];
                const prevG = prevTok?.text;
                const prevIsTemplateGapExpr =
                  gIdx > rhs &&
                  prevTok !== undefined &&
                  (prevTok.kind === "str" ||
                    prevTok.kind === "num" ||
                    prevTok.text === ")" ||
                    prevTok.text === "]" ||
                    (prevTok.kind === "id" &&
                      prevTok.text !== "await" &&
                      prevTok.text !== "return" &&
                      prevTok.text !== "void"));
                if (
                  prevIsTemplateGapExpr ||
                  prevG === "." ||
                  prevG === "?." ||
                  prevG === "typeof" ||
                  prevG === "instanceof" ||
                  prevG === "in" ||
                  prevG === "!" ||
                  prevG === "+" ||
                  prevG === "-" ||
                  prevG === "*" ||
                  prevG === "/" ||
                  prevG === "%" ||
                  (prevG === "=" &&
                    (tokens[gIdx - 2]?.text === "=" || tokens[gIdx - 2]?.text === "!"))
                ) {
                  continue;
                }
                const nextTok = tokens[gIdx + 1];
                const nextG = nextTok?.text;
                const nextIsTemplateGapExpr =
                  nextTok !== undefined &&
                  (nextTok.kind === "str" ||
                    nextTok.kind === "num" ||
                    (nextTok.kind === "id" && nextG !== "as" && nextG !== "satisfies"));
                if (
                  nextIsTemplateGapExpr ||
                  nextG === "(" ||
                  nextG === "[" ||
                  nextG === "?.[" ||
                  nextG === "instanceof" ||
                  nextG === "in" ||
                  nextG === "=" ||
                  nextG === "!" ||
                  nextG === "+" ||
                  nextG === "-" ||
                  nextG === "*" ||
                  nextG === "/" ||
                  nextG === "%"
                ) {
                  // Note: `g!` non-null assertion has `tokens[gIdx + 2]?.text !== "="`
                  if (!(nextG === "!" && tokens[gIdx + 2]?.text !== "=")) {
                    continue;
                  }
                }
                if (nextG === "." || nextG === "?.") {
                  const memberG = tokens[gIdx + 2]?.text ?? "";
                  if (GLOBAL_CONTAINER_ROOTS.has(memberG) || memberG === "process") {
                    foundGlobalAlias = true;
                    if (pureGlobalRootAliases.has(memberG)) {
                      foundPureGlobalRoot = true;
                    }
                    break;
                  }
                  continue;
                }
                // Check if enclosed in a parenthesized group `(globalThis as T)[WRITER]` or `(globalThis).foo`
                if (groupOpenStack.length > 0) {
                  const outerOpen = groupOpenStack[0] ?? -1;
                  const outerClose =
                    outerOpen !== -1 ? findMatchingIndex(tokens, outerOpen, "(", ")") : -1;
                  const afterGroup = outerClose !== -1 ? tokens[outerClose + 1]?.text : undefined;
                  if (afterGroup === "[" || afterGroup === "?.[" || afterGroup === "(") {
                    continue;
                  }
                  if (afterGroup === "." || afterGroup === "?.") {
                    const groupMember = tokens[outerClose + 2]?.text ?? "";
                    if (!GLOBAL_CONTAINER_ROOTS.has(groupMember) && groupMember !== "process") {
                      continue;
                    }
                  }
                }
                foundGlobalAlias = true;
                if (pureGlobalRootAliases.has(gt.text)) {
                  foundPureGlobalRoot = true;
                }
                break;
              }
            }
            if (foundGlobalAlias) {
              if (!globalContainerAliases.has(lhs)) {
                globalContainerAliases.add(lhs);
                changed = true;
              }
              if (foundPureGlobalRoot && !pureGlobalRootAliases.has(lhs)) {
                pureGlobalRootAliases.add(lhs);
                changed = true;
              }
            } else if (
              isShadowableGlobalLhs &&
              (tokens[i - 1]?.text === "const" || tokens[i - 1]?.text === "let") &&
              !shadowedGlobalTokenIndices.has(i)
            ) {
              // Lexical `const window = Math.floor(...)` shadows `window` only inside its enclosing `{ ... }` block (or module if top-level)
              let bdScope = 0;
              let openScope = -1;
              for (let back = i - 1; back >= 0; back--) {
                if (tokens[back]?.text === "}") bdScope++;
                else if (tokens[back]?.text === "{") {
                  if (bdScope === 0) {
                    openScope = back;
                    break;
                  }
                  bdScope--;
                }
              }
              const scopeStart = openScope === -1 ? 0 : openScope;
              const closeScope =
                openScope === -1
                  ? tokens.length - 1
                  : findMatchingIndex(tokens, openScope, "{", "}");
              const scopeEnd = closeScope === -1 ? tokens.length - 1 : closeScope;
              for (let sIdx = scopeStart; sIdx <= scopeEnd; sIdx++) {
                if (tokens[sIdx]?.kind === "id" && tokens[sIdx]?.text === lhs) {
                  shadowedGlobalTokenIndices.add(sIdx);
                }
              }
              changed = true;
            }
          }

          // `const dm = fsm.defineMachine` or `const d = cjsNs.default`
          if (
            isVarBinding &&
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
              if (propName === "defineMachine") {
                if (!directNames.has(lhs)) {
                  directNames.add(lhs);
                  changed = true;
                }
                declarationIndices.add(i);
                if (namespaceNames.has(rhsTok.text)) {
                  declarationIndices.add(rhs);
                }
                declarationIndices.add(rhs + 2);
                continue;
              }
              if (propName === "default") {
                if (namespaceNames.has(rhsTok.text) && !namespaceNames.has(lhs)) {
                  namespaceNames.add(lhs);
                  if (directBrainfsmNamespaceNames.has(rhsTok.text)) {
                    directBrainfsmNamespaceNames.add(lhs);
                  }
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
      }

      // 2. Object destructuring (`const { defineMachine: dm } = fsm` or `({ ... } = ...)`)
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

        // Refuse `{ constructor }` / `{ constructor: F }` / `{ __proto__ }` destructuring from ANY value
        for (let k = i + 1; k < closeBrace; k++) {
          const tok = tokens[k];
          const propKey = tokenStringValue(tok);
          if (
            (tok?.kind === "id" || tok?.kind === "str") &&
            (propKey === "constructor" || propKey === "__proto__")
          ) {
            pushEvasion(`destructuring "${propKey}" refused in correlation-audited source`);
            break;
          }
        }

        let rhs = eqIdx + 1;
        while (tokens[rhs]?.text === "(" || tokens[rhs]?.text === "await") {
          rhs++;
        }
        if (
          tokens[rhs]?.kind === "id" &&
          (tokens[rhs]?.text === "module" || globalContainerAliases.has(tokens[rhs]?.text ?? "")) &&
          (tokens[rhs + 1]?.text === "." || tokens[rhs + 1]?.text === "?.") &&
          tokens[rhs + 2]?.text === "require"
        ) {
          rhs += 2;
        }

        let isNsSource = false;
        let isDirectBrainfsmDestructSource = false;
        let markRhsAsDeclared = false;
        const isGlobalSource =
          tokens[rhs]?.kind === "id" &&
          tokens[rhs + 1]?.text !== "(" &&
          globalContainerAliases.has(tokens[rhs]?.text ?? "");
        if (tokens[rhs]?.kind === "id" && namespaceNames.has(tokens[rhs]?.text ?? "")) {
          isNsSource = true;
          isDirectBrainfsmDestructSource = directBrainfsmNamespaceNames.has(
            tokens[rhs]?.text ?? "",
          );
          markRhsAsDeclared = true;
        } else if (
          (tokens[rhs]?.text === "require" || tokens[rhs]?.text === "import") &&
          tokens[rhs + 1]?.text === "("
        ) {
          const argTok = tokens[rhs + 2];
          const resolvedRhsSpec =
            argTok?.kind === "str"
              ? tokenStringValue(argTok)
              : argTok?.kind === "id"
                ? constStringLiterals.get(argTok.text)
                : undefined;
          if (resolvedRhsSpec !== undefined && isKnownMachineSpecifier(resolvedRhsSpec)) {
            isNsSource = true;
            isDirectBrainfsmDestructSource = isDirectSpec(resolvedRhsSpec);
          }
        }
        if (isGlobalSource) {
          for (let k = i + 1; k < closeBrace; k++) {
            const tok = tokens[k];
            if (!tok || tok.text === ",") continue;
            if (tok.text === "..." || tok.text === "[") {
              pushEvasion("rest or computed destructuring of global/reflection container refused");
              break;
            }
            if (tok.kind === "id" || tok.kind === "str") {
              const keyVal = tokenStringValue(tok);
              if (FORBIDDEN_REFLECTION_STRINGS.has(keyVal)) {
                pushEvasion(`destructuring "${keyVal}" from global/reflection container refused`);
                break;
              }
              if (GLOBAL_CONTAINER_ROOTS.has(keyVal) || keyVal === "process") {
                const target =
                  tokens[k + 1]?.text === ":" && tokens[k + 2]?.kind === "id"
                    ? (tokens[k + 2]?.text ?? "")
                    : tok.kind === "id"
                      ? tok.text
                      : "";
                if (target.length > 0 && !globalContainerAliases.has(target)) {
                  globalContainerAliases.add(target);
                  if (pureGlobalRootAliases.has(keyVal)) {
                    pureGlobalRootAliases.add(target);
                  }
                  changed = true;
                }
              }
              if (tokens[k + 1]?.text === ":" && tokens[k + 2]?.kind === "id") {
                k += 2;
              }
            }
          }
        }
        if (!isNsSource) {
          // Even when the RHS is an untracked DI object (`const { defineMachine: dm } = fsm`),
          // track `defineMachine` destructuring so downstream `dm({...})` calls are audited
          for (let k = i + 1; k < closeBrace; k++) {
            const tok = tokens[k];
            if (!tok || typeIndices.has(k) || tok.text === ",") continue;
            if (
              (tok.kind === "id" || tok.kind === "str") &&
              tokenStringValue(tok) === "defineMachine"
            ) {
              const nextText = tokens[k + 1]?.text;
              if (isDeclDestruct && tokens[i - 2]?.text === "export") {
                pushEvasion("exporting destructured defineMachine alias refused");
                break;
              }
              if (
                nextText === ":" &&
                tokens[k + 2]?.kind === "id" &&
                !typeIndices.has(k + 2) &&
                (tokens[k + 3]?.text === "," || tokens[k + 3]?.text === "}")
              ) {
                const target = tokens[k + 2]?.text ?? "";
                if (!directNames.has(target)) {
                  directNames.add(target);
                  changed = true;
                }
                declarationIndices.add(k);
                declarationIndices.add(k + 2);
                k += 2;
              } else if (tok.kind === "id" && (nextText === "," || nextText === "}")) {
                declarationIndices.add(k);
              } else {
                pushEvasion(
                  "complex or defaulted destructuring of defineMachine from object binding refused",
                );
                break;
              }
            }
          }
          continue;
        }

        const isExportedDestruct = isDeclDestruct && tokens[i - 2]?.text === "export";
        if (!isDeclDestruct || isExportedDestruct) {
          pushEvasion(
            isExportedDestruct
              ? "exporting destructured defineMachine alias refused"
              : "assignment destructuring of brainfsm module namespace refused",
          );
          continue;
        }

        let validNsDestruct = true;
        for (let k = i + 1; k < closeBrace; k++) {
          const tok = tokens[k];
          if (!tok || tok.text === ",") continue;
          if (tok.text === "...") {
            pushEvasion(
              "object rest destructuring (`...rest`) of brainfsm module namespace refused",
            );
            validNsDestruct = false;
            break;
          }
          if (tok.text === "[") {
            pushEvasion(
              "computed destructuring (`{ [key]: fn }`) of brainfsm module namespace refused",
            );
            validNsDestruct = false;
            break;
          }
          if (tok.text === "{") {
            pushEvasion("nested destructuring of brainfsm module namespace refused");
            validNsDestruct = false;
            break;
          }
          if ((tok.kind === "id" || tok.kind === "str") && tokenStringValue(tok) === "default") {
            const nextText = tokens[k + 1]?.text;
            if (
              nextText === ":" &&
              tokens[k + 2]?.kind === "id" &&
              (tokens[k + 3]?.text === "," || tokens[k + 3]?.text === "}")
            ) {
              const target = tokens[k + 2]?.text ?? "";
              if (!namespaceNames.has(target)) {
                namespaceNames.add(target);
                changed = true;
              }
              if (isDirectBrainfsmDestructSource && !directBrainfsmNamespaceNames.has(target)) {
                directBrainfsmNamespaceNames.add(target);
                changed = true;
              }
              declarationIndices.add(k);
              declarationIndices.add(k + 2);
              k += 2;
              continue;
            }
            pushEvasion(
              "complex or defaulted destructuring of default from brainfsm namespace refused",
            );
            validNsDestruct = false;
            break;
          }
          if (
            (tok.kind === "id" || tok.kind === "str") &&
            tokenStringValue(tok) === "defineMachine"
          ) {
            const nextText = tokens[k + 1]?.text;
            if (
              nextText === ":" &&
              tokens[k + 2]?.kind === "id" &&
              (tokens[k + 3]?.text === "," || tokens[k + 3]?.text === "}")
            ) {
              const target = tokens[k + 2]?.text ?? "";
              if (!directNames.has(target)) {
                directNames.add(target);
                changed = true;
              }
              declarationIndices.add(k);
              declarationIndices.add(k + 2);
              k += 2;
            } else if (tok.kind === "id" && (nextText === "," || nextText === "}")) {
              if (!directNames.has("defineMachine")) {
                directNames.add("defineMachine");
                changed = true;
              }
              declarationIndices.add(k);
            } else {
              pushEvasion(
                "complex or defaulted destructuring of defineMachine from brainfsm namespace refused",
              );
              validNsDestruct = false;
              break;
            }
          }
        }
        if (validNsDestruct && markRhsAsDeclared) {
          declarationIndices.add(rhs);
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
          if (tokens[p]?.text !== "{" || typeIndices.has(p) || tokens[p - 1]?.text === ":") {
            continue;
          }
          const pClose = findMatchingIndex(tokens, p, "{", "}");
          if (pClose === -1 || pClose > closeParen) break;
          for (let k = p + 1; k < pClose; k++) {
            const tok = tokens[k];
            if (!tok || typeIndices.has(k) || tok.text === ",") continue;
            const propKey = tokenStringValue(tok);
            if (
              (tok.kind === "id" || tok.kind === "str") &&
              (propKey === "constructor" || propKey === "__proto__")
            ) {
              pushEvasion(`destructuring "${propKey}" in function parameter pattern refused`);
              break;
            }
            if ((tok.kind === "id" || tok.kind === "str") && propKey === "defineMachine") {
              if (
                tokens[k + 1]?.text === ":" &&
                tokens[k + 2]?.kind === "id" &&
                !typeIndices.has(k + 2)
              ) {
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
          p = pClose;
        }
      }
    }
  }

  // Refuse mutating or deleting properties on `require("...")` / `module.require("...")` calls or imported/required module bindings
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok || typeIndices.has(i)) continue;
    if (
      tok.text === "require" &&
      tokens[i + 1]?.text === "(" &&
      tokens[i + 2]?.kind === "str" &&
      tokens[i + 3]?.text === ")"
    ) {
      let afterCall = i + 4;
      const isModReq =
        (tokens[i - 1]?.text === "." || tokens[i - 1]?.text === "?.") &&
        tokens[i - 2]?.kind === "id";
      let beforeStart = isModReq ? i - 3 : i - 1;
      while (tokens[beforeStart]?.text === "(" && tokens[afterCall]?.text === ")") {
        beforeStart--;
        afterCall++;
      }
      if (
        (tokens[afterCall]?.text === "." || tokens[afterCall]?.text === "?.") &&
        tokens[afterCall + 1]?.kind === "id" &&
        (isAssignmentOrUpdateAfter(tokens, afterCall + 1) || tokens[beforeStart]?.text === "delete")
      ) {
        pushEvasion("mutating property on require(...) module object refused");
      } else if (tokens[afterCall]?.text === "[") {
        const closeB = findMatchingIndex(tokens, afterCall, "[", "]");
        if (
          closeB !== -1 &&
          (isAssignmentOrUpdateAfter(tokens, closeB) || tokens[beforeStart]?.text === "delete")
        ) {
          pushEvasion("mutating computed property on require(...) module object refused");
        }
      }
    } else if (
      tok.kind === "id" &&
      !declarationIndices.has(i) &&
      tokens[i - 1]?.text !== "." &&
      tokens[i - 1]?.text !== "?." &&
      (namespaceNames.has(tok.text) ||
        starNamespaceNames.has(tok.text) ||
        defaultImportNames.has(tok.text))
    ) {
      let afterId = i + 1;
      let beforeId = i - 1;
      while (tokens[beforeId]?.text === "(" && tokens[afterId]?.text === ")") {
        beforeId--;
        afterId++;
      }
      if (
        (tokens[afterId]?.text === "." || tokens[afterId]?.text === "?.") &&
        tokens[afterId + 1]?.kind === "id" &&
        (isAssignmentOrUpdateAfter(tokens, afterId + 1) || tokens[beforeId]?.text === "delete")
      ) {
        pushEvasion(
          `mutating property "${tokens[afterId + 1]?.text}" on imported module binding "${tok.text}" refused`,
        );
      } else if (tokens[afterId]?.text === "[") {
        const closeB = findMatchingIndex(tokens, afterId, "[", "]");
        if (
          closeB !== -1 &&
          (isAssignmentOrUpdateAfter(tokens, closeB) || tokens[beforeId]?.text === "delete")
        ) {
          pushEvasion(
            `mutating computed property on imported module binding "${tok.text}" refused`,
          );
        }
      }
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok?.kind !== "id" || typeIndices.has(i) || declarationIndices.has(i)) continue;
    const boundLocalSpec = localRequiredBindingToSpec.get(tok.text);
    if (boundLocalSpec === undefined) continue;
    if (tokens[i - 1]?.text === "." || tokens[i - 1]?.text === "?.") continue;
    if (
      (tokens[i - 1]?.text === "{" || tokens[i - 1]?.text === ",") &&
      tokens[i + 1]?.text === ":"
    ) {
      continue;
    }
    const isPlainPropRead =
      tokens[i + 1]?.text === "." &&
      tokens[i + 2]?.kind === "id" &&
      !isAssignmentOrUpdateAfter(tokens, i + 2) &&
      tokens[i - 1]?.text !== "delete";
    if (!isPlainPropRead) {
      escapedLocalModuleSpecifiers.add(boundLocalSpec);
    }
  }

  return {
    directNames,
    namespaceNames,
    directBrainfsmNamespaceNames,
    starNamespaceNames,
    defaultImportNames,
    globalContainerAliases,
    pureGlobalRootAliases,
    shadowedGlobalTokenIndices,
    taintedCallableNames,
    localFunctionNames,
    declarationTokenIndices: declarationIndices,
    localModuleSpecifiers,
    escapedLocalModuleSpecifiers,
    bareModuleSpecifiers,
    evasionReasons,
  };
}
