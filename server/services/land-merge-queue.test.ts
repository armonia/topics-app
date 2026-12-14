/**
 * The pre-review gate reads the merge queue fresh: a stale or failed answer is "unknown".
 *
 * @covers KANBAN-15
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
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
