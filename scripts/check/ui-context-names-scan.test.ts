/**
 * The names of the context sources: every block and warning the two servers
 * write has a sentence of its own in the client.
 *
 * @covers I18N-06
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ASSEMBLERS, CONTEXT_VIEW, unnamedContextTexts } from "./ui-context-names-scan";

const read = (file: string) => readFileSync(resolve(import.meta.dir, "../..", file), "utf-8");
const view = read(CONTEXT_VIEW);

describe("context names on screen", () => {
  test("the tree has none left in the server's words", () => {
    expect(unnamedContextTexts(ASSEMBLERS.map((file) => ({ file, source: read(file) })), view)).toEqual([]);
  });

  test("a new block or warning on either server is reported", () => {
    const ts = 'blocks.push({ id: "synthetic:new-thing" }); warnings.push({ type: "new-kind", detail: "x" });';
    const rs = 'blocks.push("synthetic:other", "Other", Synthetic, c); ContextWarning { kind: "late".into(), detail: x };';
    expect(unnamedContextTexts([{ file: "a.ts", source: ts }, { file: "b.rs", source: rs }], view).map((u) => u.what)).toEqual([
      'context source "synthetic:new-thing"', 'context warning "new-kind"',
      'context source "synthetic:other"', 'context warning "late"',
    ]);
  });
});
