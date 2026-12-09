/**
 * Two gates before review: the feedback checklist and the before/after zone.
 * Real database and real service; the images are generated PNGs.
 *
 * @covers KANBAN-11
 */
import { describe, expect, test, beforeEach } from "bun:test";
import { type Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "./tasks-test-db";
import { createTaskService } from "./tasks";
import { encodePng, type Raster } from "../lib/png-pixels";

const PID = "topics-app-test01";
let db: Database;
let svc: ReturnType<typeof createTaskService>;

beforeEach(() => {
  db = freshDb();
  svc = createTaskService(db);
});

const deliver = (id: string, summary: string) =>
  svc.update({ taskId: id, actor: "agent", by: "agent-1", patch: { status: "review", summary } });

describe("feedback checklist", () => {
  const withFeedback = (n: number) => {
    const t = svc.create({ projectId: PID, text: "card" });
    const tags: string[] = [];
    for (let i = 0; i < n; i++) {
      const c = svc.addComment({ taskId: t.id, author: "user", content: `feedback number ${i} on the work` });
      tags.push(`f:${c.id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 6)}`);
    }
    return { id: t.id, tags };
  };

  test("two of three answered: refused with the third listed", () => {
    const { id, tags } = withFeedback(3);
    const summary = `done\n[${tags[0]}] sì: abc\n[${tags[1]}] no: motivo`;
    expect(() => deliver(id, summary)).toThrow(tags[2] as string);
  });

  test("all three answered: passes", () => {
    const { id, tags } = withFeedback(3);
    deliver(id, `done\n${tags.map((t) => `[${t}] sì: prova`).join("\n")}`);
    expect(svc.get(id)?.task.status).toBe("review");
  });

  test("a feedback of the previous version is in the list of the new one", () => {
    const { id, tags } = withFeedback(1);
    deliver(id, `v1\n[${tags[0]}] sì: p`);
    svc.update({ taskId: id, actor: "human", by: "user", patch: { status: "in_progress" } });
    expect(() => deliver(id, "v2 with no answers")).toThrow(tags[0] as string);
  });

  test("a card with no human feedback is unchanged", () => {
    const t = svc.create({ projectId: PID, text: "card" });
    deliver(t.id, "done");
    expect(svc.get(t.id)?.task.status).toBe("review");
  });
});

describe("zone check", () => {
  const W = 40;
  const H = 40;
  const solid = (): Raster => ({ width: W, height: H, data: new Uint8Array(W * H * 4).fill(200) });
  const paintRect = (r: Raster, x0: number, y0: number, w: number, h: number) => {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) { const o = (y * W + x) * 4; r.data[o] = 0; r.data[o + 1] = 0; r.data[o + 2] = 0; }
  };
  const setup = (mutate: (after: Raster) => void, withZone = true) => {
    const dir = mkdtempSync(join(tmpdir(), "zone-"));
    const before = join(dir, "before.png");
    const after = join(dir, "after.png");
    const b = solid();
    const a = solid();
    mutate(a);
    writeFileSync(before, encodePng(b));
    writeFileSync(after, encodePng(a));
    const t = svc.create({ projectId: PID, text: "card" });
    if (withZone) svc.addComment({ taskId: t.id, author: "user", content: "```zone\n10,10,10,10\n```" });
    svc.addComment({ taskId: t.id, author: "agent-1", content: "before and after", media: [before, after] });
    return { id: t.id, dir };
  };

  test("change only inside the zone: green", () => {
    const { id, dir } = setup((a) => paintRect(a, 10, 10, 10, 10));
    deliver(id, "done");
    expect(svc.get(id)?.task.status).toBe("review");
    rmSync(dir, { recursive: true });
  });

  test("background changed outside the zone: red, map written and attached", () => {
    const { id, dir } = setup((a) => { paintRect(a, 10, 10, 10, 10); paintRect(a, 25, 25, 10, 10); });
    expect(() => deliver(id, "done")).toThrow("fuori dalla zona");
    expect(existsSync(join(dir, "zone-map-after.png"))).toBe(true);
    const note = db.prepare("SELECT media FROM task_comments WHERE task_id = ? AND author = 'system' AND content LIKE 'Check zona%'").get(id) as { media: string };
    expect(JSON.parse(note.media)).toHaveLength(3);
    rmSync(dir, { recursive: true });
  });

  test("no zone declared: today's behaviour", () => {
    const { id, dir } = setup((a) => paintRect(a, 25, 25, 10, 10), false);
    deliver(id, "done");
    expect(svc.get(id)?.task.status).toBe("review");
    rmSync(dir, { recursive: true });
  });
});
