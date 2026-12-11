/**
 * Card abb64bc7: the whole-app memory range must read the same in both files.
 * @covers MEMGROW-05
 * @covers MEMGROW-06
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const RANGE = /(\d+)–(\d+) MB/g;

function loadedRange(file: string, anchor: RegExp): string {
  const text = readFileSync(join(root, file), "utf8");
  const line = text.split("\n").find((l) => anchor.test(l));
  if (!line) throw new Error(`${file}: anchor line not found`);
  const m = [...line.matchAll(RANGE)].pop();
  if (!m) throw new Error(`${file}: no range on anchor line`);
  return `${m[1]}-${m[2]}`;
}

test("README and bench/README state the same loaded-app range", () => {
  const readme = loadedRange("README.md", /~1000 topics/);
  const bench = loadedRange("bench/README.md", /^\| Topics \|/);
  expect(readme).toBe(bench);
});

test("the nightly footprint bounds carry the same app range as the READMEs", () => {
  const bounds = JSON.parse(readFileSync(join(root, "bench/footprint-bounds.json"), "utf8"));
  const readme = loadedRange("README.md", /~1000 topics/);
  expect(`${bounds.appFootprintMB.min}-${bounds.appFootprintMB.max}`).toBe(readme);
});
