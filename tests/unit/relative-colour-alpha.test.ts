/**
 * A COLOUR DERIVED FROM ANOTHER SAYS ITS ALPHA.
 *
 * `rgb(from X r g b)` with no alpha keeps the one of X: CSS says so, and it reads as a whole colour. The ground under
 * the foot of the column was written that way from `--chrome-bg`, which is 55% in the translucent window of the Mac:
 * the row behind it was read in the middle of the person's own name.
 *
 * @covers CHROME-UNDER-02
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const css = readFileSync(join(import.meta.dir, "../../client/src/index.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
/** Every relative colour, up to its closing parenthesis, the nested ones included. */
const derived = [...css.matchAll(/\b(?:rgb|hsl|hwb|lab|lch|oklab|oklch|color)\(from (?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/g)].map((m) => m[0]);

test("every colour derived from another declares its alpha", () => {
  expect(derived.length, "the ground of the column is one of them").toBeGreaterThan(0);
  expect(derived.filter((colour) => !/\/[^/]+\)$/.test(colour))).toEqual([]);
});
