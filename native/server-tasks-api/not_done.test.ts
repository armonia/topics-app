/**
 * A delivery of no work through the Rust task route, over the real task service
 * (`world.ts`). Only the host's answer on the branch is scripted here: its git
 * reading is tested in `server-app` (`wire/tasks_api/host/tests.rs`).
 *
 *   cargo build --release --manifest-path native/server-tasks-api/Cargo.toml
 *   bun test ./native/server-tasks-api/not_done.test.ts
 *
 * @covers KANBAN-164
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withOwnSessionToken } from "../../server/routes/tasks-test-support";
import { startDriver } from "./driver";
import { makeWorld, ports, type World } from "./world";

const NOT_DONE = "**Cosa e perché** Lavoro non fatto: nessun codice.\n**Decisione** rimettere in coda."; // allow-italian: the delivery the gate reads
const ANALYSIS = "**Cosa e perché** Analisi fatta, nessun codice da cambiare."; // allow-italian: the delivery the gate reads

const root = mkdtempSync(join(tmpdir(), "tasks-not-done-"));
let world: World;
let driver: ReturnType<typeof startDriver>;
let leftNothing = true;

beforeAll(() => {
  world = makeWorld(root, "rust", [root]);
  world.db.run("INSERT INTO topics (id, name, session_key) VALUES ('top-s1', 'topic-one', 's1')");
  const answer = ports(world);
  driver = startDriver(world.dbPath, (name, args) => (name === "task_left_nothing" ? leftNothing : answer(name, args)));
});

afterAll(() => {
  driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

/** A card being worked on by the chat `s1`. */
function working(title: string): string {
  const { id } = world.svc.create({ projectId: "contract", text: title, createdBy: "human" });
  world.db.run("UPDATE tasks SET status = 'in_progress', assigned_topic_id = 'top-s1', dispatch_state = 'running' WHERE id = ?", [id]);
  return id;
}

/** The same chat takes the card again, as the next round does. */
function takenAgain(id: string): void {
  world.db.run("UPDATE tasks SET status = 'in_progress', assigned_topic_id = 'top-s1', dispatch_state = 'running' WHERE id = ?", [id]);
}

async function deliver(id: string, summary: string) {
  const path = `/api/sessions/s1/tasks/${id}`;
  const reply = await driver.request({
    method: "PATCH", path, query: [],
    headers: Object.entries(Object.fromEntries(new Headers(withOwnSessionToken(path)))),
    body: JSON.stringify({ status: "review", summary }),
  });
  return { status: reply!.status, body: JSON.parse(reply!.body) as { code?: string } };
}

const row = (id: string) => world.db.query("SELECT status, assigned_topic_id AS topic FROM tasks WHERE id = ?").get(id) as { status: string; topic: string | null };
const thread = (id: string) => (world.db.query("SELECT content FROM task_comments WHERE task_id = ?").all(id) as { content: string }[]).map((c) => c.content).join("\n");

describe("a delivery of no work", () => {
  test("goes back to the queue, and after the last round stops and says so", async () => {
    leftNothing = true;
    const id = working("Nothing gets done");
    for (let round = 0; round < 2; round++) {
      if (round) takenAgain(id);
      const refused = await deliver(id, NOT_DONE);
      expect([refused.status, refused.body.code]).toEqual([409, "review_work_not_done"]);
      expect(row(id)).toEqual({ status: "todo", topic: null });
    }
    takenAgain(id);
    expect((await deliver(id, NOT_DONE)).status).toBe(409);
    expect(row(id).status).toBe("backlog");
    expect(thread(id)).toContain("non riparte da sola"); // allow-italian: the note the person reads
  });

  test("an analysis with no commit is reviewed as before", async () => {
    leftNothing = true;
    const id = working("Only an analysis");
    expect((await deliver(id, ANALYSIS)).status).toBe(200);
    expect(row(id).status).toBe("review");
  });

  test("work that is on the branch is reviewed, whatever the text says", async () => {
    leftNothing = false;
    const id = working("Something was committed");
    expect((await deliver(id, NOT_DONE)).status).toBe(200);
    expect(row(id).status).toBe("review");
  });
});
