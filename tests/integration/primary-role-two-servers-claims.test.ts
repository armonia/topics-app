/**
 * TWO REAL SERVERS: THE PRIMARY CLAIMS CARDS, AND THE MIRROR CARD IT SENDS RUNS ON THE SECONDARY.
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
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  QUIET_WINDOW_MS,
  TaskView,
  makeServer,
  logOf,
  api,
  autoDispatchBoard,
  createCard,
  readCard,
  claimed,
  waitClaimed,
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

describe("A is the primary at epoch 2, B is not: claims", () => {
  beforeAll(async () => {
    ({ machineA, nodeBOnA } = await bootPairedFleet(serverA, serverB, 2));
  }, 300_000);

  test("A, the primary, still claims a todo card after the anonymous and the node claims", async () => {
    const board = await autoDispatchBoard(serverA, "primary-board");
    const card = await createCard(serverA, board, { text: "primary todo card", status: "todo" });
    const after = await waitClaimed(serverA, card);
    expect(after.dispatchError ?? "").toMatch(/coding model/);
  }, 60_000);

  test("B still works the mirror card its primary sends, and still leaves a normal card of its own board alone", async () => {
    // A board whose repository has an origin: `/api/nodes/runs` finds its project by that remote.
    const name = "mirror-board";
    const dir = join(serverB.root, "projects", name);
    mkdirSync(dir, { recursive: true });
    for (const args of [["init", "-q", "-b", "main"], ["remote", "add", "origin", "https://example.test/acme/mirror-repo.git"]]) {
      expect(Bun.spawnSync(["git", ...args], { cwd: dir, env: process.env }).exitCode).toBe(0);
    }
    await autoDispatchBoard(serverB, name);
    const run = await api<{ runId: string; projectId: string }>(serverB, "POST", "/api/nodes/runs", {
      originTaskId: "origin-mirror-1", originUrl: "https://example.test/acme/mirror-repo.git", text: "mirror card from the primary",
    });
    // The mirror lands on the board keyed by the repository path: switch dispatch on there, then give the card the todo go-ahead again.
    const board = run.projectId;
    await api(serverB, "PATCH", `/api/boards/${board}/settings`, { autoDispatch: true, dispatchUseWorktree: false });
    const normal = await createCard(serverB, board, { text: "normal card of the secondary board", status: "todo" });
    const mirrorCard = { id: run.runId, projectId: board } as TaskView;
    await api(serverB, "PATCH", `/api/boards/${board}/tasks/${run.runId}`, { status: "backlog" });
    await api(serverB, "PATCH", `/api/boards/${board}/tasks/${run.runId}`, { status: "todo" });
    // The bench has no coding model: a mirror the dispatcher picked up comes back parked, one nobody picked up stays in todo.
    const until = Date.now() + QUIET_WINDOW_MS;
    while (Date.now() < until && !claimed(await readCard(serverB, mirrorCard))) await Bun.sleep(500);
    expect(claimed(await readCard(serverB, mirrorCard)), `the mirror card left todo\n${logOf(serverB)}`).toBe(true);
    expect(claimed(await readCard(serverB, normal)), "the normal card did not").toBe(false);
  }, 120_000);
});

