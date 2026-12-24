/**
 * Who opened a card, from where, and the agent-card contract (card a7ba2d05):
 * every door lets an incomplete agent card be born, flagged; the chat it came
 * from is display only and grants nothing.
 * @covers KANBAN-05
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { projectIdForPath } from "../services/tasks";
import { createTasksRouter } from "./tasks";
import { call, freshDb, makeCtx, rawCall, withOwnSessionToken } from "./tasks-test-support";

// The channel place is read from the channel bridge's database: on a machine that has
// one, a test chat named like a real thread would get its real place. Point it nowhere.
process.env.JARVIS_CHANNELS_DB = "/nonexistent/channels.sqlite";

const GLOBAL_TOPIC_ID = "global-orchestrator-topic";
const GLOBAL_KEY = "topic:global-orchestrator";
const LONG = "A description with enough context to finish the card on its own.";
// A board that exists: a create on a name no project has is refused.
const BOARD = projectIdForPath("/proj/one");

function topic(db: Database, id: string, name: string, key = `sk-${id}`): void {
  db.run("INSERT INTO topics (id, name, session_key, provider) VALUES (?, ?, ?, 'codex')", [id, name, key]);
}

describe("card origin and agent-card contract", () => {
  let db: Database;
  let router: ReturnType<typeof createTasksRouter>;
  beforeEach(() => {
    db = freshDb();
    topic(db, "top-s1", "Riunione clienti");
    topic(db, "victim", "Victim chat");
    topic(db, GLOBAL_TOPIC_ID, "Coordinator", GLOBAL_KEY);
    db.run(
      "INSERT INTO global_orchestrator_sessions (scope, topic_id, created_at, updated_at) VALUES ('global', ?, 'x', 'x')",
      [GLOBAL_TOPIC_ID],
    );
    router = createTasksRouter(makeCtx(db, [], {
      sv: { projectPath: "/proj/one", name: "sv", topicId: "victim" },
      [GLOBAL_KEY]: { projectPath: "/proj/one", name: "coordinator", topicId: GLOBAL_TOPIC_ID },
    }), undefined, { listProjectDirs: () => ["/proj/one", "/proj/two"] });
  });

  // A session door is called by that session's own bridge, so it carries the
  // session token (`lib/session-token.ts`); board doors are left as given.
  const post = async (path: string, body: unknown, headers?: HeadersInit) => {
    // These tests are about origin and the card contract, not about the ceiling on
    // automatic cards: a board POST declares a product defect so the gate lets it through.
    const gated = /^\/api\/boards\/[^/]+\/tasks$/.test(path) && body && typeof body === "object" ? { kind: "product", ...(body as object) } : body;
    const res = (await rawCall(router, "POST", path, gated, withOwnSessionToken(path, headers)))!;
    return { status: res.status, body: await res.json() };
  };

  test("raw POSTs the automations send are accepted (no 400): only text, source, parentTaskId, _auto", async () => {
    const bare = await post(`/api/boards/${BOARD}/tasks`, { text: "board-card style" });
    expect(bare.status).toBe(201);
    expect(bare.body.createdBy).toBe("agent:api");
    expect(bare.body.createdMissing).toEqual(["context", "bar", "source"]);

    const described = await post(`/api/boards/${BOARD}/tasks`, { text: "sync style", description: LONG, source: "task-sync", createdBy: "agent:sync" });
    expect(described.status).toBe(201);
    expect(described.body.createdSource).toBe("task-sync");
    expect(described.body.createdMissing).toEqual(["bar"]);

    const step = await post(`/api/boards/${BOARD}/tasks`, { text: "a step", parentTaskId: bare.body.id });
    expect(step.status).toBe(201);
    expect(step.body.createdMissing).toContain("context");

    const auto = await post("/api/boards/_auto/tasks", { text: "no project at all" });
    expect(auto.status).toBe(201);
    expect(auto.body.createdMissing).toContain("directory");
  });

  test("a creator can set the per-card auto-merge intent at birth, on the session door", async () => {
    const yes = await post("/api/sessions/s1/tasks", { text: "from a chat", autoMergeIntent: "yes" });
    expect(yes.status).toBe(400);
    expect(yes.body.code).toBe("auto_merge_yes_is_human");
    const no = await post("/api/sessions/s1/tasks", { text: "other chat card", auto_merge_intent: "no" });
    expect(no.body.autoMergeIntent).toBe("no");
    const plain = await post("/api/sessions/s1/tasks", { text: "default one", autoMergeIntent: "bogus" });
    expect(plain.body.autoMergeIntent).toBe("board");
  });

  test("the board door takes the per-card intent at birth, yes included", async () => {
    const yes = await post(`/api/boards/${BOARD}/tasks`, { text: "person card yes", autoMergeIntent: "yes" });
    expect(yes.body.autoMergeIntent).toBe("yes");
    const no = await post(`/api/boards/${BOARD}/tasks`, { text: "person card no", auto_merge_intent: "no" });
    expect(no.body.autoMergeIntent).toBe("no");
    const bogus = await post(`/api/boards/${BOARD}/tasks`, { text: "person card plain", autoMergeIntent: "maybe" });
    expect(bogus.body.autoMergeIntent).toBe("board");
  });

  test("board settings refuse an empty github-ci job and too many checks", async () => {
    const empty = await call(router, "PATCH", `/api/boards/${BOARD}/settings`, { reviewChecks: [{ name: "ci", cmd: "github-ci:" }] });
    expect(empty!.status).toBe(400);
    expect((await empty!.json()).code).toBe("review_checks_empty_ci_job");
    const many = await call(router, "PATCH", `/api/boards/${BOARD}/settings`, { reviewChecks: Array.from({ length: 40 }, (_, i) => ({ name: `c${i}`, cmd: "true" })) });
    expect(many!.status).toBe(400);
    expect((await many!.json()).code).toBe("review_checks_too_many");
  });

  test("an incomplete agent card is a label on the card, never a system comment", async () => {
    const t = await post(`/api/boards/${BOARD}/tasks`, { text: "bare" });
    const got = await (await call(router, "GET", `/api/boards/${BOARD}/tasks/${t.body.id}`))!.json();
    expect(got.comments.filter((c: any) => c.author === "system")).toEqual([]);
    expect(got.task.createdMissing).toContain("bar");
  });

  test("a complete agent card is not flagged, and a human card never is", async () => {
    const ok = await post(`/api/boards/${BOARD}/tasks`, { text: "full", description: LONG, bar: "bun test x", source: "chat:abc" });
    expect(ok.body.createdMissing).toBeUndefined();
    expect(ok.body.bar).toBe("bun test x");
    const mine = await post(`/api/boards/${BOARD}/tasks`, { text: "mine" }, { "X-Topics-Action-Origin": "interface" });
    expect(mine.body.createdBy).toBe("human");
    expect(mine.body.createdMissing).toBeUndefined();
  });

  test("the flag shrinks as the card is completed, and survives a comment", async () => {
    const t = await post(`/api/boards/${BOARD}/tasks`, { text: "bare" });
    await call(router, "POST", `/api/boards/${BOARD}/tasks/${t.body.id}/comments`, { content: "just a note" });
    let got = await (await call(router, "GET", `/api/boards/${BOARD}/tasks/${t.body.id}`))!.json();
    expect(got.task.createdMissing).toEqual(["context", "bar", "source"]);
    await call(router, "PATCH", `/api/boards/${BOARD}/tasks/${t.body.id}`, { description: LONG, bar: "bun test" });
    got = await (await call(router, "GET", `/api/boards/${BOARD}/tasks/${t.body.id}`))!.json();
    expect(got.task.createdMissing).toEqual(["source"]);
  });

  // Measured 08/11: 15 grouping parents born in backlog to hold 52 cards, each
  // with "Incomplete card" in its thread. A container has nothing to finish.
  describe("a never-worked backlog parent with children is a container, not a work card", () => {
    const groupingParent = async () => (await post(`/api/boards/${BOARD}/tasks`, { text: "madre", description: LONG, status: "backlog" })).body;
    const thread = async (id: string) => (await (await call(router, "GET", `/api/boards/${BOARD}/tasks/${id}`))!.json());
    const notices = (got: any) => got.comments.filter((c: any) => c.author === "system" && c.content.startsWith("Incomplete card"));

    test("a child born under it drops the flag and the notice; the child keeps its own", async () => {
      const m = await groupingParent();
      expect((await thread(m.id)).task.createdMissing).toBeDefined();
      const child = await post(`/api/boards/${BOARD}/tasks`, { text: "figlia", parentTaskId: m.id });
      const got = await thread(m.id);
      expect(got.task.createdMissing).toBeUndefined();
      expect(notices(got)).toEqual([]);
      expect(child.body.createdMissing).toContain("bar");
    });

    test("an existing card hung under it does the same", async () => {
      const m = await groupingParent();
      const card = await post(`/api/boards/${BOARD}/tasks`, { text: "card", status: "backlog" });
      await call(router, "PATCH", `/api/boards/${BOARD}/tasks/${card.body.id}`, { parentTaskId: m.id });
      const got = await thread(m.id);
      expect(got.task.createdMissing).toBeUndefined();
      expect(notices(got)).toEqual([]);
      expect((await thread(card.body.id)).task.createdMissing).toBeDefined();
    });

    test("a parent a turn already touched, or one waiting in todo, keeps both", async () => {
      const worked = await groupingParent();
      db.run("UPDATE tasks SET dispatch_attempts = 1 WHERE id = ?", [worked.id]);
      await post(`/api/boards/${BOARD}/tasks`, { text: "figlia", parentTaskId: worked.id });
      const a = await thread(worked.id);
      expect(a.task.createdMissing).toEqual(["bar", "source"]);

      const queued = (await post(`/api/boards/${BOARD}/tasks`, { text: "in coda", description: LONG, status: "todo" })).body;
      await post(`/api/boards/${BOARD}/tasks`, { text: "figlia", parentTaskId: queued.id });
      const b = await thread(queued.id);
      expect(b.task.createdMissing).toEqual(["bar", "source"]);
    });
  });

  test("a legacy card (no created_missing) is never flagged", async () => {
    const t = await post(`/api/boards/${BOARD}/tasks`, { text: "old" });
    db.run("UPDATE tasks SET created_missing = NULL, created_by = NULL WHERE id = ?", [t.body.id]);
    const got = await (await call(router, "GET", `/api/boards/${BOARD}/tasks/${t.body.id}`))!.json();
    expect(got.task.createdMissing).toBeUndefined();
    expect(got.task.createdBy).toBeNull();
  });

  test("the agent header names the agent: X-Topics-Agent gives a readable createdBy", async () => {
    const t = await post(`/api/boards/${BOARD}/tasks`, { text: "named" }, { "X-Topics-Agent": "jarvis" });
    expect(t.body.createdBy).toBe("agent:jarvis");
  });

  test("session door: source and chat are set by the server, with the chat name", async () => {
    const t = await post("/api/sessions/s1/tasks", { text: "from a chat", description: LONG, bar: "bun test" });
    expect(t.status).toBe(201);
    expect(t.body.createdSource).toBe("session:s1");
    expect(t.body.openerTopicId).toBe("top-s1");
    expect(t.body.openerName).toBe("Riunione clienti");
    expect(t.body.createdMissing).toBeUndefined();
    const list = await (await call(router, "GET", "/api/boards/" + t.body.projectId + "/tasks"))!.json();
    expect(list.tasks[0].openerName).toBe("Riunione clienti");
  });

  test("coordinator door: source, origin and createdBy fields never 400, and the card is flagged", async () => {
    const board = projectIdForPath("/proj/two");
    const res = await post(`/api/orchestrator-sessions/${encodeURIComponent(GLOBAL_KEY)}/tasks`, {
      board_id: board, text: "from the coordinator", source: "x", origin_topic_id: "nope",
      createdBy: "human", created_by: "human", createdSource: "y", bar: "bun test",
    });
    expect(res.status).toBe(201);
    expect(res.body.createdBy).toBe("agent:coordinator");
    expect(res.body.createdMissing).toEqual(["context"]);
    expect(res.body.openerName).toBe("Coordinator");
  });

  test("channel: an opener chat with a brand icon is a channel; an ordinary or missing chat is not", async () => {
    topic(db, "chan-d", "#Video Zeno: musica e voce da rifare");
    db.run("UPDATE topics SET icon = 'Discord' WHERE id = 'chan-d'");
    topic(db, "chan-w", "Gruppo Studio");
    db.run("UPDATE topics SET icon = 'WhatsApp' WHERE id = 'chan-w'");
    const d = await post(`/api/boards/${BOARD}/tasks`, { text: "from discord", originTopicId: "chan-d" }, { "X-Topics-Agent": "jarvis" });
    expect(d.status).toBe(201);
    expect(d.body.channel).toEqual({ topicId: "chan-d", name: "#Video Zeno: musica e voce da rifare", kind: "discord" });
    const w = await post(`/api/boards/${BOARD}/tasks`, { text: "from whatsapp", originTopicId: "chan-w" });
    expect(w.body.channel).toEqual({ topicId: "chan-w", name: "Gruppo Studio", kind: "whatsapp" });
    const plain = await post(`/api/boards/${BOARD}/tasks`, { text: "from a plain chat", originTopicId: "top-s1" });
    expect(plain.body.openerName).toBe("Riunione clienti");
    expect(plain.body.channel).toBeUndefined();
    const ghost = await post(`/api/boards/${BOARD}/tasks`, { text: "from nowhere", originTopicId: "no-such-topic" });
    expect(ghost.body.openerTopicId).toBeUndefined();
    expect(ghost.body.channel).toBeUndefined();
  });

  test("a chat in an agent's home names the agent: on the opener and on the channel", async () => {
    topic(db, "chan-v", "#lancio-campagna");
    db.run("UPDATE topics SET icon = 'Discord', project_path = '/home/u/.topics/agents/gtm' WHERE id = 'chan-v'");
    topic(db, "chat-j", "Promemoria della settimana");
    db.run("UPDATE topics SET project_path = '/home/u/.topics/agents/jarvis' WHERE id = 'chat-j'");
    const v = await post(`/api/boards/${BOARD}/tasks`, { text: "from Visione's channel", originTopicId: "chan-v" });
    expect(v.body.openerAgent).toBe("gtm");
    expect(v.body.channel).toMatchObject({ kind: "discord", agent: "gtm" });
    const j = await post(`/api/boards/${BOARD}/tasks`, { text: "from Jarvis' chat", originTopicId: "chat-j" });
    expect(j.body.openerAgent).toBe("jarvis");
    expect(j.body.channel).toBeUndefined();
    // An ordinary project chat belongs to no agent.
    const plain = await post(`/api/boards/${BOARD}/tasks`, { text: "from a project chat", originTopicId: "top-s1" });
    expect(plain.body.openerAgent).toBeUndefined();
  });

  test("channelTopicId links the channel at birth and after, and wakes nothing (display only, no origin)", async () => {
    topic(db, "chan-d", "#Posta Giuseppe");
    db.run("UPDATE topics SET icon = 'Discord' WHERE id = 'chan-d'");
    const born = await post(`/api/boards/${BOARD}/tasks`, { text: "linked at birth", channelTopicId: "chan-d" });
    expect(born.body.channel).toMatchObject({ topicId: "chan-d", kind: "discord" });
    // The channel is NOT the opener: no origin chat, so no wake and no in_progress move hang on it.
    expect(born.body.openerTopicId).toBeUndefined();
    const bare = await post(`/api/boards/${BOARD}/tasks`, { text: "linked later" });
    expect(bare.body.channel).toBeUndefined();
    const patched = (await rawCall(router, "PATCH", `/api/boards/${BOARD}/tasks/${bare.body.id}`, { channelTopicId: "chan-d" }, { "X-Topics-Agent": "jarvis" }))!;
    expect(patched.status).toBe(200);
    const got = await (await call(router, "GET", `/api/boards/${BOARD}/tasks/${bare.body.id}`))!.json();
    expect(got.task.channel).toMatchObject({ topicId: "chan-d", name: "#Posta Giuseppe", kind: "discord" });
    expect(got.task.openerTopicId).toBeUndefined();
    // A chat that does not exist cannot be linked; an unlink clears; a deleted channel chat shows nothing.
    const bad = (await rawCall(router, "PATCH", `/api/boards/${BOARD}/tasks/${bare.body.id}`, { channelTopicId: "nope" }, { "X-Topics-Agent": "jarvis" }))!;
    expect(bad.status).toBe(400);
    db.run("DELETE FROM topics WHERE id = 'chan-d'");
    const gone = await (await call(router, "GET", `/api/boards/${BOARD}/tasks/${bare.body.id}`))!.json();
    expect(gone.task.channel).toBeUndefined();
  });

  test("a deleted origin chat is not offered as a link", async () => {
    const t = await post("/api/sessions/s1/tasks", { text: "orphan" });
    db.run("DELETE FROM topics WHERE id = 'top-s1'");
    const got = await (await call(router, "GET", `/api/sessions/s1/tasks/${t.body.id}`))!.json();
    expect(got.task.openerTopicId).toBeUndefined();
  });

  test("originTopicId in the body is display only: it grants no closing power and is not a source", async () => {
    const t = await post(`/api/boards/${projectIdForPath("/proj/one")}/tasks`, { text: "forged", originTopicId: "victim" });
    expect(t.body.openerTopicId).toBe("victim");
    expect(t.body.createdMissing).toContain("source");
    const row = db.query("SELECT created_by_topic_id, origin_topic_id FROM tasks WHERE id = ?").get(t.body.id) as any;
    expect(row.created_by_topic_id).toBeNull();
    expect(row.origin_topic_id).toBe("victim");
    db.run("UPDATE tasks SET status = 'review' WHERE id = ?", [t.body.id]);
    const done = (await call(router, "PATCH", `/api/sessions/sv/tasks/${t.body.id}`, { status: "done" }))!;
    expect(done.status).toBe(409);
    expect((await done.json()).code).toBe("agent_cannot_complete");
  });

  test("an unknown originTopicId is dropped", async () => {
    const t = await post(`/api/boards/${BOARD}/tasks`, { text: "ghost", originTopicId: "no-such-chat" });
    expect(t.body.openerTopicId).toBeUndefined();
    const row = db.query("SELECT origin_topic_id FROM tasks WHERE id = ?").get(t.body.id) as any;
    expect(row.origin_topic_id).toBeNull();
  });

  test("a forged originTopicId on a STEP with a parent gives no right to close it either", async () => {
    const pid = projectIdForPath("/proj/one");
    const parent = await post(`/api/boards/${pid}/tasks`, { text: "parent" });
    const step = await post(`/api/boards/${pid}/tasks`, { text: "step", parentTaskId: parent.body.id, originTopicId: "victim" });
    expect(step.status).toBe(201);
    const row = db.query("SELECT created_by_topic_id, parent_task_id FROM tasks WHERE id = ?").get(step.body.id) as any;
    expect(row.parent_task_id).toBe(parent.body.id);
    expect(row.created_by_topic_id).toBeNull();
    db.run("UPDATE tasks SET status = 'in_progress' WHERE id = ?", [step.body.id]);
    const done = (await call(router, "PATCH", `/api/sessions/sv/tasks/${step.body.id}`, { status: "done" }))!;
    expect(done.status).toBeGreaterThanOrEqual(400);
    expect(db.query("SELECT status FROM tasks WHERE id = ?").get(step.body.id)).toEqual({ status: "in_progress" });
  });

  test("source can be added after birth (PATCH) and clears the incomplete flag", async () => {
    const t = await post(`/api/boards/${projectIdForPath("/proj/one")}/tasks`, { text: "late", description: LONG, bar: "bun test" });
    expect(t.body.createdMissing).toEqual(["source"]);
    for (const field of ["source", "createdSource", "created_source"]) {
      const res = (await call(router, "PATCH", `/api/sessions/sv/tasks/${t.body.id}`, { [field]: `session:${field}` }))!;
      expect(res.status).toBe(200);
    }
    const got = await (await call(router, "GET", `/api/sessions/sv/tasks/${t.body.id}`))!.json();
    expect(got.task.createdSource).toBe("session:created_source");
    expect(got.task.createdMissing).toBeUndefined();
  });

  test("the coordinator can complete an incomplete card: PATCH bar through the global door", async () => {
    const board = projectIdForPath("/proj/two");
    const base = `/api/orchestrator-sessions/${encodeURIComponent(GLOBAL_KEY)}/tasks`;
    const t = await post(base, { board_id: board, text: "needs a bar", description: LONG, source: "session:s1" });
    expect(t.body.createdMissing).toEqual(["bar"]);
    const res = (await call(router, "PATCH", `${base}/${t.body.id}`, { bar: "bun test" }))!;
    expect(res.status).toBe(200);
    const got = await (await call(router, "GET", `${base}/${t.body.id}`))!.json();
    expect(got.task.createdMissing).toBeUndefined();
  });

  test("listing thousands of cards stays fast: the opener lookup is one prepared statement", async () => {
    const board = projectIdForPath("/proj/one");
    const run = db.transaction(() => {
      for (let n = 0; n < 3000; n++) {
        db.run(
          "INSERT INTO tasks (id, project_id, text, status, priority, created_by, origin_topic_id, created_at, updated_at) VALUES (?, ?, ?, 'backlog', 2, 'agent:session', 'top-s1', 'x', 'x')",
          [`bulk-${n}`, board, `card ${n}`],
        );
      }
    });
    run();
    // Count the statements, not the milliseconds: a cold first GET on a loaded
    // machine overshoots any fixed time budget even without the opener lookup.
    const prepare = db.prepare.bind(db);
    let openerPrepares = 0;
    db.prepare = ((sql: string) => {
      if (sql.includes("FROM topics WHERE id = ?")) openerPrepares++;
      return prepare(sql);
    }) as typeof db.prepare;
    try {
      const res = (await call(router, "GET", `/api/boards/${board}/tasks`))!;
      const body = await res.json();
      expect(body.tasks.filter((t: { openerName?: string }) => t.openerName === "Riunione clienti").length).toBe(3000);
    } finally {
      db.prepare = prepare;
    }
    expect(openerPrepares).toBeLessThanOrEqual(1);
  });
});
