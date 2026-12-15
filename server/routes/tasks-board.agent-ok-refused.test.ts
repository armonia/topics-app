/**
 * An agent's "ok" on a card in review is refused, never read as feedback.
 * On 15/12 an "ok" typed from the browser panel was signed `agent:unknown`,
 * read as a correction, and sent 7 cards back to the agents (card 0f97cbaa).
 *
 * @covers KANBAN-153
 */
import { test, expect, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { projectIdForPath } from "../services/tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";

const REPO = "/repo";
const PID = projectIdForPath(REPO);
const INTERFACE = { "X-Topics-Action-Origin": "interface" };
let db: Database;

beforeEach(() => {
  db = freshDb();
  db.run("CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT NOT NULL, role TEXT, content TEXT, timestamp TEXT, blocks TEXT)");
});

async function cardIn(status: string) {
  const router = createTasksRouter(makeCtx(db, []), undefined, { listProjectDirs: () => [REPO] });
  const t = await (await call(router, "POST", `/api/boards/${PID}/tasks`, { text: "feature" }))!.json();
  db.run("UPDATE tasks SET status = ?, review_at = '2026-12-15T00:00:00.000Z' WHERE id = ?", [status, t.id]);
  return { router, id: t.id as string };
}
const statusOf = (id: string) => (db.prepare("SELECT status FROM tasks WHERE id = ?").get(id) as { status: string }).status;
const saved = (id: string, content: string) => !!db.prepare("SELECT 1 FROM task_comments WHERE task_id = ? AND content = ?").get(id, content);

const AGENTS = [
  { name: "unmarked loopback (the browser panel)", headers: {} },
  { name: "marker + agent credential", headers: { ...INTERFACE, "x-daemon-token": "abc" } },
  { name: "agent token", headers: { "x-agent-token": "abc" } },
] as const;

for (const a of AGENTS) {
  test(`${a.name}: "ok" on a card in review gets 409, is not saved, and the card stays in review`, async () => {
    const { router, id } = await cardIn("review");
    const res = await call(router, "POST", `/api/boards/${PID}/tasks/${id}/comments`, { content: "ok" }, a.headers);
    expect(res!.status).toBe(409);
    const body = await res!.json();
    expect(body.code).toBe("agent_cannot_approve");
    expect(body.error).toMatch(/Only a person/);
    expect(statusOf(id)).toBe("review");
    expect(saved(id, "ok")).toBe(false);
  });
}

test("the refusal holds for a quiet agent note too: nothing an agent writes is a person's yes", async () => {
  const { router, id } = await cardIn("review");
  const res = await call(router, "POST", `/api/boards/${PID}/tasks/${id}/comments`, { content: "va bene", quiet: true }, {});
  expect(res!.status).toBe(409);
  expect(statusOf(id)).toBe("review");
});

test("an agent's other words on a card in review are still saved as before", async () => {
  const { router, id } = await cardIn("review");
  const res = await call(router, "POST", `/api/boards/${PID}/tasks/${id}/comments`, { content: "ho rifatto il test, ora passa" }, {});
  expect(res!.status).toBeLessThan(300);
  expect(saved(id, "ho rifatto il test, ora passa")).toBe(true);
});

test("an agent's ok on a card that is not in review is an ordinary comment", async () => {
  const { router, id } = await cardIn("in_progress");
  const res = await call(router, "POST", `/api/boards/${PID}/tasks/${id}/comments`, { content: "ok" }, {});
  expect(res!.status).toBeLessThan(300);
  expect(saved(id, "ok")).toBe(true);
});

test("the person's ok on a card in review still lands the yes path, not a 409", async () => {
  const { router, id } = await cardIn("review");
  const res = await call(router, "POST", `/api/boards/${PID}/tasks/${id}/comments`, { content: "ok" }, INTERFACE);
  expect(res!.status).not.toBe(409);
  expect(saved(id, "ok")).toBe(true);
});

test("a card that runs on a paired node is refused the same: the route is on the primary", async () => {
  const { router, id } = await cardIn("review");
  db.run("INSERT OR IGNORE INTO machines (id) VALUES ('node-1')");
  db.run("UPDATE tasks SET machine_id = 'node-1' WHERE id = ?", [id]);
  const res = await call(router, "POST", `/api/boards/${PID}/tasks/${id}/comments`, { content: "ok" }, {});
  expect(res!.status).toBe(409);
  expect(statusOf(id)).toBe("review");
});
