/**
 * scripts/ui-names-scan.ts - the names a person reads on hover or hears from a
 * screen reader, written by hand instead of going through `tr()`.
 *
 * Read by `check-ui-language.ts`, and unlike the ratchet there this one is
 * ABSOLUTE: `title`, `aria-label` and the props that become one (`ariaLabel`,
 * `triggerTitle`, ...) hold no literal words, in either language. The ratchet
 * let `Search (Ctrl+K)` through for months: one capitalised word is not prose,
 * and a template is not a literal.
 *
 * It reads the syntax tree, so it follows a ternary, a template and a constant
 * of the same file. What stays is in `ui-names-exceptions.json`, each entry
 * with its reason: names of products, and names only a test looks for.
 */
import ts from "typescript";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
export const EXCEPTIONS_FILE = "scripts/ui-names-exceptions.json";

const NAME_ATTRIBUTE = /^(title|aria-label|ariaLabel|\w+AriaLabel|(trigger|sheet|idle|pending|done)Title)$/;
/** Two letters in a row: `×`, `·` and `(` are punctuation, not words. */
const WORD = /\p{L}{2,}/u;

export interface NameHit { file: string; line: number; attribute: string; text: string }
export interface NameException { file: string; text: string; why: string }

/** Whether the gate reads this file: the app, not the component gallery nor the tests. */
export function hasNames(file: string): boolean {
  return /^client\/src\/.*\.tsx$/.test(file) && !/^client\/src\/ui-gallery\//.test(file) && !/\.test\.tsx$/.test(file);
}

/** The literal as written, with `{}` where a value goes. */
function wording(node: ts.StringLiteralLike | ts.TemplateExpression): string {
  if (ts.isStringLiteralLike(node)) return node.text.trim();
  return [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join("{}").trim();
}

export function scanNames(file: string, src: string): NameHit[] {
  const tree = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const constants = new Map<string, ts.Expression>();
  const collect = (node: ts.Node): void => {
    // A default (`{ title = 'Browser' }`) is a constant like any other.
    if ((ts.isVariableDeclaration(node) || ts.isBindingElement(node)) && ts.isIdentifier(node.name) && node.initializer) constants.set(node.name.text, node.initializer);
    ts.forEachChild(node, collect);
  };
  collect(tree);

  const hits: NameHit[] = [];
  const read = (node: ts.Node, attribute: string, seen: Set<string>): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const text = wording(node);
      if (WORD.test(text)) hits.push({ file, line: tree.getLineAndCharacterOfPosition(node.getStart()).line + 1, attribute, text });
      if (ts.isTemplateExpression(node)) for (const span of node.templateSpans) read(span.expression, attribute, seen);
    } else if (ts.isConditionalExpression(node)) {
      read(node.whenTrue, attribute, seen);
      read(node.whenFalse, attribute, seen);
    } else if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) read(node.left, attribute, seen);
      if (op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.AmpersandAmpersandToken) read(node.right, attribute, seen);
    } else if (ts.isCallExpression(node)) {
      // `[a, 'b'].filter(Boolean).join(' · ')`: the words are in the list. The
      // arguments of a call are keys and separators.
      if (ts.isPropertyAccessExpression(node.expression)) read(node.expression.expression, attribute, seen);
    } else if (ts.isArrayLiteralExpression(node)) {
      for (const item of node.elements) read(item, attribute, seen);
    } else if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) {
      read(node.expression, attribute, seen);
    } else if (ts.isIdentifier(node) && constants.has(node.text) && !seen.has(node.text)) {
      read(constants.get(node.text)!, attribute, new Set(seen).add(node.text));
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxAttribute(node) && NAME_ATTRIBUTE.test(node.name.getText()) && node.initializer) {
      const value = ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer;
      if (value) read(value, node.name.getText(), new Set());
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return hits;
}

/** The hits no exception covers, and the exceptions that no longer cover anything. */
export function checkNames(hits: NameHit[], exceptions: NameException[]): { unexplained: NameHit[]; stale: NameException[] } {
  const covers = (e: NameException, h: NameHit) => e.file === h.file && e.text === h.text;
  return {
    unexplained: hits.filter((h) => !exceptions.some((e) => covers(e, h))),
    stale: exceptions.filter((e) => !hits.some((h) => covers(e, h))),
  };
}

export function scanNamesIn(files: string[]): NameHit[] {
  return files.filter((f) => hasNames(f) && existsSync(resolve(ROOT, f))).flatMap((f) => scanNames(f, readFileSync(resolve(ROOT, f), "utf-8")));
}

export function readNameExceptions(): NameException[] {
  return JSON.parse(readFileSync(resolve(ROOT, EXCEPTIONS_FILE), "utf-8")).exceptions;
}
