/**
 * A COPY OF THE DB DOES NOT RESUME THE TURNS IT FINDS CUT (MACHINE-27).
 *
 * The dry run F0.2 started a real copy of the production DB on another machine:
 * at boot the resume sweep found the turns cut by the copy and resent them to
 * the provider, 13 attempts the first time and 32 connections the second. The
 * sweep now asks the server first (`serverResumeRefusal`): never with the quiet
 * switch on, and, when the primary lease is configured, only while this server
 * holds it. Without the lease it runs as it always did.
 *
 * The chat is the restart cut that the sweep continues even with every attempt
 * spent, so a refusal shows up as zero router calls and zero new rows.
 *
 * @covers MACHINE-27
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { riprendiTurniInterrotti } from "./ripresa-boot";
import { primaryAcquired, serverResumeRefusal, whenResumeAllowed } from "./resume-gate";
import { initPrimaryRole, releaseBootHold } from "../../scripts/lib/db/primary-role";
import { QUIET_ENV } from "../../scripts/lib/db/quiet-mode";
import { RESEND_COUNTS_DDL } from "../db/test-schema";
import { RESTART_INTERRUPTED_MARKER } from "./boot-partial-sweep";
import type { ContentBlock } from "../types";

const SK = "topic:copia";
const roleMigration = readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261118110000-primary-state.sql"), "utf-8");
const openDatabases: Database[] = [];

function cutChat(): Database {
  const db = new Database(":memory:");
  openDatabases.push(db);
  db.run(`CREATE TABLE messages (
    id TEXT PRIMARY KEY, session_key TEXT, role TEXT, content TEXT, blocks TEXT,
    partial INTEGER, timestamp TEXT, sort_order INTEGER, parent_id TEXT, branch_index INTEGER, end_reason TEXT, latency_ms INTEGER
  )`);
  db.run(RESEND_COUNTS_DDL);
  db.run("CREATE TABLE activity_log (id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, category TEXT NOT NULL, title TEXT NOT NULL, session_key TEXT)");
  db.run("CREATE TABLE compaction_markers (id TEXT PRIMARY KEY, session_key TEXT, after_message_id TEXT, trigger TEXT)");
  const at = (ago: number) => new Date(Date.now() - ago).toISOString();
  const answer: ContentBlock[] = [
    { kind: "tool", toolCall: { id: "t-1", name: "bash", args: { command: "make" }, status: "success" as never } },
    { kind: "error", text: RESTART_INTERRUPTED_MARKER },
  ];
  db.run("INSERT INTO messages VALUES ('u0', ?, 'user', 'costruisci il livello', NULL, 0, ?, 0, NULL, 0, NULL, NULL)", [SK, at(20 * 60_000)]);
  db.run("INSERT INTO messages VALUES ('a0', ?, 'assistant', '', ?, 0, ?, 1, 'u0', 0, 'cut-by-restart', NULL)", [SK, JSON.stringify(answer), at(60_000)]);
  return db;
}

/**
 * The live role of this server: the chosen primary (no other machine named),
 * with a lease whose validity the test sets, or no lease at all.
 */
function liveRole(lease: { valid: boolean } | null): void {
  const db = new Database(":memory:");
  openDatabases.push(db);
  db.exec(roleMigration);
  const role = initPrimaryRole({ db, stateFile: join(tmpdir(), `quiet-copy-role-${process.pid}.json`), localMachineId: () => "m-here", log: () => {} });
  releaseBootHold();
  if (lease) role.attachLease({ isPrimary: () => lease.valid });
}

/** One sweep as the boot runs it, with the server's own refusal; what reached the router and the table. */
async function sweep(): Promise<{ routed: number; rowsAdded: number }> {
  const db = cutChat();
  const before = (db.query("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n;
  let routed = 0;
  const log = console.log, warn = console.warn;
  console.log = () => {}; console.warn = () => {};
  try {
    await riprendiTurniInterrotti(
      { db, getTopicBySessionKey: () => ({ archived: false }), mayResume: serverResumeRefusal },
      async () => {
        // What the chat route does with a resend: the turn's rows land in `messages`.
        routed++;
        db.run("INSERT INTO messages (id, session_key, role, content, timestamp) VALUES (?, ?, 'user', 'resend', ?)", [`r${routed}`, SK, new Date().toISOString()]);
        return new Response(new ReadableStream({ start(c) { c.close(); } }), { status: 200 });
      },
      { responseMs: 500, streamMs: 500 },
    );
  } finally { console.log = log; console.warn = warn; }
  const after = (db.query("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n;
  return { routed, rowsAdded: after - before };
}

afterEach(() => {
  delete process.env[QUIET_ENV];
  liveRole(null);
  for (const d of openDatabases.splice(0)) d.close();
});

describe("MACHINE-27 the resume of cut turns on a copy of the DB", () => {
  test("without the lease configured it resumes as before", async () => {
    liveRole(null);
    expect(await sweep()).toEqual({ routed: 1, rowsAdded: 1 });
  });

  test("with the lease configured and not held: no provider call, no new row", async () => {
    liveRole({ valid: false });
    expect(await sweep()).toEqual({ routed: 0, rowsAdded: 0 });
  });

  test("with the quiet switch on: no provider call, no new row, lease or not", async () => {
    process.env[QUIET_ENV] = "1";
    liveRole(null);
    expect(await sweep()).toEqual({ routed: 0, rowsAdded: 0 });
    liveRole({ valid: true });
    expect(await sweep()).toEqual({ routed: 0, rowsAdded: 0 });
  });

  test("the primary holding a valid lease resumes as before", async () => {
    liveRole({ valid: true });
    expect(await sweep()).toEqual({ routed: 1, rowsAdded: 1 });
  });

  test("a primary that acquires its lease later resumes on the next sweep", async () => {
    const lease = { valid: false };
    liveRole(lease);
    expect((await sweep()).routed).toBe(0);
    lease.valid = true;
    expect((await sweep()).routed).toBe(1);
  });
});

describe("MACHINE-27 the chat wakes follow the same rule", () => {
  test("without the lease configured they start at once", () => {
    liveRole(null);
    let started = 0;
    expect(whenResumeAllowed("test wakes", () => ++started)).toBe(1);
    expect(started).toBe(1);
  });

  test("with the lease configured and not held they wait, and start when the lease is acquired", () => {
    const lease = { valid: false };
    liveRole(lease);
    let started = 0;
    const log = console.log; console.log = () => {};
    try {
      whenResumeAllowed("test wakes", () => ++started);
      primaryAcquired();
      expect(started).toBe(0);
      lease.valid = true;
      primaryAcquired();
      expect(started).toBe(1);
      primaryAcquired();
      expect(started).toBe(1);
    } finally { console.log = log; }
  });

  test("on a quiet copy they never start, lease or not", () => {
    process.env[QUIET_ENV] = "1";
    liveRole({ valid: true });
    let started = 0;
    const log = console.log; console.log = () => {};
    try {
      whenResumeAllowed("test wakes", () => ++started);
      primaryAcquired();
    } finally { console.log = log; }
    expect(started).toBe(0);
  });
});
