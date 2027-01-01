/**
 * Words that only some pieces say travel with those pieces, not with the start
 * (`addCatalogue`): a piece that says one without bringing them would put the
 * bare key on screen, and one left in the start is paid by every window.
 *
 * @covers CHAT-WORK-02
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

const SRC = join(import.meta.dir, "..", "..", "client", "src");
/** What a chat does or waits for, and the commands typed with a slash. */
const LAZY = [
  { words: "chatWorkWords", says: /['"`]chat\.(?:(?:standing|now|work)\.|closeWait(?!\.local))/, atLeast: 5 },
  { words: "slashWords", says: /['"`]chat\.slash\./, atLeast: 2 },
];

for (const { words, says, atLeast } of LAZY) {
  test(`whoever says one of ${words} brings them`, () => {
    const found: string[] = [], without: string[] = [];
    for (const file of new Glob("**/*.{ts,tsx}").scanSync(SRC)) {
      if (/\.test\.|(^|\/)i18n|Words\.ts$/.test(file)) continue;
      const text = readFileSync(join(SRC, file), "utf8");
      if (!says.test(text)) continue;
      found.push(file);
      if (!new RegExp(`^import '[./]+(?:lib/)?${words}';$`, "m").test(text)) without.push(file);
    }
    expect(found.length).toBeGreaterThan(atLeast);
    expect(without).toEqual([]);
  });

  test(`the catalogue of the start has none of ${words}`, () => {
    for (const locale of ["it", "en"]) expect(readFileSync(join(SRC, "lib", `i18n-app-conversation-${locale}.ts`), "utf8")).not.toMatch(says);
  });
}
