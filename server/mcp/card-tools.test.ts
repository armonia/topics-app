/**
 * The card tools an agent reads and judges cards with, run against the real tasks router.
 *
 * @covers KANBAN-SHORT-TASK-ID-01
 * @covers KANBAN-LIST-TASKS-01
 * @covers KANBAN-REVIEW-TOOL-01
 * @covers KANBAN-ARCHIVED-CARD-01
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createCloseStateRouter } from "../routes/close-state";
import { createTasksRouter } from "../routes/tasks";
import { parseDeclaration, type CloseStates } from "../close-state/service";
import { call, freshDb, makeCtx, rawCall, withOwnSessionToken } from "../routes/tasks-test-support";
import { issueSessionTokenFile } from "../../scripts/lib/bridge/session-token";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { decideGrant } from "../lib/tool-grants";
import { LAND_ACTION_LABEL } from "../../shared/board-parking";
import {
  callCommentGlobalTask, callCommentTask, callCreateTask, callGetGlobalTask, callGetTask, callLabelTask, callListTasks, callUpdateGlobalTask,
  callUpdateTask, callWaitForCondition, callHandCardToPerson, callWaitForMail,
} from "./board-tools";
import { TOOLS } from "./tool-catalog";
import { callReviewTask } from "./review-tools";
import { callDeclareCloseState } from "./close-state-tools";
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
  const own = /^\/api\/(sessions|orchestrator-sessions)\//.test(u.pathname) ? withOwnSessionToken(u.pathname, init?.headers) : init?.headers;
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

describe("every tool argument that names a card takes the short id", () => {
  const ORCHESTRATOR = { baseUrl: "http://x", sessionKey: "coord" };
  type Case = () => Promise<void>;
  let ctx: ReturnType<typeof makeCtx>;

  beforeEach(() => {
    db.run("INSERT INTO topics (id, name, session_key, provider) VALUES ('top-coord', 'coordinator', 'coord', 'codex')");
    db.run("INSERT INTO global_orchestrator_sessions (scope, topic_id, created_at, updated_at) VALUES ('global', 'top-coord', 'now', 'now')");
    ctx = makeCtx(db, []);
    const waits = { create: () => ({ wait: { id: "w1", matchedMessageId: "m1" }, matched: true }) };
    router = createTasksRouter(ctx, undefined, { mailWaits: () => waits } as never);
  });

  const target = async (set: Record<string, string | null> = {}) => {
    const { id } = await card("The named card", set);
    return { id, short: id.slice(0, 8) };
  };

  /** One case per `tool.argument`: the call succeeds with the short id and reaches that card. */
  const CASES: Record<string, Case> = {
    "create_task.parent_task_id": async () => {
      const t = await target();
      await callCreateTask(ARGS, { text: "A step", parent_task_id: t.short }, bridge);
      expect(db.prepare("SELECT parent_task_id AS v FROM tasks WHERE text = 'A step'").get()).toEqual({ v: t.id });
    },
    "create_task.blocked_by_task_id": async () => {
      const t = await target();
      await callCreateTask(ARGS, { text: "Later", blocked_by_task_id: t.short }, bridge);
      expect(db.prepare("SELECT blocked_by_task_id AS v FROM tasks WHERE text = 'Later'").get()).toEqual({ v: t.id });
    },
    "get_task.task_id": async () => {
      const t = await target();
      expect(await callGetTask(ARGS, { task_id: t.short }, bridge)).toContain(`id=${t.id}`);
    },
    "update_task.task_id": async () => {
      const t = await target();
      await callUpdateTask(ARGS, { task_id: t.short, priority: 3 }, bridge);
      expect(Number(column(t.id, "priority"))).toBe(3);
    },
    "update_task.blocked_by_task_id": async () => {
      const t = await target();
      const waiting = await card("Waiting card");
      await callUpdateTask(ARGS, { task_id: waiting.id, blocked_by_task_id: t.short }, bridge);
      expect(column(waiting.id, "blocked_by_task_id")).toBe(t.id);
    },
    "label_task.task_id": async () => {
      const t = await target();
      await callLabelTask(ARGS, { task_id: t.short, labels: ["bugfix"] }, bridge);
      expect(db.prepare("SELECT label FROM task_labels WHERE task_id = ?").all(t.id)).toEqual([{ label: "bugfix" }]);
    },
    "comment_task.task_id": async () => {
      const t = await target();
      await callCommentTask(ARGS, { task_id: t.short, content: "noted" }, bridge);
      expect(comments(t.id).map((c) => c.content)).toEqual(["noted"]);
    },
    "hand_card_to_person.task_id": async () => {
      const t = await target();
      await callHandCardToPerson(ARGS, { task_id: t.short, quote: "I'll do this one" }, bridge);
      expect(db.prepare("SELECT card_id FROM card_holds").all()).toEqual([{ card_id: t.id }]);
    },
    "wait_for_condition.task_id": async () => {
      const t = await target();
      await callWaitForCondition(ARGS, { task_id: t.short, reason: "the service is down", minutes: 5 }, bridge);
      expect(column(t.id, "dispatch_deferred_until")).not.toBeNull();
    },
    "wait_for_condition.until_task_id": async () => {
      const t = await target();
      const waiting = await card("Waiting card");
      await callWaitForCondition(ARGS, { task_id: waiting.id, reason: "after that one", until_task_id: t.short }, bridge);
      expect(column(waiting.id, "blocked_by_task_id")).toBe(t.id);
    },
    "wait_for_mail.task_id": async () => {
      const t = await target();
      await callWaitForMail(ARGS, { mailbox: "a@b.c", from: "d@e.f", expires_in_minutes: 5, task_id: t.short }, bridge);
      expect(sent.at(-1)).toContain("/mail-waits");
    },
    "review_task.task_id": async () => {
      const t = await target({ status: "review" });
      await callReviewTask(ARGS, { task_id: t.short, decision: "merge" }, bridge);
      expect(column(t.id, "status")).toBe("done");
    },
    "get_global_task.task_id": async () => {
      const t = await target();
      expect(await callGetGlobalTask(ORCHESTRATOR, { task_id: t.short }, bridge)).toContain(`id=${t.id}`);
    },
    "update_global_task.task_id": async () => {
      const t = await target();
      await callUpdateGlobalTask(ORCHESTRATOR, { task_id: t.short, priority: 3 }, bridge);
      expect(Number(column(t.id, "priority"))).toBe(3);
    },
    "comment_global_task.task_id": async () => {
      const t = await target();
      await callCommentGlobalTask(ORCHESTRATOR, { task_id: t.short, content: "from above" }, bridge);
      expect(comments(t.id).map((c) => c.content)).toEqual(["from above"]);
    },
    "ask_user_question.approve_task_ids": async () => {
      const t = await target({ status: "review" });
      expect(ctx.approvableCards!("s1", [t.short])).toEqual([{ taskId: t.short, verdict: "approvable", title: "The named card" }]);
    },
    "declare_close_state.task_id": async () => {
      const t = await target();
      const declared: Array<string | undefined> = [];
      router = createCloseStateRouter(ctx, {
        declare: (_session: string, body: Record<string, unknown> | null) => {
          const { waits } = parseDeclaration(db, body, new Date());
          declared.push(...waits.map((w) => w.taskId));
          return { phase: "waiting", waits, handoff: null };
        },
      } as unknown as CloseStates);
      await callDeclareCloseState(ARGS, { state: "waiting", reason: "the card", waits: [{ kind: "card", task_id: t.short }] }, bridge);
      expect(declared).toEqual([t.id]);
    },
  };

  /** Every `tool.argument` of the catalog whose name says it carries a card id. */
  function cardArguments(): string[] {
    const found: string[] = [];
    const walk = (tool: string, schema: unknown) => {
      if (!schema || typeof schema !== "object") return;
      const { properties, items } = schema as { properties?: Record<string, unknown>; items?: unknown };
      for (const [name, child] of Object.entries(properties ?? {})) {
        if (/(task|card)_?ids?$/i.test(name)) found.push(`${tool}.${name}`);
        walk(tool, child);
      }
      walk(tool, items);
    };
    for (const tool of TOOLS) walk(tool.name, tool.inputSchema);
    return found;
  }

  test("a tool that takes a card id and has no case here fails", () => {
    expect(cardArguments().sort()).toEqual(Object.keys(CASES).sort());
  });

  for (const [name, run] of Object.entries(CASES)) test(name, run);

  test("an ambiguous short id in an argument writes nothing and lists the candidates", async () => {
    const a = await card("Billing export");
    const b = await card("Onboarding wizard");
    const twin = collide(a.id, b.id);
    await expect(callCreateTask(ARGS, { text: "Orphan step", parent_task_id: a.id.slice(0, 8) }, bridge)).rejects.toThrow(twin);
    expect(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE text = 'Orphan step'").get()).toEqual({ n: 0 });
  });
});

describe("an archived card", () => {
  async function merged() {
    const gone = await card("Folded card", { status: "review" });
    const kept = await card("Surviving card");
    await call(router, "POST", `/api/boards/${gone.projectId}/tasks/${gone.id}/merge`, { intoTaskId: kept.id });
    expect(column(gone.id, "archived") as unknown).toBe(1);
    return { gone, into: `merged into card ${kept.id.slice(0, 8)} «Surviving card»` };
  }

  test("get_task says it is archived and which card it was merged into", async () => {
    const { gone, into } = await merged();
    expect(await callGetTask(ARGS, { task_id: gone.id.slice(0, 8) }, bridge)).toContain(`ARCHIVED: this card is off the board (archived, ${into})`);
  });

  test("update_task, wait_for_condition and review_task refuse it and change nothing", async () => {
    const { gone, into } = await merged();
    const before = db.prepare("SELECT status, priority, dispatch_deferred_until FROM tasks WHERE id = ?").get(gone.id);
    for (const run of [
      () => callUpdateTask(ARGS, { task_id: gone.id, status: "todo" }, bridge),
      () => callWaitForCondition(ARGS, { task_id: gone.id, reason: "later" }, bridge),
      () => callReviewTask(ARGS, { task_id: gone.id, decision: "merge" }, bridge),
      () => callReviewTask(ARGS, { task_id: gone.id, decision: "send_back", reason: "redo it" }, bridge),
    ]) {
      const error = await run().then((ok) => ok, (e: Error) => e.message);
      expect(error).toContain("HTTP 409");
      expect(error).toContain(into);
    }
    expect(db.prepare("SELECT status, priority, dispatch_deferred_until FROM tasks WHERE id = ?").get(gone.id)).toEqual(before);
  });

  test("archived without a merge: refused too, with no card to point at", async () => {
    const { id } = await card("Dropped", { status: "review" });
    db.run("UPDATE tasks SET archived = 1 WHERE id = ?", [id]);
    await expect(callUpdateTask(ARGS, { task_id: id, priority: 3 }, bridge)).rejects.toThrow("«Dropped» is archived: it is off the board");
  });
});
