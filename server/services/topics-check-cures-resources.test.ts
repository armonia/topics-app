/**
 * The `resources` cause opens an investigation only while a disk or RAM floor still holds, measured now.
 *
 * @covers CHECK-03
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { EMBEDDED_MIGRATIONS } from "../../scripts/lib/db/migrations-embedded";
import { createTaskService } from "./tasks";
import { createCures, cureDepsOf, memorySilenceReason, resourceFloorActiveNow } from "./topics-check-cures";
import { WAITING_MEMORY_REASON } from "../../shared/board";
import { DEFAULT_THRESHOLDS, sampleTopics } from "./topics-check";
import type { HeldMemory } from "./mem-signal";
import { setDispatchBlock } from "./dispatch-block-signal";
import { capabilityWaitReason } from "./machine-capabilities";

const NOW = Date.parse("2026-11-22T12:00:00.000Z");

function setup(floorActive: boolean) {
  const db = new Database(":memory:");
  for (const m of EMBEDDED_MIGRATIONS) db.run(m.sql);
  db.run("PRAGMA foreign_keys = OFF");
  const svc = createTaskService(db, { now: () => new Date(NOW).toISOString() });
  db.run("UPDATE app_settings SET auto_dispatch = 1");
  const created = new Date(NOW - 6 * 3_600_000).toISOString();
  db.query("INSERT INTO tasks (id, project_id, text, status, dispatch_state, created_at, updated_at) VALUES ('a', 'work', 'c', 'todo', 'queued', ?, ?)").run(created, created);
  const cures = createCures({
    db, svc, now: () => NOW, emit: () => {}, reassign: () => false,
    resourceFloorActive: () => floorActive,
  });
  const sample = () => sampleTopics(db, NOW);
  return {
    db,
    sample,
    setWait: (reason: string) => db.query("UPDATE tasks SET dispatch_error = ? WHERE id = 'a'").run(reason),
    run: (snapshot = sample()) => {
      const out = cures.run(snapshot, DEFAULT_THRESHOLDS, { boardId: "inv", perDay: 3 });
      const opened = db.query("SELECT id FROM tasks WHERE claude_task_id LIKE 'topics-check:%'").all().length;
      return { out, opened };
    },
  };
}

describe("the resources cause", () => {
  test.each([
    ["a capable machine", capabilityWaitReason(["tool:ffmpeg"], null)],
    ["a package release", "Waiting for a package release"],
  ])("a card now waiting for %s does not inherit the active floor", (_label, reason) => {
    const h = setup(true);
    setDispatchBlock({ kind: "resources", reason: "disk under the floor" });
    try {
      expect(h.sample().stuck.map((card) => card.cause)).toEqual(["resources"]);
      h.setWait(reason);
      expect(h.sample().stuck).toEqual([]);
      expect(h.run()).toEqual({ out: [], opened: 0 });
    } finally { setDispatchBlock(null); }
  });
  test.each([false, true])("investigation follows the current measurement (%s)", (active) => {
    const h = setup(active);
    setDispatchBlock({ kind: "resources", reason: "disk under the floor" });
    try {
      expect(h.run()).toEqual(active
        ? { out: [{ key: "resources:local", outcome: "investigated" }], opened: 1 }
        : { out: [], opened: 0 });
    } finally { setDispatchBlock(null); }
  });
  test("a closed investigation of a full machine does not start an agent again", () => {
    const h = setup(true);
    setDispatchBlock({ kind: "resources", reason: "disk under the floor" });
    try {
      expect(h.run().opened).toBe(1);
      h.db.run("UPDATE tasks SET status = 'done', created_at = '2026-11-20T12:00:00.000Z' WHERE claude_task_id LIKE 'topics-check:%'");
      expect(h.run()).toEqual({ out: [{ key: "resources:local", outcome: "skipped" }], opened: 1 });
      expect(h.db.query("SELECT COUNT(*) AS n FROM tasks WHERE status != 'done' AND claude_task_id LIKE 'topics-check:%'").get()).toEqual({ n: 0 });
      expect(h.db.query("SELECT COUNT(*) AS n FROM task_comments WHERE content LIKE 'Ricomparso:%'").get()).toEqual({ n: 1 });
    } finally { setDispatchBlock(null); }
  });
  test("a wait recorded after sampling prevents a stale floor investigation", () => {
    const h = setup(true);
    setDispatchBlock({ kind: "resources", reason: "disk under the floor" });
    try {
      const snapshot = h.sample();
      expect(snapshot.stuck.map((card) => card.cause)).toEqual(["resources"]);
      h.setWait(capabilityWaitReason(["tool:ffmpeg"], null));
      expect(h.run(snapshot)).toEqual({ out: [], opened: 0 });
    } finally { setDispatchBlock(null); }
  });
});

describe("the memory floor the cures read is the runtime's", () => {
  const at = (memGB: number, runtime: string) => resourceFloorActiveNow({ diskGB: () => 500, diskFloorGB: () => 20, memGB: () => memGB, runtime: () => runtime });

  test("native: 8 GB free is over its 6 GB floor, so no floor is holding", () => {
    expect(at(8, "topics")).toBe(false);
    expect(at(5, "topics")).toBe(true);
  });

  test("CLI: the same 8 GB is under its 12 GB floor", () => {
    expect(at(8, "cli")).toBe(true);
  });
});

describe("the memory cause", () => {
  const window = (heldGB: number | null, latestGB = heldGB, measurable = true): HeldMemory =>
    ({ measurable, latestGB, heldGB, coveredMs: heldGB == null ? 30_000 : 120_000 });

  // The queued card of `setup`, held for memory, with the cures wired as the server boot wires them.
  const round = (held: HeldMemory, { working = 0, instantGB = held.latestGB } = {}) => {
    const db = new Database(":memory:");
    for (const m of EMBEDDED_MIGRATIONS) db.run(m.sql);
    db.run("PRAGMA foreign_keys = OFF");
    const svc = createTaskService(db, { now: () => new Date(NOW).toISOString() });
    db.run("UPDATE app_settings SET auto_dispatch = 1");
    const created = new Date(NOW - 6 * 3_600_000).toISOString();
    db.query("INSERT INTO tasks (id, project_id, text, status, dispatch_state, dispatch_error, created_at, updated_at) VALUES ('a', 'work', 'c', 'todo', 'queued', ?, ?, ?)")
      .run(WAITING_MEMORY_REASON, created, created);
    const dispatcher = { reassignFromForbidden: () => false, emitTask: () => {}, busyCount: () => working };
    const cures = createCures(cureDepsOf(db, svc as never, dispatcher, { heldMemory: () => held, diskGB: () => 500, memGB: () => instantGB }));
    const sample = sampleTopics(db, NOW);
    expect(sample.stuck.map((card) => card.cause)).toEqual(["memory"]);
    return cures.run(sample, DEFAULT_THRESHOLDS, { boardId: "inv", perDay: 3 });
  };
  const investigated = [{ key: "memory:local", outcome: "investigated" as const }];
  const silent = [{ key: "memory:a", outcome: "skipped" as const, note: expect.stringContaining("nessuna indagine") }];

  test("a machine really short of memory opens no investigation, and says why", () => {
    expect(round(window(0.5))).toEqual(silent);
  });

  test.each([7.1, 7.3])("%s GB with one agent working is a legitimate wait", (gb) => {
    expect(round(window(gb), { working: 1 })).toEqual(silent);
  });

  test("a high instant over a low 2-minute minimum stays silent", () => {
    expect(round(window(5.5, 12), { instantGB: 12 })).toEqual(silent);
  });

  test("a window not yet full waits for the next round", () => {
    expect(round(window(null, 64))).toEqual(silent);
  });

  test.each([9, 64])("%s GB held with one agent working is still investigated", (gb) => {
    expect(round(window(gb), { working: 1 })).toEqual(investigated);
  });

  test("memory that cannot be measured is still investigated", () => {
    expect(round(window(null, null, false))).toEqual(investigated);
  });

  test("the line is the floor, the next agent and one reservation per agent working", () => {
    const silentAt = (gb: number, runtime: string, agentsWorking: number) =>
      memorySilenceReason({ held: window(gb), agentsWorking, runtime: () => runtime }) != null;
    expect([silentAt(6.9, "topics", 0), silentAt(7, "topics", 0)]).toEqual([true, false]);
    expect([silentAt(9.9, "topics", 3), silentAt(10, "topics", 3)]).toEqual([true, false]);
    expect([silentAt(12.8, "cli", 1), silentAt(12.9, "cli", 1)]).toEqual([true, false]);
  });
});

describe("the disk the cures read is the dispatcher's", () => {
  test("a worktree volume that cannot be read is no floor, whatever the home volume says", () => {
    const mk = (disk: () => number | null) => cureDepsOf(new Database(":memory:"), {} as never, { reassignFromForbidden: () => false, emitTask: () => {}, busyCount: () => 0 },
      { heldMemory: () => ({ measurable: false, latestGB: null, heldGB: null, coveredMs: 0 }), diskGB: disk, memGB: () => 64 });
    expect(mk(() => null).resourceFloorActive!()).toBe(false);
  });
});
