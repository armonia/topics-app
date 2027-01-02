/**
 * The nightly disk check run whole, in a home of its own: an attachment is
 * weighed and stays, also with the retired expiry still set on the machine.
 *
 * @covers SYSTEM-DISK-01
 */
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const root = mkdtempSync(join(tmpdir(), "disk-check-media-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const YEAR_AGO = Date.now() / 1000 - 365 * 86_400;
function old(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "x".repeat(64 * 1024));
  utimesSync(path, YEAR_AGO, YEAR_AGO);
  return path;
}

test("a year-old attachment is measured and left alone, an old log goes", () => {
  const home = join(root, "home");
  const data = join(root, "data");
  old(join(data, "topics.db"));
  const attachment = old(join(home, "media", "deep", "person.png"));
  const log = old(join(home, "logs", "server.log"));
  const run = spawnSync(process.execPath, ["run", resolve("scripts/disk-budget-check.ts"), "--json"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: root, TOPICS_HOME: home, APP_DATA_DIR: home, DATA_DIR: data, TOPICS_MEDIA_RETENTION_DAYS: "30" },
  });
  const report = JSON.parse(run.stdout);
  expect(report.folders.find((f: { name: string }) => f.name === "media").bytes).toBeGreaterThan(0);
  expect(report.prunedLogs).toEqual([log]);
  expect(existsSync(attachment)).toBe(true);
});
