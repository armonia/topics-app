import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync, appendFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createLocalWaits, localWaitState, LocalWaitRefused, type NewLocalWait } from "./service";
import { chatWake } from "../mail/waits/chat-wake";
import type { LocalProbes } from "./probe";

// @covers LOCALWAIT-01
const sql = readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261226154600-local-waits.sql"), "utf8");
const dir = mkdtempSync(join(tmpdir(), "local-waits-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function setup(probes?: LocalProbes) {
  const db = new Database(":memory:");
  db.exec(sql);
  const wakes: string[] = [];
  const waits = createLocalWaits({ db, probes, chatOpen: () => true, now: () => new Date("2026-12-26T10:00:00Z"), wakeChat: async (t) => { wakes.push(t.wakeText ?? ""); return "done"; } });
  const create = (o: Partial<NewLocalWait>) => waits.create({ sessionKey: "c", expiresAt: "2026-12-26T12:00:00Z", ...o });
  const round = async () => { await waits.sweep(); await waits.idle(); };
  return { db, waits, wakes, create, round };
}

/** A launchd that answers what the test says the job is doing. */
function fakeLaunchd(): LocalProbes & { job: string | null } {
  const fake = {
    platform: "darwin" as NodeJS.Platform, job: null as string | null,
    run: async () => fake.job === null ? { code: 113, out: "", err: "Could not find service" } : { code: 0, out: fake.job, err: "" },
  };
  return fake;
}

describe("local waits", () => {
  test("a text that appears across a read boundary is found, once", async () => {
    const s = setup();
    const path = join(dir, "big.log");
    writeFileSync(path, "x".repeat(1024 * 1024 - 2));
    await s.create({ path, contains: "FINISHED" });
    await s.round();
    expect(s.wakes).toHaveLength(0);
    appendFileSync(path, "FINISHED\n");
    await s.round();
    await s.round();
    expect(s.wakes).toHaveLength(1);
  });

  test("changed: created, written and removed each count; an untouched file does not", async () => {
    for (const [name, before, act, says] of [
      ["new", null, (p: string) => writeFileSync(p, "a"), "created"],
      ["written", "a", (p: string) => appendFileSync(p, "b"), "changed"],
      ["gone", "a", (p: string) => unlinkSync(p), "removed"],
    ] as const) {
      const s = setup();
      const path = join(dir, `change-${name}`);
      if (before !== null) writeFileSync(path, before);
      await s.create({ path, changed: true });
      await s.round();
      expect(s.wakes).toHaveLength(0);
      act(path);
      await s.round();
      expect(s.wakes).toEqual([expect.stringContaining(`the file was ${says}`)]);
    }
  });

  test("an event already there is answered at once, with no wake", async () => {
    const s = setup();
    const path = join(dir, "already");
    writeFileSync(path, "x");
    expect((await s.create({ path })).happened).toBe("the file exists");
    await s.round();
    expect(s.wakes).toEqual([]);
    expect(localWaitState(s.db, "c", new Date("2026-12-26T10:00:00Z"))).toBe("none");
  });

  test("a launchd job wakes when its run ends, and an unknown label is refused", async () => {
    const launchd = fakeLaunchd();
    const s = setup(launchd);
    await expect(s.create({ launchdLabel: "com.example.job" })).rejects.toThrow("no job labelled");
    launchd.job = '{\n\t"LastExitStatus" = 0;\n\t"PID" = 42;\n};';
    await s.create({ launchdLabel: "com.example.job" });
    await s.round();
    expect(s.wakes).toHaveLength(0);
    expect(localWaitState(s.db, "c", new Date("2026-12-26T10:00:00Z"))).toBe("running");
    launchd.job = '{\n\t"LastExitStatus" = 256;\n};';
    await s.round();
    await s.round();
    expect(s.wakes).toEqual([expect.stringContaining("not running (last exit status 256)")]);
  });

  test("a probe that cannot look keeps the wait open", async () => {
    let fail = false;
    const s = setup({ platform: "linux", run: async () => fail ? { code: 2, out: "", err: "boom" } : { code: 0, out: "S Sat Dec 26 09:00:00 2026\n", err: "" } });
    const { wait } = await s.create({ pid: 4242 });
    fail = true;
    await s.round();
    expect(s.wakes).toHaveLength(0);
    expect(s.waits.get(wait.id)?.lastSeen).toContain("unreadable");
  });

  test("refuses what it cannot hold", async () => {
    const s = setup();
    for (const bad of [{}, { path: "relative" }, { path: "/a", pid: 5 }, { pid: 1 }, { pid: 5, contains: "x" }, { path: "/a", contains: "x", changed: true }, { launchdLabel: "a b" }, { path: "/a", expiresAt: "2026-12-26T09:00:00Z" }]) {
      await expect(s.create(bad)).rejects.toThrow(LocalWaitRefused);
    }
  });
});

/** The waits behind the real door of the wakes, with a chat route that writes the rows. */
function setupWithDoor() {
  const db = new Database(":memory:");
  db.exec(sql);
  db.exec("CREATE TABLE messages (id TEXT, session_key TEXT, client_message_id TEXT)");
  const sent: string[] = [];
  const chat = { busy: false };
  const wakeChat = chatWake({
    db, isBusy: () => chat.busy, chatOpen: () => true,
    route: async (req) => {
      const body = await req.json() as { messages: Array<{ content: string }> };
      db.query("INSERT INTO messages VALUES (?, 'c', ?)").run(`m${sent.length}`, req.headers.get("x-idempotency-key"));
      sent.push(body.messages[0]!.content);
      return new Response("data: [DONE]\n\n");
    },
  });
  const waits = createLocalWaits({ db, chatOpen: () => true, now: () => new Date("2026-12-26T10:00:00Z"), wakeChat });
  const create = (name: string) => waits.create({ sessionKey: "c", expiresAt: "2026-12-26T12:00:00Z", path: join(dir, name) });
  const round = async () => { await waits.sweep(); await waits.idle(); };
  const wakeState = (id: string) => waits.get(id)!.wakeState;
  return { waits, sent, chat, create, round, wakeState };
}

describe("wakes that queued behind a busy chat", () => {
  test("a fired wait that did not reach the chat can still be withdrawn", async () => {
    const s = setupWithDoor();
    const { wait } = await s.create("withdrawn");
    s.chat.busy = true;
    writeFileSync(join(dir, "withdrawn"), "x");
    await s.round();
    expect(s.waits.cancel(wait.id)).toBe(true);
    expect(s.wakeState(wait.id)).toBe("dropped");
    s.chat.busy = false;
    await s.round();
    expect(s.sent).toEqual([]);
  });

  test("three waits fired while the chat was busy arrive as one message that names them all", async () => {
    const s = setupWithDoor();
    const ids: string[] = [];
    s.chat.busy = true;
    for (const name of ["one", "two", "three"]) {
      ids.push((await s.create(`batch-${name}`)).wait.id);
      writeFileSync(join(dir, `batch-${name}`), "x");
      await s.round();
    }
    s.chat.busy = false;
    for (let i = 0; i < 4; i++) await s.round();
    expect(s.sent).toHaveLength(1);
    for (const id of ids) expect(s.sent[0]).toContain(id);
    expect(ids.map(s.wakeState)).toEqual(["delivered", "delivered", "delivered"]);
  });
});
