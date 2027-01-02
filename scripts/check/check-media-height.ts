#!/usr/bin/env bun
/**
 * scripts/check/check-media-height.ts: fail when an `<img>` or `<video>` takes a
 * percentage height in the flow of a box whose height is not a plain length.
 *
 * Why: inside a box that keeps a proportion (`aspect-*`), under the nested
 * flexes of the board, WebKit never finishes that layout and the window stops.
 * It reached people twice, with every Chromium test green. Anchored to the box
 * (`absolute inset-0`) the same picture costs a few milliseconds.
 *
 * The box is looked for among the JSX ancestors of the same file: a plain
 * height (`h-5`, `size-4`, `h-[12rem]`) or one stretched on its own box
 * (`absolute inset-0`) is safe, an `h-full` one is looked through. A box of another file cannot be seen, so it is red until the picture
 * is anchored or declared below with its reason.
 *
 * Run: `bun run check:media-height`
 */
import ts from "typescript";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const SCAN_ROOT = "client/src";

/** Boxes this gate cannot read, each with a fixed height: how many pictures, and why. */
export const DECLARED: Record<string, { pictures: number; why: string }> = {
  "client/src/components/Sidebar/IdentityBlock.tsx": { pictures: 2, why: "avatars in IDENTITY_GLYPH_BOX, h-3.5 w-3.5" },
  "client/src/components/Board/AnswerButtons.tsx": { pictures: 2, why: "Thumb: every caller gives its box a height, h-14 or h-16" },
};

export interface Hit { file: string; line: number; problem: string }

const PERCENT_HEIGHT = /(?:^|[\s:])!?(?:h|size)-(?:full|\d+\/\d+|\[[\d.]+%\])/;
const PLAIN_HEIGHT = /(?:^|\s)!?(?:h|size)-(?:px|\d+(?:\.\d+)?(?![\d./])|\[[\d.]+(?:px|rem|em)\])/;
const ANCHORED = /(?:^|\s)!?(?:absolute|fixed)(?![\w-])/;
const STRETCHED = /(?:^|\s)!?inset-(?:y-)?0(?![\w./])/;
const PROPORTION = /(?:^|[\s:])!?aspect-/;

type Element = ts.JsxOpeningElement | ts.JsxSelfClosingElement;

function attribute(element: Element, name: string): ts.Node | undefined {
  for (const p of element.attributes.properties) {
    if (ts.isJsxAttribute(p) && p.name.getText() === name) return p.initializer;
  }
  return undefined;
}

/** Every string a class can be, a template as one text; a name is followed to its value in this file. */
function strings(node: ts.Node | undefined, names: Map<string, ts.Node>, seen = new Set<string>()): string[] {
  if (!node) return [];
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isTemplateExpression(node)) {
    const own = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(" ");
    const inner = node.templateSpans.flatMap((s) => strings(s.expression, names, seen));
    return inner.length ? inner.map((text) => `${own} ${text}`) : [own];
  }
  if (ts.isIdentifier(node)) {
    const value = names.get(node.text);
    if (!value || seen.has(node.text)) return [];
    return strings(value, names, new Set(seen).add(node.text));
  }
  return node.getChildren().flatMap((child) => strings(child, names, seen));
}

/** `{ property: value }` of a `style`, as written. */
function styled(element: Element, property: string): string | undefined {
  let found: string | undefined;
  const look = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && node.name.getText() === property) found = node.initializer.getText();
    node.forEachChild(look);
  };
  const style = attribute(element, "style");
  if (style) look(style);
  return found;
}

/** Null when the box that decides the height is safe, else what is wrong with it. */
function boxProblem(element: Element, names: Map<string, ts.Node>): string | null {
  const own = ts.isJsxOpeningElement(element) ? element.parent : element;
  for (let node: ts.Node | undefined = own.parent; node; node = node.parent) {
    if (!ts.isJsxElement(node)) continue;
    const box = node.openingElement;
    const classes = strings(attribute(box, "className"), names);
    if (classes.some((c) => PROPORTION.test(c)) || styled(box, "aspectRatio")) return "in a box that keeps a proportion";
    if (classes.some((c) => PLAIN_HEIGHT.test(c) || (ANCHORED.test(c) && STRETCHED.test(c)))) return null;
    if (!classes.some((c) => PERCENT_HEIGHT.test(c))) return "in a box with no plain height";
  }
  return "in a box this file does not show";
}

export function scan(file: string, text: string): Hit[] {
  // Parsing the whole client takes seconds, and few files draw a picture.
  if (!/<(motion\.)?(img|video)\b/.test(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const names = new Map<string, ts.Node>();
  const hits: Hit[] = [];
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) names.set(node.name.text, node.initializer);
    node.forEachChild(collect);
  };
  const visit = (node: ts.Node): void => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && /^(motion\.)?(img|video)$/.test(node.tagName.getText())) {
      const anchored = /absolute|fixed/.test(styled(node, "position") ?? "");
      const classes = strings(attribute(node, "className"), names);
      const inFlow = classes.some((c) => PERCENT_HEIGHT.test(c) && !ANCHORED.test(c))
        || (/^['"`][\d.]+%/.test(styled(node, "height") ?? "") && !classes.some((c) => ANCHORED.test(c)));
      const problem = inFlow && !anchored ? boxProblem(node, names) : null;
      if (problem) {
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        hits.push({ file, line, problem: `<${node.tagName.getText()}> with a percentage height in the flow, ${problem}` });
      }
    }
    node.forEachChild(visit);
  };
  collect(source);
  visit(source);
  return hits;
}

/** What is left once the declared boxes are taken out; a declaration that no longer matches is red too. */
export function judge(hits: readonly Hit[]): Hit[] {
  const left = hits.filter((h) => !DECLARED[h.file]);
  for (const [file, { pictures }] of Object.entries(DECLARED)) {
    const found = hits.filter((h) => h.file === file);
    if (found.length > pictures) left.push(...found);
    else if (found.length < pictures) left.push({ file, line: 1, problem: `${pictures} pictures declared in DECLARED, ${found.length} found: lower the number` });
  }
  return left;
}

export function sources(): { file: string; text: string }[] {
  return readdirSync(join(ROOT, SCAN_ROOT), { recursive: true, encoding: "utf8" })
    .map((name) => `${SCAN_ROOT}/${name.replaceAll("\\", "/")}`)
    .filter((file) => file.endsWith(".tsx") && !file.endsWith(".test.tsx"))
    .map((file) => ({ file, text: readFileSync(join(ROOT, file), "utf8") }));
}

if (import.meta.main) {
  const files = sources();
  const left = judge(files.flatMap(({ file, text }) => scan(file, text)));
  if (left.length) {
    console.error(`check:media-height: ${left.length} picture(s) that can stop WebKit.`);
    for (const h of left) console.error(`  ${h.file}:${h.line}  ${h.problem}`);
    console.error("Anchor it: `relative` on the box, `absolute inset-0 h-full w-full` on the picture.");
    process.exit(1);
  }
  console.log(`check:media-height: ok (${files.length} files, every picture is anchored or in a box of plain height).`);
}
