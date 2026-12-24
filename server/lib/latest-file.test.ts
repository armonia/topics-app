/** @covers NEWTAB-ARC-01 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { latestFile } from "./latest-file";

const dir = mkdtempSync(join(tmpdir(), "latest-file-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("the newest file wins, a lockfile and a file already gone never do", async () => {
  for (const [name, at] of [["a.md", 100], ["b.md", 200], ["bun.lock", 300]] as const) {
    writeFileSync(join(dir, name), "");
    utimesSync(join(dir, name), at, at);
  }
  expect(await latestFile(dir, ["a.md", "b.md", "bun.lock", "gone.md"])).toEqual({ path: "b.md", at: 200_000 });
  expect(await latestFile(dir, [])).toBeNull();
});
