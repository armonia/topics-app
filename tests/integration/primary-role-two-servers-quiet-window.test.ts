/**
 * TWO REAL SERVERS: THE SECONDARY CLAIMS NO CARD WITHIN A WINDOW LONGER THAN THE GRACE TIMER.
 *
 * One of the `primary-role-two-servers-*` files: the scenarios that used to
 * share one 130 s file, split so each boots its own servers and the unit runner
 * can run them in parallel. The shared bench is `primary-role-two-servers-support.ts`.
 * Both servers boot through the real entry point (`bun run server.ts`) as child
 * processes, each with its own data folder and ports; the primary is chosen
 * the way production keeps it, `<APP_DATA_DIR>/primary-state.json`.
 *
 * @covers MACHINE-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  QUIET_WINDOW_MS,
  TaskView,
  makeServer,
  base,
  api,
  autoDispatchBoard,
  createCard,
  readCard,
  claimed,
  withDb,
  status,
  bootPairedFleet,
  cleanupServers,
} from "./primary-role-two-servers-support";

const serverA = makeServer("a");
const serverB = makeServer("b");
let machineA = "";
/** B's row on A, written by the pairing. */
let nodeBOnA = "";

afterAll(cleanupServers);

describe("A is the primary at epoch 2, B is not: the quiet window", () => {
  beforeAll(async () => {
    ({ machineA, nodeBOnA } = await bootPairedFleet(serverA, serverB, 2));
  }, 300_000);

  test("B claims no card: todo, blocker done, manual start, scheduled card", async () => {
    // A todo card: the go-ahead of a human dragging it into todo.
    const todoBoard = await autoDispatchBoard(serverB, "todo-board");
    const todoCard = await createCard(serverB, todoBoard, { text: "secondary todo card", status: "todo" });

    // A card waiting on a blocker: the blocker reaches done through the real
    // route, which calls onBlockerDone and arms the grace timer.
    const chainBoard = await autoDispatchBoard(serverB, "chain-board");
    const blocker = await createCard(serverB, chainBoard, { text: "blocker card", status: "backlog" });
    const dependent = await createCard(serverB, chainBoard, { text: "dependent card", status: "todo", blockedByTaskId: blocker.id });
    await api(serverB, "PATCH", `/api/boards/${blocker.projectId}/tasks/${blocker.id}`, { status: "done" });
    expect((await readCard(serverB, blocker)).status).toBe("done");

    // A card held for memory, started by hand: the start-anyway route.
    const memoryBoard = await autoDispatchBoard(serverB, "memory-board");
    const held = await createCard(serverB, memoryBoard, { text: "memory held card", status: "todo" });
    withDb(serverB, (db) => db.run("UPDATE tasks SET dispatch_state = 'queued', dispatch_error = 'waiting-memory' WHERE id = ?", [held.id]));
    const manual = await fetch(`${base(serverB)}/api/boards/${held.projectId}/tasks/${held.id}/start-anyway`, { method: "POST" });
    // `start_rejected`, not `not_memory_queued`: the card was a memory waiter, the dispatch ran and claimed nothing.
    expect({ status: manual.status, code: ((await manual.json()) as { code?: string }).code }).toEqual({ status: 409, code: "start_rejected" });

    // A scheduled card already due: the 15 s timer would create its card.
    const cronBoard = await autoDispatchBoard(serverB, "cron-board");
    const schedule = await api<{ id: string }>(serverB, "POST", `/api/boards/${cronBoard}/scheduled-cards`, {
      text: "scheduled card", status: "todo", labels: [], cron: "* * * * *", timeZone: "UTC",
    });
    withDb(serverB, (db) => db.run("UPDATE scheduled_jobs SET next_run_at = ? WHERE id = ?", [new Date(Date.now() - 60_000).toISOString(), schedule.id]));

    await Bun.sleep(QUIET_WINDOW_MS);

    const view = async (card: TaskView) => {
      const t = await readCard(serverB, card);
      return { claimed: claimed(t), status: t.status, dispatchState: t.dispatchState, dispatchError: t.dispatchError };
    };
    const fired = withDb(serverB, (db) => db.query("SELECT COUNT(*) AS runs FROM scheduled_job_runs WHERE job_id = ?").get(schedule.id) as { runs: number });
    const summary = {
      todo: (await view(todoCard)).claimed,
      blockerDone: (await view(dependent)).claimed,
      manualStart: (await view(held)).claimed,
      scheduledFired: fired.runs > 0,
    };
    if (Object.values(summary).some(Boolean)) {
      console.error(JSON.stringify({ todo: await view(todoCard), dependent: await view(dependent), held: await view(held), fired }, null, 2));
    }
    expect(summary).toEqual({ todo: false, blockerDone: false, manualStart: false, scheduledFired: false });
    // The memory-held card is still the waiter it was: nothing claimed it and nothing cleared it.
    expect(await view(held)).toMatchObject({ status: "todo", dispatchState: "queued", dispatchError: "waiting-memory" });
  }, 120_000);

});

