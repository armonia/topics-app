/**
 * A chat declared closable is archived by itself when what remains lives in
 * cards that carry their own work, never under the eyes of a person.
 *
 * @covers CHAT-CLOSE-02, TOPIC-DONE-01
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { DEFAULT_CLOSE_PHRASES } from "../../shared/close-phrase";
import { EMBEDDED_MIGRATIONS } from "../../scripts/lib/db/migrations-embedded";
import { chatIsOnScreen } from "../lib/watched-chat";
import { prepareTurnMessages } from "../routes/chat-prepare";
import { recordRetirement, retirementReason } from "../services/retirement";
import { FINISHED_IDLE_MS, sweepFinishedSessions } from "../services/finished-session-archive";
import { createCloseStates, type CloseStates } from "./service";

const START = Date.parse("2026-12-22T09:00:00Z");

const schema = (() => {
  const db = new Database(":memory:");
  for (const m of EMBEDDED_MIGRATIONS) if (m.sql.replace(/--.*$/gm, "").trim()) db.run(m.sql);
  return db.serialize();
})();

const running: CloseStates[] = [];
afterEach(() => { for (const s of running.splice(0)) s.stop(); });

interface Card { status?: string; description?: string | null; bar?: string | null; dispatch?: string | null; opener?: string; worker?: string }

function world() {
  const db = Database.deserialize(schema);
  let t = START;
  const at = () => new Date(t).toISOString();
  const working = new Set<string>();
  const watched = new Set<string>();
  const archived: string[] = [];
  const states = createCloseStates({ db, now: () => new Date(t), phrases: () => DEFAULT_CLOSE_PHRASES, working: (topic) => working.has(topic.id), broadcast: () => {}, coalesceMs: 0 });
  running.push(states);
  return {
    db, states, working, watched,
    /** A chat whose agent delivered and declared it closable. */
    closableChat(id: string) {
      db.run("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", [id, `Chat ${id}`, id, `sk-${id}`, at(), at()]);
      for (const [order, role, content] of [[0, "user", "Do it"], [1, "assistant", "Delivered."]] as const) {
        t += 1_000;
        db.run("INSERT INTO messages (id, session_key, role, content, timestamp, sort_order, end_reason) VALUES (?, ?, ?, ?, ?, ?, ?)", [`${id}-${order}`, `sk-${id}`, role, content, at(), order, role === "assistant" ? "done" : null]);
      }
      t += 1_000;
      states.declare(`sk-${id}`, { state: "closable", reason: "delivered" });
    },
    card(id: string, c: Card) {
      db.run(
        "INSERT INTO tasks (id, project_id, text, description, bar, status, dispatch_state, origin_topic_id, created_by_topic_id, assigned_topic_id, created_at, updated_at) VALUES (?, 'p', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [id, `Card ${id}`, c.description === undefined ? "Measure it" : c.description, c.bar === undefined ? "The number is on the card" : c.bar, c.status ?? "todo", c.dispatch ?? null, c.opener ?? null, c.opener ?? null, c.worker ?? null, at(), at()],
      );
    },
    of(id: string) { states.refresh(); return states.published(id); },
    keys(id: string) { return this.of(id)?.waits.map((w) => w.key); },
    sweep(): string[] {
      t += FINISHED_IDLE_MS + 60_000;
      return sweepFinishedSessions({
        db, phrases: () => [...DEFAULT_CLOSE_PHRASES], verdicts: () => states.verdicts(), isLive: () => false, now: () => t,
        isWatched: (topicId) => watched.has(topicId),
        archive: (topicId) => { archived.push(topicId); db.run("UPDATE topics SET archived = 1 WHERE id = ?", [topicId]); },
      });
    },
  };
}

describe("a card that carries its own work does not hold the chat that opened it", () => {
  test("planned for a date: archived by itself, the card untouched and still linked", () => {
    const w = world();
    w.closableChat("a");
    w.card("c1", { opener: "a" });
    w.db.run("UPDATE tasks SET scheduled_at = '2027-01-05T09:00:00Z', scheduled_by = 'assistant' WHERE id = 'c1'");
    const before = w.db.query("SELECT * FROM tasks WHERE id = 'c1'").get();
    expect(w.of("a")).toEqual({ phase: "closable", waits: [], handoff: null });
    expect(w.sweep()).toEqual(["a"]);
    expect(w.db.query("SELECT * FROM tasks WHERE id = 'c1'").get()).toEqual(before as object);
  });

  test("queued, at work or in review", () => {
    const w = world();
    for (const status of ["todo", "in_progress", "review"]) {
      w.closableChat(status);
      w.card(`c-${status}`, { opener: status, status });
    }
    expect(w.sweep().sort()).toEqual(["in_progress", "review", "todo"]);
  });

  test("without a description or a bar, or failed, the card still holds the chat and is named", () => {
    const w = world();
    const cases: Array<[string, Card]> = [["nodesc", { description: null }], ["nobar", { bar: " " }], ["failed", { dispatch: "failed" }]];
    for (const [id, card] of cases) {
      w.closableChat(id);
      w.card(`c-${id}`, { ...card, opener: id });
      expect(w.keys(id)).toEqual([`card:c-${id}`]);
    }
    expect(w.sweep()).toEqual([]);
  });

  test("a card worked in the chat itself holds it", () => {
    const w = world();
    w.closableChat("a");
    w.card("c1", { opener: "a", worker: "a", status: "in_progress" });
    expect(w.sweep()).toEqual([]);
  });

  test("a declared wait on such a card does not hold the chat; on a person, or a bare card, it does", () => {
    const w = world();
    w.card("0b8c1f2a-0000-4222-8333-000000000001", {});
    w.card("0b8c1f2b-0000-4222-8333-000000000002", { bar: null });
    const carried = { kind: "card", task_id: "0b8c1f2a" };
    const cases: Array<[string, object[]]> = [["alone", [carried]], ["both", [carried, { kind: "person", who: "the client" }]], ["bare", [{ kind: "card", task_id: "0b8c1f2b" }]]];
    for (const [id, waits] of cases) {
      w.closableChat(id);
      w.states.declare(`sk-${id}`, { state: "waiting", reason: "measure", waits });
    }
    expect(w.of("alone")).toEqual({ phase: "closable", waits: [], handoff: null });
    expect([w.of("both")?.waits.map((x) => x.kind), w.of("bare")?.waits.map((x) => x.kind)]).toEqual([["person"], ["card"]]);
    expect(w.sweep()).toEqual(["alone"]);
  });

  test("an open question keeps the chat open and is named", () => {
    const w = world();
    w.closableChat("a");
    w.card("c1", { opener: "a" });
    w.db.run("INSERT INTO open_questions (id, topic_id, question, status, created_at) VALUES ('q1', 'a', 'Which account?', 'open', ?)", [new Date(START).toISOString()]);
    expect(w.of("a")).toMatchObject({ phase: "waiting", waits: [{ kind: "question", label: "Which account?" }] });
    expect(w.sweep()).toEqual([]);
  });

  test("an agent at work keeps the chat open, and it is archived once the agent is done", () => {
    const w = world();
    w.closableChat("a");
    w.card("c1", { opener: "a" });
    w.working.add("a");
    expect(w.of("a")?.phase).toBe("working");
    expect(w.sweep()).toEqual([]);
    w.working.delete("a");
    expect(w.sweep()).toEqual(["a"]);
  });

  test("a chat on a person's screen is not closed under their eyes", () => {
    const w = world();
    w.closableChat("a");
    w.card("c1", { opener: "a" });
    w.watched.add("a");
    expect(w.sweep()).toEqual([]);
    w.watched.delete("a");
    expect(w.sweep()).toEqual(["a"]);
  });
});

test("on screen is an awake window with the chat in front or in a pane: not a sleeping one, not a tab behind", () => {
  const socket = (presence: string[], readyState = 1) => ({ readyState, data: { id: "w", presenceTopicIds: presence, openTopicIds: new Set(["a"]) } }) as never;
  const sees = (presence: string[], focus: { subject: string | null; awake: boolean } | undefined, readyState = 1) => chatIsOnScreen([socket(presence, readyState)], "a", () => focus);
  expect(sees([], { subject: "topic:a", awake: true })).toBe(true);
  expect(sees(["a"], { subject: "topic:b", awake: true })).toBe(true);
  expect(sees(["a"], { subject: "topic:a", awake: false })).toBe(false);
  expect(sees([], { subject: "topic:b", awake: true })).toBe(false);
  expect(sees(["a"], undefined)).toBe(false);
  expect(sees(["a"], { subject: "topic:a", awake: true }, 3)).toBe(false);
  // A client that says what has a box: a tab of the window behind another is not on screen.
  const behind = { readyState: 1, data: { id: "w", presenceTopicIds: ["a", "b"], shownTopicIds: ["b"] } } as never;
  expect(chatIsOnScreen([behind], "a", () => ({ subject: "topic:b", awake: true }))).toBe(false);
});

test("a person writing into a chat the sweep closed reopens it; one a person closed is left as it was", () => {
  const db = Database.deserialize(schema);
  const write = (reason: string, sentByPerson: boolean) => {
    const id = `${reason}-${sentByPerson}`;
    const topic = { id, archived: true } as { id: string; archived: boolean };
    recordRetirement(db, "topic", id, new Date(START).toISOString(), reason);
    prepareTurnMessages({
      sentByPerson, matchedTopic: topic, broadcastToAll: () => {},
      ctx: { db, getTopicById: () => topic, saveSingleTopic: () => {} },
    } as never);
    return { archived: topic.archived, reason: retirementReason(db, "topic", id) };
  };
  expect(write("finished-session", true)).toEqual({ archived: false, reason: null });
  expect(write("finished-session", false)).toEqual({ archived: true, reason: "finished-session" });
  expect(write("archive", true)).toEqual({ archived: true, reason: "archive" });
});
