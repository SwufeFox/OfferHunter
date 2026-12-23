import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const ROOT = path.resolve(import.meta.dirname, "..");
const LAYOUT_PATH = path.join(ROOT, "src/app/layout.tsx");

function parseLayoutSource(): ts.SourceFile {
  const sourceText = fs.readFileSync(LAYOUT_PATH, "utf8");
  return ts.createSourceFile(LAYOUT_PATH, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function findFontConfigObject(sourceFile: ts.SourceFile, calleeName: string): ts.ObjectLiteralExpression {
  let matched: ts.ObjectLiteralExpression | undefined;

  function visit(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === calleeName &&
      node.arguments.length >= 1 &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      matched = node.arguments[0];
      return;
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  assert.ok(matched, `Expected ${calleeName}({...}) call in src/app/layout.tsx`);
  return matched;
}

function getPropertyInitializer(
  obj: ts.ObjectLiteralExpression,
  propName: string,
): ts.Expression | undefined {
  for (const prop of obj.properties) {
    if (
      ts.isPropertyAssignment(prop) &&
      ((ts.isIdentifier(prop.name) && prop.name.text === propName) ||
        (ts.isStringLiteral(prop.name) && prop.name.text === propName))
    ) {
      return prop.initializer;
    }
  }
  return undefined;
}

describe("Root layout font preloading", () => {
  it("disables preloading for secondary fonts Newsreader and JetBrains_Mono while keeping Roboto_Flex preloaded", () => {
    const sourceFile = parseLayoutSource();

    const robotoConfig = findFontConfigObject(sourceFile, "Roboto_Flex");
    const robotoPreload = getPropertyInitializer(robotoConfig, "preload");
    assert.notEqual(
      robotoPreload?.kind,
      ts.SyntaxKind.FalseKeyword,
      "Roboto_Flex must remain preloaded for primary typography on /",
    );

    const robotoVariable = getPropertyInitializer(robotoConfig, "variable");
    assert.ok(
      robotoVariable && ts.isStringLiteral(robotoVariable) && robotoVariable.text === "--font-m3-brand",
      "Roboto_Flex must keep variable --font-m3-brand",
    );

    for (const { fnName, variableName } of [
      { fnName: "Newsreader", variableName: "--font-editorial-serif" },
      { fnName: "JetBrains_Mono", variableName: "--font-mono-code" },
    ]) {
      const config = findFontConfigObject(sourceFile, fnName);

      const preloadProp = getPropertyInitializer(config, "preload");
      assert.equal(
        preloadProp?.kind,
        ts.SyntaxKind.FalseKeyword,
        `${fnName} must declare preload: false to avoid preloading unused fonts on /`,
      );

      const variableProp = getPropertyInitializer(config, "variable");
      assert.ok(
        variableProp && ts.isStringLiteral(variableProp) && variableProp.text === variableName,
        `${fnName} must preserve CSS variable ${variableName}`,
      );

      const subsetsProp = getPropertyInitializer(config, "subsets");
      assert.ok(
        subsetsProp &&
          ts.isArrayLiteralExpression(subsetsProp) &&
          subsetsProp.elements.some((el) => ts.isStringLiteral(el) && el.text === "latin"),
        `${fnName} must keep subsets: ["latin"]`,
      );

      const displayProp = getPropertyInitializer(config, "display");
      assert.ok(
        displayProp && ts.isStringLiteral(displayProp) && displayProp.text === "swap",
        `${fnName} must keep display: "swap"`,
      );
    }
  });

  it("keeps all three font CSS variables attached to <html> for on-demand loading", () => {
    const sourceText = fs.readFileSync(LAYOUT_PATH, "utf8");
    assert.match(
      sourceText,
      /<html[\s\S]*robotoFlex\.variable[\s\S]*newsreader\.variable[\s\S]*jetbrainsMono\.variable[\s\S]*>/,
      "Expected <html> in src/app/layout.tsx to attach robotoFlex, newsreader, and jetbrainsMono variables",
    );
  });
});
