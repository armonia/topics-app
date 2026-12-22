/**
 * Can this chat be closed, and what does it wait for: the verdict on a real,
 * migrated database with made-up chats, moved by the same calls the server makes.
 *
 * @covers CHAT-CLOSE-02, CHAT-CLOSE-03, CHAT-CLOSE-04
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { DEFAULT_CLOSE_PHRASES } from "../../shared/close-phrase";
import type { CloseState, WSCloseStateUpdatedMessage } from "../../shared/close-state";
import { createPrWaits, type PrSnapshot } from "../pr-waits/service";
import { EMBEDDED_MIGRATIONS } from "../db/migrations-embedded";
import { CloseStateRefused, createCloseStates, type CloseStates } from "./service";

const START = Date.parse("2026-12-22T09:00:00Z");
const REPO = "acme/widgets";
const OPEN_PR: PrSnapshot = { state: "OPEN", mergeCommit: null, inMergeQueue: false, queueState: null, queuePosition: null, ejectedReason: null, checks: "PENDING" };

/** The whole migration chain, once; every test works on a copy. */
const schema = (() => {
  const db = new Database(":memory:");
  // A migration may be comments alone (its work is a step in code): nothing to run.
  for (const m of EMBEDDED_MIGRATIONS) if (m.sql.replace(/--.*$/gm, "").trim()) db.run(m.sql);
  return db.serialize();
})();

const running: CloseStates[] = [];
afterEach(() => { for (const s of running.splice(0)) s.stop(); });

function world() {
  const db = Database.deserialize(schema);
  let t = START;
  const at = () => new Date(t);
  const frames: WSCloseStateUpdatedMessage[] = [];
  const working = new Set<string>();
  const cardsChanged: string[] = [];
  const hook = { declared: false };
  const states = createCloseStates({
    db, now: at, phrases: () => DEFAULT_CLOSE_PHRASES, working: (topic) => working.has(topic.id), closingHook: () => () => hook.declared, broadcast: (m) => frames.push(m),
    cardChanged: (id) => cardsChanged.push(id), coalesceMs: 0,
  });
  running.push(states);
  const github = new Map<number, PrSnapshot>();
  const woken: string[] = [];
  const isOpen = (sk: string) => (db.query("SELECT archived FROM topics WHERE session_key = ?").get(sk) as { archived: number } | null)?.archived === 0;
  const waits = createPrWaits({
    db, now: at, chatOpen: isOpen, read: async (_repo, n) => ({ ok: true, value: github.get(n) ?? OPEN_PR }),
    wakeChat: async (target) => { woken.push(target.ownerId); return "done"; },
    onChanged: () => states.schedule(), watched: () => states.watchedPullRequests(),
    onEnded: (repo, n, state) => states.pullRequestEnded(repo, n, state),
  });
  const world = {
    db, states, waits, github, woken, frames, working, cardsChanged, hook,
    tick(minutes: number) { t += minutes * 60_000; },
    chat(id: string, ...messages: Array<["user" | "assistant", string]>) {
      db.run("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", [id, `Chat ${id}`, id, `sk-${id}`, at().toISOString(), at().toISOString()]);
      for (const [role, content] of messages) world.say(id, role, content);
    },
    say(id: string, role: "user" | "assistant", content: string, blocks: string | null = null, ended: string | null = role === "assistant" ? "done" : null) {
      t += 1_000;
      const order = (db.query("SELECT COUNT(*) AS n FROM messages WHERE session_key = ?").get(`sk-${id}`) as { n: number }).n;
      db.run("INSERT INTO messages (id, session_key, role, content, blocks, timestamp, sort_order, end_reason, partial) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [`${id}-${order}`, `sk-${id}`, role, content, blocks, at().toISOString(), order, ended, ended === "partial" ? 1 : 0]);
      states.noteFrame({ type: "message:new", topicId: id });
    },
    card(id: string, opener: string | null, status = "in_progress", text = `Card ${id}`) {
      db.run("INSERT INTO tasks (id, project_id, text, status, origin_topic_id, created_by_topic_id, created_at, updated_at) VALUES (?, 'p', ?, ?, ?, ?, ?, ?)", [id, text, status, opener, opener, at().toISOString(), at().toISOString()]);
    },
    finish(id: string) { db.run("UPDATE tasks SET status = 'done' WHERE id = ?", [id]); states.noteFrame({ type: "task:updated" }); },
    archive(id: string) { db.run("UPDATE topics SET archived = 1 WHERE id = ?", [id]); },
    reopen(id: string) { db.run("UPDATE topics SET archived = 0 WHERE id = ?", [id]); },
    waitFor(id: string, prNumber: number, until = "merged") {
      return waits.create({ sessionKey: `sk-${id}`, repo: REPO, prNumber, until, expiresAt: new Date(t + 86_400_000).toISOString() });
    },
    declare: (id: string, body: Record<string, unknown>) => states.declare(`sk-${id}`, body),
    of(id: string): CloseState | undefined { states.refresh(); return states.published(id); },
    keys: (id: string) => world.of(id)?.waits.map((w) => w.key),
    archivable: (id: string) => states.verdicts().get(id)?.archivable,
  };
  return world;
}
const DONE: ["assistant", string] = ["assistant", "Fatto. Puoi chiuderla."]; // allow-italian: quoted agent phrase
/** The mark of the row a `turn-end` hook buys (`services/hook-continuation.ts`). */
const NUDGE = JSON.stringify([{ kind: "hook-nudge", attempt: 1 }]);
const settle = () => Bun.sleep(15);

describe("a wait that ends by itself", () => {
  test("a declared pull request leaves when it is merged, live, with nobody woken", async () => {
    const w = world();
    w.chat("a", ["user", "Fix it"], ["assistant", "The pull request is open."]);
    w.declare("a", { state: "waiting", reason: "merge", waits: [{ kind: "pr", repo: REPO, number: 12 }] });
    expect(w.of("a")).toEqual({ phase: "waiting", waits: [{ key: "pr:acme/widgets#12", kind: "pr", label: "", repo: REPO, prNumber: 12 }], handoff: null });
    await w.waits.sweep();
    expect(w.of("a")?.phase).toBe("waiting");
    w.frames.length = 0;
    w.github.set(12, { ...OPEN_PR, state: "MERGED" });
    for (let i = 0; i < 4; i++) await w.waits.sweep(); // the watched ones are looked at one round in four
    await settle();
    expect(w.frames).toEqual([{ type: "close-state:updated", topicId: "a", state: { phase: "closable", waits: [], handoff: null } }]);
    expect(w.woken).toEqual([]);
    expect(w.archivable("a")).toBe(false); // nobody said it can go: the button, not the automatic archive
  });

  test("a card leaves when it is done", async () => {
    const w = world();
    w.card("c1", null);
    w.chat("a", ["user", "Go"], ["assistant", "It is with the reviewer."]);
    w.declare("a", { state: "waiting", reason: "review", waits: [{ kind: "card", task_id: "c1" }] });
    expect(w.keys("a")).toEqual(["card:c1"]);
    w.frames.length = 0;
    w.finish("c1");
    await settle();
    expect(w.frames.map((f) => f.state?.phase)).toEqual(["closable"]);
  });

  test("a moment leaves when it passes, a person never does", () => {
    const w = world();
    w.chat("a", ["user", "Go"], ["assistant", "Sent."]);
    w.declare("a", { state: "waiting", reason: "launch", waits: [{ kind: "time", at: "2026-12-22T18:00:00Z" }, { kind: "person", who: "the client", note: "approves the quote" }] });
    expect(w.of("a")?.waits.map((x) => x.kind)).toEqual(["time", "person"]);
    w.tick(60 * 24 * 40);
    expect(w.of("a")).toMatchObject({ phase: "waiting", waits: [{ kind: "person", label: "the client: approves the quote" }] });
  });
});

describe("with no declaration", () => {
  test("a quiet chat with nothing pending gets the button, and is not archived by itself", () => {
    const w = world();
    w.chat("a", ["user", "Which port?"], ["assistant", "It listens on 3001."]);
    expect(w.of("a")).toEqual({ phase: "closable", waits: [], handoff: null });
    expect(w.archivable("a")).toBe(false);
  });
  test("a card it opened and that is not done holds it", () => {
    const w = world();
    w.chat("a", ["user", "Open a card"], ["assistant", "Opened."]);
    w.card("c1", "a", "todo", "Fix the login");
    expect(w.of("a")).toMatchObject({ phase: "waiting", waits: [{ key: "card:c1", kind: "card", label: "Fix the login" }] });
  });
  test("a card parked in the backlog holds a quiet chat, not one that said it can go", () => {
    const w = world();
    w.chat("quiet", ["user", "x"], ["assistant", "Opened."]); w.card("c1", "quiet", "backlog");
    w.chat("said", ["user", "x"], DONE); w.card("c2", "said", "backlog");
    expect(w.keys("quiet")).toEqual(["card:c1"]);
    expect(w.of("said")?.phase).toBe("closable");
  });
  test("a question at the end, a message with no answer, an active goal and a pinned question hold it", () => {
    const w = world();
    w.chat("asks", ["user", "x"], ["assistant", "Two ways.\n\nWhich one?"]);
    w.chat("cut", ["user", "x"], ["assistant", "Done."], ["user", "And now?"]);
    w.chat("goal", ["user", "x"], ["assistant", "Step one done."]);
    w.db.run("INSERT INTO topic_goals (id, topic_id, content, created_at) VALUES ('g', 'goal', 'Ship it', '2026-12-22T09:00:00Z')");
    w.chat("pinned", ["user", "x"], ["assistant", "Done."]);
    w.db.run("INSERT INTO open_questions (id, topic_id, question, created_at) VALUES ('q', 'pinned', 'Keep the cache?', '2026-12-22T09:00:00Z')");
    expect(["asks", "cut", "goal", "pinned"].map((id) => w.of(id)?.waits.map((x) => x.kind))).toEqual([["question"], ["answer"], ["goal"], ["question"]]);
  });
  test("a chat at work says so, and a chat nobody used has no verdict", () => {
    const w = world();
    w.chat("a", ["user", "x"], DONE);
    w.chat("new");
    w.working.add("a");
    expect(w.of("a")?.phase).toBe("working");
    expect(w.of("new")).toBeUndefined();
  });
  test("the chat of a board card is the board's while the card is open", () => {
    const w = world();
    w.chat("agent", ["user", "x"], DONE);
    w.card("c1", null, "review");
    w.db.run("UPDATE tasks SET topic_id = 'agent' WHERE id = 'c1'");
    expect(w.of("agent")).toBeUndefined();
    expect(w.archivable("agent")).toBe(false); // the automatic archive leaves it alone too
  });
});

describe("the words and the facts", () => {
  test("«it can be closed» with a pull request wait still open keeps waiting, then lets go", async () => {
    const w = world();
    w.chat("a", ["user", "x"], DONE);
    expect(w.archivable("a")).toBe(true);
    w.waitFor("a", 7);
    expect(w.of("a")).toMatchObject({ phase: "waiting", waits: [{ key: "pr:acme/widgets#7" }] });
    w.github.set(7, { ...OPEN_PR, state: "MERGED" });
    await w.waits.sweep();
    expect(w.woken).toEqual(["sk-a"]);
    expect(w.of("a")?.phase).toBe("closable");
  });
  test("«keep it open» naming one pull request settles with it; naming anything else it does not", async () => {
    const w = world();
    w.chat("sure", ["user", "x"], ["assistant", `Don't close this: waiting for https://github.com/${REPO}/pull/9 to merge.`]);
    w.chat("unsure", ["user", "x"], ["assistant", "Don't close this: waiting for PR #9 to merge."]);
    w.chat("person", ["user", "x"], ["assistant", `Don't close this: waiting for https://github.com/${REPO}/pull/9 and your approval.`]);
    expect(w.keys("sure")).toEqual(["pr:acme/widgets#9"]);
    expect([w.keys("unsure"), w.keys("person")]).toEqual([["other:said"], ["other:said"]]);
    w.github.set(9, { ...OPEN_PR, state: "MERGED" });
    await w.waits.sweep();
    expect(["sure", "unsure", "person"].map((id) => w.of(id)?.phase)).toEqual(["closable", "waiting", "waiting"]);
  });
});

describe("a recap after a declaration", () => {
  const waits = [{ kind: "pr", repo: REPO, number: 12 }, { kind: "person", who: "the client" }];
  test("changes nothing: neither its words nor its silence end a wait", () => {
    const w = world();
    w.chat("a", ["user", "x"], ["assistant", "Delivered."]);
    w.declare("a", { state: "waiting", reason: "r", waits });
    w.say("a", "assistant", "Recap: two files, one test. Puoi chiuderla."); // allow-italian: quoted agent phrase
    expect(w.of("a")?.waits.map((x) => x.kind)).toEqual(["pr", "person"]);
    w.say("a", "user", "Write a recap");
    w.say("a", "assistant", "Two files, one test.");
    expect(w.of("a")?.waits.map((x) => x.kind)).toEqual(["pr", "person"]);
  });
  test("a declared closable chat stays so after a machine's recap, and stops being archivable once the person writes", () => {
    const w = world();
    w.chat("a", ["user", "x"], ["assistant", "Delivered."]);
    w.declare("a", { state: "closable", reason: "delivered" });
    w.say("a", "user", "Recap the session", NUDGE);
    w.say("a", "assistant", "Two files, one test.");
    expect([w.of("a")?.phase, w.archivable("a")]).toEqual(["closable", true]);
    w.say("a", "user", "One more thing");
    w.say("a", "assistant", "Changed the label.");
    expect([w.of("a")?.phase, w.archivable("a")]).toEqual(["closable", false]);
  });
  test("the newest word wins when the message after the declaration asks something or keeps the chat open", () => {
    const w = world();
    for (const [id, text] of [["asks", "Recap: two files.\n\nShall I open the follow-up card?"], ["keeps", "Recap: two files.\n\nDon't close this: waiting for the client."]] as const) {
      w.chat(id, ["user", "x"], ["assistant", "Delivered."]);
      w.declare(id, { state: "closable", reason: "delivered" });
      expect(w.of(id)?.phase).toBe("closable");
      w.say(id, "user", "Recap the session", NUDGE);
      w.say(id, "assistant", text);
      expect(w.archivable(id)).toBe(false);
    }
    expect(w.of("asks")?.waits.map((x) => x.kind)).toEqual(["question"]);
    expect(w.of("keeps")?.waits).toEqual([{ key: "other:said", kind: "other", label: "the client" }]);
  });
  test("after the person's reply, «it can be closed» ends the person's wait and not the pull request", () => {
    const w = world();
    w.chat("a", ["user", "x"], ["assistant", "Delivered."]);
    w.declare("a", { state: "waiting", reason: "r", waits });
    w.say("a", "user", "The client said yes");
    w.say("a", ...DONE);
    expect(w.keys("a")).toEqual(["pr:acme/widgets#12"]);
  });
  test("a wrong declaration is refused with words, and the old one stands", () => {
    const w = world();
    w.chat("a", ["user", "x"], ["assistant", "Delivered."]);
    w.declare("a", { state: "waiting", reason: "r", waits });
    for (const body of [{ state: "waiting" }, { state: "closable", waits }, { state: "waiting", waits: [{ kind: "card", task_id: "nope" }] }, { state: "waiting", waits: [{ kind: "time", at: "2020-01-01" }] }]) {
      expect(() => w.declare("a", body)).toThrow(CloseStateRefused);
    }
    expect(w.of("a")?.waits.length).toBe(2);
  });
});

describe("the turn a turn-end hook asks for at the end of the work", () => {
  /** A chat that said it can go, on an install with (or without) such a hook. */
  function said(declared: boolean, how: "words" | "declaration" = "declaration") {
    const w = world();
    w.hook.declared = declared;
    w.chat("a", ["user", "x"], how === "words" ? DONE : ["assistant", "Delivered."]);
    if (how === "declaration") w.declare("a", { state: "closable", reason: "delivered" });
    return w;
  }
  test("no hook: the declaration is enough", () => {
    const w = said(false);
    expect([w.of("a"), w.archivable("a")]).toEqual([{ phase: "closable", waits: [], handoff: null }, true]);
  });
  test("running: not archived, and archived once it is done", () => {
    const w = said(true);
    w.say("a", "user", "Look back at the session", NUDGE);
    w.say("a", "assistant", "Looking", null, "partial");
    w.working.add("a");
    expect([w.of("a")?.phase, w.archivable("a")]).toEqual(["working", false]);
    w.db.run("UPDATE messages SET partial = 0, end_reason = 'done', content = 'Two lessons saved.' WHERE id = 'a-3'");
    w.working.delete("a");
    w.states.noteFrame({ type: "stream:end", topicId: "a" });
    expect([w.of("a"), w.archivable("a")]).toEqual([{ phase: "closable", waits: [], handoff: null }, true]);
  });
  test("failed: the chat stays open and says so, with the button still there; a resumed turn makes up for it", () => {
    const w = said(true);
    w.say("a", "user", "Look back at the session", NUDGE);
    w.say("a", "assistant", "Looking", null, "error");
    expect([w.of("a"), w.archivable("a")]).toEqual([{ phase: "closable", waits: [], followUp: "failed", handoff: null }, false]);
    w.say("a", "assistant", "Two lessons saved.");
    expect([w.of("a")?.followUp, w.archivable("a")]).toEqual([undefined, true]);
  });
  test("never started: said after the time a hook has to answer, not before", () => {
    for (const how of ["words", "declaration"] as const) {
      const w = said(true, how);
      expect([w.of("a")?.followUp, w.archivable("a")]).toEqual([undefined, false]);
      w.tick(3);
      expect([w.of("a")?.followUp, w.archivable("a")]).toEqual(["missing", false]);
    }
  });
  test("a hook turn from before the chat said it can go is not that work", () => {
    const w = world();
    w.hook.declared = true;
    w.chat("a", ["user", "x"], ["assistant", "Half way."]);
    w.say("a", "user", "How long is left?", NUDGE);
    w.say("a", ...DONE);
    w.tick(3);
    expect(w.of("a")?.followUp).toBe("missing");
  });
});

test("a scheduled job that comes back to the chat, and a mail it waits for, hold it (CHAT-CLOSE-02)", () => {
  const w = world();
  w.chat("a", ["user", "x"], DONE);
  w.db.run("INSERT INTO scheduled_jobs (id, name, schedule_json, action_json, next_run_at, created_at, updated_at) VALUES ('j', 'Morning check', ?, ?, '2026-12-23T07:00:00Z', '2026-12-22', '2026-12-22')",
    [JSON.stringify({ kind: "cron", expr: "0 8 * * *", tz: "UTC" }), JSON.stringify({ kind: "agent", chatMode: "keep" })]);
  w.db.run("INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, process_ref, created_at) VALUES ('r', 'j', 'k', '2026-12-22T07:00:00Z', 'ok', 'sk-a', '2026-12-22T07:00:00Z')");
  expect([w.of("a")?.waits, w.archivable("a")]).toEqual([[{ key: "scheduled:j", kind: "job", label: "Morning check" }], false]);
  w.db.run("UPDATE scheduled_jobs SET enabled = 0");
  expect([w.of("a")?.phase, w.archivable("a")]).toEqual(["closable", true]);
});

describe("handing the waits to the chat that already follows them", () => {
  function twoChats(w = world()) {
    w.chat("a", ["user", "x"], ["assistant", "Delivered."]);
    w.chat("b", ["user", "x"], ["assistant", "I follow the release."]);
    w.card("c1", "a", "review");
    w.waitFor("a", 7);
    const both = [{ kind: "pr", repo: REPO, number: 7 }, { kind: "card", task_id: "c1" }];
    w.declare("b", { state: "waiting", reason: "release", waits: both });
    return w;
  }
  const opener = (w: ReturnType<typeof world>) => (w.db.query("SELECT origin_topic_id AS id FROM tasks WHERE id = 'c1'").get() as { id: string }).id;

  test("done: the outcome wakes the chat that receives, not the one archived", async () => {
    const w = twoChats();
    expect(w.of("a")?.handoff).toEqual({ topicId: "b", name: "Chat b" });
    w.states.handOff("a", "b");
    w.archive("a");
    expect(opener(w)).toBe("b");
    expect(w.cardsChanged).toEqual(["c1"]);
    w.github.set(7, { ...OPEN_PR, state: "MERGED" });
    await w.waits.sweep();
    expect(w.woken).toEqual(["sk-b"]);
  });
  test("a hand-over during a look at GitHub does not lose the wait", async () => {
    const w = world();
    w.chat("z", ["user", "x"], ["assistant", "ok"]);
    w.waitFor("z", 1); // looked at first: the hand-over lands while GitHub answers for this one
    twoChats(w);
    const round = w.waits.sweep();
    w.states.handOff("a", "b");
    w.archive("a");
    await round;
    w.github.set(7, { ...OPEN_PR, state: "MERGED" });
    await w.waits.sweep();
    expect(w.woken).toEqual(["sk-b"]);
  });
  test("two chats that only name the pull request: the receiver gets a wait that wakes it", async () => {
    const w = world();
    const waits = [{ kind: "pr", repo: REPO, number: 5 }];
    for (const id of ["a", "b"]) { w.chat(id, ["user", "x"], ["assistant", "ok"]); w.declare(id, { state: "waiting", reason: "r", waits }); }
    w.states.handOff("a", "b");
    w.archive("a");
    w.github.set(5, { ...OPEN_PR, state: "MERGED" });
    await w.waits.sweep();
    expect(w.woken).toEqual(["sk-b"]);
  });
  test("refused: nothing moves when the other chat does not follow it any more, or a write fails half way", () => {
    const w = twoChats();
    w.db.run("CREATE TRIGGER broken BEFORE INSERT ON chat_close_handoffs BEGIN SELECT RAISE(ABORT, 'disk'); END");
    expect(() => w.states.handOff("a", "b")).toThrow("disk");
    expect([opener(w), w.keys("a")]).toEqual(["a", ["pr:acme/widgets#7", "card:c1"]]);
    w.db.run("DROP TRIGGER broken");
    w.archive("b");
    expect(() => w.states.handOff("a", "b")).toThrow(CloseStateRefused);
    expect(opener(w)).toBe("a");
  });
  test("undo puts both back, once; what already ended is counted as missed", async () => {
    const w = twoChats();
    const before = w.of("a");
    const { handoffId } = w.states.handOff("a", "b");
    w.archive("a");
    w.reopen("a");
    expect(w.states.undoHandOff("a", handoffId)).toEqual({ restored: 2, missed: 0 });
    expect([opener(w), w.of("a")]).toEqual(["a", before]);
    expect(w.states.undoHandOff("a", handoffId)).toEqual({ restored: 0, missed: 0 });
    const again = w.states.handOff("a", "b");
    w.github.set(7, { ...OPEN_PR, state: "MERGED" });
    await w.waits.sweep();
    expect(w.states.undoHandOff("a", again.handoffId)).toEqual({ restored: 1, missed: 1 });
  });
  test("never offered with a person among the waits, nor to a chat the system made", () => {
    const w = twoChats();
    w.db.run("INSERT INTO system_chats (topic_id, kind, created_at) VALUES ('b', 'subagent', '2026-12-22')");
    expect(w.of("a")?.handoff).toBeNull();
    w.db.run("DELETE FROM system_chats");
    expect(w.of("a")?.handoff?.topicId).toBe("b");
    w.declare("a", { state: "waiting", reason: "r", waits: [{ kind: "person", who: "the client" }] });
    expect(w.of("a")?.handoff).toBeNull();
    expect(() => w.states.handOff("a", "b")).toThrow(CloseStateRefused);
  });
});
