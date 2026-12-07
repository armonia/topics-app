/**
 * Card 06559fa7: the estimate tool, the call-history export and the desk jobs moved into the repo.
 *
 * @covers DESK-TOOLS-01
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = (cmd: string[], env: Record<string, string> = {}) =>
  Bun.spawnSync(cmd, { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });

describe("estimates tool", () => {
  test("self-test passes", () => {
    const r = run(["python3", "tools/estimates/stime.py", "--selftest"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain("VERDE");
  });
});

describe("call history export", () => {
  test("writes the rows as JSON and rejects a non numeric limit", () => {
    const dir = mkdtempSync(join(tmpdir(), "call-history-"));
    try {
      const db = join(dir, "dir with space.storedata");
      const seed = run([
        "sqlite3", db,
        "CREATE TABLE ZCALLRECORD (ZDATE REAL, ZDURATION REAL, ZADDRESS TEXT, ZORIGINATED INT, ZANSWERED INT);" +
          "INSERT INTO ZCALLRECORD VALUES (1, 2, 'x', 1, 1), (5, 6, 'y', 0, 0);",
      ]);
      expect(seed.exitCode).toBe(0);
      const out = join(dir, "out.json");
      const r = run(["sh", "tools/call-history/export.sh", out], { CALL_HISTORY_DB: db });
      expect(r.exitCode).toBe(0);
      const rows = JSON.parse(readFileSync(out, "utf8"));
      expect(rows.map((x: { ZADDRESS: string }) => x.ZADDRESS)).toEqual(["y", "x"]);
      expect(run(["sh", "tools/call-history/export.sh", out, "1;drop"]).exitCode).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("desk agenda", () => {
  test("with no sources file it writes an empty agenda", () => {
    const dir = mkdtempSync(join(tmpdir(), "desk-"));
    try {
      const r = run(["python3", "tools/desk/desk_agenda.py"], { REMINDERS_DESK_DIR: dir });
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(readFileSync(join(dir, "agenda.json"), "utf8")).events).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
