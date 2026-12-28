// Regenerates the scripts the Rust engine evaluates in the page from the very
// functions the Bun server evaluates, so both sides read the same page the same
// way. Run from the repository root:
//   bun native/server-browser/page-js/generate.ts          # write
//   bun native/server-browser/page-js/generate.ts --check  # exit 1 if stale
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { SNAPSHOT_FN, UPLOAD_FN } from "../../../shared/browser-snapshot-core";
import { DESCRIBE_ELEMENT_FN } from "../../../shared/element-describe";
import { extractFieldsOnPage } from "../../../server/browser-snapshot";
import { extractIndexedElementsOnPage, captureAnnotatedScreenshotOnPage } from "../../../server/browser-dom-walker";

const here = import.meta.dir;
const root = join(here, "../../..");

/** A page double that records the source of every function handed to evaluate. */
function recorder() {
  const seen: string[] = [];
  const page = {
    evaluate: async (fn: unknown) => { seen.push(String(fn)); return []; },
    screenshot: async () => Buffer.alloc(0),
  };
  return { page: page as never, seen };
}

/** Evaluate a `const NAME = …` declaration of browser-service.ts and return its value. */
function declaration(name: string): unknown {
  const source = readFileSync(join(root, "server/browser-service.ts"), "utf8");
  const start = source.indexOf(`const ${name} =`);
  const end = source.indexOf(name === "FOCUSED_FIELD_FN" ? "\n};" : name === "CLEAR_PAGE_STORAGE" ? "})();`;" : "`;\n", start);
  if (start < 0 || end < 0) throw new Error(`declaration ${name} not found`);
  const tail = name === "FOCUSED_FIELD_FN" ? 3 : name === "CLEAR_PAGE_STORAGE" ? 6 : 2;
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(`export ${source.slice(start, end + tail)}`);
  return new Function(`${js.replace(/^export /m, "")}\nreturn ${name};`)();
}

/** The argument of the `page.evaluate` inside resolveElementAtPoint. */
function resolveElementFn(): string {
  const source = readFileSync(join(root, "server/browser-service.ts"), "utf8");
  const from = source.indexOf("async resolveElementAtPoint(contextId, point)");
  const start = source.indexOf("(p: { x: number; y: number }) => {", from);
  const end = source.indexOf("}, point);", start);
  if (from < 0 || start < 0 || end < 0) throw new Error("resolveElementAtPoint not found");
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(`export const f = ${source.slice(start, end + 1)};`);
  return js.replace(/^export const f = /, "").replace(/;\s*$/, "");
}

/** The checks of `browser_verify`, the function its handler hands to the page. */
function verifyFn(): string {
  const source = readFileSync(join(root, "server/browser-verify.ts"), "utf8");
  const start = source.indexOf("(items: BrowserVerifyCheck[]) =>");
  const end = source.indexOf("), checks);", start);
  if (start < 0 || end < 0) throw new Error("the checks of browser_verify not found");
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(`export const f = ${source.slice(start, end + 1)};`);
  return js.replace(/^export const f = /, "").replace(/;\s*$/, "");
}

const fields = recorder();
await extractFieldsOnPage(fields.page, {});
const walker = recorder();
await extractIndexedElementsOnPage(walker.page);
const overlay = recorder();
await captureAnnotatedScreenshotOnPage(overlay.page, []);
if (overlay.seen.length !== 2) throw new Error("annotated screenshot no longer has two page scripts");

const files: Record<string, string> = {
  "snapshot.js": String(SNAPSHOT_FN),
  "describe-element.js": String(DESCRIBE_ELEMENT_FN),
  "extract-fields.js": fields.seen[0]!,
  "walker.js": walker.seen[0]!,
  "overlay.js": overlay.seen[0]!,
  "overlay-cleanup.js": overlay.seen[1]!,
  "focused-field.js": String(declaration("FOCUSED_FIELD_FN")),
  "resolve-element.js": resolveElementFn(),
  "clear-storage.js": String(declaration("CLEAR_PAGE_STORAGE")),
  "upload.js": String(UPLOAD_FN),
  "verify.js": verifyFn(),
  "record-start.js": String(declaration("RRWEB_RECORD_START")),
  "record-stop.js": String(declaration("RRWEB_STOP")),
};

const check = process.argv.includes("--check");
let stale = 0;
for (const [name, body] of Object.entries(files)) {
  const path = join(here, name);
  const next = `${body.trim()}\n`;
  if (!check) writeFileSync(path, next);
  else if (!existsSync(path) || readFileSync(path, "utf8") !== next) { console.error(`stale: ${name}`); stale++; }
}
console.log(check ? `${stale} stale of ${Object.keys(files).length}` : `wrote ${Object.keys(files).length} scripts`);
process.exit(stale ? 1 : 0);
