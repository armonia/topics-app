/**
 * Card 06559fa7: the estimate tool, the call-history export and the desk jobs moved into the repo.
 *
 * @covers DESK-TOOLS-01, DESK-ESTIMATE-01
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  test("an automatic guard is not the owner's message and nobody waits on it", () => {
    const r = run(["python3", "-B", "tools/estimates/tests/test_guards.py"]);
    expect(r.stderr.toString()).toContain("OK");
    expect(r.exitCode).toBe(0);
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

describe("desk agenda with a broken event", () => {
  test("an event with an empty start is dropped and agenda.json is still written", () => {
    const dir = mkdtempSync(join(tmpdir(), "desk-broken-"));
    try {
      const cli = join(dir, "fake-calendar.sh");
      writeFileSync(cli, `#!/bin/sh\necho '{"events":[{"summary":"broken","start":""},{"summary":"odd","start":"not-a-date"}]}'\n`);
      chmodSync(cli, 0o755);
      writeFileSync(join(dir, "agenda-sources.json"), JSON.stringify([{ tag: "P", account: "acct" }]));
      const r = run(["python3", "tools/desk/desk_agenda.py"], { REMINDERS_DESK_DIR: dir, AGENDA_CALENDAR_CLI: cli });
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(readFileSync(join(dir, "agenda.json"), "utf8")).events).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("desk reminders queue", () => {
  test("a non UUID id is dropped and an unknown list creates nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "desk-queue-"));
    try {
      const calls = join(dir, "calls.txt");
      const fake = join(dir, "fake-remindctl.sh");
      writeFileSync(
        fake,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\ncase "$1" in show|list) echo '[]';; esac\n`,
      );
      chmodSync(fake, 0o755);
      mkdirSync(join(dir, "queue"));
      const put = (name: string, req: object) => writeFileSync(join(dir, "queue", name), JSON.stringify(req));
      put("a.json", { op: "complete", id: "00000001" });
      put("b.json", { op: "add", title: "milk", list: "Nowhere" });
      put("c.json", { op: "complete", id: "123e4567-e89b-12d3-a456-426614174000" });
      const r = run(["python3", "tools/desk/reminders_act.py"], { REMINDERS_DESK_DIR: dir, REMINDCTL: fake });
      expect(r.exitCode).toBe(0);
      const seen = readFileSync(calls, "utf8");
      expect(seen).not.toContain("00000001");
      expect(seen).not.toContain("add ");
      expect(seen).toContain("edit 123e4567-e89b-12d3-a456-426614174000 --complete");
      expect(readdirSync(join(dir, "queue", "failed")).sort()).toEqual(["a.json", "b.json"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
