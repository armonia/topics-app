/**
 * Loose runtime files move under .state/ at boot.
 * @covers MACHINE-07
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateRootStateFiles, ROOT_STATE_FILES, runtimeStatePath } from "../../server/lib/runtime-state";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "runtime-state-")); dirs.push(d); return d; };

const COPIED = ["vapid-keys.json", "direct-endpoints.json"];

test("every loose root file is moved under .state/, the push keys and direct endpoints are copied", () => {
  const root = fresh();
  for (const name of ROOT_STATE_FILES) writeFileSync(join(root, name), `old ${name}`);
  const moved = migrateRootStateFiles(root, () => {});
  expect(moved.sort()).toEqual([...ROOT_STATE_FILES].sort());
  for (const name of ROOT_STATE_FILES) {
    expect(readFileSync(runtimeStatePath(root, name), "utf8")).toBe(`old ${name}`);
    expect(existsSync(join(root, name))).toBe(COPIED.includes(name));
  }
});

test("a file already in the new place wins and the old one is left alone; a second run does nothing", () => {
  const root = fresh();
  mkdirSync(join(root, ".state"));
  writeFileSync(join(root, ".state", "mem-samples.json"), "new");
  writeFileSync(join(root, "mem-samples.json"), "old");
  expect(migrateRootStateFiles(root, () => {})).toEqual([]);
  expect(readFileSync(join(root, ".state", "mem-samples.json"), "utf8")).toBe("new");
  expect(readFileSync(join(root, "mem-samples.json"), "utf8")).toBe("old");
});

test("a rollback still finds the files it cannot rebuild, and a second boot leaves everything as it is", () => {
  const root = fresh();
  for (const name of ROOT_STATE_FILES) writeFileSync(join(root, name), `old ${name}`);
  migrateRootStateFiles(root, () => {});
  // The old release reads the root: the keys and the endpoints are still there, unchanged.
  for (const name of COPIED) expect(readFileSync(join(root, name), "utf8")).toBe(`old ${name}`);
  writeFileSync(runtimeStatePath(root, "direct-endpoints.json"), "edited after the move");
  expect(migrateRootStateFiles(root, () => {})).toEqual([]);
  expect(readFileSync(runtimeStatePath(root, "direct-endpoints.json"), "utf8")).toBe("edited after the move");
});
