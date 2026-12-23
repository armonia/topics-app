/**
 * A media file or a transcript deleted between the walk and its second `stat`
 * does not stop the nightly disk check (2026-12-23: ENOENT on a screenshot, no
 * report that night).
 *
 * @covers SYSTEM-DISK-01
 */
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..", "..");
const root = mkdtempSync(join(tmpdir(), "disk-budget-vanished-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function oldFile(path: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "x");
  const fortyDaysAgo = (Date.now() - 40 * 24 * 60 * 60 * 1000) / 1000;
  utimesSync(path, fortyDaysAgo, fortyDaysAgo);
  return path;
}

test("a file that vanishes during the scan is skipped and the check completes", () => {
  const home = join(root, "home");
  const data = join(root, "data");
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "topics.db"), "x".repeat(4096));
  const expired = oldFile(join(home, "media", "a-expired.png"));
  oldFile(join(home, "media", "b-vanishes.png"));
  oldFile(join(home, "agents", "main", "sessions", "c-vanishes.jsonl"));
  // Deletes each "vanishes" file right after its first stat: the walk sees it, the second look does not.
  const preload = join(root, "vanish.ts");
  writeFileSync(preload, `
    import { mock } from "bun:test";
    import * as fs from "node:fs";
    const real = { ...fs };
    const statSync = (path, options) => {
      const stat = real.statSync(path, options);
      if (String(path).includes("vanishes")) real.unlinkSync(path);
      return stat;
    };
    mock.module("node:fs", () => ({ ...real, statSync, default: { ...real, statSync } }));
  `);

  const run = Bun.spawnSync([process.execPath, "--preload", preload, "scripts/disk-budget-check.ts", "--json"], {
    cwd: REPO,
    env: { PATH: process.env.PATH ?? "", HOME: root, APP_DATA_DIR: home, TOPICS_HOME: home, DATA_DIR: data, TOPICS_MEDIA_RETENTION_DAYS: "30" },
  });

  expect(run.stderr.toString()).not.toContain("ENOENT");
  expect(JSON.parse(run.stdout.toString()).prunedMedia).toEqual([expired]);
  expect(existsSync(expired)).toBe(false);
});
