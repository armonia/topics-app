/**
 * The boot hands the auto-merge the clock of a real approval: without it a pull request removed by hand
 * from the merge queue is never put back, and nothing else in the suite notices.
 *
 * @covers LAND-23
 */
import { afterAll, expect, mock, test } from "bun:test";
import type { AutoMergeDeps } from "../services/task-automerge";
import { recordPathEvent } from "../services/landing-path";
import { Database } from "bun:sqlite";
import { late } from "./late";

// Copy the exports one by one: the live namespace is updated in place by mock.module and would restore nothing.
const real = { ...(await import("../services/task-automerge")) };
const captured: AutoMergeDeps[] = [];
/** Stops the boot right after the wiring under test, so the rest of the stage never runs. */
const WIRED = new Error("auto-merge wired");
mock.module("../services/task-automerge", () => ({ ...real, createTaskAutoMerge: (deps: AutoMergeDeps) => { captured.push(deps); throw WIRED; } }));
const { bootPreviewDelivery } = await import("./preview-delivery");
const lateBefore = { ...late };

afterAll(() => {
  mock.module("../services/task-automerge", () => real);
  Object.assign(late, lateBefore);
});

test("the auto-merge wired at boot reads the last approval of the card from the board's database", () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE activity_log (id TEXT, timestamp TEXT, category TEXT, level TEXT, title TEXT, entity_type TEXT, entity_id TEXT)");
  recordPathEvent(db, "t-approved", "approved");
  recordPathEvent(db, "t-landed", "landed");
  const scope = {
    ctx: { db, APP_DATA_DIR: "/nonexistent" },
    dispatcherSvc: { get: () => null, sweepReviewPreviews: () => 0 },
    scheduledCardsTimer: { unref: () => {} },
  };
  expect(() => bootPreviewDelivery(scope as never)).toThrow(WIRED);
  const { approvedAt } = captured[0]!;
  expect(approvedAt!("t-approved")).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(approvedAt!("t-landed")).toBeNull();
});
