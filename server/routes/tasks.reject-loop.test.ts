/**
 * Who rejected a card, read off the credential (`resolveRequestSigner`), and
 * who gets the rejection back after a restart (`pendingReopen`, KANBAN-113).
 * The assigned session's own reject must never come back to it: that was a loop.
 * @covers KANBAN-113
 */
import { test, expect, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { createTaskService, projectIdForPath } from "../services/tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";
import { mintSessionToken, SESSION_TOKEN_HEADER, sessionHeaders } from "../../scripts/lib/bridge/session-token";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { resolveRequestSigner } from "../lib/request-signer";

const REPO = "/repo";
const PID = projectIdForPath(REPO);
let db: Database;

beforeEach(() => {
  db = freshDb();
  db.run("CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT NOT NULL, role TEXT, content TEXT, timestamp TEXT, blocks TEXT)");
  db.run("INSERT INTO topics (id, session_key) VALUES ('tp1', 'topic:tp1'), ('tp2', 'topic:tp2')");
});

const tokenOf = (sessionKey: string) => mintSessionToken(topicsHome(), sessionKey);

async function rejectAs(headers: Record<string, string>): Promise<{ id: string; author: string }> {
  const router = createTasksRouter(makeCtx(db, []), null as never, { listProjectDirs: () => [REPO] });
  const t = await (await call(router, "POST", `/api/boards/${PID}/tasks`, { text: "feature" }, { "X-Topics-Action-Origin": "interface" }))!.json();
  db.run("UPDATE tasks SET status = 'review', assigned_topic_id = 'tp1' WHERE id = ?", [t.id]);
  // A body that names someone else must not move the signature.
  const res = await call(router, "POST", `/api/boards/${PID}/tasks/${t.id}/review`, { decision: "reject", comment: "rifai", createdBy: "agent:tp2", author: "agent:tp2" }, headers);
  expect(res!.status).toBeLessThan(300);
  const row = db.prepare("SELECT author FROM task_comments WHERE task_id = ? AND content = 'rifai'").get(t.id) as { author: string };
  return { id: t.id, author: row.author };
}

test("the assigned agent rejecting its own card does not get it back after a restart", async () => {
  const { id, author } = await rejectAs(sessionHeaders(tokenOf("topic:tp1"), "topic:tp1"));
  expect(author).toBe("agent:tp1");
  expect(createTaskService(db).pendingReopen({ taskId: id })).toBeNull();
});

test("a person's reject reaches the assigned agent", async () => {
  const { id, author } = await rejectAs({ "X-Topics-Action-Origin": "interface" });
  expect(author).toBe("user");
  expect(createTaskService(db).pendingReopen({ taskId: id })?.text).toBe("rifai");
});

test("another agent's reject reaches the assigned agent, signed with the id from its token", async () => {
  const { id, author } = await rejectAs(sessionHeaders(tokenOf("topic:tp2"), "topic:tp2"));
  expect(author).toBe("agent:tp2");
  expect(createTaskService(db).pendingReopen({ taskId: id })?.text).toBe("rifai");
});

test("an unknown script's reject is agent:unknown and reaches the assigned agent", async () => {
  const { id, author } = await rejectAs({});
  expect(author).toBe("agent:unknown");
  expect(createTaskService(db).pendingReopen({ taskId: id })?.text).toBe("rifai");
});

test("a credential that names no session is agent:unidentified, even with the interface mark", () => {
  const req = (h: Record<string, string>) => new Request("http://x/", { headers: h });
  expect(resolveRequestSigner(req({ "X-Topics-Action-Origin": "interface", Authorization: "Bearer tok-of-tp1" }), db).author).toBe("agent:unidentified");
  expect(resolveRequestSigner(req({ "X-Topics-Action-Origin": "interface", [SESSION_TOKEN_HEADER]: "f".repeat(64) }), db).author).toBe("agent:unidentified");
  expect(resolveRequestSigner(req({ "X-Topics-Action-Origin": "interface" }), db)).toEqual({ kind: "human", author: "user" });
});

test("a session token speaks for its session only together with its own key", () => {
  const req = (h: Record<string, string>) => new Request("http://x/", { headers: h });
  expect(resolveRequestSigner(req(sessionHeaders(tokenOf("topic:tp1"), "topic:tp1")), db).author).toBe("agent:tp1");
  expect(resolveRequestSigner(req(sessionHeaders(tokenOf("topic:tp1").toUpperCase(), "topic:tp1")), db).author).toBe("agent:tp1");
  // tp1's token presented under tp2's key: one HMAC, no match.
  expect(resolveRequestSigner(req(sessionHeaders(tokenOf("topic:tp1"), "topic:tp2")), db).author).toBe("agent:unidentified");
  // The token alone, without its key, proves an agent and not which one.
  expect(resolveRequestSigner(req({ [SESSION_TOKEN_HEADER]: tokenOf("topic:tp1") }), db).author).toBe("agent:unidentified");
});

test("an unknown token costs one HMAC and no query, however many topics exist", () => {
  const insert = db.prepare("INSERT INTO topics (id, session_key) VALUES (?, ?)");
  for (let i = 0; i < 2000; i++) insert.run(`bulk${i}`, `topic:bulk${i}`);
  const queries: string[] = [];
  const real = db.prepare.bind(db);
  (db as { prepare: unknown }).prepare = (sql: string) => { queries.push(sql); return real(sql); };
  const req = new Request("http://x/", { headers: sessionHeaders("e".repeat(64), "topic:tp1") });
  expect(resolveRequestSigner(req, db).author).toBe("agent:unidentified");
  expect(queries).toEqual([]);
  resolveRequestSigner(new Request("http://x/", { headers: sessionHeaders(tokenOf("topic:tp1"), "topic:tp1") }), db);
  expect(queries).toEqual(["SELECT id FROM topics WHERE session_key = ? LIMIT 1"]);
});

/**
 * Authors already in the database, written before the one shape existed:
 * `agent:<x>` and `agent: x` are the same speaker as `agent:x`; a bare `agent`
 * names nobody and may be the assigned session itself, so it is not delivered.
 */
for (const [stored, delivered] of [
  ["agent", false],
  ["agent: tp1", false],
  ["Agent:tp1", false],
  ["agent:tp1", false],
  ["agent:tp2", true],
  ["agent: tp2", true],
  ["agent:unknown", true],
  ["agent:unidentified", false],
] as const) {
  test(`legacy author «${stored}» is ${delivered ? "" : "not "}delivered to tp1`, () => {
    const svc = createTaskService(db);
    const t = svc.create({ projectId: PID, text: "f", status: "in_progress" });
    db.run("UPDATE tasks SET assigned_topic_id = 'tp1' WHERE id = ?", [t.id]);
    const c = svc.addComment({ taskId: t.id, author: "x", content: "rifaccio" });
    db.run("UPDATE task_comments SET author = ? WHERE id = ?", [stored, c.id]);
    db.run("UPDATE tasks SET reopened_actor = 'agent', reopened_at = ? WHERE id = ?", [new Date().toISOString(), t.id]);
    expect(svc.pendingReopen({ taskId: t.id }) !== null).toBe(delivered);
  });
}

test("a new write in any agent spelling is stored in the one shape", () => {
  const svc = createTaskService(db);
  const t = svc.create({ projectId: PID, text: "f", status: "in_progress" });
  expect(svc.addComment({ taskId: t.id, author: " Agent: tp 1", content: "a" }).author).toBe("agent:tp1");
  expect(svc.addComment({ taskId: t.id, author: "agent:", content: "b" }).author).toBe("agent:unknown");
});
