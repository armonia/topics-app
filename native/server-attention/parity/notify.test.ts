/**
 * The Rust notices and push against the TypeScript of Bun, on the same inputs.
 * The only network is a fake push service on loopback.
 *
 *   cargo build --release --manifest-path native/server-attention/Cargo.toml
 *   bun test ./native/server-attention/parity/notify.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import webpush from "web-push";
import { closeDatabase, initDatabase } from "../../../scripts/lib/db/db";
import { __resetNotificationRegistry, configureNotificationRegistry, recordNotificationRow } from "../../../server/notification-registry";
import { deliverPush } from "../../../server/push-delivery";
import { deviceLabelFromUserAgent, parseWhenOpen, toDeviceView } from "../../../server/push-devices";
import { deliverableSubscriptions } from "../../../server/push-recipients";
import { buildAnnouncement, classifyTurnEnd, isTopicSilenced } from "../../../server/push-triggers";
import { initVapid } from "../../../server/push-service";
import { noticePromisesResume, RATE_LIMIT_NOTICE } from "../../../server/lib/cancelled-notice";
import { questionAsksHuman } from "../../../shared/board";
import { defaultNotificationGroupKey, notificationTargetUrl, parseNotificationInput } from "../../../shared/notification-log";
import { buildNotifyActionBundle, decodeNotifyAction, isBoardActionPath, projectPauseActionBundle } from "../../../shared/notify-actions";
import { resolveDockCount, resolveFinishedSeenAfterHours, resolveFinishedSessionPhrases } from "../../../server/services/attention-settings";
import { DEFAULT_FINISHED_PHRASES } from "../../../server/services/finished-session-archive";
import { mergeMessageRefused, neutralizeRefusedMergeMessage, prePushVerdict } from "../../../server/services/land-prepush-message";
import { settleUnpushedCards } from "../../../server/services/unpushed-lands-settle";
import { commitIsAncestor, publishedMainRef } from "../../../scripts/lib/git/branch-status";
import { landedMergeRange } from "../../../server/services/task-diff-range";
import { bunAnswer, startDriver, type Answer } from "./driver";

const ece = createRequire(require.resolve("web-push"))("http_ece") as {
  decrypt: (buf: Buffer, params: { version: string; privateKey: ReturnType<typeof createECDH>; authSecret: Buffer }) => Buffer;
};

let driver: ReturnType<typeof startDriver>;
let root = "";
let service: ReturnType<typeof Bun.serve>;
let base = "";
const received: { path: string; headers: Record<string, string>; body: Buffer }[] = [];

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "parity-notify-")));
  driver = startDriver({ PATH: process.env.PATH, HOME: root });
  service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      received.push({ path, headers: Object.fromEntries(req.headers), body: Buffer.from(await req.arrayBuffer()) });
      if (path.startsWith("/ok/")) return new Response("", { status: 201 });
      if (path.startsWith("/gone/")) return new Response("", { status: 410 });
      if (path.startsWith("/missing/")) return new Response("", { status: 404 });
      if (path.startsWith("/silent/")) return new Response("", { status: 500 });
      return new Response('{"reason":"BadJwtToken"}', { status: 403 });
    },
  });
  base = `http://127.0.0.1:${service.port}`;
});

afterAll(() => {
  driver?.stop();
  service?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const ask = (op: string, input: unknown) => driver.ask(`notify.${op}`, input);
const ok = async (op: string, input: unknown) => {
  const answer = await ask(op, input);
  if ("err" in answer) throw new Error(answer.err);
  return answer.ok;
};
async function same(op: string, input: unknown, run: () => unknown) {
  expect(await ask(op, input), `${op} ${JSON.stringify(input)}`).toEqual(bunAnswer(run) as Answer);
}

const long = "è".repeat(100) + "𝕏".repeat(100);
const questions = [undefined, null, "a string", 3, [], {}, { text: "Quale?" }, { text: "Quale?", options: ["A", "B"] },
  { text: "Landa?", options: ["Landa su main"] }, { text: "x", options: ["Landa su main", "Altro"] }, { text: 4, options: "no" },
  { text: "q", options: [" a ", "", "b"] }, { text: "q", options: ["a", "b", "c"] }, { text: "", options: [1, "sì / no?"] }];

describe("push-triggers", () => {
  const facts: Record<string, unknown>[] = [];
  for (const question of questions) {
    for (const isAsk of [undefined, null, true, false]) facts.push({ kind: "review", subject: "task:t1", projectId: "p 1", taskId: "t/1", taskTitle: "Il titolo", question, isAsk });
  }
  for (const taskId of [undefined, "", "t1"]) {
    facts.push({ kind: "review", subject: "task:x", projectId: "p", taskId });
    for (const state of [undefined, "blocked", "waited_out", "failed"]) facts.push({ kind: "parked", subject: "task:x", projectId: "p", taskId, state, taskTitle: state ? "T" : "" });
  }
  for (const kind of ["finished", "error", "waiting"]) {
    for (const ids of [{}, { topicId: "c1" }, { terminalId: "7" }, { topicId: "c1", terminalId: "7" }, { taskId: "t1" }, { topicId: "" }]) {
      for (const name of [undefined, "", "Nome"]) {
        for (const text of [undefined, "", "   ", "⚠️ Il provider ha risposto 500", "⚠  due", long, "npm test"]) {
          facts.push({ kind, subject: "topic:c1", name, ...ids, error: text, prompt: text, reason: text === "npm test" ? "permission" : "question" });
        }
      }
    }
  }
  facts.push({ kind: "unknown", subject: "x" });

  test(`buildAnnouncement, ${facts.length} facts`, async () => {
    for (const fact of facts) {
      const q = fact.question && typeof fact.question === "object" ? fact.question as { text?: unknown; options?: unknown } : null;
      const read = q && { text: typeof q.text === "string" ? q.text : "", options: Array.isArray(q.options) ? q.options.filter((o) => typeof o === "string") : [] };
      await same("announce", { fact, asksHuman: questionAsksHuman(read) }, () => buildAnnouncement(fact as never));
    }
  });

  test("classifyTurnEnd", async () => {
    const errors = [undefined, "", "  ", "boom", "⚠️ Il provider", RATE_LIMIT_NOTICE, `fermo. Riprendo da solo: non serve che tu faccia niente.`, long + long];
    for (const completed of [undefined, true, false]) {
      for (const reason of [undefined, "error", "user_abort"]) {
        for (const error of errors) {
          for (const extra of [{}, { stopCause: "watchdog" }, { stopCause: "server-shutdown" }, { stopReason: "cancelled" }, { dispatched: true }, { discarded: true }]) {
            const end = { completed, reason, error, ...extra };
            await same("classify", { end, promises: noticePromisesResume((error ?? "").trim()) }, () => classifyTurnEnd(end));
          }
        }
      }
    }
  });

  test("isTopicSilenced", async () => {
    const topics = [null, {}, { archived: true }, { muted: true }, { muted: false, archived: false }, { projectPath: "/p/a" }, { projectPath: "/p/ab" }, { projectPath: "" }];
    for (const topic of topics) {
      for (const muted of [[], ["/p/a"], [""]]) await same("silenced", { topic, muted }, () => isTopicSilenced(topic as never, muted));
    }
  });
});

describe("notification log and buttons", () => {
  test("parseNotificationInput, keys and links", async () => {
    const raws = [null, 1, "x", [], {}, { title: "t" }, { dedupeKey: "k" }, { title: "  ", dedupeKey: "k" }, { title: "\ufeff t ", dedupeKey: " k " },
      { title: "x".repeat(139) + "𝕏", dedupeKey: "k".repeat(300), body: "b".repeat(500), groupKey: "g".repeat(300), source: "push", kind: "approval", seen: true },
      { title: "t", dedupeKey: "k", kind: "nope", targetKind: "task" }, { title: "t", dedupeKey: "k", targetKind: "topic", targetId: "c", seen: "yes", groupKey: "" },
      { title: "t", dedupeKey: "k", targetKind: "other", targetId: "c", body: 3 }];
    // A surrogate pair cut by `slice` leaves as U+FFFD: what Bun's SQLite stores for it.
    const sqlite = new Database(":memory:");
    expect((sqlite.query("SELECT ? AS v").get("a\ud835") as { v: string }).v).toBe("a\ufffd");
    const stored = (value: ReturnType<typeof parseNotificationInput>) => value && { ...value, title: value.title.toWellFormed() };
    for (const raw of raws) await same("parseInput", { raw }, () => stored(parseNotificationInput(raw)));
    for (const kind of [null, "task", "topic", ""]) {
      for (const id of [null, "", "a1"]) await same("targetUrl", { kind, id }, () => [notificationTargetUrl(kind as never, id), defaultNotificationGroupKey(kind as never, id)]);
    }
  });

  test("the registry door: an archived topic writes no row", async () => {
    const tmp = join(root, "registry");
    const migrations = join(tmp, "server/db/migrations");
    mkdirSync(migrations, { recursive: true });
    const real = join(import.meta.dir, "../../../server/db/migrations");
    for (const f of readdirSync(real)) if (f.endsWith(".sql")) writeFileSync(join(migrations, f), readFileSync(join(real, f)));
    initDatabase(tmp);
    configureNotificationRegistry({ isTopicArchived: (id) => id === "old" });
    try {
      const rows = [["topic", "old"], ["topic", "new"], ["task", "old"], [null, null], ["topic", ""]];
      for (const [i, [targetKind, targetId]] of rows.entries()) {
        const row = { kind: "system" as const, title: "t", dedupeKey: `k${i}`, targetKind: targetKind as never, targetId };
        const written = recordNotificationRow(row) !== null;
        expect((await ok("record", { row, archived: ["old"] })) !== null, `${targetKind}:${targetId}`).toBe(written);
      }
    } finally {
      __resetNotificationRegistry();
      closeDatabase();
    }
  });

  test("notify-actions", async () => {
    for (const question of [null, {}, { options: null }, { options: [] }, { options: ["Sì, vai", "a&b=c (1)!"] }, { options: ["1", "2", "3"] }, { options: [" ", "x"] }]) {
      for (const [projectId, taskId] of [["p", "t"], ["p / q", "t?#"], ["", "t"], ["p", ""]]) {
        const event = { kind: "review-ready" as const, question };
        await same("actions", { event: { kind: "review", question }, projectId, taskId }, () => buildNotifyActionBundle(event, { projectId: projectId!, taskId: taskId! }));
        await same("actions", { event: { kind: "parked" }, projectId, taskId }, () => buildNotifyActionBundle({ kind: "parked" }, { projectId: projectId!, taskId: taskId! }));
      }
    }
    for (const id of ["", "approve", "requeue", "answer:", "answer:%20", "answer:%", "answer:%zz", "answer:%C3", "answer:%C3%A8+x", "boh", "answer:%+1"]) {
      await same("decode", { id }, () => decodeNotifyAction(id));
    }
    for (const path of ["/api/boards/p/tasks/t", "/api/boards/p/tasks/t/review", "/api/boards//tasks/t", "/api/boards/p/tasks/t/Review", "/api/boards/p/tasks/t/a/b",
      "/api/boards/p/tasks/t/", "/api/projects/p/quota/hold", "/api/projects/p/quota/other", "/api/topics/x", ""]) {
      await same("boardPath", { path }, () => isBoardActionPath(path));
    }
    for (const projectId of ["p", "a b/c?é"]) await same("pauseBundle", { projectId }, () => projectPauseActionBundle(projectId));
  });
});

describe("devices and settings", () => {
  test("labels, views, preference", async () => {
    const agents = [null, "", "   ", "Mozilla/5.0 (iPhone; CPU iPhone OS 17)", "Mozilla/5.0 (iPad)", "Macintosh; Intel Mac OS X", "Linux; Android 14; Mobile",
      "Linux; Android 14", "Windows NT 10.0", "X11; CrOS x86_64", "X11; Linux x86_64", "curl/8"];
    for (const ua of agents) await same("label", { ua }, () => deviceLabelFromUserAgent(ua));
    for (const value of ["native", "in-app", "Native", "", null, 1]) await same("whenOpen", { value }, () => parseWhenOpen(value));
    const row = { endpoint: "e", device_id: "d1", device_label: null, enabled: 1, when_open: null, user_agent: "iPad", created_at: null, last_seen_at: "2026-01-01" };
    for (const patch of [{}, { enabled: 0 }, { device_label: " Il mio " }, { device_label: "  " }, { when_open: "in-app" }, { when_open: "boh" }, { device_id: null }]) {
      for (const thisId of [null, "d1", "d2"]) await same("deviceView", { row: { ...row, ...patch }, thisId }, () => toDeviceView({ ...row, ...patch }, thisId));
    }
  });

  test("who receives a push", async () => {
    const path = join(root, "recipients.db");
    const db = new Database(path);
    db.run("CREATE TABLE devices (id TEXT, revoked_at TEXT)");
    db.run("CREATE TABLE push_subscriptions (endpoint TEXT, keys_p256dh TEXT, keys_auth TEXT, when_open TEXT, device_label TEXT, enabled INTEGER, auth_device_id TEXT)");
    db.run("INSERT INTO devices VALUES ('live', NULL), ('dead', '2026-01-01')");
    db.run("INSERT INTO push_subscriptions VALUES ('a','k','s',NULL,'x',1,NULL), ('b','k','s','in-app',NULL,1,'live'), ('c','k','s',NULL,NULL,1,'dead'), ('d','k','s',NULL,NULL,0,NULL), ('e','k','s',NULL,NULL,1,'who')");
    await same("recipients", { db: path }, () => deliverableSubscriptions(db));
    db.close();
    expect((await ask("recipients", { db: join(root, "empty.db") }) as { err?: string }).err).toContain("no such table");
  });

  test("attention settings", async () => {
    const all = [{}, { dockCount: "needs-you" }, { dockCount: "lit" }, { dockCount: 1 }, { finishedSeenAfterHours: 4.5 }, { finishedSeenAfterHours: -1 },
      { finishedSeenAfterHours: "4" }, { finishedSeenAfterHours: 0 }, { finishedSessionPhrases: null }, { finishedSessionPhrases: " OFF " },
      { finishedSessionPhrases: "Fatto\nAll done, ,x" }, { finishedSessionPhrases: "" }, { finishedSessionPhrases: 3 }];
    for (const settings of all) {
      const input = { settings, defaults: DEFAULT_FINISHED_PHRASES };
      await same("dockCount", input, () => resolveDockCount(settings as never));
      await same("seenAfter", input, () => resolveFinishedSeenAfterHours(settings as never));
      const bun = bunAnswer(() => resolveFinishedSessionPhrases(settings as never));
      const rust = await ask("phrases", input);
      // The message of the TypeError is the engine's; both must fail.
      if ("err" in bun) expect("err" in rust).toBe(true);
      else expect(rust).toEqual(bun);
    }
  });
});

function subscriber() {
  const keyPair = createECDH("prime256v1");
  keyPair.generateKeys();
  const auth = randomBytes(16);
  return { keyPair, auth, p256dh: keyPair.getPublicKey().toString("base64url"), authB64: auth.toString("base64url") };
}

async function verifyJwt(authorization: string, publicKey: string) {
  const [, jwt, k] = /^vapid t=([^,]+),\s*k=(.+)$/.exec(authorization)!;
  expect(k).toBe(publicKey);
  const [h, p, s] = jwt!.split(".");
  const key = await crypto.subtle.importKey("raw", Buffer.from(publicKey, "base64url"), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(s!, "base64url"), new TextEncoder().encode(`${h}.${p}`))).toBe(true);
  const read = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());
  return { header: read(h!), claims: read(p!) };
}

const HEADERS = ["ttl", "content-type", "content-encoding", "content-length", "urgency"];

describe("the wire of a push", () => {
  test("Bun and Rust send the same request, and both open with the device's key", async () => {
    const keys = webpush.generateVAPIDKeys();
    const vapid = { subject: "mailto:push-test@example.com", ...keys };
    const devices = [subscriber(), subscriber(), subscriber(), subscriber(), subscriber(), subscriber()];
    const bodies = [JSON.stringify({ title: "Rifai è", tag: "x" }), "y".repeat(9000), "{}", "{}", "{}", "{}"];
    const paths = ["/ok/one", "/ok/long", "/gone/z", "/missing/m", "/broken/b", "/silent/s"];
    const targets = devices.map((d, i) => ({ endpoint: `${base}${paths[i]}`, keys_p256dh: d.p256dh, keys_auth: d.authB64, body: bodies[i]!, label: i === 0 ? 'Il "mio"' : null }));

    received.length = 0;
    const lines: string[] = [];
    const gone: string[] = [];
    const summary = await deliverPush(targets, { tag: "t", vapid, onExpired: (e) => gone.push(e), log: (l) => lines.push(l) });
    const fromBun = received.splice(0);
    const rust = await ok("deliver", { targets, tag: "t", vapid }) as { summary: typeof summary; lines: string[]; gone: string[] };
    const fromRust = received.splice(0);

    const sorted = (s: typeof summary) => ({ ...s, expired: [...s.expired].sort() });
    expect(sorted(rust.summary)).toEqual(sorted(summary));
    expect([...rust.gone].sort()).toEqual([...gone].sort());
    expect([...rust.lines].sort()).toEqual([...lines].sort());
    expect(rust.lines.at(-1)).toBe(lines.at(-1)!);

    for (const [who, requests] of [["bun", fromBun], ["rust", fromRust]] as const) {
      expect(requests.length, who).toBe(6);
      for (const [i, path] of paths.entries()) {
        const req = requests.find((r) => r.path === path)!;
        const clear = ece.decrypt(req.body, { version: "aes128gcm", privateKey: devices[i]!.keyPair, authSecret: devices[i]!.auth });
        expect(clear.toString("utf8"), `${who} ${path}`).toBe(bodies[i]!);
        const { header, claims } = await verifyJwt(req.headers.authorization!, keys.publicKey);
        expect(header).toEqual({ typ: "JWT", alg: "ES256" });
        expect({ aud: claims.aud, sub: claims.sub }).toEqual({ aud: base, sub: vapid.subject });
        expect(Math.abs(claims.exp - (Date.now() / 1000 + 12 * 3600))).toBeLessThan(60);
      }
    }
    for (const path of paths) {
      const pick = (list: typeof received) => Object.fromEntries(HEADERS.map((h) => [h, list.find((r) => r.path === path)!.headers[h]]));
      expect(pick(fromRust), path).toEqual(pick(fromBun));
    }
  });

  test("the refusals before the wire say what web-push says", async () => {
    const d = subscriber();
    const keys = webpush.generateVAPIDKeys();
    const good = { subject: "mailto:a@example.com", ...keys };
    const target = { endpoint: `${base}/ok/e`, keys_p256dh: d.p256dh, keys_auth: d.authB64, body: "{}", label: "x" };
    const cases = [
      [{ ...target, endpoint: "" }, good],
      [{ ...target, keys_p256dh: "" }, good],
      [{ ...target, keys_auth: "" }, good],
      [{ ...target, keys_p256dh: "AAAA" }, good],
      [{ ...target, keys_auth: "AAAA" }, good],
      [target, { ...good, subject: "ftp://x" }],
      [target, { ...good, subject: "nonsense" }],
      [target, { ...good, publicKey: "AAAA" }],
      [target, { ...good, privateKey: "AAAA" }],
    ] as const;
    for (const [t, vapid] of cases) {
      const lines: string[] = [];
      await deliverPush([t], { tag: "t", vapid, onExpired: () => {}, log: (l) => lines.push(l) });
      const rust = await ok("deliver", { targets: [t], tag: "t", vapid }) as { lines: string[] };
      expect(rust.lines).toEqual(lines);
    }
    // Nobody subscribed, and nobody listening: the second reason is the runtime's own.
    for (const targets of [[], [{ ...target, endpoint: "http://127.0.0.1:1/u" }]]) {
      const lines: string[] = [];
      const summary = await deliverPush(targets, { tag: "t", vapid: good, onExpired: () => {}, log: (l) => lines.push(l) });
      const rust = await ok("deliver", { targets, tag: "t", vapid: good }) as { summary: unknown; lines: string[] };
      expect(rust.summary).toEqual(summary);
      expect(rust.lines.map((l) => l.replace(/error=.*/, "error="))).toEqual(lines.map((l) => l.replace(/error=.*/, "error=")));
    }
  });

  test("one keys file serves both, and the send reads the table", async () => {
    const state = join(root, "state");
    process.env.TOPICS_DATA_DIR = state;
    const fromBun = initVapid(state);
    const keysPath = join(state, ".state/vapid-keys.json");
    expect(await ok("vapid", { keysPath, subject: "mailto:a@example.com" })).toEqual(fromBun);

    const written = join(root, "rust/.state/vapid-keys.json");
    const fromRust = await ok("vapid", { keysPath: written, subject: "mailto:a@example.com" }) as { publicKey: string; privateKey: string };
    expect(readFileSync(written, "utf8")).toBe(JSON.stringify(fromRust, null, 2));
    webpush.setVapidDetails("mailto:a@example.com", fromRust.publicKey, fromRust.privateKey);
    const adopted = join(root, "adopted/.state/vapid-keys.json");
    expect(await ok("vapid", { keysPath: adopted, legacy: written, subject: "mailto:a@example.com" })).toEqual(fromRust);

    const d = subscriber();
    const dbPath = join(root, "send.db");
    const db = new Database(dbPath);
    db.run("CREATE TABLE devices (id TEXT, revoked_at TEXT)");
    db.run("CREATE TABLE push_subscriptions (endpoint TEXT, keys_p256dh TEXT, keys_auth TEXT, when_open TEXT, device_label TEXT, enabled INTEGER, auth_device_id TEXT)");
    db.run("INSERT INTO push_subscriptions VALUES (?,?,?,'in-app','Mac',1,NULL)", [`${base}/ok/send`, d.p256dh, d.authB64]);
    db.run("INSERT INTO push_subscriptions VALUES (?,?,?,NULL,'gone',1,NULL)", [`${base}/gone/send`, d.p256dh, d.authB64]);
    db.close();
    received.length = 0;
    const payload = { title: "T", body: "B", tag: "g", url: "/", badge: 2 };
    expect(await ok("send", { keysPath: written, db: dbPath, payload })).toEqual({ summary: { delivered: 1, failed: 0, expired: [`${base}/gone/send`] }, removed: [`${base}/gone/send`] });
    const req = received.find((r) => r.path === "/ok/send")!;
    expect(ece.decrypt(req.body, { version: "aes128gcm", privateKey: d.keyPair, authSecret: d.auth }).toString()).toBe(JSON.stringify({ ...payload, whenOpen: "in-app" }));
    received.length = 0;
    expect(await ok("send", { keysPath: written, db: dbPath, payload, quiet: true })).toEqual({ summary: { delivered: 0, failed: 0, expired: [] }, removed: [] });
    expect(received).toHaveLength(0);
  });
});

function repository(name: string) {
  const dir = join(root, name);
  const git = (...args: string[]) => {
    const done = Bun.spawnSync(["git", "-c", "user.name=parity", "-c", "user.email=parity@example.com", ...args], { cwd: dir, env: process.env });
    if (done.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`);
    return done.stdout.toString().trim();
  };
  Bun.spawnSync(["git", "init", "-q", "-b", "main", dir], { env: process.env });
  git("commit", "-q", "--allow-empty", "-m", "base");
  return { dir, git };
}

const merge = (git: (...args: string[]) => string, branch: string, subject: string) => {
  git("checkout", "-q", "-b", branch);
  git("commit", "-q", "--allow-empty", "-m", branch);
  const tip = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", branch, "-m", subject);
  return tip;
};

describe("land: the pre-push hook and the unpushed cards", () => {
  // The test setup points `core.hooksPath` nowhere through the environment, which
  // beats the repo's own setting: the hooks of these temporary repos must run.
  const saved: Record<string, string> = {};
  beforeAll(() => {
    for (const [name, value] of Object.entries(process.env)) {
      if (!name.startsWith("GIT_CONFIG_")) continue;
      saved[name] = value!;
      delete process.env[name];
    }
  });
  afterAll(() => void Object.assign(process.env, saved));

  test("verdict, probe and rewrite", async () => {
    const bun = repository("hook-bun");
    const rust = repository("hook-rust");
    for (const { git } of [bun, rust]) merge(git, "side", "merge secretword");
    const at = (r: typeof bun) => ({ cwd: r.dir, base: r.git("rev-parse", "HEAD^1"), sha: r.git("rev-parse", "HEAD") });
    const verdict = async () => {
      const { cwd, base: from, sha } = at(bun);
      expect(await ok("verdict", { cwd, base: from, sha })).toEqual(await prePushVerdict(cwd, from, sha));
    };
    await verdict(); // no hook
    const script = "#!/bin/sh\nread a sha b base\nif git log --format=%s $base..$sha | grep -q secretword; then echo refused >&2; exit 3; fi\n";
    for (const { dir } of [bun, rust]) {
      writeFileSync(join(dir, ".git/hooks/pre-push"), script);
      chmodSync(join(dir, ".git/hooks/pre-push"), 0o755);
    }
    await verdict(); // refused
    for (const message of ["secretword", "fine"]) {
      expect(await ok("mergeRefused", { cwd: rust.dir, parent: at(rust).base, message })).toBe(await mergeMessageRefused(bun.dir, at(bun).base, message));
    }
    expect(await ok("mergeRefused", { cwd: rust.dir, parent: "0000000", message: "m" })).toBe(await mergeMessageRefused(bun.dir, "0000000", "m"));
    expect(await ok("neutralize", { cwd: rust.dir, neutral: "merge 1" })).toBe(await neutralizeRefusedMergeMessage(bun.dir, "merge 1"));
    expect(rust.git("log", "-1", "--format=%s")).toBe(bun.git("log", "-1", "--format=%s"));
    expect(await ok("neutralize", { cwd: rust.dir, neutral: "again" })).toBe(await neutralizeRefusedMergeMessage(bun.dir, "again"));
    // core.hooksPath, relative to the worktree.
    bun.git("config", "core.hooksPath", "nowhere");
    await verdict();
  });

  test("unpushed cards: same verdicts from the same answers of git", async () => {
    const r = repository("settle");
    const onMain = merge(r.git, "one", "merge task aaaa");
    r.git("checkout", "-q", "-b", "lost");
    r.git("commit", "-q", "--allow-empty", "-m", "lost");
    const lost = r.git("rev-parse", "HEAD");
    r.git("checkout", "-q", "main");
    const cards = [
      { id: "aaaa", deliveryCommit: onMain },
      { id: "bbbb", deliveryCommit: lost },
      { id: "cccc", deliveryCommit: "1234567890" },
      { id: "aaaa", deliveryCommit: null },
      { id: "dddd", deliveryCommit: null },
    ];
    const mainRef = await publishedMainRef(r.dir);
    const ancestors: Record<string, boolean | null> = {};
    const merges: Record<string, boolean> = {};
    for (const card of cards) {
      if (card.deliveryCommit) ancestors[card.deliveryCommit] = await commitIsAncestor(r.dir, card.deliveryCommit, mainRef);
      merges[card.id] = !!(await landedMergeRange(r.dir, card.id, { mainRef }));
    }
    const calls: [string, boolean][] = [];
    const counts = await settleUnpushedCards({ repo: r.dir, cards, onLanded: (c) => calls.push([c.id, true]), onUnlanded: (c) => calls.push([c.id, false]) });
    expect(await ok("settle", { cards, ancestors, merges })).toEqual({ counts, calls });
  });
});
