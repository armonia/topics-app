/**
 * The pre-review gate reads the merge queue fresh: a stale or failed answer is "unknown".
 *
 * @covers KANBAN-15
 */
import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { readQueueMode } from "./land-merge-queue";
import { FRESH_MAX_AGE_MS, freshMergeQueueOn, mergeQueueOn, resetMergeQueueCache, setMergeQueueStore } from "./merge-queue";

const memory = () => { let all = {}; return { load: () => ({ ...all }), save: (next: object) => { all = { ...next }; } }; };

describe("readQueueMode", () => {
  test("no reader is unknown", async () => {
    expect(await readQueueMode(undefined, "t1")).toBe("unknown");
    expect(await readQueueMode({}, "t1")).toBe("unknown");
  });

  test("an injected reader is used as is", async () => {
    expect(await readQueueMode({ mergeQueueMode: async () => "on" }, "t1")).toBe("on");
  });

  test("a reader that throws is unknown", async () => {
    expect(await readQueueMode({ mergeQueueMode: async () => { throw new Error("502"); } }, "t1")).toBe("unknown");
  });

  test("a repo that cannot be resolved is unknown", async () => {
    expect(await readQueueMode({ integrationRepo: async () => null }, "t1")).toBe("unknown");
  });
});

describe("freshMergeQueueOn", () => {
  beforeEach(() => { setMergeQueueStore(memory()); resetMergeQueueCache(); });
  afterAll(() => { resetMergeQueueCache(); });
  const on = async () => true;
  const down = async () => null;

  test("a successful read is returned", async () => {
    expect(await freshMergeQueueOn("/x", "o/r", on, () => 1_000)).toBe("on");
  });

  test("GitHub down after an old 'on': the land keeps 'on', the gate reads 'unknown'", async () => {
    await mergeQueueOn("/x", "o/r", on, () => 0);
    const later = () => FRESH_MAX_AGE_MS + 1;
    expect(await mergeQueueOn("/x", "o/r", down, later)).toBe("on");
    expect(await freshMergeQueueOn("/x", "o/r", down, later)).toBe("unknown");
  });

  test("an answer cached within the age cap still counts", async () => {
    await mergeQueueOn("/x", "o/r", on, () => 0);
    expect(await freshMergeQueueOn("/x", "o/r", down, () => 60_000)).toBe("on");
  });

  test("an answer only persisted from a previous boot is not fresh", async () => {
    await mergeQueueOn("/x", "o/r", on, () => 0);
    resetMergeQueueCache();
    expect(await freshMergeQueueOn("/x", "o/r", down, () => 1)).toBe("unknown");
  });
});

describe("readQueueMode with the real reader", () => {
  const ten = 10 * 60_000;
  let dir = "";
  let path = "";
  beforeEach(() => {
    setMergeQueueStore(memory()); resetMergeQueueCache();
    dir = mkdtempSync(join(tmpdir(), "queue-mode-"));
    Bun.spawnSync(["git", "init", "-q", dir], { env: gitEnv() });
    Bun.spawnSync(["git", "-C", dir, "remote", "add", "origin", "https://github.com/o/r.git"], { env: gitEnv() });
    // GitHub does not answer: the real `gh` is shadowed by one that fails.
    const bin = join(dir, "bin");
    Bun.spawnSync(["mkdir", "-p", bin]);
    writeFileSync(join(bin, "gh"), "#!/bin/sh\necho 'HTTP 502' >&2\nexit 1\n");
    chmodSync(join(bin, "gh"), 0o755);
    path = process.env.PATH ?? "";
    process.env.PATH = `${bin}:${path}`;
  });
  afterEach(() => { process.env.PATH = path; setSystemTime(); resetMergeQueueCache(); rmSync(dir, { recursive: true, force: true }); });

  test("an 'on' read more than ten minutes ago with gh failing is unknown", async () => {
    setSystemTime(new Date(0));
    await mergeQueueOn(dir, "o/r", async () => true);
    setSystemTime(new Date(ten + 1));
    expect(await readQueueMode({ integrationRepo: async () => dir }, "t1")).toBe("unknown");
  });
});

describe("freshMergeQueueOn age cap", () => {
  beforeEach(() => { setMergeQueueStore(memory()); resetMergeQueueCache(); });
  const down = async () => null;

  test("an 'on' five minutes old counts, ten minutes and one millisecond does not", async () => {
    await mergeQueueOn("/x", "o/r", async () => true, () => 0);
    expect(await freshMergeQueueOn("/x", "o/r", down, () => 5 * 60_000)).toBe("on");
    expect(await freshMergeQueueOn("/x", "o/r", down, () => 10 * 60_000 + 1)).toBe("unknown");
  });

  test("a clock that went back (negative age) is not fresh", async () => {
    await mergeQueueOn("/x", "o/r", async () => true, () => 1_000_000);
    expect(await freshMergeQueueOn("/x", "o/r", down, () => 0)).toBe("unknown");
    // A clock a minute back stays inside the 10-minute cap in absolute value: still not fresh.
    expect(await freshMergeQueueOn("/x", "o/r", down, () => 1_000_000 - 60_000)).toBe("unknown");
  });
});
