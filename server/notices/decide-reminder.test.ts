/**
 * «Decide» rings again until the person answers: the attention store on a real
 * database, a fake clock, one case or more per rule of the requirement.
 *
 * @covers NOTIF-ROUTE-07
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectIdForPath } from "../../shared/board-base";
import { noticeRingSchema } from "../../shared/ws-outbound-attention";
import {
  closeHold, configureAttentionStore, markAttentionSeen, openHold, openQuestions, recomposeAttentionOnBoot,
  resetAttentionStore, setCard, setClosed, turnStarted,
} from "../attention/store";
import { closeDatabase, getDatabase, initDatabase } from "../../scripts/lib/db/db";
import { ringOpenDecisions, type DecideReminderDeps } from "./decide-reminder";
import { noticePersonOf, readNoticePreference, writeNoticePreference } from "./preferences";
import { DEFAULT_NOTICE_PREFERENCE, type NoticePreference } from "./routing";

const MIN = 60_000;
const T0 = Date.parse("2026-01-01T10:00:00.000Z");
const REPO = join(import.meta.dir, "..", "..");
const savedDataDir = process.env.TOPICS_DATA_DIR;

let root = "";
let clock = T0;
let start = T0;
let pushes = 0;
let rings: { at: number; frame: Record<string, unknown> }[] = [];
let topics: Record<string, NonNullable<ReturnType<DecideReminderDeps["topicOf"]>>> = {};

function wire(): void {
  configureAttentionStore({
    db: () => getDatabase(), now: () => clock, recordRow: () => null, broadcast: () => {},
    sendPush: () => { pushes++; }, describe: () => ({ name: "Chat" }),
  }, { fresh: true });
}

/** The server stops and comes back: nothing survives but the database. */
function restart(cards: { taskId: string; status: "review"; since: string }[] = []): void {
  resetAttentionStore();
  closeDatabase();
  initDatabase(REPO, root);
  wire();
  recomposeAttentionOnBoot({ liveProcess: () => true, cards: () => cards });
}

/** The timer of the server, from now to `minute` after the start. */
function runTo(minute: number): void {
  while (clock + 5_000 <= start + minute * MIN) {
    clock += 5_000;
    ringOpenDecisions({
      db: getDatabase(), now: () => clock, questions: openQuestions,
      topicOf: (id) => topics[id] ?? { projectPath: null },
      sendToPerson: (_person, frame) => { rings.push({ at: clock, frame: frame as unknown as Record<string, unknown> }); },
    });
  }
}
const ringMinutes = () => rings.map((r) => Math.round((r.at - start) / MIN));

const me = () => noticePersonOf(getDatabase(), null);
function choose(sound: Partial<NoticePreference["sound"]>, over: Partial<NoticePreference> = {}): void {
  writeNoticePreference(getDatabase(), me(), "decide", { ...DEFAULT_NOTICE_PREFERENCE, ...over, sound: { ...DEFAULT_NOTICE_PREFERENCE.sound, ...sound } });
}
function ask(subject: string, id = `q:${subject}`): void {
  turnStarted(subject);
  openHold(subject, "ask", { kind: "question", id, text: "Which one?" });
}
function card(id: string, project = "p1"): void {
  const at = new Date(clock).toISOString();
  getDatabase().run("INSERT OR REPLACE INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES (?, ?, 'Approve me', 'review', ?, ?)", [id, project, at, at]);
  setCard(`task:${id}`, { status: "review", since: at });
}
const muteProject = (path: string) => getDatabase().run("INSERT OR REPLACE INTO ui_state (key, value) VALUES ('settings', ?)", [JSON.stringify({ mutedProjects: [path] })]);
const askedAt = (subject: string) => (getDatabase().query("SELECT asked_at FROM subject_attention WHERE subject = ?").get(subject) as { asked_at: string | null }).asked_at;

beforeEach(() => {
  resetAttentionStore();
  closeDatabase();
  if (root) rmSync(root, { recursive: true, force: true });
  root = mkdtempSync(join(tmpdir(), "decide-reminder-"));
  process.env.TOPICS_DATA_DIR = root;
  initDatabase(REPO, root);
  clock = start = T0;
  pushes = 0;
  rings = [];
  topics = {};
  wire();
});
afterAll(() => {
  resetAttentionStore();
  closeDatabase();
  if (savedDataDir === undefined) delete process.env.TOPICS_DATA_DIR; else process.env.TOPICS_DATA_DIR = savedDataDir;
  rmSync(root, { recursive: true, force: true });
});

describe("1. off unless chosen", () => {
  test("nobody who chose nothing, or chose only other things, hears it again", () => {
    ask("topic:a");
    runTo(30);
    choose({ volume: 80, repeat: 3 });
    runTo(70);
    expect(readNoticePreference(getDatabase(), me(), "decide").sound.againMin).toBeNull();
    expect(rings).toEqual([]);
  });
});

describe("2. it stops with the answer", () => {
  test("an answered question is quiet from then on; having seen it is no answer", () => {
    choose({ againMin: 5 });
    ask("topic:a");
    runTo(6);
    markAttentionSeen([{ subject: "topic:a", epoch: 1, turnAt: null }]);
    runTo(11);
    expect(ringMinutes()).toEqual([5, 10]);
    closeHold("topic:a", "ask");
    runTo(40);
    expect(ringMinutes()).toEqual([5, 10]);
  });

  test("a card approved or withdrawn, and a chat closed, are quiet too", () => {
    choose({ againMin: 2 });
    card("t1");
    runTo(3);
    setCard("task:t1", null);
    ask("topic:a");
    runTo(6);
    setClosed("topic:a", { archived: true });
    runTo(30);
    expect(ringMinutes()).toEqual([2, 5]);
  });
});

describe("3. one sound per round", () => {
  test("three open questions ring once each round, counted from the newest", () => {
    choose({ againMin: 5 });
    ask("topic:a");
    runTo(1);
    ask("topic:b");
    runTo(2);
    card("t1");
    runTo(18);
    expect(ringMinutes()).toEqual([7, 12, 17]);
  });
});

describe("4. it keeps quiet when the first notice would", () => {
  test("no sound inside the quiet hours, and none made up when they end", () => {
    clock = start = Date.parse("2026-01-01T07:41:00.000Z");
    choose({ againMin: 5, quietHours: { from: "22:00", to: "08:00", tz: "UTC" } });
    ask("topic:a");
    runTo(19); // 08:00, the hours are over: the rounds of 07:46, 07:51 and 07:56 are gone
    expect(rings).toEqual([]);
    runTo(26);
    expect(ringMinutes()).toEqual([20, 25]);
  });

  test.each([
    ["the sound off", () => choose({ againMin: 5, on: false })],
    ["the computer channel off", () => choose({ againMin: 5 }, { mac: false })],
    ["a muted chat", () => { choose({ againMin: 5 }); topics.a = { muted: true }; }],
    ["a muted project", () => { choose({ againMin: 5 }); topics.a = { projectPath: "/work/alfa" }; muteProject("/work/alfa"); }],
  ])("%s", (_what, set) => {
    set();
    ask("topic:a");
    runTo(30);
    expect(rings).toEqual([]);
  });

  test("a card of a muted project, by the folder the board id comes from or by the project's row", () => {
    choose({ againMin: 5 });
    getDatabase().run("INSERT INTO projects (id, path, name, slug, created_at, updated_at) VALUES ('p1', '/work/alfa', 'alfa', 'alfa', 0, 0)");
    muteProject("/work/alfa");
    card("t1", "p1");
    card("t2", projectIdForPath("/work/alfa"));
    runTo(30);
    expect(rings).toEqual([]);
  });
});

describe("5. one hour at most", () => {
  test.each([[2, 30], [5, 12], [15, 4]])("every %i minutes: %i rings, then silence", (every, times) => {
    choose({ againMin: every as 2 | 5 | 15 });
    ask("topic:a");
    runTo(120);
    expect(rings).toHaveLength(times);
    expect(ringMinutes().at(-1)).toBe(60);
  });
});

describe("6. a restart neither starts over nor bursts", () => {
  test("the start and the last round are read back from the database", () => {
    choose({ againMin: 5 });
    card("t1");
    const since = new Date(T0).toISOString();
    runTo(7);
    restart([{ taskId: "t1", status: "review", since }]);
    expect(askedAt("task:t1")).toBe(since);
    runTo(11);
    expect(ringMinutes()).toEqual([5, 10]);
  });

  test("four rounds missed while down are one ring, and nothing when no round is due", () => {
    choose({ againMin: 5 });
    card("t1");
    const cards = [{ taskId: "t1", status: "review" as const, since: new Date(T0).toISOString() }];
    runTo(6);
    clock = T0 + 28 * MIN;
    restart(cards);
    runTo(32);
    expect(ringMinutes()).toEqual([5, 28]);
    restart(cards);
    runTo(32.5);
    expect(ringMinutes()).toEqual([5, 28]);
    runTo(34);
    expect(ringMinutes()).toEqual([5, 28, 33]);
    // Down past the hour: nothing is left to ring.
    clock = T0 + 90 * MIN;
    restart(cards);
    runTo(120);
    expect(ringMinutes()).toEqual([5, 28, 33]);
  });

  test("a chat question said again by its bridge keeps its first start", () => {
    choose({ againMin: 5 });
    ask("topic:a", "old-process-id");
    const first = askedAt("topic:a");
    runTo(6);
    restart();
    // Until the bridge says it again nobody knows it is still open.
    runTo(9);
    openHold("topic:a", "ask", { kind: "question", id: "new-process-id", text: "Which one?" });
    expect(askedAt("topic:a")).toBe(first);
    runTo(11);
    expect(ringMinutes()).toEqual([5, 10]);
  });
});

describe("8. a sound, nothing else", () => {
  test("the ring carries the chosen sound and no banner, and pushes nothing more", () => {
    choose({ againMin: 2, id: "beacon", volume: 70, repeat: 3 });
    ask("topic:a");
    expect(pushes).toBe(1);
    runTo(5);
    expect(pushes).toBe(1);
    expect(rings).toHaveLength(2);
    expect(noticeRingSchema.safeParse(rings[0].frame).success).toBe(true);
    expect(rings[0].frame).toEqual({ type: "notice:ring", id: `${me()}@${T0 + 2 * MIN}`, sound: { id: "beacon", volume: 70, repeat: 3 } });
    expect(rings[1].frame.id).not.toBe(rings[0].frame.id);
  });
});
