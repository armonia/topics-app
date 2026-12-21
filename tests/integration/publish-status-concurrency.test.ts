/**
 * GET /api/all-boards/publish-status reads the git state of every project.
 * Each project spawns several git processes; all projects at once held the
 * server loop for seconds on every window bootstrap (card 85900bf0).
 *
 * @covers KANBAN-23
 */
import { test, expect, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "../../server/routes/tasks";
import { TASKS_DDL, TASKS_FK_STUBS_DDL, TASK_LABELS_DDL } from "../../server/db/test-schema";

test("the publish status asks git about a few projects at a time, not all at once", async () => {
  const db = new Database(":memory:");
  db.run(TASKS_FK_STUBS_DDL);
  db.run(TASKS_DDL);
  db.run(TASK_LABELS_DDL);
  const base = mkdtempSync(join(tmpdir(), "pubstatus-"));
  const dirs = Array.from({ length: 12 }, (_, i) => join(base, `proj${i}`));
  const router = createTasksRouter({
    db,
    json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
    readJSON: async (req: Request) => req.json().catch(() => null),
    matchRoute: () => null,
    broadcast: () => {},
    broadcastToAll: () => {},
    getTopicBySessionKey: () => null,
    requestIdentity: () => null,
    isPathAllowed: () => false,
  } as never, undefined, { listProjectDirs: () => dirs } as never);

  const realSpawn = Bun.spawn.bind(Bun);
  let inFlight = 0;
  let peak = 0;
  const spy = spyOn(Bun, "spawn").mockImplementation(((...a: Parameters<typeof Bun.spawn>) => {
    const proc = realSpawn(...a);
    inFlight++;
    peak = Math.max(peak, inFlight);
    void proc.exited.then(() => { inFlight--; });
    return proc;
  }) as typeof Bun.spawn);
  try {
    const url = new URL("http://127.0.0.1:3333/api/all-boards/publish-status");
    const res = await router(new Request(url), url, url.pathname, "GET");
    expect(res?.status).toBe(200);
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(3);
  } finally {
    spy.mockRestore();
    rmSync(base, { recursive: true, force: true });
  }
});
