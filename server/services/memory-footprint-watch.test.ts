/**
 * @covers MEMGROW-04
 * The hourly memory reading (card 2a344f13): one line per round, and over the threshold ONE card on the
 * investigation board, which later rounds update instead of opening a second one. Below the threshold, or
 * with no board chosen, no card. The process grouping is checked on a fake `ps` table.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { EMBEDDED_MIGRATIONS } from "../../scripts/lib/db/migrations-embedded";
import { createTaskService } from "./tasks";
import type { PsRow } from "../../scripts/lib/usage/fleet-summary";
import { classifyTopicsProcesses, MEMORY_WATCH_FINGERPRINT, runMemoryWatch, sampleOf, type FootprintSample } from "./memory-footprint-watch";

const SCHEMA = (() => {
  const d = new Database(":memory:");
  for (const m of EMBEDDED_MIGRATIONS) d.run(m.sql);
  return d.serialize();
})();

function fake(totalMB: number): FootprintSample {
  return { at: "2026-12-09T04:00:00.000Z", totalMB, serverMB: 400, appMB: 242, webkitMB: totalMB - 660, terminalsMB: 18, webkitMaxMB: 944, processes: 9 };
}

function setup(initialBoard: string | null = "work") {
  let boardId = initialBoard;
  const db = Database.deserialize(SCHEMA);
  db.run("PRAGMA foreign_keys = OFF");
  const svc = createTaskService(db);
  const lines: string[] = [];
  let next = fake(2500);
  const streak = { over: 0 };
  const round = () => runMemoryWatch({
    streak,
    measure: async () => next, append: (l) => lines.push(l), svc, boardId: () => boardId, thresholdMB: () => 1536,
  });
  const cards = () => db.query("SELECT id, text FROM tasks WHERE fingerprint = ?").all(MEMORY_WATCH_FINGERPRINT) as { id: string; text: string }[];
  const notes = (id: string) => db.query("SELECT content FROM task_comments WHERE task_id = ?").all(id) as { content: string }[];
  return { lines, round, cards, notes, set: (s: FootprintSample) => { next = s; }, setBoard: (b: string | null) => { boardId = b; } };
}

describe("hourly memory watch", () => {
  test("a single spike does not open a card; a sustained excess does", async () => {
    const w = setup();
    expect((await w.round()).outcome).toBe("below");
    w.set(fake(900));
    expect((await w.round()).outcome).toBe("below");
    w.set(fake(2500));
    expect((await w.round()).outcome).toBe("below");
    expect((await w.round()).outcome).toBe("below");
    expect(w.cards()).toHaveLength(0);
    expect((await w.round()).outcome).toBe("created");
  });

  test("over the threshold: one line per round, one card, then the same card updated", async () => {
    const w = setup();
    await w.round();
    await w.round();
    expect((await w.round()).outcome).toBe("created");
    w.set(fake(2700));
    expect((await w.round()).outcome).toBe("updated");
    w.set(fake(2900));
    expect((await w.round()).outcome).toBe("updated");
    expect(w.lines).toHaveLength(5);
    expect(JSON.parse(w.lines[4]!).totalMB).toBe(2900);
    const cards = w.cards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.text).toContain("2500 MB");
    // The note is a current value: the newest reading replaces the older one.
    const notes = w.notes(cards[0]!.id).map((n) => n.content);
    expect(notes.filter((c) => c.includes("2900 MB"))).toHaveLength(1);
    expect(notes.some((c) => c.includes("2700 MB"))).toBe(false);
  });

  test("below the threshold: the line, no card", async () => {
    const w = setup();
    w.set(fake(900));
    expect((await w.round()).outcome).toBe("below");
    expect(w.lines).toHaveLength(1);
    expect(w.cards()).toHaveLength(0);
  });

  test("no investigation board: the line, no card", async () => {
    const w = setup(null);
    await w.round();
    await w.round();
    expect((await w.round()).outcome).toBe("off");
    expect(w.lines).toHaveLength(3);
    expect(w.cards()).toHaveLength(0);
  });

  test("readings taken while the board is off do not count towards the streak", async () => {
    const w = setup(null);
    for (let i = 0; i < 4; i++) await w.round();
    w.setBoard("work");
    expect((await w.round()).outcome).toBe("below");
    expect(w.cards()).toHaveLength(0);
    expect((await w.round()).outcome).toBe("created");
  });
});

describe("process grouping", () => {
  const row = (pid: number, ppid: number, command: string): PsRow => ({ pid, ppid, rssKB: 0, cpu: 0, cpuSeconds: 0, command });
  const rows = [
    row(10, 1, "/opt/bun server.ts"),
    row(11, 10, "/opt/bun pty-bridge --socket /tmp/pty.sock"),
    row(12, 11, "-zsh"),
    row(13, 10, "claude --print"),
    row(20, 1, "/Applications/Topics.app/Contents/MacOS/app"),
    row(21, 1, "/System/Library/com.apple.WebKit.WebContent"),
    row(22, 1, "/System/Library/com.apple.WebKit.WebContent"),
  ];
  const roots = [{ kind: "server", pid: 10 }, { kind: "pty-bridge", pid: 11 }];
  // 21 belongs to the shell, 22 to another browser.
  const responsible = (pid: number) => (pid === 21 ? 20 : pid === 22 ? 99 : null);

  test("WebKit only through the shell's responsibility link, agents left out, shells under the pty bridge", () => {
    const g = classifyTopicsProcesses(rows, roots, responsible);
    expect(g).toEqual({ server: [10], app: [20], webkit: [21], terminals: [11, 12] });
    const s = sampleOf(g, (pid) => pid * 1024, new Date(0));
    expect(s.totalMB).toBe(10 + 20 + 21 + 11 + 12);
    expect(s.webkitMaxMB).toBe(21);
  });
});
