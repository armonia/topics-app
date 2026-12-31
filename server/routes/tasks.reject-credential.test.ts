/**
 * Who signs a reject, and whether it comes back to the assigned agent.
 * @covers KANBAN-113
 */
import { test, expect, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { createTaskService, projectIdForPath } from "../services/tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";
import { mintSessionToken, sessionHeaders } from "../../scripts/lib/bridge/session-token";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
const REPO = "/repo"; const PID = projectIdForPath(REPO);
let db: Database;
beforeEach(() => { db = freshDb(); db.run("CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT NOT NULL, role TEXT, content TEXT, timestamp TEXT, blocks TEXT)"); });
async function run(headers: Record<string,string>, body: any = {}) {
  const router = createTasksRouter(makeCtx(db, []), null as never, { listProjectDirs: () => [REPO] });
  const t = await (await call(router, "POST", `/api/boards/${PID}/tasks`, { text: "feature" }, { "X-Topics-Action-Origin": "interface" }))!.json();
  db.run("INSERT OR IGNORE INTO topics (id, session_key) VALUES ('tp1', 'topic:tp1')");
  db.run("INSERT OR IGNORE INTO topics (id, session_key) VALUES ('tp2', 'topic:tp2')");
  db.run("UPDATE tasks SET status = 'review', assigned_topic_id = 'tp1' WHERE id = ?", [t.id]);
  await call(router, "POST", `/api/boards/${PID}/tasks/${t.id}/review`, { decision: "reject", comment: "rifiuto", ...body }, headers);
  const row = db.prepare("SELECT author FROM task_comments WHERE task_id = ? AND content = 'rifiuto'").get(t.id) as any;
  const p = createTaskService(db).pendingReopen({ taskId: t.id });
  return { author: row?.author, pending: !!p };
}
const sessionToken = (k: string) => mintSessionToken(topicsHome(), k);
test("own session token", async () => { expect((await run({ ...sessionHeaders(sessionToken("topic:tp1"), "topic:tp1") })).pending).toBe(false); });
test("own session token + daemon", async () => { expect((await run({ ...sessionHeaders(sessionToken("topic:tp1"), "topic:tp1"), "X-Daemon-Token": "x" })).pending).toBe(false); });
test("own session token uppercase", async () => { expect((await run({ ...sessionHeaders(sessionToken("topic:tp1").toUpperCase(), "topic:tp1") })).pending).toBe(false); });
test("body spoof author/by", async () => { const r = await run({ ...sessionHeaders(sessionToken("topic:tp1"), "topic:tp1") }, { author: "user", by: "agent:tp2" }); expect(r.pending).toBe(false); });
test("tp2 token -> delivered", async () => { expect((await run({ ...sessionHeaders(sessionToken("topic:tp2"), "topic:tp2") })).pending).toBe(true); });
test("x-agent-token only (same agent)", async () => { expect((await run({ "x-agent-token": "k" })).pending).toBe(false); });
test("daemon only (same agent)", async () => { expect((await run({ "X-Daemon-Token": "k" })).pending).toBe(false); });
test("interface + agent token", async () => { await run({ "X-Topics-Action-Origin": "interface", "x-agent-token": "k" }); });
test("interface only = person", async () => { const r = await run({ "X-Topics-Action-Origin": "interface" }); expect(r.author).toBe("user"); expect(r.pending).toBe(true); });
