/**
 * The boot's orphan-tool sweep reads only where an orphan can be.
 *
 * It read thirty days of `messages` whole, before the port opened: 66,072 rows
 * and 365 MB on 05/12/2026, 8.5 of the 10.5 s a restart left the server deaf.
 * An orphan is made by a turn alive at the previous shutdown, and every boot
 * closes all it finds: so the rows since the previous boot (with a margin), plus
 * every row of the sessions this boot sees mid-turn, at any age.
 *
 * @covers BOOTSCAN-02
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { closeDatabase, getDatabase } from "../../scripts/lib/db/db";
import { createAppContext } from "../utils";
import { finalizeOrphanedRunningTools } from "./boot-orphan-tools";

const DATA_DIR_BEFORE = process.env.DATA_DIR;
let tmpRoot: string;

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "boot-orphan-window-"));
  const migDir = join(tmpRoot, "runtime", "db", "migrations");
  mkdirSync(migDir, { recursive: true });
  const realMigDir = join(import.meta.dir, "..", "db", "migrations");
  for (const f of readdirSync(realMigDir)) if (f.endsWith(".sql")) writeFileSync(join(migDir, f), readFileSync(join(realMigDir, f), "utf-8"));
  mkdirSync(join(tmpRoot, "public"), { recursive: true });
  process.env.DATA_DIR = join(tmpRoot, "data");
  process.env.APP_DATA_DIR = join(tmpRoot, "app-data");
  createAppContext(tmpRoot);
});
afterAll(() => {
  try { closeDatabase(); } catch { /* already closed */ }
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* already gone */ }
  if (DATA_DIR_BEFORE === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = DATA_DIR_BEFORE;
});

const HOUR = 60 * 60_000;
let n = 0;
/** A closed assistant row whose tool was left «running», written `ageMs` ago. */
function orphan(sessionKey: string, ageMs: number): string {
  const id = `row-${++n}`;
  const tc = [{ id: `tc-${n}`, name: "Bash", args: { command: "sleep 600" }, status: "running", startedAt: Date.now() - ageMs }];
  getDatabase().run(
    `INSERT INTO messages (id, session_key, role, content, tool_calls, blocks, partial, timestamp, sort_order)
     VALUES (?, ?, 'assistant', 'prosa', ?, ?, 0, ?, ?)`,
    [id, sessionKey, JSON.stringify(tc), JSON.stringify([{ kind: "tool", toolCall: tc[0] }]), new Date(Date.now() - ageMs).toISOString(), n],
  );
  return id;
}
const stillRunning = (id: string) => String((getDatabase().query("SELECT tool_calls FROM messages WHERE id = ?").get(id) as { tool_calls: unknown }).tool_calls).includes('"running"');

describe("the boot's orphan sweep window", () => {
  test("a row since the previous boot is closed; an older one of a quiet session is not read", () => {
    const recent = orphan("topic:recent", 2 * HOUR);
    const old = orphan("topic:quiet", 3 * 24 * HOUR);
    finalizeOrphanedRunningTools(getDatabase(), new Set(), { since: new Date(Date.now() - 24 * HOUR).toISOString(), sessions: [] });
    expect(stillRunning(recent)).toBe(false);
    expect(stillRunning(old)).toBe(true);
  });

  test("an old row of a session this boot sees mid-turn is read at any age", () => {
    const old = orphan("topic:midturn", 5 * 24 * HOUR);
    finalizeOrphanedRunningTools(getDatabase(), new Set(), { since: new Date(Date.now() - HOUR).toISOString(), sessions: ["topic:midturn"] });
    expect(stillRunning(old)).toBe(false);
  });

  test("with no previous boot known, the whole thirty days are read, as before", () => {
    const old = orphan("topic:unknown-boot", 10 * 24 * HOUR);
    finalizeOrphanedRunningTools(getDatabase(), new Set());
    expect(stillRunning(old)).toBe(false);
  });

  test("the mute-turn repair stays inside the window: an old closed turn is left, a recent one is explained", () => {
    const closed = (session: string, ageMs: number) => {
      const id = `mute-${++n}`;
      const blocks = [{ kind: "tool", toolCall: { id: `t${n}`, name: "Bash", status: "error", error: "Interrotto: il server si e' riavviato" } }];
      getDatabase().run(
        `INSERT INTO messages (id, session_key, role, content, tool_calls, blocks, partial, timestamp, sort_order)
         VALUES (?, ?, 'assistant', 'prosa', NULL, ?, 0, ?, ?)`,
        [id, session, JSON.stringify(blocks), new Date(Date.now() - ageMs).toISOString(), n],
      );
      return id;
    };
    const explained = (id: string) => String((getDatabase().query("SELECT blocks FROM messages WHERE id = ?").get(id) as { blocks: unknown }).blocks).includes('"kind":"error"');
    const recent = closed("topic:mute-recent", 2 * HOUR);
    const old = closed("topic:mute-quiet", 3 * 24 * HOUR);
    orphan("topic:mute-trigger", HOUR); // the later passes run only when the first one found a row
    finalizeOrphanedRunningTools(getDatabase(), new Set(), { since: new Date(Date.now() - 24 * HOUR).toISOString(), sessions: [] });
    expect(explained(recent)).toBe(true);
    expect(explained(old)).toBe(false);
  });

  test("a failure mid-sweep still logs a breakdown with no negative time", () => {
    const real = getDatabase();
    const failing = new Proxy(real, {
      get(t, k) {
        if (k === "prepare") return (sql: string) => { if (sql.includes("SELECT id, session_key")) for (const t0 = performance.now(); performance.now() - t0 < 8;); if (/^UPDATE messages SET content = \?, tool_calls/.test(sql)) throw new Error("boom"); return t.prepare(sql); };
        const v = Reflect.get(t, k);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    orphan("topic:failing", HOUR);
    const lines: string[] = [];
    const log = console.log, warn = console.warn;
    console.log = (...a: unknown[]) => { lines.push(a.join(" ")); };
    console.warn = () => {};
    try { finalizeOrphanedRunningTools(failing, new Set(), { since: new Date(Date.now() - 24 * HOUR).toISOString(), sessions: [] }); }
    finally { console.log = log; console.warn = warn; }
    const line = lines.find((l) => l.startsWith("[boot] orphans:"));
    expect(line).toBeDefined();
    expect(line).not.toMatch(/ -\d/);
    expect(line).toContain("UPDATE");
  });
});
