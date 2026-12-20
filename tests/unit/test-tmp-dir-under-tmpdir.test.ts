/**
 * `testTmpDir` hands out its roots under the `TMPDIR` of the run, never under a
 * folder every run on the host shares.
 *
 * THE DEFECT IT PINS (19/12, merge group of #4651, unit job 155964182831). The
 * base was a hard-coded `/tmp/topics-test`. With two runs on one host, one run's
 * `/tmp/topics-test/primary-a-gYUIHm` appeared in the real temp folder of the
 * other while it was judging it, and the unit job went red with no red test.
 *
 * @covers GATE-13
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { testTmpDir } from "../integration/helpers";
import { testTmpBase } from "../helpers/test-tmp-base";
import { orphanGuardDir } from "../helpers/orphan-guard";

const savedTempEnv = process.env.TMPDIR;
const made: string[] = [];

afterEach(() => {
  if (savedTempEnv === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTempEnv;
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function privateTempRoot(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tmpdir-base-")));
  made.push(dir);
  return dir;
}

test("with TMPDIR set, the root is born under TMPDIR", () => {
  const scratch = privateTempRoot();
  process.env.TMPDIR = scratch;
  const root = testTmpDir("under-tmpdir");
  expect(root.startsWith(scratch + sep)).toBe(true);
});

test("the orphan guard registry sits under the same base", () => {
  const scratch = privateTempRoot();
  process.env.TMPDIR = scratch;
  expect(orphanGuardDir().startsWith(scratch + sep)).toBe(true);
});

test("a TMPDIR of 60+ characters (the runner's per-file TMPDIR on macOS) still gets the base under it", () => {
  const long = "/var/folders/zz/abcdefghijklmnopqrstuvwxyz0123456789/T/tu-AbC123/0";
  expect(long.length).toBeGreaterThanOrEqual(60);
  expect(testTmpBase(long)).toBe(join(long, "tt"));
  expect(testTmpBase(long)).not.toBe("/tmp/topics-test");
});

test("testTmpDir under a long TMPDIR is born under it, not under /tmp", () => {
  const scratch = privateTempRoot();
  const long = join(scratch, "a".repeat(40), "b".repeat(30));
  mkdirSync(long, { recursive: true });
  process.env.TMPDIR = long;
  const root = testTmpDir("long-tmpdir");
  expect(root.startsWith(long + sep)).toBe(true);
});
