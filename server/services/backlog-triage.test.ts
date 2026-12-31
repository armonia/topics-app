/**
 * @covers KANBAN-125
 * Backlog triage: a workable card goes to todo, a card that needs a person gets
 * its question and moves to review, and a card that looks done closes only with
 * a proof found by the code AND confirmed by a second model. Taking either half
 * of the proof away must turn the "stays" tests red.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { execFileSync } from "child_process";
import { join } from "path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { freshDb, svc as makeSvc, PID } from "./tasks-test-db";
import { runBacklogTriage, triageBoard, parseVerdicts, type TriageDeps } from "./backlog-triage";
import type { TaskService } from "./tasks";

let db: Database;
let s: TaskService;
// 2026-07-09 10:00 UTC is past the 07:00 slot in any timezone from UTC-3 to UTC+14; pin the clock to local noon instead.
const NOON = new Date(2026, 6, 9, 12, 0, 0).getTime();
/** The pinned clock of the test service: cards are born at T0, so "now" must be measured from it. */
const T0 = Date.parse("2026-07-09T10:00:00.000Z");

beforeEach(() => {
  db = freshDb();
  db.exec(readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261125100000-board-backlog-triage.sql"), "utf8"));
  db.exec(readFileSync(join(import.meta.dir, "../../runtime/db/migrations/088-board-language.sql"), "utf8"));
  s = makeSvc(db);
});

const card = (text: string, extra: Record<string, unknown> = {}) => s.create({ projectId: PID, text, status: "backlog", ...extra });
const statusOf = (id: string) => (db.query("SELECT status FROM tasks WHERE id = ?").get(id) as { status: string }).status;
const commentsOf = (id: string) => (db.query("SELECT content FROM task_comments WHERE task_id = ?").all(id) as { content: string }[]).map((r) => r.content);

/** A model that answers the sorting with `verdicts` and the proof check with `verify`. */
const model = (verdicts: unknown[], verify = "YES"): TriageDeps["ask"] => async (_p, tier) => (tier === "triage" ? JSON.stringify(verdicts) : verify);

describe("triageBoard", () => {
  test("three cards: workable goes to todo, human decision asks and stays in backlog, done without proof stays", async () => {
    const a = card("add a retry to the exporter");
    const b = card("pick a pricing tier for the new plan");
    const c = card("fix the typo in the footer");
    const ask = model([
      { id: a.id, action: "todo", reason: "plain code change" },
      { id: b.id, action: "ask", reason: "spend", question: "Which tier?" },
      { id: c.id, action: "done", reason: "I think it was fixed" },
    ]);
    const report = await triageBoard(db, s, PID, { now: () => T0, ask, commitOnMain: () => true });
    expect(report).toEqual({ todo: 1, ask: 1, done: 0, stay: 1, archived: 0 });
    expect(statusOf(a.id)).toBe("todo");
    expect(statusOf(b.id)).toBe("backlog");
    expect(commentsOf(b.id).filter((t) => t === "Serve una persona: Which tier?").length).toBe(1);
    expect(db.query("SELECT 1 FROM task_comments WHERE task_id = ? AND content LIKE '%review%'").get(b.id)).toBeNull();
    expect(db.query("SELECT human_ask FROM tasks WHERE id = ?").get(b.id)).toEqual({ human_ask: null });
    expect((db.query("SELECT COUNT(*) AS n FROM approvals WHERE task_id = ?").get(b.id) as { n: number }).n).toBe(0);
    expect(statusOf(c.id)).toBe("backlog");
    expect(commentsOf(c.id).join()).toContain("senza prova verificata");
  });

  test("a done card with a commit on main and a confirming second model closes", async () => {
    const c = card("fix the typo in the footer");
    await triageBoard(db, s, PID, { now: () => T0, ask: model([{ id: c.id, action: "done", reason: "fixed", proof: "commit:abc1234" }], "YES, it covers it"), commitOnMain: () => true });
    expect(statusOf(c.id)).toBe("done");
  });

  test("a proof the code cannot find does not close, even when the second model agrees", async () => {
    const c = card("fix the typo in the footer");
    await triageBoard(db, s, PID, { now: () => T0, ask: model([{ id: c.id, action: "done", reason: "fixed", proof: "commit:abc1234" }], "YES"), commitOnMain: () => false });
    expect(statusOf(c.id)).toBe("backlog");
  });

  test("a proof the second model rejects does not close, even when the code finds it", async () => {
    const c = card("fix the typo in the footer");
    await triageBoard(db, s, PID, { now: () => T0, ask: model([{ id: c.id, action: "done", reason: "fixed", proof: "commit:abc1234" }], "NO, it covers half"), commitOnMain: () => true });
    expect(statusOf(c.id)).toBe("backlog");
  });

  test("a card proof must name a finished card of the same board", async () => {
    const other = s.create({ projectId: PID, text: "the work", status: "todo" });
    db.run("UPDATE tasks SET status = 'done' WHERE id = ?", [other.id]);
    const c = card("do the work");
    await triageBoard(db, s, PID, { now: () => T0, ask: model([{ id: c.id, action: "done", reason: "done by that card", proof: `card:${other.id}` }]), commitOnMain: () => false });
    expect(statusOf(c.id)).toBe("done");
    const d = card("do other work");
    await triageBoard(db, s, PID, { now: () => T0, ask: model([{ id: d.id, action: "done", reason: "x", proof: "card:no-such-card" }]), commitOnMain: () => false });
    expect(statusOf(d.id)).toBe("backlog");
  });

  test("an open blocker overrules the model's todo", async () => {
    const blocker = s.create({ projectId: PID, text: "first", status: "todo" });
    const c = card("second", { blockedByTaskId: blocker.id });
    await triageBoard(db, s, PID, { now: () => T0, ask: model([{ id: c.id, action: "todo", reason: "ok" }]) });
    expect(statusOf(c.id)).toBe("backlog");
  });

  test("a model that cannot be asked leaves the backlog alone", async () => {
    const c = card("anything");
    await triageBoard(db, s, PID, { now: () => T0, ask: async () => { throw new Error("no model connected"); } });
    expect(statusOf(c.id)).toBe("backlog");
  });
});

describe("the backlog is not a parking lot", () => {
  const DAY = 86_400_000;
  const archivedOf = (id: string) => (db.query("SELECT archived FROM tasks WHERE id = ?").get(id) as { archived: number }).archived;
  const stay = (ids: string[]) => model(ids.map((id) => ({ id, action: "stay", reason: "idea not ready" })));

  test("a stay card with a silent thread for 14 days is archived, with the reason in its thread", async () => {
    const c = card("an idea for later");
    const report = await triageBoard(db, s, PID, { ask: stay([c.id]), now: () => T0 + 15 * DAY });
    expect(report.archived).toBe(1);
    expect(archivedOf(c.id)).toBe(1);
    expect(commentsOf(c.id).join()).toContain("Archiviata: 14 giorni");
  });

  test("a card the owner asked for is never archived here, however silent (KANBAN-OWNER-ARCHIVE-01)", async () => {
    const c = card("an idea the owner wrote down");
    db.run("UPDATE tasks SET created_by = 'human' WHERE id = ?", [c.id]);
    const report = await triageBoard(db, s, PID, { ask: stay([c.id]), now: () => T0 + 15 * DAY });
    expect(report.archived).toBe(0);
    expect(archivedOf(c.id)).toBe(0);
  });

  test("a recent line in the thread keeps it, and the triage's own lines do not count", async () => {
    const fresh = card("an idea someone just wrote about");
    s.addComment({ taskId: fresh.id, author: "human", content: "still wanted", projectId: PID });
    db.run("UPDATE tasks SET created_at = ? WHERE id = ?", [new Date(T0 - 30 * DAY).toISOString(), fresh.id]);
    const old = card("an idea only the triage talked about");
    db.run("UPDATE tasks SET created_at = ? WHERE id = ?", [new Date(T0 - 30 * DAY).toISOString(), old.id]);
    s.addComment({ taskId: old.id, author: "backlog-triage", kind: "service", content: "Stays in the backlog: idea", projectId: PID });
    await triageBoard(db, s, PID, { now: () => T0, ask: stay([fresh.id, old.id]) });
    expect(archivedOf(fresh.id)).toBe(0);
    expect(archivedOf(old.id)).toBe(1);
  });

  test("an ask card is never archived, not even 30 days later when the model now says stay", async () => {
    const c = card("pick a pricing tier");
    db.run("UPDATE tasks SET created_at = ? WHERE id = ?", [new Date(T0 - 30 * DAY).toISOString(), c.id]);
    await triageBoard(db, s, PID, { now: () => T0, ask: model([{ id: c.id, action: "ask", reason: "spend", question: "Which tier?" }]) });
    const report = await triageBoard(db, s, PID, { now: () => T0 + 30 * DAY, ask: stay([c.id]) });
    expect(report.archived).toBe(0);
    expect(archivedOf(c.id)).toBe(0);
    expect(statusOf(c.id)).toBe("backlog");
  });

  test("an open blocker keeps an old stay card", async () => {
    const blocker = s.create({ projectId: PID, text: "first", status: "todo" });
    const c = card("second", { blockedByTaskId: blocker.id });
    await triageBoard(db, s, PID, { ask: stay([c.id]), now: () => T0 + 30 * DAY });
    expect(archivedOf(c.id)).toBe(0);
  });

  test("a card with a wake date or an owning channel is not sorted at all", async () => {
    const later = card("comes back on its day");
    db.run("UPDATE tasks SET wake_at = ? WHERE id = ?", [new Date(T0 + 40 * DAY).toISOString(), later.id]);
    const owned = card("the channel's agent moves it");
    db.run("UPDATE tasks SET channel_topic_id = 'chan-1' WHERE id = ?", [owned.id]);
    let prompt = "";
    const ask: TriageDeps["ask"] = async (p) => { prompt = p; return JSON.stringify([{ id: later.id, action: "todo", reason: "x" }, { id: owned.id, action: "todo", reason: "x" }]); };
    await triageBoard(db, s, PID, { ask, now: () => T0 + 30 * DAY });
    expect(prompt).toBe("");
    expect(statusOf(later.id)).toBe("backlog");
    expect(statusOf(owned.id)).toBe("backlog");
    expect(archivedOf(owned.id)).toBe(0);
  });
});

describe("a card a person put back in the backlog stays there", () => {
  const DAY = 86_400_000;
  const archivedOf = (id: string) => (db.query("SELECT archived FROM tasks WHERE id = ?").get(id) as { archived: number }).archived;
  const toTodo = (id: string) => model([{ id, action: "todo", reason: "plain code change" }]);
  /** A card queued and then moved to the backlog by `by`: the status line this writes is what the triage reads. */
  const movedBack = (by: string, extra: Record<string, unknown> = {}) => {
    const c = s.create({ projectId: PID, text: "later", status: "todo", ...extra });
    s.update({ taskId: c.id, actor: "human", by, patch: { status: "backlog" }, statusReason: "after the launch" });
    return c;
  };
  /** A blocker of `id` that finished `offset` ms away from the move that deferred it. */
  const finishBlocker = (blockerId: string, id: string, offset: number) => {
    const moved = db.query("SELECT created_at AS at FROM task_comments WHERE task_id = ? AND kind = 'status' ORDER BY created_at DESC LIMIT 1").get(id) as { at: string };
    db.run("UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?", [new Date(Date.parse(moved.at) + offset).toISOString(), blockerId]);
  };

  // `user` is the person on the board; `agent:<id>` is a session moving the card on their word.
  for (const by of ["user", "agent:topic-1"]) {
    test(`moved back by ${by}: the next round leaves it in the backlog and does not ask the model`, async () => {
      const c = movedBack(by);
      let prompt = "";
      await triageBoard(db, s, PID, { now: () => T0, ask: async (p) => { prompt = p; return JSON.stringify([{ id: c.id, action: "todo", reason: "x" }]); } });
      expect(statusOf(c.id)).toBe("backlog");
      expect(prompt).toBe("");
    });
  }

  test("it is not archived either, however long the thread stays silent", async () => {
    const c = movedBack("user");
    await triageBoard(db, s, PID, { now: () => Date.now() + 30 * DAY, ask: model([{ id: c.id, action: "stay", reason: "idea" }]) });
    expect(archivedOf(c.id)).toBe(0);
  });

  test("a card the board parked by itself is sorted like any other", async () => {
    const c = movedBack("dispatcher");
    await triageBoard(db, s, PID, { now: () => T0, ask: toTodo(c.id) });
    expect(statusOf(c.id)).toBe("todo");
  });

  test("only the last move into the backlog counts", async () => {
    const c = movedBack("user");
    s.update({ taskId: c.id, actor: "human", by: "user", patch: { status: "todo" } });
    await Bun.sleep(2);
    s.update({ taskId: c.id, actor: "agent", by: "dispatcher", patch: { status: "backlog" } });
    await triageBoard(db, s, PID, { now: () => T0, ask: toTodo(c.id) });
    expect(statusOf(c.id)).toBe("todo");
  });

  test("tied to a blocker, it comes back once that card finishes after the deferral", async () => {
    const blocker = s.create({ projectId: PID, text: "the migration", status: "todo" });
    const c = movedBack("user", { blockedByTaskId: blocker.id });
    await triageBoard(db, s, PID, { now: () => T0, ask: toTodo(c.id) });
    expect(statusOf(c.id)).toBe("backlog");
    finishBlocker(blocker.id, c.id, 60_000);
    await triageBoard(db, s, PID, { now: () => T0, ask: toTodo(c.id) });
    expect(statusOf(c.id)).toBe("todo");
  });

  test("a blocker already finished when the person deferred it releases nothing", async () => {
    const blocker = s.create({ projectId: PID, text: "old work", status: "todo" });
    const c = movedBack("user", { blockedByTaskId: blocker.id });
    finishBlocker(blocker.id, c.id, -60_000);
    await triageBoard(db, s, PID, { now: () => T0, ask: toTodo(c.id) });
    expect(statusOf(c.id)).toBe("backlog");
  });
});

describe("prompt language", () => {
  const promptFor = async (language: string | null) => {
    db.run("INSERT OR IGNORE INTO board_settings (project_id) VALUES (?)", [PID]);
    db.run("UPDATE board_settings SET language = ? WHERE project_id = ?", [language, PID]);
    card("something");
    let prompt = "";
    await triageBoard(db, s, PID, { now: () => T0, ask: async (p) => { prompt = p; return "[]"; } });
    return prompt;
  };
  test("asks for reason and question in the board language, Italian when empty", async () => {
    expect(await promptFor("French")).toContain("in French.");
    expect(await promptFor(null)).toContain("in Italian.");
  });
  test("says a technical choice is todo, not ask", async () => {
    expect(await promptFor(null)).toContain("is NOT ask");
  });
  test("says feedback that already gives the visual direction is todo, not a question of taste", async () => {
    const prompt = await promptFor(null);
    expect(prompt).toContain("visual taste the card leaves open");
    expect(prompt).toContain("is todo, never ask");
  });
});

describe("the lines it writes are in the board's language", () => {
  // Every English line the service used to write; an Italian board must never carry one of them.
  const ENGLISH_LINES = ["Stays in the backlog", "Already done. Proof", "Needs a person", "workable by an agent", "not ready", "already done, proof verified", "no verified proof", "blocked by an open card", "Archived:"];

  test("an Italian board gets Italian lines for stay, done, todo and ask: no English line in its thread", async () => {
    db.run("INSERT OR IGNORE INTO board_settings (project_id) VALUES (?)", [PID]);
    db.run("UPDATE board_settings SET language = 'it' WHERE project_id = ?", [PID]);
    const stay = card("an idea that is not ready");
    const done = card("the exporter retry");
    const todo = card("fix the footer");
    const ask = card("pick a plan price");
    await triageBoard(db, s, PID, {
      now: () => T0,
      commitOnMain: () => true,
      ask: model([
        { id: stay.id, action: "stay", reason: "" },
        { id: done.id, action: "done", reason: "retry is in", proof: "commit:abc1234" },
        { id: todo.id, action: "todo", reason: "" },
        { id: ask.id, action: "ask", reason: "spend", question: "Which price?" },
      ]),
    });
    expect(commentsOf(stay.id).join()).toContain("Resta in backlog: non ancora pronta");
    expect(commentsOf(done.id).join()).toContain("Già fatto. Prova: commit:abc1234.");
    expect(commentsOf(todo.id).join()).toContain("fattibile da un agente");
    expect(commentsOf(ask.id)).toContain("Serve una persona: Which price?");
    for (const id of [stay.id, done.id, todo.id, ask.id]) {
      for (const line of ENGLISH_LINES) expect(commentsOf(id).join()).not.toContain(line);
    }
  });
});

describe("runBacklogTriage", () => {
  test("off by default, and a switched-on board is sorted once per slot", async () => {
    const c = card("add a retry");
    let calls = 0;
    const ask: TriageDeps["ask"] = async () => { calls++; return JSON.stringify([{ id: c.id, action: "stay", reason: "idea" }]); };
    expect(await runBacklogTriage(db, s, { now: () => NOON, ask })).toEqual({});
    db.run("INSERT OR IGNORE INTO board_settings (project_id) VALUES (?)", [PID]);
    db.run("UPDATE board_settings SET backlog_triage = 1 WHERE project_id = ?", [PID]);
    await runBacklogTriage(db, s, { now: () => NOON, ask });
    await runBacklogTriage(db, s, { now: () => NOON + 60_000, ask });
    expect(calls).toBe(1);
  });

  test("nothing runs before the first slot of the day", async () => {
    db.run("INSERT OR IGNORE INTO board_settings (project_id) VALUES (?)", [PID]);
    db.run("UPDATE board_settings SET backlog_triage = 1 WHERE project_id = ?", [PID]);
    let calls = 0;
    await runBacklogTriage(db, s, { now: () => new Date(2026, 6, 9, 3, 0, 0).getTime(), ask: async () => { calls++; return "[]"; } });
    expect(calls).toBe(0);
  });
});

describe("parseVerdicts", () => {
  test("reads a fenced array and drops unknown actions", () => {
    expect(parseVerdicts('```json\n[{"id":"a","action":"todo","reason":"r"},{"id":"b","action":"nope"}]\n```').map((v) => v.id)).toEqual(["a"]);
    expect(parseVerdicts("not json")).toEqual([]);
  });
});

describe("backlog dead ends", () => {
  test("a card whose blocker is done moves to todo", async () => {
    const blocker = s.create({ projectId: PID, text: "first", status: "todo" });
    db.run("UPDATE tasks SET status = 'done' WHERE id = ?", [blocker.id]);
    const c = card("second", { blockedByTaskId: blocker.id });
    await triageBoard(db, s, PID, { now: () => T0, ask: model([{ id: c.id, action: "todo", reason: "blocker is done" }]) });
    expect(statusOf(c.id)).toBe("todo");
  });

  test("a subtask moves to todo and keeps its parent, with no approval row", async () => {
    const parent = s.create({ projectId: PID, text: "parent", status: "in_progress" });
    const step = card("step", { parentTaskId: parent.id });
    await triageBoard(db, s, PID, { now: () => T0, ask: model([{ id: step.id, action: "todo", reason: "workable" }]) });
    const row = db.query("SELECT status, parent_task_id AS p FROM tasks WHERE id = ?").get(step.id) as { status: string; p: string | null };
    expect(row).toEqual({ status: "todo", p: parent.id });
    expect((db.query("SELECT COUNT(*) AS n FROM approvals WHERE task_id = ?").get(step.id) as { n: number }).n).toBe(0);
  });

  test("a done verdict does not close when there is no second model", async () => {
    const c = card("fix the typo in the footer");
    await triageBoard(db, s, PID, { now: () => T0, ask: model([{ id: c.id, action: "done", reason: "fixed", proof: "commit:abc1234" }]), commitOnMain: () => true, hasSecondModel: () => false });
    expect(statusOf(c.id)).toBe("backlog");
  });
});

describe("who the history names", () => {
  const statusLines = (id: string) => (db.query("SELECT author, content FROM task_comments WHERE task_id = ? AND kind = 'status'").all(id) as { author: string; content: string }[]);

  test("a closed card says the system closed it, and the proof is in the thread", async () => {
    const c = card("fix the typo in the footer");
    await triageBoard(db, s, PID, { now: () => T0, ask: model([{ id: c.id, action: "done", reason: "fixed", proof: "commit:abc1234" }]), commitOnMain: () => true });
    expect(statusOf(c.id)).toBe("done");
    expect((db.query("SELECT done_actor FROM tasks WHERE id = ?").get(c.id) as { done_actor: string }).done_actor).toBe("system");
    expect(statusLines(c.id).some((l) => l.author === "backlog-triage" && l.content.includes("done"))).toBe(true);
    expect(commentsOf(c.id).join()).toContain("commit:abc1234");
  });

  test("a system close without a proof is refused by the gate", () => {
    const c = card("anything");
    expect(() => s.update({ taskId: c.id, actor: "agent", by: "backlog-triage", patch: { status: "done" }, systemAction: { reason: "backlog_triage" } })).toThrow(/only a human/);
    expect(statusOf(c.id)).toBe("backlog");
  });

  test("an ask goes through the service: the history has no status line at all", async () => {
    const b = card("pick a pricing tier");
    await triageBoard(db, s, PID, { now: () => T0, ask: model([{ id: b.id, action: "ask", reason: "spend", question: "Which tier?" }]) });
    expect(statusLines(b.id)).toEqual([]);
  });
});

describe("on main means on origin after a fetch", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", env: gitEnv() }).trim();

  test("a commit only on origin/main counts, one only on the local main does not", async () => {
    const root = mkdtempSync(join(tmpdir(), "triage-git-"));
    try {
      const origin = join(root, "origin.git");
      const work = join(root, "work");
      git(root, "init", "--bare", "-b", "main", origin);
      git(root, "clone", origin, work);
      git(work, "commit", "--allow-empty", "-m", "base");
      git(work, "push", "origin", "HEAD:main");
      git(work, "commit", "--allow-empty", "-m", "published");
      git(work, "push", "origin", "HEAD:main");
      const published = git(work, "rev-parse", "HEAD");
      // The local main falls behind the remote and gains a commit nobody published.
      git(work, "reset", "--hard", "HEAD~1");
      git(work, "commit", "--allow-empty", "-m", "local only");
      const localOnly = git(work, "rev-parse", "HEAD");
      db.run("CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, path TEXT)");
      db.run("INSERT OR REPLACE INTO projects (id, path) VALUES (?, ?)", [PID, work]);
      const a = card("published work");
      const b = card("local work");
      await triageBoard(db, s, PID, { now: () => T0, ask: model([
        { id: a.id, action: "done", reason: "x", proof: `commit:${published}` },
        { id: b.id, action: "done", reason: "x", proof: `commit:${localOnly}` },
      ]) });
      expect(statusOf(a.id)).toBe("done");
      expect(statusOf(b.id)).toBe("backlog");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
