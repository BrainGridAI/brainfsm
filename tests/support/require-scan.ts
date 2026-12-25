import { readFileSync } from "node:fs";
import ts from "typescript";

/**
 * Lists the module specifiers and require calls of a source file (FSM-27 R14). The package
 * surface test reads every file of `src/` through it.
 */

/** Unwraps parentheses, casts, `!`, `??`, `||`, `&&` and `?:` to the expressions a value comes from. */
const leavesOf = (e: ts.Expression): ts.Expression[] => {
  if (
    ts.isParenthesizedExpression(e) ||
    ts.isAsExpression(e) ||
    ts.isNonNullExpression(e) ||
    ts.isSatisfiesExpression(e)
  ) {
    return leavesOf(e.expression);
  }
  if (ts.isConditionalExpression(e)) return [...leavesOf(e.whenTrue), ...leavesOf(e.whenFalse)];
  if (
    ts.isBinaryExpression(e) &&
    [
      ts.SyntaxKind.QuestionQuestionToken,
      ts.SyntaxKind.BarBarToken,
      ts.SyntaxKind.AmpersandAmpersandToken,
      ts.SyntaxKind.CommaToken,
    ].includes(e.operatorToken.kind)
  ) {
    return [...leavesOf(e.left), ...leavesOf(e.right)];
  }
  return [e];
};

/** The name an identifier, a property read or an element read with a string key gives. */
const nameOf = (e: ts.Expression): string => {
  const [leaf] = leavesOf(e);
  if (!leaf) return "";
  if (ts.isIdentifier(leaf) || ts.isStringLiteral(leaf)) return leaf.text;
  if (ts.isPropertyAccessExpression(leaf)) return leaf.name.text;
  if (ts.isElementAccessExpression(leaf) && ts.isStringLiteralLike(leaf.argumentExpression)) {
    return leaf.argumentExpression.text;
  }
  return "";
};

/**
 * The JavaScript the TypeScript compiler emits for one source file, parsed as JavaScript. The
 * compiler removes every type position (annotations, casts, type arguments, instantiation
 * expressions, `implements` clauses, type-only imports), so a scan of this tree sees only code
 * that runs, and needs no rule for any type syntax (FND62).
 */
const emittedOf = (file: string, text: string): ts.SourceFile => {
  const js = ts.transpileModule(text, {
    fileName: file,
    reportDiagnostics: false,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  return ts.createSourceFile(`${file}.js`, js, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
};

/**
 * Every module specifier and require-like call of one source file. The specifiers come from the
 * source, so a type-only import is listed too. The require scan reads the emitted JavaScript
 * (`emittedOf`). A name assigned from `createRequire`, from `require`, from a call of a
 * `createRequire` alias or from another alias is an alias too, and each call through one is
 * listed with its argument (`<computed>` when the argument is not a string literal).
 */
export const specifiersOf = (file: string, text = readFileSync(file, "utf8")) => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  const sf = emittedOf(file, text);
  const creators = new Set(["createRequire"]);
  const requirers = new Set(["require"]);
  // Each binding: the bound name, where its value comes from, and whether the whitelist allows it:
  // an import specifier, a `const` declaration, or an assignment that is a whole statement.
  const bindings: Array<[string, ts.Expression, boolean]> = [];
  const collect = (node: ts.Node) => {
    // `import { createRequire as make }` and `import { require as r }` bind an alias too.
    if (ts.isImportSpecifier(node)) {
      bindings.push([node.name.text, node.propertyName ?? node.name, true]);
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const isConst = (node.parent.flags & ts.NodeFlags.Const) !== 0;
      if (ts.isIdentifier(node.name)) bindings.push([node.name.text, node.initializer, isConst]);
      else if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          const key = el.propertyName ?? el.name;
          if (ts.isIdentifier(el.name) && (ts.isIdentifier(key) || ts.isStringLiteral(key))) {
            bindings.push([el.name.text, key, isConst]);
          }
        }
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      bindings.push([node.left.text, node.right, ts.isExpressionStatement(node.parent)]);
    }
    ts.forEachChild(node, collect);
  };
  collect(sf);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, init] of bindings) {
      for (const leaf of leavesOf(init)) {
        const from = ts.isCallExpression(leaf) ? "" : nameOf(leaf);
        const madeBy = ts.isCallExpression(leaf) ? nameOf(leaf.expression) : "";
        const target = creators.has(from)
          ? creators
          : requirers.has(from) || creators.has(madeBy)
            ? requirers
            : undefined;
        if (target && !target.has(name)) {
          target.add(name);
          grew = true;
        }
      }
    }
  }
  const specs: string[] = [];
  const requireCalls: string[] = [];
  const visitSpecs = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specs.push(node.moduleSpecifier.text);
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      const lit = node.argument.literal;
      if (ts.isStringLiteral(lit)) specs.push(lit.text);
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const e = node.moduleReference.expression;
      if (ts.isStringLiteral(e)) specs.push(e.text);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      specs.push(arg && ts.isStringLiteral(arg) ? arg.text : "<computed>");
    }
    ts.forEachChild(node, visitSpecs);
  };
  visitSpecs(source);
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const name = nameOf(node.expression);
      const arg = node.arguments[0];
      if (creators.has(name)) requireCalls.push(`${name}()`);
      else if (requirers.has(name)) {
        requireCalls.push(
          `${name}(${arg && ts.isStringLiteralLike(arg) ? JSON.stringify(arg.text) : "<computed>"})`,
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  // A whitelist (FND56 to FND59): a require-like name may only be called, bound by an allowed
  // binding, or checked. Every other use of its value (an object property, an argument, a return
  // value, an array item, a default, an assignment inside an expression, a `let` binding) is
  // listed as `<name><escaped>`. A direct argument of a call names the callee, as
  // `<name><escaped to callee>`, so a pinned escape cannot move to another target (FND12).
  const aliasLeaves = new Set<ts.Node>();
  for (const [name, init, allowed] of bindings) {
    if (allowed && (creators.has(name) || requirers.has(name))) {
      for (const leaf of leavesOf(init)) aliasLeaves.add(leaf);
    }
  }
  const isNamePosition = (n: ts.Identifier): boolean => {
    const p = n.parent;
    if (!p) return true;
    if (ts.isPropertyAccessExpression(p) && p.name === n) return true;
    if (ts.isCallExpression(p) && p.expression === n) return true;
    // The target of an assignment is a name only when the assignment is a whole statement.
    if (
      ts.isBinaryExpression(p) &&
      p.left === n &&
      p.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      return ts.isExpressionStatement(p.parent);
    }
    if (
      (ts.isVariableDeclaration(p) ||
        ts.isParameter(p) ||
        ts.isPropertyDeclaration(p) ||
        ts.isPropertyAssignment(p) ||
        ts.isFunctionDeclaration(p)) &&
      p.name === n
    ) {
      return true;
    }
    if (ts.isImportSpecifier(p)) return true;
    // In a binding element only the bound name and the property name are names; a default value
    // (`{ load = req }`) is a use of the value (FND57).
    if (ts.isBindingElement(p)) return p.name === n || p.propertyName === n;
    // A check of the value is no escape: `x !== undefined`, `!x`, `typeof x`.
    if (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) return true;
    if (ts.isTypeOfExpression(p)) return true;
    if (
      ts.isBinaryExpression(p) &&
      [
        ts.SyntaxKind.EqualsEqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsEqualsToken,
        ts.SyntaxKind.EqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsToken,
      ].includes(p.operatorToken.kind)
    ) {
      return true;
    }
    // The emitted JavaScript has no type position, so every other mention is a use of the value,
    // a class `extends` expression (FND61) and an instantiation expression (FND62) included.
    return false;
  };
  // The callee an escape goes to (FND13). A plain name says where it comes from: `from <module>`
  // (with `<export> as` for a renamed import) when an import binds it and no other declaration
  // in the file reuses the name, `(local)` when
  // the file declares it, and the bare name for a global. Any other callee is its whole text, so
  // a method with the same name as the pinned function does not match it.
  const DECLARES = [
    ts.isVariableDeclaration,
    ts.isBindingElement,
    ts.isParameter,
    ts.isFunctionDeclaration,
    ts.isFunctionExpression,
    ts.isClassDeclaration,
    ts.isClassExpression,
    ts.isImportSpecifier,
    ts.isImportClause,
    ts.isNamespaceImport,
  ];
  const declarationsOf = (text: string) => {
    const found: ts.Node[] = [];
    const visit = (n: ts.Node) => {
      const name = (n as { name?: ts.Node }).name;
      if (name && ts.isIdentifier(name) && name.text === text && DECLARES.some((is) => is(n))) {
        found.push(n);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return found;
  };
  const calleeOf = (e: ts.Expression): string => {
    if (!ts.isIdentifier(e)) return e.getText(sf).replace(/\s+/g, " ");
    const found = declarationsOf(e.text);
    if (found.length === 0) return e.text;
    const [only] = found;
    if (found.length === 1 && only && ts.isImportSpecifier(only) && !only.isTypeOnly) {
      const decl = only.parent.parent.parent;
      if (!decl.importClause?.isTypeOnly && ts.isStringLiteral(decl.moduleSpecifier)) {
        // A renamed import names the export it reads too (FND14).
        const exportName = only.propertyName ? `${only.propertyName.text} as ` : "";
        return `${exportName}${e.text} from ${decl.moduleSpecifier.text}`;
      }
    }
    return `${e.text} (local)`;
  };
  const escapes = (node: ts.Node) => {
    if (
      ts.isIdentifier(node) &&
      (creators.has(node.text) || requirers.has(node.text)) &&
      !aliasLeaves.has(node) &&
      !isNamePosition(node)
    ) {
      // Parentheses, casts, `!` and type arguments around the name do not change the argument.
      let arg: ts.Node = node;
      while (
        ts.isParenthesizedExpression(arg.parent) ||
        ts.isAsExpression(arg.parent) ||
        ts.isNonNullExpression(arg.parent) ||
        ts.isSatisfiesExpression(arg.parent) ||
        ts.isTypeAssertionExpression(arg.parent) ||
        ts.isExpressionWithTypeArguments(arg.parent)
      ) {
        arg = arg.parent;
      }
      const call = arg.parent;
      const callee =
        ts.isCallExpression(call) && call.arguments.some((a) => a === arg)
          ? calleeOf(call.expression)
          : "";
      requireCalls.push(callee ? `${node.text}<escaped to ${callee}>` : `${node.text}<escaped>`);
    }
    ts.forEachChild(node, escapes);
  };
  escapes(sf);

  // An alias that the module exports leaves the file: another file imports it with fresh alias
  // sets and would call it unseen. Each exported alias is listed as `<name><exported>` (FND9).
  const exported = new Set<string>();
  // Every name a binding pattern binds, at any depth (FND11).
  const bindNames = (name: ts.BindingName) => {
    if (ts.isIdentifier(name)) {
      exported.add(name.text);
      return;
    }
    for (const el of name.elements) if (ts.isBindingElement(el)) bindNames(el.name);
  };
  // The scan reads emitted JavaScript, so a namespace or an `export import` is already plain
  // code here. Each declaration with an `export` modifier, each local `export { }` list and each
  // `export default` is collected.
  const collectExports = (node: ts.Node) => {
    const isExport = (ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined)?.some(
      (m) => m.kind === ts.SyntaxKind.ExportKeyword,
    );
    if (isExport && ts.isVariableStatement(node)) {
      for (const d of node.declarationList.declarations) bindNames(d.name);
    } else if (
      isExport &&
      (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      exported.add(node.name.text);
    } else if (ts.isExportDeclaration(node) && !node.moduleSpecifier && node.exportClause) {
      if (ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements)
          exported.add((el.propertyName ?? el.name).text);
      }
    } else if (ts.isExportAssignment(node)) {
      for (const leaf of leavesOf(node.expression)) {
        if (ts.isIdentifier(leaf)) exported.add(leaf.text);
      }
    }
  };
  for (const st of sf.statements) collectExports(st);

  // An importer pins a function by its export name and module. An export under another name, or
  // an exported name bound to another value, makes that name stand for a different function, so
  // each one is listed (FND15). `src/` has none.
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
      const from = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier);
      for (const el of st.exportClause.elements) {
        if (el.propertyName && el.propertyName.text !== el.name.text) {
          const where = from ? ` from ${(st.moduleSpecifier as ts.StringLiteral).text}` : "";
          requireCalls.push(`${el.propertyName.text}<exported as ${el.name.text}${where}>`);
        }
      }
    }
    const isExport = (ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined)?.some(
      (m) => m.kind === ts.SyntaxKind.ExportKeyword,
    );
    if (isExport && ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        const [leaf] = d.initializer ? leavesOf(d.initializer) : [];
        if (
          ts.isIdentifier(d.name) &&
          leaf &&
          (ts.isIdentifier(leaf) || ts.isPropertyAccessExpression(leaf))
        ) {
          requireCalls.push(`${d.name.text}<exported alias of ${leaf.getText(sf)}>`);
        }
      }
    }
  }
  for (const name of [...creators, ...requirers]) {
    if (exported.has(name)) requireCalls.push(`${name}<exported>`);
  }
  return { specs, requireCalls };
};
