/**
 * Card b435ac9b: saveState must not write the registry file on every call.
 *
 * @covers PROCESS-15
 */
import { describe, expect, spyOn, test, afterEach, beforeAll } from "bun:test";
import { join } from "path";
import { cleanupTestDataDir, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import * as atomicWrite from "../lib/atomic-write";
import { existsSync, readFileSync, rmSync } from "fs";
import { flushState, persistPath, saveState, SAVE_STATE_COALESCE_MS } from "./processes-persist";

const ROOT = testTmpDir("processes-persist-coalesce");
beforeAll(() => setupTestDataDir(join(ROOT, "data")));

describe("saveState coalescing", () => {
  afterEach(() => { flushState(); });

  test("a burst of saves is one deferred write, and flushState writes it at once", async () => {
    flushState();
    rmSync(persistPath(), { force: true });
    for (let i = 0; i < 20; i++) saveState();
    expect(existsSync(persistPath())).toBe(false);
    flushState();
    expect(JSON.parse(readFileSync(persistPath(), "utf8"))).toHaveProperty("running");
    rmSync(persistPath(), { force: true });
    flushState(); // nothing pending: no second write
    expect(existsSync(persistPath())).toBe(false);
  });

  test("the pending save lands by itself after the window", async () => {
    rmSync(persistPath(), { force: true });
    saveState();
    await new Promise((r) => setTimeout(r, SAVE_STATE_COALESCE_MS + 150));
    expect(existsSync(persistPath())).toBe(true);
  });
});

describe("a save still pending when a test file hands DATA_DIR back", () => {
  test("is written by the cleanup, into the folder of the file that asked for it", async () => {
    const dir = testTmpDir("processes-persist-cleanup");
    setupTestDataDir(dir);
    flushState();
    const writes = spyOn(atomicWrite, "writeFileAtomic");
    try {
      saveState();
      await cleanupTestDataDir(dir);
      expect(writes.mock.calls.map(([path]) => String(path))).toEqual([join(dir, ".state", "scripts.json")]);
      // Past the window: no timer is left to write after DATA_DIR moved.
      await Bun.sleep(SAVE_STATE_COALESCE_MS * 2);
      expect(writes).toHaveBeenCalledTimes(1);
    } finally {
      writes.mockRestore();
    }
  });
});
