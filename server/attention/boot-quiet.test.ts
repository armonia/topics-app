/**
 * A START SAYS ONLY WHAT CHANGED.
 *
 * Every start recomposes every subject the table holds, archive included. It used
 * to forget what the windows already held, so each one was written again and sent
 * on its own frame: on 23/12 at 08:28 that was 16,714 rows and as many frames, to
 * windows that drop nearly all of them (an idle row with nothing to show).
 *
 * The windows here are the client's rule in small: `attention:init` replaces,
 * `attention:updated` sets one row, and a row that shows nothing is no row.
 * @covers ATTN-07
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { AttentionSnapshot } from "../../shared/attention";
import { attentionActions, attentionOf, needsSeen, useAttentionStore } from "../../client/src/state/attention";
import { closeDatabase, getDatabase, initDatabase } from "../../scripts/lib/db/db";
import { configureNotificationRegistry, __resetNotificationRegistry } from "../notification-registry";
import {
  attentionInitFrame,
  configureAttentionStore,
  getAttention,
  markAttentionSeen,
  noteUnreadChanged,
  recomposeAttentionOnBoot,
  recomposeAttentionOnBootYielding,
  resetAttentionStore,
  setBackgroundTasks,
  setCard,
  turnEnded,
  turnStarted,
} from "./store";

let tmpRoot: string;
beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "attn-boot-quiet-"));
  const migDir = join(tmpRoot, "runtime", "db", "migrations");
  mkdirSync(migDir, { recursive: true });
  const real = join(import.meta.dir, "..", "db", "migrations");
  for (const f of readdirSync(real)) if (f.endsWith(".sql")) writeFileSync(join(migDir, f), readFileSync(join(real, f), "utf-8"));
  initDatabase(tmpRoot);
  configureNotificationRegistry({ isTopicArchived: () => false });
});
afterAll(() => {
  resetAttentionStore();
  __resetNotificationRegistry();
  try { closeDatabase(); } catch { /* closed */ }
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

type Frame = { type: string; row?: AttentionSnapshot; rows?: AttentionSnapshot[]; live?: boolean; announce?: unknown };
const pushes: unknown[] = [];
const frames: Frame[] = [];
const unread = new Map<string, number>();
const windows = new Set<Window>();
/** Whether the store reads the chats with unread at once, as the server does, or one by one. */
let oneRead = true;

const shows = (r: AttentionSnapshot) => r.state !== "idle" || r.lit || r.unread > 0 || r.turnUnseen || r.background.length > 0;

/** What a window holds: the client's store, without the drawing. */
class Window {
  rows = new Map<string, AttentionSnapshot>();
  constructor() { this.take(attentionInitFrame() as Frame); windows.add(this); }
  take(f: Frame): void {
    if (f.type === "attention:init") this.rows = new Map(f.rows!.filter(shows).map((r) => [r.subject, r]));
    if (f.type === "attention:updated") { if (shows(f.row!)) this.rows.set(f.row!.subject, f.row!); else this.rows.delete(f.row!.subject); }
  }
}

function configure(): void {
  configureAttentionStore({
    sendPush: (p) => { pushes.push(p); },
    broadcast: (f) => { const frame = structuredClone(f) as Frame; frames.push(frame); for (const w of windows) w.take(frame); },
    unreadOf: (id) => unread.get(id) ?? 0,
    unreadTopics: () => (oneRead ? new Set([...unread].filter(([, n]) => n > 0).map(([id]) => id)) : null),
    resetUnread: (id) => { unread.delete(id); },
    graceMs: 0,
  });
}
/** The server stops and starts: the sockets drop, memory goes, the table stays. */
function restart(): void {
  resetAttentionStore();
  windows.clear();
  frames.length = 0;
  pushes.length = 0;
  configure();
}
beforeEach(() => {
  unread.clear();
  getDatabase().run("DELETE FROM notification_log");
  getDatabase().run("DELETE FROM subject_attention");
  restart();
});

const writtenAt = () => getDatabase().query("SELECT subject, updated_at FROM subject_attention ORDER BY subject").all();
/** What a window must hold, asked of the store subject by subject. */
const truth = () => new Map((getDatabase().query("SELECT subject FROM subject_attention").all() as Array<{ subject: string }>)
  .map(({ subject }) => getAttention(subject)).filter(shows).map((r) => [r.subject, r]));
const task = (id: string) => ({ [id]: { kind: "bash" as const, label: "build", startedAt: "2026-12-23T07:00:00.000Z" } });

/** `n` subjects as a real table holds them: nearly all idle, a few finished and not seen, a few cards that wait. */
function seed(n: number): void {
  const at = "2026-12-20T10:00:00.000Z";
  const insert = getDatabase().prepare(
    "INSERT INTO subject_attention (subject, state, since, epoch, seen_epoch, last_turn, seen_at, updated_at) VALUES (?, 'idle', ?, 1, 1, ?, ?, ?)",
  );
  getDatabase().transaction(() => {
    for (let i = 0; i < n; i++) insert.run(`topic:t${i}`, at, JSON.stringify({ id: `m${i}`, outcome: "done", at }), i % 50 === 0 ? null : at, at);
  })();
  restart();
  recomposeAttentionOnBoot({ liveProcess: () => true });
  restart();
}

describe("the start of the server", () => {
  it("16,500 unchanged subjects: no frame, no row written, the same state", () => {
    seed(16_500);
    const window = new Window();
    const before = writtenAt();
    const held = new Map(window.rows);
    expect(held.size).toBe(330);
    recomposeAttentionOnBoot({ liveProcess: () => true });
    console.log(`[attention-boot] 16,500 unchanged subjects: ${frames.length} frames`);
    expect(frames.length).toBe(0);
    expect(writtenAt()).toEqual(before);
    expect(window.rows).toEqual(held);
    expect(truth()).toEqual(held);
  });

  it("a few changes: one frame each, never announced", () => {
    seed(200);
    turnStarted("topic:dead");
    setBackgroundTasks("topic:dead", task("b1"));
    turnEnded("topic:dead", { turnId: "d1", outcome: "done" });
    restart();
    const window = new Window();
    recomposeAttentionOnBoot({
      liveProcess: (s) => s !== "topic:dead",
      cards: () => [{ taskId: "review", status: "review", since: "2026-12-23T07:00:00.000Z", projectId: "p", title: "Card" }],
    });
    expect(frames.map((f) => [f.type, f.row?.subject, f.live]).sort()).toEqual([
      ["attention:updated", "task:review", false],
      ["attention:updated", "topic:dead", false],
    ]);
    expect(window.rows.get("topic:dead")?.outcome).toBe("error");
    expect(window.rows).toEqual(truth());
    expect(pushes).toEqual([]);
  });

  it("many changes: one frame with the whole state, the idle chats with unread included", () => {
    seed(500);
    const window = new Window();
    unread.set("t1", 3); // idle, and it says something
    const archived = new Set(Array.from({ length: 40 }, (_, i) => `topic:t${i * 50}`).filter((s) => s !== "topic:t0"));
    const cards = Array.from({ length: 60 }, (_, i) => ({ taskId: `c${i}`, status: "review" as const, since: "2026-12-23T07:00:00.000Z" }));
    recomposeAttentionOnBoot({ liveProcess: () => true, cards: () => cards, archived: () => archived });
    expect(frames.map((f) => f.type)).toEqual(["attention:init"]);
    const { rows } = window;
    expect(rows.get("topic:t1")?.unread).toBe(3);
    expect(rows).toEqual(truth());
    expect(rows.size).toBe(62);
    expect(pushes).toEqual([]);
    // And the next change of one of them is heard: the frame counted as said.
    frames.length = 0;
    setCard("task:c0", null);
    expect(frames.map((f) => [f.type, f.row?.state])).toEqual([["attention:updated", "idle"]]);
  });

  for (const atOnce of [true, false]) {
    it(`chats at rest keep their unread through the one frame, and «Mark all as read» clears them (read ${atOnce ? "at once" : "one by one"})`, () => {
      oneRead = atOnce;
      try {
        seed(500);
        const atRest = ["t1", "t2", "t3"];
        const news = () => ({
          liveProcess: () => true,
          cards: () => Array.from({ length: 30 }, (_, i) => ({ taskId: `c${i}`, status: "review" as const, since: "2026-12-23T07:00:00.000Z" })),
        });
        // Already said before the start's recomposition: they are not news of it.
        for (const id of atRest) { unread.set(id, 2); noteUnreadChanged(id); }
        const connected = new Window();
        attentionActions.applyFrame(attentionInitFrame());
        frames.length = 0;
        recomposeAttentionOnBoot(news());
        expect(frames.map((f) => f.type)).toEqual(["attention:init"]);
        const sent = frames[0];
        // Nothing to say, not in the frame.
        expect(sent.rows!.every(shows)).toBe(true);
        expect(sent.rows!.some((r) => r.subject === "topic:t4")).toBe(false);
        // The rule is one: a window that connects now is given the same rows.
        expect(sent.rows).toEqual((attentionInitFrame() as Frame).rows!);
        for (const id of atRest) expect(connected.rows.get(`topic:${id}`)).toMatchObject({ state: "idle", unread: 2 });

        // The client itself: its store takes the frame, its rule says which chats «Mark all as read» sends.
        attentionActions.applyFrame(sent);
        const toSee = () => atRest.map((id) => attentionOf(useAttentionStore.getState().rows, `topic:${id}`)).filter(needsSeen);
        expect(toSee().map((a) => a.unread)).toEqual([2, 2, 2]);
        frames.length = 0;
        markAttentionSeen(toSee().map((a) => ({ subject: a.subject, epoch: a.epoch, turnAt: a.lastTurnAt })));
        for (const f of frames) attentionActions.applyFrame(f);
        expect(toSee()).toEqual([]);
        expect([...unread.values()]).toEqual([]);
        for (const id of atRest) expect(connected.rows.has(`topic:${id}`)).toBe(false);
      } finally {
        oneRead = true;
        attentionActions.reset();
      }
    });
  }

  it("16,500 unchanged subjects, 300 of them at rest with unread: still no frame", () => {
    seed(16_500);
    for (let i = 0; i < 300; i++) unread.set(`t${i * 50 + 1}`, 1);
    const window = new Window();
    expect(window.rows.size).toBe(630);
    const before = writtenAt();
    recomposeAttentionOnBoot({ liveProcess: () => true });
    expect(frames.length).toBe(0);
    expect(writtenAt()).toEqual(before);
    expect(window.rows).toEqual(truth());
  });

  it("a turn that closes while the start runs rings at once, and only once", async () => {
    seed(300);
    const window = new Window();
    let rang = -1;
    const boot = recomposeAttentionOnBootYielding({
      liveProcess: () => true,
      cards: () => Array.from({ length: 30 }, (_, i) => ({ taskId: `c${i}`, status: "review" as const, since: "2026-12-23T07:00:00.000Z" })),
    });
    setTimeout(() => { turnStarted("topic:live"); turnEnded("topic:live", { turnId: "now", outcome: "done" }); rang = frames.length; }, 0);
    await new Promise((r) => setTimeout(r, 0));
    await boot;
    expect(rang).toBeGreaterThan(0);
    expect(frames.filter((f) => f.announce).map((f) => f.row?.subject)).toEqual(["topic:live"]);
    expect(pushes.length).toBe(1);
    expect(window.rows).toEqual(truth());
  });

  it("a start that breaks halfway still says what it had changed", () => {
    seed(100);
    const window = new Window();
    let asked = 0;
    expect(() => recomposeAttentionOnBoot({
      archived: () => new Set(["topic:t0"]),
      liveProcess: () => { if (++asked > 50) throw new Error("reader"); return true; },
    })).toThrow("reader");
    expect(getAttention("topic:t0").state).toBe("idle");
    expect(window.rows.has("topic:t0")).toBe(false);
  });

  it("windows that connect before, during and after a start end with the state of the server, on 40 random starts", async () => {
    let s = 11;
    const pick = (n: number) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) % n; };
    for (let round = 0; round < 40; round++) {
      getDatabase().run("DELETE FROM subject_attention");
      unread.clear();
      restart();
      seed(120);
      for (let i = 0; i < 12; i++) if (pick(2)) { const id = `topic:w${i}`; turnStarted(id); setBackgroundTasks(id, task(`b${i}`)); turnEnded(id, { turnId: `w${i}`, outcome: "done" }); }
      restart();
      const all: Window[] = [new Window()];
      const archived = new Set(Array.from({ length: pick(60) }, () => `topic:t${pick(120)}`));
      let step = 0;
      const act = () => {
        const id = `topic:t${pick(120)}`;
        const what = pick(6);
        if (what === 0) all.push(new Window());
        if (what === 1) { turnStarted(id); turnEnded(id, { turnId: `r${round}-${step}`, outcome: pick(3) ? "done" : "error" }); }
        if (what === 2) { const a = getAttention(id); markAttentionSeen([{ subject: id, epoch: a.epoch, turnAt: a.lastTurnAt }]); }
        if (what === 3) setCard(`task:c${pick(40)}`, pick(2) ? { status: "review", since: "2026-12-23T07:00:00.000Z" } : null);
        if (what === 4) turnStarted(id);
        if (what === 5) { unread.set(id.slice("topic:".length), 1 + pick(5)); noteUnreadChanged(id.slice("topic:".length)); }
      };
      for (let i = 0; i < pick(4); i++) act();
      const boot = recomposeAttentionOnBootYielding({
        liveProcess: (x) => { step++; return !x.startsWith("topic:w") || x.length % 2 === 0; },
        cards: () => Array.from({ length: pick(40) }, (_, i) => ({ taskId: `c${i}`, status: "review" as const, since: "2026-12-23T07:00:00.000Z" })),
        archived: () => archived,
      }, 5);
      let running = true;
      void boot.then(() => { running = false; });
      while (running) { act(); await new Promise<void>((r) => setImmediate(r)); }
      all.push(new Window());
      // The hour of a turn already seen is on no frame of its own, on main too: it says nothing to a window.
      const drawn = (rows: Map<string, AttentionSnapshot>) => [...rows.values()]
        .map((r) => (r.turnUnseen ? r : { ...r, lastTurnAt: null })).sort((a, b) => (a.subject < b.subject ? -1 : 1));
      for (const w of all) expect(drawn(w.rows)).toEqual(drawn(truth()));
    }
  });
});
