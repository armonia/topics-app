#!/usr/bin/env bun
/**
 * scripts/check/check-lazy-parts.ts: fail when a part of the app is loaded on
 * demand in a way that goes around the door that asks for it again.
 *
 * Why: a connection cut while a part was on its way left a window that did not
 * open, or the whole app under "New version available" with no new version. The
 * door (client/partDoor.ts) is hung on the function Vite wraps
 * each `import()` in, and Vite wraps only those whose path is written there: an
 * address worked out while the app runs goes around it, in silence. The build
 * also puts our `lazy` in place of React's, which keeps its first failure for
 * ever, and it knows it by one spelling: `import { lazy } from 'react'`.
 *
 * Run: `bun run check:lazy-parts`
 */
import ts from "typescript";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const SCAN_ROOT = "client/src";
/** The builds people run: the app, and the demo on the site, which is the same app. */
export const CONFIGS = ["client/vite.config.ts", "client/vite.landing.config.ts"];

/** The door itself: it imports what it has just looked for. */
const DOOR = "client/src/lib/freshModule.ts";

export interface Hit { file: string; line: number; problem: string }

/** A path Vite reads: written whole, or a template that starts from a folder. */
const isWritten = (path: ts.Expression | undefined): boolean =>
  !!path && (ts.isStringLiteralLike(path) || (ts.isTemplateExpression(path) && /^\.{1,2}\//.test(path.head.text)));

/** `lazyWarm` is what our `lazy` is made of: it keeps React's. */
const RENEWED = "client/src/lib/lazyWarm.tsx";

export function scan(file: string, text: string): Hit[] {
  // Parsing the whole client takes seconds, and few files load a part.
  if (file === DOOR || !/\bimport\s*\(|\blazy\b/.test(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const hits: Hit[] = [];
  const lazyOfReact = (node: ts.Node): boolean =>
    (ts.isImportSpecifier(node) && node.propertyName?.text === "lazy" && /^['"]react['"]$/.test(node.parent.parent.parent.moduleSpecifier.getText(source)))
    || (ts.isPropertyAccessExpression(node) && node.name.text === "lazy" && node.expression.getText(source) === "React");
  const visit = (node: ts.Node): void => {
    if (file !== RENEWED && lazyOfReact(node)) {
      hits.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, problem: `${node.getText(source)}: the build knows React's lazy only as \`import { lazy } from 'react'\`, and this one would keep its first failure` });
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const path = node.arguments[0];
      const ignored = path && /@vite-ignore/.test(text.slice(node.expression.end, path.getStart(source)));
      if (ignored || !isWritten(path)) {
        hits.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, problem: `import(${path?.getText(source) ?? ""}): Vite cannot see this path, so the part is never asked for again` });
      }
    }
    node.forEachChild(visit);
  };
  visit(source);
  return hits;
}

/** The door hung in the build: listed among the plugins, and not only declared. */
export function scanConfig(file: string, text: string): Hit[] {
  const listed = /\bplugins:\s*\[([^\]]*)\]/.exec(text);
  if (listed && /\bpartDoor\(\)/.test(listed[1]!)) return [];
  const line = listed ? text.slice(0, listed.index).split("\n").length : 1;
  return [{ file, line, problem: "partDoor() is not among the plugins: no part of the app would be asked for again" }];
}

export function sources(): { file: string; text: string }[] {
  return readdirSync(join(ROOT, SCAN_ROOT), { recursive: true, encoding: "utf8" })
    .map((name) => `${SCAN_ROOT}/${name.replaceAll("\\", "/")}`)
    .filter((file) => /\.tsx?$/.test(file) && !/\.(test|d)\.tsx?$/.test(file))
    .map((file) => ({ file, text: readFileSync(join(ROOT, file), "utf8") }));
}

if (import.meta.main) {
  const files = sources();
  const hits = [...CONFIGS.flatMap((file) => scanConfig(file, readFileSync(join(ROOT, file), "utf8"))), ...files.flatMap(({ file, text }) => scan(file, text))];
  if (hits.length) {
    console.error(`check:lazy-parts: ${hits.length} part(s) of the app loaded around the door.`);
    for (const h of hits) console.error(`  ${h.file}:${h.line}  ${h.problem}`);
    console.error("Write the path in the import: `import('./Part')`, or a template that starts from a folder: `import(`./lang/${name}.ts`)`.");
    process.exit(1);
  }
  console.log(`check:lazy-parts: ok (${files.length} files, every part loaded on demand goes through the door).`);
}
