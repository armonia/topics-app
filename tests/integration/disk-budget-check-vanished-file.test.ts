/**
 * A file deleted after the disk check listed it is skipped, it does not stop
 * the check (2026-12-23: ENOENT on a screenshot, no report that night).
 *
 * @covers SYSTEM-DISK-01
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filesStillThere } from "../../scripts/lib/files-still-there";

const root = mkdtempSync(join(tmpdir(), "disk-budget-vanished-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a listed file that is gone by the time it is read is skipped, the others keep their mtime", () => {
  const stays = join(root, "a-stays.png");
  const vanishes = join(root, "b-vanishes.png");
  writeFileSync(stays, "x");
  writeFileSync(vanishes, "x");
  utimesSync(stays, 1_700_000_000, 1_700_000_000);
  const listed = readdirSync(root).sort().map((name) => join(root, name));
  expect(listed).toEqual([stays, vanishes]);

  unlinkSync(vanishes);

  expect(filesStillThere(listed)).toEqual([{ id: stays, mtimeMs: 1_700_000_000_000 }]);
});
