/**
 * Card b435ac9b: saveState must not write the registry file on every call.
 *
 * @covers PROCESS-15
 */
import { describe, expect, test, afterEach, beforeAll } from "bun:test";
import { join } from "path";
import { cleanupTestDataDir, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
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
  test("is written by the cleanup, not later into the folder DATA_DIR moved to", async () => {
    await cleanupTestDataDir(join(ROOT, "data")); // forget the beforeAll setup, so this test picks what gets restored
    const outer = process.env.DATA_DIR;
    const next = testTmpDir("processes-persist-next");
    try {
      process.env.DATA_DIR = next;
      const dir = testTmpDir("processes-persist-cleanup");
      setupTestDataDir(dir);
      saveState();
      await cleanupTestDataDir(dir);
      // Past the window: a timer left pending would have written into `next` by now.
      await Bun.sleep(SAVE_STATE_COALESCE_MS * 2);
      expect(existsSync(join(next, ".state", "scripts.json"))).toBe(false);
    } finally {
      if (outer === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = outer;
    }
  });
});
