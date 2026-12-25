/**
 * The health report reads the memory stores a slice at a time, with the cards of
 * the one-go read.
 *
 * @covers LOOPLAG-07
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverStores, discoverStoresYielding } from "./stores";

const root = mkdtempSync(join(tmpdir(), "stores-yield-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a store with more cards than one slice hands the loop back and reads them all", async () => {
  const dir = join(root, "p", "memory");
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 250; i++) writeFileSync(join(dir, `card-${i}.md`), `---\nname: c${i}\n---\n`);
  const opts = { claudeProjectsHome: root, config: {} };
  let ran = false;
  setImmediate(() => { ran = true; });
  const stores = await discoverStoresYielding([], opts);
  expect(ran).toBe(true);
  expect(stores).toEqual(discoverStores([], opts));
  expect(stores[0]!.cards).toHaveLength(250);
});
