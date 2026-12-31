/**
 * Nobody who updates notices anything: with no preference written, every
 * combination of the switches that existed before gives what it gave. The
 * expected values are the old rules written out, not calls to the new code;
 * the same cases passed on the commit before the preferences.
 *
 * @covers NOTIF-ROUTE-01
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureAttentionStore, openHold, resetAttentionStore, setSocketFocus, turnEnded, turnStarted } from "../attention/store";
import { closeDatabase, getDatabase, initDatabase } from "../../scripts/lib/db/db";
import { sendNotice } from "../push-service";

let root = "";
let service: ReturnType<typeof Bun.serve>;
const reached: string[] = [];
const savedDataDir = process.env.TOPICS_DATA_DIR;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "notice-unchanged-"));
  process.env.TOPICS_DATA_DIR = root;
  const target = join(root, "runtime", "db", "migrations");
  mkdirSync(target, { recursive: true });
  const real = join(import.meta.dir, "..", "db", "migrations");
  for (const f of readdirSync(real)) if (f.endsWith(".sql")) writeFileSync(join(target, f), readFileSync(join(real, f), "utf-8"));
  initDatabase(root);
  service = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) { reached.push(new URL(req.url).pathname.slice(1)); return new Response("", { status: 201 }); } });
});
afterAll(() => {
  resetAttentionStore();
  service.stop(true);
  closeDatabase();
  if (savedDataDir === undefined) delete process.env.TOPICS_DATA_DIR; else process.env.TOPICS_DATA_DIR = savedDataDir;
  rmSync(root, { recursive: true, force: true });
});

const AGENTS = {
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
  android: "Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
  windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
  unknown: null,
};

describe("the push, with no preference written", () => {
  const expected: string[] = [];
  beforeAll(() => {
    const db = getDatabase();
    const now = Date.now();
    for (const [id, revoked] of [["live", null], ["revoked", now]] as const) {
      db.run("INSERT INTO devices (id, name, token_hash, created_at, last_seen_at, first_ip, revoked_at, role) VALUES (?,?,?,?,?,NULL,?,'owner')", [id, id, id, now, now, revoked]);
    }
    for (const [device, ua] of Object.entries(AGENTS)) for (const enabled of [0, 1]) for (const paired of [null, "live", "revoked"]) for (const whenOpen of ["native", "in-app"]) {
      const id = [device, enabled, paired, whenOpen].join("-");
      const key = createECDH("prime256v1"); key.generateKeys();
      db.run(
        "INSERT INTO push_subscriptions (endpoint, keys_p256dh, keys_auth, device_id, user_agent, auth_device_id, enabled, when_open) VALUES (?,?,?,?,?,?,?,?)",
        [`http://127.0.0.1:${service.port}/${id}`, key.getPublicKey().toString("base64url"), randomBytes(16).toString("base64url"), id, ua, paired, enabled, whenOpen],
      );
      if (enabled && paired !== "revoked") expected.push(id);
    }
  });
  beforeEach(() => { reached.length = 0; });

  for (const type of ["decide", "broken", "quota", "look", "finished"] as const) {
    test(`${type}: every device switched on and not revoked, no other`, async () => {
      const summary = await sendNotice(type, { title: "T", body: "B" });
      expect(expected).toHaveLength(20);
      expect([...reached].sort()).toEqual([...expected].sort());
      expect(summary).toEqual({ delivered: 20, failed: 0, expired: [] });
    });
  }
});

describe("the announce and the push of a chat, with no preference written", () => {
  for (const fact of ["done", "error", "question"] as const) for (const silenced of [false, true]) for (const inFront of [false, true]) {
    test(`${fact}, silenced ${silenced}, in front ${inFront}`, () => {
      const seen = { rows: 0, pushes: 0, announces: [] as unknown[] };
      resetAttentionStore();
      configureAttentionStore({
        db: () => null,
        recordRow: () => { seen.rows++; return null; },
        sendPush: () => { seen.pushes++; },
        broadcast: (f) => { const m = f as { announce?: unknown; bornSeen?: boolean }; if (m.announce) seen.announces.push(m.bornSeen); },
        describe: () => ({ name: "Menu della settimana", silenced }),
      });
      if (inFront) setSocketFocus("ws", { subject: "topic:t", awake: true });
      turnStarted("topic:t");
      if (fact === "question") openHold("topic:t", "test", { id: "q", kind: "question", text: "Quale?" });
      else turnEnded("topic:t", { turnId: "m", outcome: fact, detail: "x" });
      expect(seen).toEqual({ rows: 1, pushes: !silenced && !inFront ? 1 : 0, announces: silenced ? [] : [inFront] });
    });
  }
});
