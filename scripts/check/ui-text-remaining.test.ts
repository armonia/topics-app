/**
 * THE TEXT A PERSON READS IS IN THE CATALOGUES, or it is on the list.
 *
 * `check:ui-language` counts the hard-coded texts of a file, so one could
 * replace another without anybody seeing, and it takes a lone word for an
 * identifier («Name», «Unlink»). This reads the visible text of every
 * component, lone words between two tags included, against
 * `ui-text-remaining.json`: a new text is red; a line of the
 * list that nothing draws any more is only printed, since another branch may
 * have cured it. Names in `title` and `aria-label` are not here,
 * they have their own check.
 *
 * To translate one: a key in both catalogues, `tr()`, and its line goes away.
 * `UPDATE_UI_TEXT=1 bun test scripts/check/ui-text-remaining.test.ts` rewrites the list.
 *
 * @covers I18N-04
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { scanFile } from "../ui-language-scan";

const ROOT = resolve(import.meta.dir, "../..");
const LIST = join(import.meta.dir, "ui-text-remaining.json");

/** A slice of code between a `>` and a `<`, and the protocol words of a request. */
const NOT_TEXT = /Math\.|[[\]|]|^\)|^(?:DELETE|GET|POST|PATCH|PUT)$/;
/** One capitalised word alone between two tags. */
const LONE_WORD = /<(\w+)(?:\s[^<>{}]*|\s[^<>]*\})?>\s*([A-Z][a-z]{2,})\s*<\/\1>/g;
/** A word with its count («Changes ({n})»), and a one-word placeholder. */
const COUNTED_WORD = />\s*([A-Z][a-z]{2,}) \(\{[^{}]*\}\)\s*</g;
const ONE_WORD_HINT = /placeholder="([A-Z][a-z]{2,})"/g;
/** Names of things, the same in every language. */
const NAMES = new Set(["Topics", "Git", "Markdown", "Worktree", "Chat", "Codex", "Claude"]);

export function visibleTexts(file: string, source: string): string[] {
  const read = scanFile(file)
    .filter((h) => h.where === "jsx" || h.where === "jsx-expr" || h.where.startsWith("field:"))
    .map((h) => h.text);
  const lone = [...source.matchAll(LONE_WORD)].map((m) => m[2]!).filter((w) => !NAMES.has(w));
  const more = [...source.matchAll(COUNTED_WORD), ...source.matchAll(ONE_WORD_HINT)].map((m) => m[1]!).filter((w) => !NAMES.has(w));
  return [...new Set([...read, ...lone, ...more])].filter((t) => !NOT_TEXT.test(t)).sort();
}

test("every visible text is keyed, or is on the list of what remains", () => {
  const src = join(ROOT, "client/src");
  const files = (readdirSync(src, { recursive: true }) as string[])
    .map((f) => f.replaceAll("\\", "/"))
    // `ui/` and its gallery are the preview kit, with catalogues of their own.
    .filter((f) => f.endsWith(".tsx") && !f.includes(".test.") && !/^ui(-gallery)?\//.test(f))
    .sort();
  expect(files.length).toBeGreaterThan(300);
  const found: Record<string, string[]> = {};
  for (const f of files) {
    const texts = visibleTexts(`client/src/${f}`, readFileSync(join(src, f), "utf8"));
    if (texts.length > 0) found[f] = texts;
  }
  if (process.env.UPDATE_UI_TEXT === "1") writeFileSync(LIST, `${JSON.stringify(found, null, 2)}\n`);
  const listed = JSON.parse(readFileSync(LIST, "utf8")) as Record<string, string[]>;
  const minus = (a: Record<string, string[]>, b: Record<string, string[]>) =>
    Object.entries(a).flatMap(([f, texts]) => texts.filter((t) => !b[f]?.includes(t)).map((t) => `${f}: ${t}`));
  const cured = minus(listed, found);
  if (cured.length > 0) console.log(`ui-text-remaining: ${cured.length} line(s) can go\n  ${cured.join("\n  ")}`);
  expect(minus(found, listed)).toEqual([]);
});

test("a lone word between two tags is a text, a component and a product name are not", () => {
  const source = '<label className="block">\n  Name\n</label><b>Topics</b><Foo>{tr("x")}</Foo>';
  expect(visibleTexts("client/src/no-such-file.tsx", source)).toEqual(["Name"]);
});

test("a counted word and a one-word placeholder are texts too", () => {
  const source = '<button>\n  <Arrow />\n  Changes ({files.length})\n</button><textarea placeholder="Message" />';
  expect(visibleTexts("client/src/no-such-file.tsx", source)).toEqual(["Changes", "Message"]);
});
