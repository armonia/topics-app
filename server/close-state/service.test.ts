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
import { EMBEDDED_MIGRATIONS } from "../../scripts/lib/db/migrations-embedded";
import { FINISHED_IDLE_MS, sweepFinishedSessions } from "../services/finished-session-archive";
import { HandoffRefused, recordHandoff } from "./handoff";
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
  const hook: { is: "none" | "undeclared" | "declared" } = { is: "none" };
  const states = createCloseStates({
    db, now: at, phrases: () => DEFAULT_CLOSE_PHRASES, working: (topic) => working.has(topic.id), closingHook: () => () => hook.is, broadcast: (m) => frames.push(m),
    cardChanged: (id) => cardsChanged.push(id), coalesceMs: 0,
  });
  running.push(states);
  const github = new Map<number, PrSnapshot>();
  const wakes: string[] = [];
  const isOpen = (sk: string) => (db.query("SELECT archived FROM topics WHERE session_key = ?").get(sk) as { archived: number } | null)?.archived === 0;
  const waits = createPrWaits({
    db, now: at, chatOpen: isOpen, read: async (_repo, n) => ({ ok: true, value: github.get(n) ?? OPEN_PR }),
    wakeChat: async (target) => { wakes.push(target.ownerId); return "done"; },
    onChanged: () => states.schedule(), watched: () => states.watchedPullRequests(),
    onEnded: (repo, n, state) => states.pullRequestEnded(repo, n, state),
  });
  const world = {
    db, states, waits, github, wakes, frames, working, cardsChanged, hook,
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
    /** What the real automatic archive takes once the chats have been quiet long enough. */
    swept(): string[] {
      t += FINISHED_IDLE_MS + 60_000;
      return sweepFinishedSessions({ db, phrases: () => [...DEFAULT_CLOSE_PHRASES], verdicts: () => states.verdicts(), archive: () => {}, isLive: () => false, now: () => t });
    },
  };
  return world;
}
const DONE: ["assistant", string] = ["assistant", "Fatto. Puoi chiuderla."]; // allow-italian: quoted agent phrase
/** The marks of the rows a `turn-end` hook buys (`lib/user-row-marks.ts`): the declared end-of-work one, and any other. */
const END_OF_WORK = JSON.stringify([{ kind: "hook-nudge", attempt: 1, hook: "look-back.sh", endOfWork: true }]);
const OTHER_HOOK = JSON.stringify([{ kind: "hook-nudge", attempt: 1, hook: "how-long.sh" }]);
/** Until the windows are told of something. */
const settle = async (w: { frames: unknown[] }) => { for (let i = 0; i < 200 && w.frames.length === 0; i++) await Bun.sleep(5); };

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
    await settle(w);
    expect(w.frames).toEqual([{ type: "close-state:updated", topicId: "a", state: { phase: "closable", waits: [], handoff: null } }]);
    expect(w.wakes).toEqual([]);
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
    await settle(w);
    expect(w.frames.map((f) => f.state?.phase)).toEqual(["closable"]);
  });

  test("a moment leaves when it passes, a person never does", () => {
    const w = world();
    w.chat("a", ["user", "Go"], ["assistant", "Sent."]);
    w.declare("a", { state: "waiting", reason: "launch", waits: [{ kind: "time", at: "2026-12-22T18:00:00Z" }, { kind: "person", who: "the client", note: "approves the quote" }] });
    expect(w.of("a")?.waits.map((x) => x.kind)).toEqual(["time", "person"]);
    w.tick(60 * 24 * 40);
    expect(w.of("a")).toMatchObject({ phase: "waiting", waits: [{ kind: "person", label: "the client: approves the quote" }] });
    w.chat("later", ["user", "Go"], ["assistant", "Sent."]);
    w.declare("later", { state: "waiting", reason: "launch", waits: [{ kind: "time", at: "2027-03-01T18:00:00Z" }] });
    w.tick(60 * 24 * 60);
    expect(w.of("later")?.phase).toBe("undeclared"); // the hour passed: nobody said the launch happened
  });
});

describe("with no declaration", () => {
  test("silence is no proof: a quiet chat with nothing pending is undeclared, and is not archived by itself", () => {
    const w = world();
    w.chat("quiet", ["user", "Which port?"], ["assistant", "It listens on 3001."]);
    w.chat("needs", ["user", "Move the account"], ["assistant", "I need the address of the old account."]);
    expect(["quiet", "needs"].map((id) => w.of(id))).toEqual([{ phase: "undeclared", waits: [], handoff: null }, { phase: "undeclared", waits: [], handoff: null }]);
    expect(w.swept()).toEqual([]);
  });
  test("undeclared is never archived by itself nor handed over, even with another chat open beside it", () => {
    const w = world();
    w.chat("quiet", ["user", "Which port?"], ["assistant", "It listens on 3001."]);
    w.chat("other", ["user", "x"], ["assistant", "ok"]);
    expect([w.of("quiet"), w.archivable("quiet"), w.swept()]).toEqual([{ phase: "undeclared", waits: [], handoff: null }, false, []]);
    expect(() => w.states.handOff("quiet", "other")).toThrow("does not follow");
    expect(w.of("quiet")?.phase).toBe("undeclared");
  });
  test("a card it opened and never named leaves it undeclared when it is done, not closable", () => {
    const w = world();
    w.chat("a", ["user", "Open a card"], ["assistant", "Opened."]);
    w.card("c1", "a");
    w.finish("c1");
    expect(w.of("a")?.phase).toBe("undeclared");
  });
  test("a turn that failed, was stopped or was cut is never closable, whatever the chat said", () => {
    const w = world();
    for (const ended of ["error", "stopped", "cut-by-restart", "closed-outside", "partial"]) {
      w.chat(ended, ["user", "x"]);
      w.say(ended, ...DONE, null, ended);
      expect([ended, w.of(ended)?.waits]).toEqual([ended, [{ key: "unfinished", kind: "unfinished", label: "" }]]);
    }
    // An error the row carries with no `end_reason`: how a restart says it in the chat.
    w.chat("noticed", ["user", "x"], DONE, ["user", "Go on"]);
    w.say("noticed", "assistant", "Interrupted by a restart.", JSON.stringify([{ kind: "error", text: "Interrupted" }]), null);
    expect(w.keys("noticed")).toEqual(["unfinished"]);
    expect(w.swept()).toEqual([]);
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
  // @covers CHAT-QUEUE-11
  test("a message steered into the turn that answered it is not an unanswered one", () => {
    const w = world();
    w.chat("steered", ["user", "x"], ["assistant", "Done."]);
    w.say("steered", "user", "use port 2222", JSON.stringify([{ kind: "steered", into: "steered-1" }]));
    expect(w.of("steered")?.waits.map((x) => x.kind)).not.toContain("answer");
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
    expect(w.wakes).toEqual(["sk-a"]);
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
  test("«it can be closed» stands through the end-of-work turn and its silence", () => {
    const w = world();
    w.chat("a", ["user", "x"], ["assistant", "Delivered."]);
    w.declare("a", { state: "closable", reason: "delivered" });
    // The words, when nobody declared: still the button, but the archive wants them to be the last thing said.
    w.chat("b", ["user", "x"], DONE);
    for (const id of ["a", "b"]) {
      w.say(id, "user", "Recap the session", END_OF_WORK);
      w.say(id, "assistant", "Two files, one test.");
    }
    expect([w.of("a")?.phase, w.of("b")?.phase]).toEqual(["closable", "closable"]);
    expect(w.swept()).toEqual(["a"]);
  });
  test("the newest word wins when the message after the declaration asks something or keeps the chat open", () => {
    const w = world();
    for (const [id, text] of [["asks", "Recap: two files.\n\nShall I open the follow-up card?"], ["keeps", "Recap: two files.\n\nDon't close this: waiting for the client."]] as const) {
      w.chat(id, ["user", "x"], ["assistant", "Delivered."]);
      w.declare(id, { state: "closable", reason: "delivered" });
      expect(w.of(id)?.phase).toBe("closable");
      w.say(id, "user", "Recap the session", END_OF_WORK);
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

describe("what comes after «it can be closed» and takes it back (the real automatic archive)", () => {
  function declared(text = "Delivered.") {
    const w = world();
    w.chat("a", ["user", "x"], ["assistant", text]);
    w.declare("a", { state: "closable", reason: "delivered" });
    return w;
  }
  test("nothing: it is archived", () => {
    expect(declared().swept()).toEqual(["a"]);
  });
  test("a person who writes from a channel, inside the dispatcher's envelope", () => {
    const w = declared();
    w.say("a", "user", '<messaggio da="Ann">One more thing', JSON.stringify([{ kind: "dispatched-envelope" }])); // allow-italian: the tag the channels write
    expect(w.keys("a")).toEqual(["answer"]);
    w.say("a", "assistant", "I need the password.");
    expect([w.of("a")?.phase, w.swept()]).toEqual(["undeclared", []]);
  });
  test("a wake that brings news", () => {
    const w = declared();
    w.say("a", "user", "The command ended.", JSON.stringify([{ kind: "process-exit", processId: "p", exitCode: 1, label: "checks", wake: true }]));
    w.say("a", "assistant", "The checks are red.");
    expect([w.of("a")?.phase, w.swept()]).toEqual(["undeclared", []]);
  });
  test("a turn that dies", () => {
    const w = declared();
    w.say("a", "user", "Look back at the session", END_OF_WORK);
    w.say("a", "assistant", "API error", null, "error");
    expect([w.keys("a"), w.swept()]).toEqual([["unfinished"], []]);
  });
  test("a question left before the last paragraph, even with the end-of-work turn after it", () => {
    const w = declared("Delivered.\n\nShall I also move the old account?\n\nThe rest is in the notes.");
    expect([w.of("a")?.phase, w.swept()]).toEqual(["undeclared", []]);
    w.say("a", "user", "Look back at the session", END_OF_WORK);
    w.say("a", "assistant", "Two lessons saved.");
    expect([w.of("a")?.phase, w.swept()]).toEqual(["undeclared", []]);
  });
  test("the turn of another hook, which is not the end-of-work one either", () => {
    const w = declared();
    w.hook.is = "declared";
    w.say("a", "user", "How long is left?", OTHER_HOOK);
    w.say("a", "assistant", "Nothing is left.");
    expect([w.of("a")?.phase, w.swept()]).toEqual(["undeclared", []]);
    w.say("a", ...DONE);
    w.tick(3);
    expect([w.of("a"), w.swept()]).toEqual([{ phase: "closable", waits: [], followUp: "missing", handoff: null }, []]);
  });
});

describe("the end-of-work turn the install declares", () => {
  /** A chat that said it can go, on an install with (or without) such a hook. */
  function said(is: "none" | "undeclared" | "declared", how: "words" | "declaration" = "declaration") {
    const w = world();
    w.hook.is = is;
    w.chat("a", ["user", "x"], how === "words" ? DONE : ["assistant", "Delivered."]);
    if (how === "declaration") w.declare("a", { state: "closable", reason: "delivered" });
    return w;
  }
  test("no hook: the declaration is enough", () => {
    const w = said("none");
    expect([w.of("a"), w.swept()]).toEqual([{ phase: "closable", waits: [], handoff: null }, ["a"]]);
  });
  test("hooks and none declared as the end of the work: the button, never the archive", () => {
    const w = said("undeclared");
    w.say("a", "user", "Look back at the session", END_OF_WORK);
    w.say("a", "assistant", "Two lessons saved.");
    expect([w.of("a"), w.swept()]).toEqual([{ phase: "closable", waits: [], handoff: null }, []]);
  });
  test("running: not archived, and archived once it is done", () => {
    const w = said("declared");
    w.say("a", "user", "Look back at the session", END_OF_WORK);
    w.say("a", "assistant", "Looking", null, "partial");
    w.working.add("a");
    expect([w.of("a")?.phase, w.archivable("a")]).toEqual(["working", false]);
    w.db.run("UPDATE messages SET partial = 0, end_reason = 'done', content = 'Two lessons saved.' WHERE id = 'a-3'");
    w.working.delete("a");
    w.states.noteFrame({ type: "stream:end", topicId: "a" });
    expect([w.of("a"), w.swept()]).toEqual([{ phase: "closable", waits: [], handoff: null }, ["a"]]);
  });
  test("failed: the chat waits for the turn cut half way; a resumed turn makes up for it", () => {
    const w = said("declared");
    w.say("a", "user", "Look back at the session", END_OF_WORK);
    w.say("a", "assistant", "Looking", null, "error");
    expect([w.keys("a"), w.swept()]).toEqual([["unfinished"], []]);
    w.say("a", "assistant", "Two lessons saved.");
    expect([w.of("a")?.followUp, w.swept()]).toEqual([undefined, ["a"]]);
  });
  test("never started: said after the time a hook has to answer, not before", () => {
    for (const how of ["words", "declaration"] as const) {
      const w = said("declared", how);
      expect([w.of("a")?.followUp, w.archivable("a")]).toEqual([undefined, false]);
      w.tick(3);
      expect([w.of("a")?.followUp, w.swept()]).toEqual(["missing", []]);
    }
  });
  test("a turn from before the chat said it can go is not that work", () => {
    const w = world();
    w.hook.is = "declared";
    w.chat("a", ["user", "x"], ["assistant", "Half way."]);
    w.say("a", "user", "Look back at the session", END_OF_WORK);
    w.say("a", ...DONE);
    w.tick(3);
    expect(w.of("a")?.followUp).toBe("missing");
  });
});

describe("a fact that changes reaches the windows without a reload", () => {
  /** What the windows are told after `change`, announced with the frame its service sends. */
  async function told(w: ReturnType<typeof world>, change: () => void, frame: Record<string, unknown>) {
    w.states.refresh();
    w.frames.length = 0;
    change();
    w.states.noteFrame(frame);
    await settle(w);
    return w.frames.map((f) => [f.topicId, f.state?.phase]);
  }
  const chat = () => { const w = world(); w.chat("a", ["user", "x"], DONE); return w; };
  test("a question answered", async () => {
    const w = chat();
    w.db.run("INSERT INTO open_questions (id, topic_id, question, created_at) VALUES ('q', 'a', 'Keep the cache?', '2026-12-22T09:00:00Z')");
    expect(w.of("a")?.phase).toBe("waiting");
    expect(await told(w, () => w.db.run("UPDATE open_questions SET status = 'answered'"), { type: "open-questions:updated", topicId: "a" })).toEqual([["a", "closable"]]);
  });
  test("a goal closed", async () => {
    const w = chat();
    w.db.run("INSERT INTO topic_goals (id, topic_id, content, created_at) VALUES ('g', 'a', 'Ship it', '2026-12-22T09:00:00Z')");
    expect(w.of("a")?.phase).toBe("waiting");
    expect(await told(w, () => w.db.run("UPDATE topic_goals SET status = 'achieved'"), { type: "goal:updated", topicId: "a" })).toEqual([["a", "closable"]]);
  });
  test("a background job over", async () => {
    for (const frame of [{ type: "background:changed", sessionKey: "sk-a" }, { type: "attention:updated", row: { subject: "topic:a" } }]) {
      const w = chat();
      w.working.add("a");
      expect(await told(w, () => w.working.delete("a"), frame)).toEqual([["a", "closable"]]);
    }
  });
  test("a turn over, with the words it ended on", async () => {
    const w = world();
    w.chat("a", ["user", "x"]);
    w.db.run("INSERT INTO messages (id, session_key, role, content, timestamp, sort_order, partial) VALUES ('m', 'sk-a', 'assistant', 'Working', '2026-12-22T09:00:09Z', 1, 1)");
    w.working.add("a");
    const end = () => { w.db.run("UPDATE messages SET partial = 0, end_reason = 'done', content = ? WHERE id = 'm'", [DONE[1]]); w.working.delete("a"); };
    expect(await told(w, end, { type: "stream:end", topicId: "a", sessionKey: "sk-a" })).toEqual([["a", "closable"]]);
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
    expect(w.wakes).toEqual(["sk-b"]);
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
    expect(w.wakes).toEqual(["sk-b"]);
  });
  test("two chats that only name the pull request: the receiver gets a wait that wakes it", async () => {
    const w = world();
    const waits = [{ kind: "pr", repo: REPO, number: 5 }];
    for (const id of ["a", "b"]) { w.chat(id, ["user", "x"], ["assistant", "ok"]); w.declare(id, { state: "waiting", reason: "r", waits }); }
    w.states.handOff("a", "b");
    w.archive("a");
    w.github.set(5, { ...OPEN_PR, state: "MERGED" });
    await w.waits.sweep();
    expect(w.wakes).toEqual(["sk-b"]);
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
  test("a card whose outcome wakes a third chat is neither offered nor moved", () => {
    const w = twoChats();
    w.chat("c", ["user", "x"], ["assistant", "I opened it."]);
    w.db.run("UPDATE pr_waits SET state = 'cancelled'");
    w.db.run("UPDATE tasks SET origin_topic_id = 'c' WHERE id = 'c1'");
    w.declare("a", { state: "waiting", reason: "r", waits: [{ kind: "card", task_id: "c1" }] });
    // `b` follows the card too, but its end wakes `c`: only `c` can take it.
    expect(w.of("a")?.handoff?.topicId).toBe("c");
    w.db.run("INSERT INTO system_chats (topic_id, kind, created_at) VALUES ('c', 'subagent', '2026-12-22')");
    expect(w.of("a")?.handoff).toBeNull();
    const end = (id: string) => ({ topicId: id, sessionKey: `sk-${id}` });
    expect(() => recordHandoff(w.db, end("a"), end("b"), [{ key: "card:c1", kind: "card", label: "", taskId: "c1" }], new Date())).toThrow(HandoffRefused);
    expect(opener(w)).toBe("c");
  });
  test("undo reopens the wait the hand-over cancelled because the other chat had its own", () => {
    const w = twoChats();
    w.waitFor("b", 7);
    const rows = () => w.db.query("SELECT session_key AS who, state FROM pr_waits ORDER BY session_key").all();
    const { handoffId } = w.states.handOff("a", "b");
    expect(rows()).toEqual([{ who: "sk-a", state: "cancelled" }, { who: "sk-b", state: "open" }]);
    expect(w.states.undoHandOff("a", handoffId)).toEqual({ restored: 2, missed: 0 });
    expect(rows()).toEqual([{ who: "sk-a", state: "open" }, { who: "sk-b", state: "open" }]);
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
