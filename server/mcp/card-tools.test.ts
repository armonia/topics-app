/**
 * The card tools an agent reads and judges cards with, run against the real tasks router.
 *
 * @covers KANBAN-SHORT-TASK-ID-01
 * @covers KANBAN-LIST-TASKS-01
 * @covers KANBAN-REVIEW-TOOL-01
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "../routes/tasks";
import { call, freshDb, makeCtx, rawCall, withOwnSessionToken } from "../routes/tasks-test-support";
import { issueSessionTokenFile } from "../lib/session-token";
import { topicsHome } from "../services/daemon-state";
import { decideGrant } from "../lib/tool-grants";
import { LAND_ACTION_LABEL } from "../../shared/board-parking";
import { callCommentTask, callGetTask, callListTasks, callUpdateTask } from "./board-tools";
import { callReviewTask } from "./review-tools";
import { LIST_TASKS_MAX_CHARS } from "./task-list-lines";
import { isToolAllowedForProfile, toolsForProfile } from "./topics-mcp-server";

const ARGS = { baseUrl: "http://x", sessionKey: "s1" };
let db: Database;
let router: ReturnType<typeof createTasksRouter>;
/** Every request the tools sent, as `METHOD path body`. */
let sent: string[];

/** The tool's fetch, answered by the router with this session's own token. */
const bridge = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url));
  const method = init?.method ?? "GET";
  sent.push(`${method} ${u.pathname} ${init?.body ?? ""}`.trim());
  const own = u.pathname.startsWith("/api/sessions/") ? withOwnSessionToken(u.pathname, init?.headers) : init?.headers;
  return rawCall(router, method, u.pathname + u.search, init?.body ? JSON.parse(String(init.body)) : undefined, own);
}) as typeof fetch;

beforeEach(() => {
  db = freshDb();
  db.run("INSERT INTO topics (id, name, session_key) VALUES ('top-s1', 'topic-one', 's1')");
  db.run("INSERT INTO machines (id) VALUES ('pc-studio')");
  router = createTasksRouter(makeCtx(db, []));
  sent = [];
});

async function card(text: string, set: Record<string, string | null> = {}): Promise<{ id: string; projectId: string }> {
  const made = await (await call(router, "POST", "/api/sessions/s1/tasks", { text }))!.json();
  for (const [column, value] of Object.entries(set)) db.run(`UPDATE tasks SET ${column} = ? WHERE id = ?`, [value, made.id]);
  return made;
}
const column = (id: string, name: string) => (db.prepare(`SELECT ${name} AS v FROM tasks WHERE id = ?`).get(id) as { v: string | null }).v;
const comments = (id: string) => db.prepare("SELECT author, content FROM task_comments WHERE task_id = ? AND kind = 'comment' ORDER BY rowid").all(id) as { author: string; content: string }[];

/** Gives `b` an id that starts like `a`'s. */
function collide(a: string, b: string): string {
  const twin = `${a.slice(0, 8)}-0000-4000-8000-000000000000`;
  db.run("UPDATE tasks SET id = ? WHERE id = ?", [twin, b]);
  return twin;
}

describe("short ids in get_task, update_task and comment_task", () => {
  test("found: each tool acts on the card the 8 characters name, and the answer says its title", async () => {
    const { id } = await card("Short id target");
    const short = id.slice(0, 8);
    expect(await callGetTask(ARGS, { task_id: short }, bridge)).toContain(`Short id target (id=${id}`);
    expect(await callUpdateTask(ARGS, { task_id: short, priority: 2 }, bridge)).toBe(`task ${short} → backlog «Short id target»`);
    expect(Number(column(id, "priority"))).toBe(2);
    expect(await callCommentTask(ARGS, { task_id: short, content: "seen" }, bridge)).toContain(`commented on ${short} «Short id target»`);
    expect(comments(id).map((c) => c.content)).toEqual(["seen"]);
  });

  test("ambiguous: every tool refuses and lists the candidates, and nothing is written", async () => {
    const a = await card("Billing export");
    const b = await card("Onboarding wizard");
    const twin = collide(a.id, b.id);
    const short = a.id.slice(0, 8);
    for (const run of [
      () => callGetTask(ARGS, { task_id: short }, bridge),
      () => callUpdateTask(ARGS, { task_id: short, priority: 2 }, bridge),
      () => callCommentTask(ARGS, { task_id: short, content: "which?" }, bridge),
    ]) {
      const error = await run().then(() => "", (e: Error) => e.message);
      expect(error).toContain("HTTP 409");
      expect(error).toContain(`${a.id} [backlog] «Billing export»`);
      expect(error).toContain(`${twin} [backlog] «Onboarding wizard»`);
    }
    expect(comments(a.id)).toEqual([]);
  });

  test("unknown: 404 from all three", async () => {
    for (const run of [
      () => callGetTask(ARGS, { task_id: "deadbeef" }, bridge),
      () => callUpdateTask(ARGS, { task_id: "deadbeef", priority: 2 }, bridge),
      () => callCommentTask(ARGS, { task_id: "deadbeef", content: "?" }, bridge),
    ]) {
      await expect(run()).rejects.toThrow(/HTTP 404|not found/i);
    }
  });
});

describe("list_tasks", () => {
  test("300 cards with long titles and descriptions stay under 10,000 characters", async () => {
    for (let i = 0; i < 300; i++) {
      await card(`Card ${i} ${"with a very long title ".repeat(6)}`, { description: "d".repeat(2_000), status: i < 3 ? "review" : "backlog" });
    }
    const text = await callListTasks(ARGS, {}, bridge);
    expect(LIST_TASKS_MAX_CHARS).toBeLessThan(10_000);
    expect(text.length).toBeLessThan(LIST_TASKS_MAX_CHARS);
    const lines = text.split("\n");
    // Review first, so the cut never hides what waits for a verdict.
    expect(lines.slice(0, 3).every((line) => /^[0-9a-f]{8} \[review\] Card [012] /.test(line))).toBe(true);
    expect(lines.at(-1)).toMatch(/^… \d+ more not shown \(300 in all: .*backlog 297.*\)/);
    expect((await callListTasks(ARGS, { status: "review" }, bridge)).split("\n")).toHaveLength(3);
  });

  test("a row says id, status, title, machine and why it waits; query filters on title and description", async () => {
    const blocker = await card("The blocker");
    const held = await card("Held card", { status: "todo", blocked_by_task_id: blocker.id, machine_id: "pc-studio" });
    await card("Another", { description: "mentions the export button" });
    const rows = await callListTasks(ARGS, { query: "held" }, bridge);
    expect(rows).toBe(`${held.id.slice(0, 8)} [todo] Held card @pc-studio (waits for ${blocker.id.slice(0, 8)} «The blocker»)`);
    expect(await callListTasks(ARGS, { query: "EXPORT button" }, bridge)).toContain("] Another");
    expect(await callListTasks(ARGS, { query: "nowhere" }, bridge)).toBe("No tasks match 'nowhere'.");
  });
});

describe("review_task", () => {
  const inReview = (text: string, more: Record<string, string | null> = {}) => card(text, { status: "review", ...more });

  test("merge on a card without code: the board's approve, signed as this session, with the reason on the card", async () => {
    const { id } = await inReview("Measure only");
    const out = await callReviewTask(ARGS, { task_id: id.slice(0, 8), decision: "merge", reason: "the numbers hold" }, bridge);
    expect(out).toBe(`reviewed ${id.slice(0, 8)} «Measure only»: approved → done`);
    expect(column(id, "status")).toBe("done");
    expect(column(id, "done_actor")).toBe("agent");
    // The test bridge adds a session token on session routes only, so this board call is signed like a bare one.
    expect(comments(id)).toEqual([{ author: "agent:unknown", content: "the numbers hold" }]);
    expect(sent.at(-1)).toContain(`POST /api/boards/`);
    expect(sent.at(-1)).not.toContain("force");
  });

  test("with the bridge's session credentials the verdict is signed as that chat", async () => {
    const { id } = await inReview("Signed");
    issueSessionTokenFile(topicsHome(), "s1");
    await callReviewTask({ ...ARGS, topicsHome: topicsHome() }, { task_id: id, decision: "merge", reason: "seen" }, bridge);
    expect(comments(id)).toEqual([{ author: "agent:top-s1", content: "seen" }]);
  });

  test("merge on a card with code presses the board's land button: it stays in review until main confirms", async () => {
    const { id } = await inReview("Has code", { delivery_branch: "topics/x", delivery_commit: "abc123", assigned_topic_id: "top-s1", delivery_files_changed: "2" });
    const out = await callReviewTask(ARGS, { task_id: id, decision: "merge" }, bridge);
    expect(sent.at(-1)).toContain(JSON.stringify({ decision: "approve", comment: LAND_ACTION_LABEL }));
    expect(out).toContain("merge queued");
    expect(column(id, "status")).not.toBe("done");
  });

  test("a card in review on another board is judged by its short id too", async () => {
    const made = await (await call(router, "POST", "/api/sessions/s2/tasks", { text: "Other board" }))!.json();
    db.run("UPDATE tasks SET status = 'review' WHERE id = ?", [made.id]);
    expect(await callReviewTask(ARGS, { task_id: made.id.slice(0, 8), decision: "merge" }, bridge)).toContain("approved → done");
    expect(column(made.id, "status")).toBe("done");
  });

  test("send_back returns the card with the reason", async () => {
    const { id } = await inReview("Needs work");
    const out = await callReviewTask(ARGS, { task_id: id.slice(0, 8), decision: "send_back", reason: "the border is wrong" }, bridge);
    expect(out).toContain("sent back");
    expect(column(id, "status")).not.toBe("review");
    expect(comments(id).map((c) => c.content)).toContain("the border is wrong");
  });

  test("refused: the person's sight-ok is missing", async () => {
    // The brief's own words are what the gate reads ("needs the sight-ok").
    const { id } = await inReview("Change the button colour", { description: "serve l'ok a vista" });
    const held = await callReviewTask(ARGS, { task_id: id, decision: "merge" }, bridge).then((ok) => ok, (e: Error) => e.message);
    expect(held).toContain("HTTP 409");
    expect(column(id, "status")).toBe("review");
    expect(comments(id)).toEqual([]);
  });

  test("refused: red checks, and no force to get past them", async () => {
    const { id } = await inReview("Red one", { checks_state: "fail", checks_json: JSON.stringify([{ name: "unit", cmd: "x", ok: false, code: 1, ms: 1, timedOut: false, tail: "boom" }]) });
    await expect(callReviewTask(ARGS, { task_id: id, decision: "merge", reason: "go" }, bridge)).rejects.toThrow("HTTP 409");
    expect(column(id, "status")).toBe("review");
    expect(comments(id)).toEqual([]);
  });

  test("refused: a session token that is not this session's cannot read the card to judge it", async () => {
    const { id } = await inReview("Guarded");
    const forged = (async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      return rawCall(router, init?.method ?? "GET", u.pathname, undefined, { "X-Topics-Session-Token": "forged", "X-Topics-Session-Key": "s1" });
    }) as typeof fetch;
    await expect(callReviewTask(ARGS, { task_id: id, decision: "merge" }, forged)).rejects.toThrow("HTTP 403");
    expect(column(id, "status")).toBe("review");
  });

  test("refused: a card not in review, a reason that is a board button, an ambiguous or unknown id", async () => {
    const idle = await card("Not delivered");
    await expect(callReviewTask(ARGS, { task_id: idle.id, decision: "merge" }, bridge)).rejects.toThrow("not in review");
    const a = await inReview("First");
    await expect(callReviewTask(ARGS, { task_id: a.id, decision: "send_back", reason: LAND_ACTION_LABEL }, bridge)).rejects.toThrow("board button");
    await expect(callReviewTask(ARGS, { task_id: a.id, decision: "send_back" }, bridge)).rejects.toThrow("'reason' is required");
    const b = await inReview("Second");
    collide(a.id, b.id);
    await expect(callReviewTask(ARGS, { task_id: a.id.slice(0, 8), decision: "merge" }, bridge)).rejects.toThrow("ambiguous");
    await expect(callReviewTask(ARGS, { task_id: "deadbeef", decision: "merge" }, bridge)).rejects.toThrow("no card deadbeef");
    expect(column(a.id, "status")).toBe("review");
  });

  test("no new permission: not for a card's own agent or the coordinator, and the chat that asks still asks", () => {
    for (const profile of ["dispatch", "codex-dispatch", "global-orchestrator"]) {
      expect(isToolAllowedForProfile(profile, "review_task")).toBe(false);
      expect(toolsForProfile(profile).map((t) => t.name)).not.toContain("review_task");
    }
    expect(isToolAllowedForProfile(undefined, "review_task")).toBe(true);
    expect(decideGrant({ toolName: "mcp__topics__review_task", patterns: [] })).toBe("ask");
    expect(decideGrant({ toolName: "mcp__topics__comment_task", patterns: [] })).toBe("allow");
    expect(decideGrant({ toolName: "mcp__topics__review_task", patterns: ["mcp__topics__review_task"] })).toBe("allow");
  });
});
