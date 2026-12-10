/**
 * The owner's channel outside the app: argv-only, text on stdin, empty
 * command = no process; and the two confirmations' own contract
 * ("Continua" buys more points, "Pausa fino a domani" holds until midnight),
 * named here by the acceptance bar even though their unit tests already live
 * in `project-pause.test.ts` next to the functions themselves.
 * @covers USAGE-30
 */
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  CONTINUE_GRACE_PCT, continueProject, nextLocalMidnight, openPauseIfNeeded, pauseUntilTomorrow, readProjectQuotaRow,
} from "./project-pause";
import { parseOwnerAlertCommand, pauseAlertText, sendOwnerAlert } from "./project-pause-alerts";
import { Database } from "bun:sqlite";
import { PROJECT_QUOTA_SCHEMA } from "../../tests/helpers/project-quota-schema";

describe("parseOwnerAlertCommand", () => {
  test("unset or empty: no command", () => {
    expect(parseOwnerAlertCommand({})).toBeNull();
    expect(parseOwnerAlertCommand({ TOPICS_OWNER_ALERT_COMMAND: "" })).toBeNull();
  });
  test("malformed JSON or a non-array: no command", () => {
    expect(parseOwnerAlertCommand({ TOPICS_OWNER_ALERT_COMMAND: "{not json" })).toBeNull();
    expect(parseOwnerAlertCommand({ TOPICS_OWNER_ALERT_COMMAND: '"just a string"' })).toBeNull();
  });
  test("a JSON array of strings is the argv", () => {
    expect(parseOwnerAlertCommand({ TOPICS_OWNER_ALERT_COMMAND: '["alert-cli","send-to","whatsapp","main"]' }))
      .toEqual(["alert-cli", "send-to", "whatsapp", "main"]);
  });
});

/** A fake child process: records stdin, closes with `code` on the next tick. */
function fakeSpawn(calls: Array<{ exe: string; args: string[]; input: string }>, code: number, stderr = "") {
  return ((exe: string, args: string[]) => {
    const child = new EventEmitter() as EventEmitter & { stdin: unknown; stderr: EventEmitter };
    child.stderr = new EventEmitter();
    child.stdin = { on() {}, end(input: string) { calls.push({ exe, args, input }); } };
    setTimeout(() => { if (stderr) child.stderr.emit("data", Buffer.from(stderr)); child.emit("close", code); }, 0);
    return child;
  }) as never;
}

describe("sendOwnerAlert", () => {
  test("null argv (command empty/unset): spawns nothing", async () => {
    let called = 0;
    await sendOwnerAlert(null, "text", { spawn: (() => { called++; return {} as never; }) as never });
    expect(called).toBe(0);
  });

  test("runs the resolved executable with the rest as argv, and the text on stdin", async () => {
    const calls: Array<{ exe: string; args: string[]; input: string }> = [];
    await sendOwnerAlert(["mycmd", "send-to", "whatsapp"], "ciao", { // allow-italian: test fixture text
      resolve: (name) => `/resolved/${name}`,
      spawn: fakeSpawn(calls, 0),
    });
    expect(calls).toEqual([{ exe: "/resolved/mycmd", args: ["send-to", "whatsapp"], input: "ciao" }]); // allow-italian: test fixture text
  });

  test("does not block: returns a pending promise before the child is gone", () => {
    const calls: Array<{ exe: string; args: string[]; input: string }> = [];
    const p = sendOwnerAlert(["mycmd"], "x", { resolve: (n) => n, spawn: fakeSpawn(calls, 0) });
    expect(calls.length).toBe(1);
    expect(p).toBeInstanceOf(Promise);
    return p;
  });

  test("a failed child only warns, never rejects", async () => {
    const calls: Array<{ exe: string; args: string[]; input: string }> = [];
    await sendOwnerAlert(["mycmd"], "x", { resolve: (n) => n, spawn: fakeSpawn(calls, 1, "boom") });
  });

  test("a spawn that throws only warns", async () => {
    await sendOwnerAlert(["mycmd"], "x", { resolve: (n) => n, spawn: (() => { throw new Error("ENOENT"); }) as never });
  });
});

describe("pauseAlertText", () => {
  test("names the project, the points and the limit, and carries the link", () => {
    const text = pauseAlertText({ projectName: "topics-app", points24h: 10.4, limit: 10, link: "http://x/p" });
    expect(text).toContain("topics-app");
    expect(text).toContain("10.4");
    expect(text).toContain("10");
    expect(text).toContain("http://x/p");
  });
  test("shows the day's quota the limit is a share of", () => {
    const text = pauseAlertText({ projectName: "p", points24h: 1.4, limit: 1.2, dayQuotaPoints: 12, link: "http://x/p" });
    expect(text).toContain("1.4 punti");
    expect(text).toContain("1.2 punti");
    expect(text).toContain("quota di oggi: 12.0 punti");
  });
});

describe("the two confirmations (named by the acceptance bar; see project-pause.test.ts for the full unit coverage)", () => {
  const MIGRATION = { text: async () => PROJECT_QUOTA_SCHEMA };
  async function makeDb(): Promise<Database> {
    const db = new Database(":memory:");
    db.exec(await MIGRATION.text());
    return db;
  }

  test("'Continua' unblocks for CONTINUE_GRACE_PCT more points, everywhere a read sees the row", async () => {
    const db = await makeDb();
    openPauseIfNeeded(db, "p", 10.4);
    continueProject(db, "p", 10.4);
    const row = readProjectQuotaRow(db, "p")!;
    expect(row.pausedAt).toBeNull();
    expect(row.continuedUntilPct).toBeCloseTo(10.4 + CONTINUE_GRACE_PCT, 5);
  });

  test("'Pausa fino a domani' holds until local midnight, regardless of points", async () => {
    const db = await makeDb();
    const now = Date.now();
    pauseUntilTomorrow(db, "p", now);
    const row = readProjectQuotaRow(db, "p")!;
    expect(row.holdUntil).toBe(nextLocalMidnight(now));
  });
});
