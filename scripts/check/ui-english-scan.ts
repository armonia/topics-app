/**
 * scripts/check/ui-english-scan.ts - English a person reads in the Italian app.
 *
 * Read by `check-ui-language.ts`. ABSOLUTE, like the names gate: two places can
 * put English on the screen of somebody who chose Italian, and both are zero.
 *
 *   written   a literal in the code where a person reads it (JSX text, a
 *             readable attribute, a `label:`-like field, a toast or an error
 *             setter) instead of a key of the catalogues;
 *   copied    an Italian catalogue entry that is the English one, word for word.
 *
 * What stays is declared with its reason in `ui-english-exceptions.json`:
 * `words` are the names, units and loanwords Italian says as they are;
 * `literals` are single strings of a file that are data, not copy.
 */
import ts from "typescript";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseCatalogue, type Catalogue } from "./ui-words-rules";

const ROOT = resolve(import.meta.dir, "../..");
export const ENGLISH_EXCEPTIONS_FILE = "scripts/check/ui-english-exceptions.json";

export interface EnglishHit { file: string; line: number; where: string; text: string }
export interface EnglishExceptions {
  words: string[];
  literals: { file: string; text: string; why: string }[];
}

/** Attributes and props whose value is printed or read aloud. */
const READABLE_ATTRIBUTE = /^(title|aria-label|placeholder|alt|label|hint|tooltip|heading|subtitle|description|message|summary|\w+(Label|Title|Text|Hint|Message|Placeholder|Tooltip))$/;
/** Object fields a view prints as they are. */
const READABLE_FIELD = /^(label|hint|title|head|detail|description|message|placeholder|tooltip|subtitle|heading|\w+Label)$/;
/** Calls whose string argument ends up in front of a person. */
const READABLE_CALL = /^(set\w*(Error|Err|Msg|Message|Notice|Feedback)|toast|showToast|addToast|pushToast|showError|showNotice|confirm|alert|prompt)$/;
/** The app and its hooks: not the component gallery, the dev overlay, the demo nor the tests. */
export function readsEnglish(file: string): boolean {
  return /^client\/src\/.*\.tsx?$/.test(file)
    && !/^client\/src\/(ui|ui-gallery|demo|state\/pane\/devOverlay)\//.test(file)
    && !/(\.(test|spec)|\/fixtures)\.tsx?$/.test(file)
    && !/^client\/src\/lib\/i18n/.test(file);
}

/** The words of a string that need translating: every one not declared, units and `{vars}` aside. */
export function untranslatedWords(text: string, allowed: Set<string>): string[] {
  const words = text.replace(/\{[^}]*\}|https?:\/\/\S+/g, " ").match(/\p{L}{2,}/gu) ?? [];
  return words.filter((w) => !allowed.has(w.toLowerCase()));
}

/** Code wears no spaces and no capital: a key, a class, a path, an event name. */
function looksLikeCopy(text: string): boolean {
  if (!/\p{L}{2,}/u.test(text)) return false;
  if (/:\/\/|^[./#@]|^[\w.-]+\/[\w./-]*$|^[A-Z0-9_]+$|^[\w-]+(\.[\w-]+)+$|^--/.test(text)) return false;
  if (!/\s/.test(text)) return /^\p{Lu}\p{Ll}+[.:!?…]?$/u.test(text);
  return !/^[a-z0-9:_\-[\]()/.% ]+$/.test(text) || / (to|the|a|of|is|not|no) /.test(` ${text} `);
}

export function scanEnglish(file: string, src: string, allowed: Set<string>, isItalian: (text: string) => boolean): EnglishHit[] {
  const lines = src.split("\n");
  const tree = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const hits = new Map<ts.Node, EnglishHit>();
  const report = (node: ts.Node, text: string, where: string): void => {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!untranslatedWords(clean, allowed).length || isItalian(clean)) return;
    const line = tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    // The Italian gate's own marker: the line says it is Italian and why it stays in the code.
    if (lines[line - 1]?.includes("allow-italian:")) return;
    hits.set(node, { file, line, where, text: clean });
  };
  /** Follows what a value can be: a literal, a template, either side of a choice. */
  const read = (node: ts.Node, where: string, strict: boolean): void => {
    if (ts.isStringLiteralLike(node)) {
      if (!strict || looksLikeCopy(node.text.trim())) report(node, node.text, where);
    } else if (ts.isTemplateExpression(node)) {
      const text = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(" {v} ").trim();
      if (!strict || looksLikeCopy(text.replace(/\{v\} ?/g, "").trim())) report(node, text, where);
      for (const span of node.templateSpans) read(span.expression, where, true);
    } else if (ts.isConditionalExpression(node)) {
      read(node.whenTrue, where, strict);
      read(node.whenFalse, where, strict);
    } else if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      const joins = op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken;
      if (joins) read(node.left, where, strict);
      if (joins || op === ts.SyntaxKind.AmpersandAmpersandToken) read(node.right, where, strict);
    } else if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) {
      read(node.expression, where, strict);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) {
      const text = node.text.replace(/&\w+;/g, " ");
      if (/\p{L}{2,}/u.test(text)) report(node, text, "text");
    } else if (ts.isJsxExpression(node) && node.expression && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))
      && !(ts.isJsxElement(node.parent) && node.parent.openingElement.tagName.getText() === "style")) {
      // What stands between two tags is read by a person, whatever its case.
      read(node.expression, "text", false);
    } else if (ts.isJsxAttribute(node) && node.initializer && READABLE_ATTRIBUTE.test(node.name.getText())) {
      const value = ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer;
      if (value) read(value, node.name.getText(), true);
    } else if (ts.isPropertyAssignment(node) && READABLE_FIELD.test(node.name.getText())) {
      read(node.initializer, node.name.getText(), true);
    } else if (ts.isCallExpression(node)) {
      const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText();
      const owner = ts.isPropertyAccessExpression(node.expression) ? node.expression.expression.getText() : "";
      if (owner !== "console" && (READABLE_CALL.test(callee) || /^toast$/.test(owner))) {
        for (const arg of node.arguments) read(arg, callee, true);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return [...hits.values()];
}

/** Both languages of every catalogue module, keys merged. */
export function readCatalogues(root = ROOT): { it: Catalogue; en: Catalogue } {
  const dir = resolve(root, "client/src/lib");
  const read = (lang: string): Catalogue => {
    const all: Catalogue = new Map();
    const names = new RegExp(`^i18n-(.*-)?${lang}\\.ts$`);
    for (const file of readdirSync(dir).filter((f) => names.test(f)).sort()) {
      for (const [k, v] of parseCatalogue(readFileSync(resolve(dir, file), "utf-8"))) all.set(k, v);
    }
    return all;
  };
  return { it: read("it"), en: read("en") };
}

/** Italian entries that are the English text and hold a word nobody declared. */
export function copiedEntries(catalogues: { it: Catalogue; en: Catalogue }, allowed: Set<string>): { key: string; text: string }[] {
  return [...catalogues.it]
    .filter(([key, text]) => catalogues.en.get(key) === text && untranslatedWords(text, allowed).length > 0)
    .map(([key, text]) => ({ key, text }));
}

export function readEnglishExceptions(): EnglishExceptions {
  return JSON.parse(readFileSync(resolve(ROOT, ENGLISH_EXCEPTIONS_FILE), "utf-8"));
}

/** The English on screen no declaration covers, and the declarations that cover nothing. */
export function checkEnglish(hits: EnglishHit[], exceptions: EnglishExceptions): { unexplained: EnglishHit[]; stale: EnglishExceptions["literals"] } {
  const covers = (e: EnglishExceptions["literals"][number], h: EnglishHit) => e.file === h.file && e.text === h.text;
  return {
    unexplained: hits.filter((h) => !exceptions.literals.some((e) => covers(e, h))),
    stale: exceptions.literals.filter((e) => !hits.some((h) => covers(e, h))),
  };
}

export function scanEnglishIn(files: string[], allowed: Set<string>, isItalian: (text: string) => boolean): EnglishHit[] {
  return files.filter((f) => readsEnglish(f) && existsSync(resolve(ROOT, f)))
    .flatMap((f) => scanEnglish(f, readFileSync(resolve(ROOT, f), "utf-8"), allowed, isItalian));
}
