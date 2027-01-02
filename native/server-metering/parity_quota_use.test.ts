/**
 * @covers RUSTSRV-05
 * @covers USAGE-40
 * The reading of the Usage page: the Rust count on random worlds, against the
 * answers recorded from the Bun server (`parity_quota_use.cases.json`), and a
 * day kept by one server read by the other.
 *
 *   cargo build --release --manifest-path native/server-metering/Cargo.toml
 *   bun test ./native/server-metering/parity_quota_use.test.ts
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { recordedCases } from "../recorded";
import { startDriver } from "./driver";
import { HOUR, assistant, foldersAt, sec, seeded } from "./parity-kit";
import { quotaUseDb, quotaUseSeed } from "../../tests/helpers/quota-use-db";
import { bunShared } from "../bun-shared";

const { parseQuotaUseDays } = bunShared(import.meta.path, "quota-use");

setDefaultTimeout(60_000);

type QuotaHistorySample = { t: number; s: Record<string, number> };

const NOW = Date.parse("2026-11-26T12:00:00Z");
const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-quota-use-")));
const driver = startDriver({ ...process.env, TZ: process.env.TZ || "UTC" });
afterAll(() => {
  driver.stop();
  rmSync(root, { recursive: true, force: true });
});
const { rnd, pick, int } = seeded(7);
let worlds = 0;
const roots: Record<string, string> = { root, home: homedir() };
const cases = recordedCases(import.meta.path, roots);
const was = cases.take;

const rust = <T = any>(op: string, args: unknown) => driver.call<T>(`money.${op}`, args);
const writeHistory = (name: string, samples: unknown[]) => {
  const file = join(root, name);
  writeFileSync(file, samples.map((l) => JSON.stringify(l)).join("\n") + "\nnot json\n\n");
  return file;
};

describe("quota use", () => {
  const DAY = 24 * HOUR;
  const ZONES = ["UTC", "Europe/Rome", "Asia/Kolkata"];
  const PEOPLE = ["p-ada", "p-bo", "p-cy"];
  const CALLED = ["claude-opus-5-5", "claude-opus-5-5[1m]", "us.anthropic.claude-haiku-4-5-20251001-v1:0", "claude-sonnet-5", "openrouter/anthropic/claude-opus-4.8:nitro", "gpt-4o", "gpt-o3", null];

  /** Five weeks of several accounts: climbs, real resets, false zeros. */
  function longHistory(now: number): QuotaHistorySample[] {
    const accounts = ["a@x", "b@x", "c@x"].slice(0, 1 + int(3));
    const level = new Map(accounts.map((a) => [a, int(40)]));
    const out: QuotaHistorySample[] = [];
    // Some installs are young: the first reading falls inside the weeks compared.
    for (let t = now - pick([38, 38, 20, 6]) * DAY; t <= now - int(100) * 60_000; t += 600_000 + int(5 * HOUR)) {
      const s: Record<string, number> = {};
      for (const a of accounts) {
        let v = level.get(a)! + rnd() * 3;
        if (v > 100 || rnd() < 0.02) v = int(8);
        level.set(a, v);
        s[`claude|${a}|7d`] = rnd() < 0.03 ? 0 : Math.round(v * 10) / 10;
      }
      if (rnd() < 0.2) s["codex|z|7d"] = int(100);
      out.push({ t: sec(t), s });
    }
    return out;
  }

  function world(round: number, now: number) {
    const w = foldersAt(join(root, `ws-${++worlds}`));
    // A project's id is a hash of its folder, which is born with the run.
    for (const [name, path] of Object.entries(w.dirs)) roots[`id of ${name}`] = w.ids[path]!;
    const dir = join(w.base, "data");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "topics.db");
    const db = quotaUseDb(path);
    const seedDb = quotaUseSeed(db);
    // Most calls are recent; some reach the far end of the longest window.
    const when = () => now - Math.floor(rnd() ** 2 * 33 * DAY) - int(HOUR);
    const iso = () => new Date(when()).toISOString();
    seedDb.person(PEOPLE[0]!, "Ada");
    seedDb.person(PEOPLE[1]!, "Bo");
    for (const p of [w.dirs.alpha, w.dirs.beta]) seedDb.project(p);
    db.run("INSERT INTO worktrees (id, project_id, abs_path) VALUES ('w', ?, ?)", [w.ids[w.dirs.alpha]!, w.dirs.tree]);
    const paths = [w.dirs.alpha, w.dirs.beta, w.dirs.tree, w.dirs.loose, null];
    const chats: string[] = [];
    for (let i = 0; i < 9; i++) chats.push(seedDb.chat(`t${i}`, pick(paths), { automatic: rnd() < 0.25 }));
    db.run("UPDATE topics SET icon = 'Discord' WHERE id = 't3'");
    db.run("UPDATE topics SET model = 'claude-haiku-5-5' WHERE id = 't2'");
    db.run("UPDATE topics SET model = 'gpt-4o' WHERE id = 't5'");
    db.run("INSERT INTO tasks (id, project_id, assigned_topic_id) VALUES ('k1', ?, 't1')", [w.ids[w.dirs.beta]!]);
    db.run("INSERT INTO tasks (id, project_id, node_run_id, updated_at, agent_tokens) VALUES ('k2', ?, 'n', ?, 50000)", [w.ids[w.dirs.alpha]!, iso()]);
    db.run("INSERT INTO subagents VALUES ('s1','sk-t1','sub1',NULL,?,'topics','claude-haiku-5-5',?), ('s2','sk-t0',NULL,'child',?,'claude-code',NULL,?), ('s3','sub1','sub2','grand',?,'topics',NULL,?)",
      [w.dirs.alpha, iso(), w.dirs.loose, iso(), w.dirs.tree, iso()]);
    db.run("INSERT INTO claude_code_sessions VALUES ('sk-t4','own'), ('sk-t6','other')");
    const sessions = [...chats, "sub1", "sub2"];
    for (let i = 0; i < 90; i++) {
      seedDb.ask(pick(sessions), pick(PEOPLE), pick(["Fix the bar", "  Ship it ", "<messaggio da=x> hi", "", `request ${i}`]), when());
    }
    db.run("UPDATE messages SET author_person_id = NULL WHERE rowid % 7 = 0");
    db.run(`UPDATE messages SET blocks = '[{"kind":"dispatched-envelope"}]' WHERE rowid % 5 = 0`);
    db.run(`UPDATE messages SET blocks = '[{"kind":"process-exit"}]' WHERE rowid % 11 = 0`);
    for (let i = 0; i < 260; i++) seedDb.call(pick(sessions), pick(CALLED), int(200_000), when());
    for (let i = 0; i < 30; i++) {
      db.run(`INSERT INTO usage_records (id, timestamp, session_key, topic_id, model, purpose, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, project_path, author_person_id, label)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [`r${round}-${i}`, when(), pick([...sessions, "side-call"]), pick(["t0", "t3", null]), pick(CALLED.filter(Boolean)) as string, pick(["subagent", "title", "", null]),
          int(90_000), int(900), int(4000), int(100), pick([w.dirs.alpha, w.dirs.loose, null, ""]), pick([null, ...PEOPLE, ""]), pick([null, "", "  Name the card ", "Judge a stall"])]);
    }
    const transcripts = join(w.base, "transcripts");
    mkdirSync(transcripts, { recursive: true });
    const files = ["own", "other", "child", "grand", "outside"].map((name) => {
      const file = join(transcripts, `${round}-${name}.jsonl`);
      writeFileSync(file, Array.from({ length: 25 }, (_, i) =>
        assistant(`${round}-${name}-${i}`, { input_tokens: int(5000), output_tokens: int(500), cache_read_input_tokens: int(200_000), cache_creation_input_tokens: int(5000) },
          { ts: iso(), cwd: pick([w.dirs.alpha, w.dirs.loose, w.dirs.tree, w.dirs.outside]), model: pick(CALLED) ?? undefined })).join("\n") + "\n");
      utimesSync(file, now / 1000, now / 1000);
      return { path: file, sessionId: name, nested: name === "child" && rnd() < 0.5, mtimeMs: statSync(file).mtimeMs };
    });
    db.close();
    return { w, dir, path, files };
  }

  const reader = (x: ReturnType<typeof world>, now: number, zone: string, history: string, firstDays: number | undefined) => (storeDir: string | null) =>
    rust("quotaUse", { db: x.path, now, zone, history, files: x.files, home: homedir(), worktreesRoot: x.w.worktreesRoot, ids: x.w.ids, newestOpus: "claude-opus-5-6", storeDir, firstDays });

  test("the window asked for", async () => {
    for (const raw of [null, "", "1", "7", "30", " 30 ", "30.0", "0x1e", "3", "-1", "week"]) expect(await rust("quotaUseDays", { raw }), `${raw}`).toEqual(parseQuotaUseDays(raw));
  });

  test("random worlds, with and without kept days", async () => {
    const most: Record<string, number> = {};
    for (let round = 0; round < 15; round++) {
      const now = NOW + int(40 * DAY);
      const zone = ZONES[round % 3]!;
      const x = world(round, now);
      const history = round === 7 ? join(root, "no-history") : writeHistory(`use-${round}.jsonl`, round === 11 ? [{ t: sec(now - HOUR), s: { "codex|z|7d": 3 } }] : longHistory(now));
      const native = reader(x, now, zone, history, 7);
      const stored = round % 2 === 0;
      const dir = stored ? join(x.dir, "rust-days") : null;
      // With a store the first run counts seven days, the second all the others.
      for (let run = 0; run < (stored ? 3 : 1); run++) {
        const expected = was(`world ${round} run ${run}`);
        expect(await native(dir), `round ${round} run ${run} ${zone}`).toEqual(expected);
        if (stored && run === 1 && expected["30"].read) expect(expected["30"].pendingDays).toBe(0);
      }
      for (const [name, length] of was<[string, number][]>(`world ${round} views`)) most[name] = Math.max(most[name] ?? 0, length);
    }
    // The comparison is worth something only on views with several rows.
    for (const name of ["project", "account", "model", "person"]) expect(most[name], name).toBeGreaterThan(1);
  });

  function lay(dir: string, files: Record<string, string>) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  }

  test("a day kept by one server is read by the other", async () => {
    for (const writer of ["bun", "rust"] as const) {
      const now = NOW + 5 * HOUR;
      const x = world(writer === "bun" ? 100 : 101, now);
      const history = writeHistory(`use-${writer}.jsonl`, longHistory(now));
      const native = reader(x, now, "Europe/Rome", history, undefined);
      const store = join(x.dir, "days");
      // The days Bun kept are recorded as files: they are laid down here for Rust to read.
      let before: any;
      if (writer === "bun") {
        before = was("kept by bun: reading");
        lay(store, was<Record<string, string>>("kept by bun: files"));
      } else before = await native(store);
      expect(readdirSync(store).length).toBeGreaterThan(20);
      // With the calls gone, only the kept days can still name a model before today.
      const db = new Database(x.path);
      db.run("DELETE FROM messages WHERE role = 'assistant'");
      db.run("DELETE FROM usage_records");
      db.run("DELETE FROM tasks");
      db.close();
      x.files.length = 0;
      const read = writer === "bun" ? await native(store) : was("kept by rust: read by bun");
      const items = (rows: any[]) => rows.filter((r) => r.kind === "item").map((r) => r.key);
      expect(items(read["30"].views.model).length).toBeGreaterThan(1);
      expect(items(before["30"].views.model)).toEqual(expect.arrayContaining(items(read["30"].views.model)));
      expect(read).toEqual(writer === "bun" ? was("kept by bun: read again") : await native(store));
    }
  });
});
