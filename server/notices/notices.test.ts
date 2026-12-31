/**
 * The notice preferences from the table to each channel: what a choice turns
 * off, whose it is, and what a test notice answers. Real migrations on a
 * synthetic database, a fake push service on loopback.
 *
 * @covers NOTIF-ROUTE-01
 * @covers NOTIF-ROUTE-02
 * @covers NOTIF-ROUTE-03
 * @covers NOTIF-ROUTE-05
 * @covers SETPAGE-15
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOTICE_SOUND_IDS, NOTICE_TYPES, noticeChannelOfDevice, noticeTypeOfSubject } from "../../shared/notice-routing";
import { configureAttentionStore, resetAttentionStore, turnEnded, turnStarted } from "../attention/store";
import { hashToken } from "../lib/device-auth";
import { setRootAnchorForTests } from "../lib/person-key-store";
import { clearTestKey, enrollTestKey, INTERFACE_MARK, personRequest } from "../lib/person-signature-test-support";
import type { OutboundMessage } from "../../shared/ws-outbound";
import { closeDatabase, getDatabase, initDatabase } from "../../scripts/lib/db/db";
import { sendNotice } from "../push-service";
import { createNotificationsRouter } from "../routes/notifications";
import { createPushRouter } from "../routes/push";
import type { AppContext } from "../types";
import { announceForEachPerson } from "./person-announce";
import { noticePersonOf, readNoticePreference } from "./preferences";
import { DEFAULT_NOTICE_PREFERENCE, routeNotice } from "./routing";

const MIGRATION = "20261223135516-notice-preferences.sql";
const OWN_SOUNDS = "20261231043000-notice-own-sounds.sql";
const AGAIN = "20261231113000-notice-decide-repeat.sql";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";

let root = "";
let service: ReturnType<typeof Bun.serve>;
const reached: string[] = [];
const savedDataDir = process.env.TOPICS_DATA_DIR;
let before: unknown;
let owner = "";

type Identity = { role: "owner" | "guest"; deviceId: string | null } | null;
let identity: Identity = null;
/** What the windows of a person do with a test frame; how many there are is the return value. */
let windows: (personId: string, message: Record<string, unknown>) => number = () => 0;

function subscribe(id: string, ua: string, device: string | null, path = "ok"): void {
  const key = createECDH("prime256v1"); key.generateKeys();
  getDatabase().run(
    "INSERT INTO push_subscriptions (endpoint, keys_p256dh, keys_auth, device_id, user_agent, auth_device_id) VALUES (?,?,?,?,?,?)",
    [`http://127.0.0.1:${service.port}/${path}/${id}`, key.getPublicKey().toString("base64url"), randomBytes(16).toString("base64url"), id, ua, device],
  );
}
const subscriptions = () => getDatabase().query("SELECT device_id, enabled, when_open FROM push_subscriptions ORDER BY device_id").all();

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "notices-test-"));
  process.env.TOPICS_DATA_DIR = root;
  service = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const [, path, id] = new URL(req.url).pathname.split("/");
      reached.push(id);
      return new Response("", { status: path === "broken" ? 500 : 201 });
    },
  });
  const target = join(root, "runtime", "db", "migrations");
  mkdirSync(target, { recursive: true });
  const real = join(import.meta.dir, "..", "db", "migrations");
  const copy = (f: string) => writeFileSync(join(target, f), readFileSync(join(real, f), "utf-8"));
  // An installation of yesterday, with its data, that updates.
  for (const f of readdirSync(real)) if (f.endsWith(".sql") && f !== MIGRATION && f !== AGAIN) copy(f);
  initDatabase(root);
  const db = getDatabase();
  const now = Date.now();
  db.run("INSERT INTO people (id, display_name, created_at, origin, rev, updated_at) VALUES ('giulia','Giulia',?,'local',1,?)", [now, now]);
  for (const [id, person, role] of [["phone-giulia", "giulia", "owner"], ["phone-guest", null, "guest"]] as const) {
    db.run("INSERT INTO devices (id, name, token_hash, created_at, last_seen_at, first_ip, revoked_at, role, person_id) VALUES (?,?,?,?,?,NULL,NULL,?,?)", [id, id, id, now, now, role, person]);
  }
  subscribe("my-phone", IPHONE, null);
  subscribe("my-mac", MAC, null);
  subscribe("giulia-phone", IPHONE, "phone-giulia");
  before = subscriptions();
  closeDatabase();
  copy(MIGRATION);
  copy(OWN_SOUNDS);
  copy(AGAIN);
  initDatabase(root);
  owner = noticePersonOf(getDatabase(), null);
});
afterAll(() => {
  service.stop(true);
  closeDatabase();
  if (savedDataDir === undefined) delete process.env.TOPICS_DATA_DIR; else process.env.TOPICS_DATA_DIR = savedDataDir;
  rmSync(root, { recursive: true, force: true });
});

function router(which: typeof createNotificationsRouter = createNotificationsRouter) {
  const ctx = {
    get db() { return getDatabase(); },
    json: (data: unknown, status = 200) => Response.json(data, { status }),
    readJSON: async (req: Request) => { try { return await req.json(); } catch { return null; } },
    requestIdentity: () => identity,
    sendToPerson: (personId: string, message: OutboundMessage) => windows(personId, message as unknown as Record<string, unknown>),
  } as unknown as AppContext;
  return which(ctx);
}
let notifications = router();
/** The person at the interface, unless the headers or the key say otherwise. */
async function call(method: string, path: string, body?: unknown, handler = notifications, as: Parameters<typeof personRequest>[2] = { headers: INTERFACE_MARK }): Promise<{ status: number; body: any }> {
  const req = await personRequest(method, path, { ...as, body });
  const url = new URL(req.url);
  const res = await handler(req, url, url.pathname, method);
  return { status: res!.status, body: await res!.json() };
}
const choose = (type: string, patch: unknown) => call("PUT", `/api/notifications/preferences/${type}`, patch);

beforeEach(() => {
  reached.length = 0;
  identity = null;
  windows = () => 0;
  notifications = router();
  getDatabase().run("DELETE FROM notice_preferences");
  getDatabase().run("DELETE FROM notice_own_sounds");
});

describe("the update", () => {
  test("adds the table empty and touches no device", () => {
    expect(getDatabase().query("SELECT COUNT(*) AS n FROM notice_preferences").get()).toEqual({ n: 0 });
    expect(subscriptions()).toEqual(before as never);
  });

  test("a row the server cannot read counts as the default, never as silence", () => {
    getDatabase().run("ALTER TABLE notice_preferences RENAME TO away");
    try { expect(readNoticePreference(getDatabase(), owner, "decide")).toEqual(DEFAULT_NOTICE_PREFERENCE); }
    finally { getDatabase().run("ALTER TABLE away RENAME TO notice_preferences"); }
  });
});

describe("one classification, the bell's", () => {
  test("what waits is to decide, a failed scheduled job is broken, the rest finished", () => {
    expect(noticeTypeOfSubject("topic:a", "needs-you")).toBe("decide");
    expect(noticeTypeOfSubject("task:a", "needs-you")).toBe("decide");
    expect(noticeTypeOfSubject("job:a", "finished")).toBe("broken");
    expect(noticeTypeOfSubject("topic:a", "finished")).toBe("finished");
    expect(noticeTypeOfSubject("topic:a", "finished", true)).toBe("broken");
  });
  test("a phone is never taken for a computer, an unknown device stays a phone", () => {
    expect([IPHONE, "Mozilla/5.0 (Linux; Android 15)", MAC, "Mozilla/5.0 (X11; Linux x86_64)", "Mac", null].map(noticeChannelOfDevice))
      .toEqual(["phone", "phone", "mac", "mac", "mac", "phone"]);
  });
});

describe("a choice", () => {
  test("turns off that type on that channel, for that person, and nothing else", async () => {
    expect((await choose("finished", { phone: false })).status).toBe(200);
    await sendNotice("finished", { title: "T", body: "B" });
    expect([...reached].sort()).toEqual(["giulia-phone", "my-mac"]);
    reached.length = 0;
    await sendNotice("decide", { title: "T", body: "B" });
    expect([...reached].sort()).toEqual(["giulia-phone", "my-mac", "my-phone"]);
  });

  test("reaches the windows of its person inside the announce, the others keep theirs", async () => {
    await choose("decide", { mac: false, sound: { id: "beacon", volume: 80, repeat: 3 } });
    const frame = { type: "attention:updated", live: true, row: {}, announce: { title: "T", body: "B", tag: "t", url: "/", noticeType: "decide" } } as unknown as OutboundMessage;
    const own = announceForEachPerson(getDatabase(), frame)!;
    const route = (deviceId: string | null) => (own(deviceId) as unknown as { announce: { route: unknown } }).announce.route;
    expect(route(null)).toEqual({ mac: false, phone: true, sound: { id: "beacon", volume: 80, repeat: 3 } });
    expect(route("phone-giulia")).toEqual({ mac: true, phone: true, sound: { id: "classic", volume: 50, repeat: 1 } });
    expect(announceForEachPerson(getDatabase(), { type: "attention:init", rows: [] } as unknown as OutboundMessage)).toBeNull();
  });

  test("changes only the fields given, and a wrong value writes nothing", async () => {
    await choose("quota", { sound: { volume: 10 } });
    await choose("quota", { mac: false });
    for (const wrong of [{}, { mac: 1 }, { bell: false }, { sound: { id: "gong" } }, { sound: { volume: 101 } }, { sound: { repeat: 0 } }, { sound: { quietHours: { from: "25:00", to: "08:00" } } }, { sound: { quietHours: { from: "22:00", to: "08:00", tz: "Mars/Base" } } }]) {
      expect((await choose("quota", wrong)).status).toBe(400);
    }
    expect((await choose("everything", { mac: false })).status).toBe(404);
    const { body } = await call("GET", "/api/notifications/preferences");
    expect(body.types.map((t: { type: string }) => t.type)).toEqual([...NOTICE_TYPES]);
    expect(body.types[2]).toEqual({ type: "quota", mac: false, phone: true, sound: { on: true, id: "classic", volume: 10, repeat: 1, quietHours: null, againMin: null } });
    expect(body.sounds).toEqual([...NOTICE_SOUND_IDS]);
  });

  /** @covers NOTIF-ROUTE-07 */
  test("ringing again is chosen for «decide» alone, from 2, 5 or 15 minutes or never", async () => {
    for (const againMin of [2, 5, 15, null]) {
      expect((await choose("decide", { sound: { againMin } })).body.sound.againMin).toBe(againMin);
    }
    await choose("decide", { sound: { againMin: 15 } });
    for (const wrong of [0, 1, 10, 60, "5", true]) expect((await choose("decide", { sound: { againMin: wrong } })).status).toBe(400);
    for (const type of NOTICE_TYPES.filter((t) => t !== "decide")) {
      expect((await choose(type, { sound: { againMin: 5 } })).status).toBe(400);
      expect((await choose(type, { sound: { againMin: null } })).status).toBe(400);
    }
    // All or nothing: a list with another type writes nothing for «decide» either.
    expect((await call("PUT", "/api/notifications/preferences", { types: ["decide", "finished"], patch: { sound: { againMin: 2 } } })).status).toBe(400);
    expect(readNoticePreference(getDatabase(), owner, "decide").sound.againMin).toBe(15);
    expect((await call("PUT", "/api/notifications/preferences", { types: ["decide"], patch: { sound: { againMin: 2 } } })).status).toBe(200);
    // Another choice of the same type keeps it.
    await choose("decide", { sound: { volume: 20 } });
    expect(readNoticePreference(getDatabase(), owner, "decide").sound.againMin).toBe(2);
  });

  test("a sound that left stands for its nearest, stored or received", async () => {
    getDatabase().run("INSERT INTO notice_preferences (person_id, type, sound_id, updated_at) VALUES (?, 'look', 'low', 'x'), (?, 'quota', 'gong', 'x')", [owner, owner]);
    expect(readNoticePreference(getDatabase(), owner, "look").sound.id).toBe("beacon");
    expect(readNoticePreference(getDatabase(), owner, "quota").sound.id).toBe("classic");
    expect((await choose("look", { sound: { id: "rise" } })).body.sound.id).toBe("chime");
  });

  test("the quiet hours stop the sound, not the notice, across midnight too", () => {
    const p = { ...DEFAULT_NOTICE_PREFERENCE, sound: { ...DEFAULT_NOTICE_PREFERENCE.sound, quietHours: { from: "22:00", to: "08:00", tz: "UTC" } } };
    const at = (hour: string) => routeNotice({ type: "decide" }, p, new Date(`2026-12-23T${hour}:00Z`));
    expect(at("23:00")).toMatchObject({ mac: true, phone: true, push: true, sound: null });
    expect(at("07:59").sound).toBeNull();
    expect(at("08:00").sound).not.toBeNull();
  });
});

describe("each person has their own", () => {
  test("another person and a guest write under their own name, never the owner's", async () => {
    for (const who of [{ role: "owner", deviceId: "phone-giulia" }, { role: "guest", deviceId: "phone-guest" }] as const) {
      identity = who;
      await choose("decide", { mac: false, phone: false });
    }
    expect(getDatabase().query("SELECT person_id FROM notice_preferences ORDER BY person_id").all()).toEqual([{ person_id: "device:phone-guest" }, { person_id: "giulia" }]);
    identity = null;
    expect((await call("GET", "/api/notifications/preferences")).body.types[0]).toMatchObject({ mac: true, phone: true });
    await sendNotice("decide", { title: "T", body: "B" });
    expect([...reached].sort()).toEqual(["my-mac", "my-phone"]);
  });

  test("nobody sees or switches the devices of somebody else", async () => {
    const push = router(createPushRouter as typeof createNotificationsRouter);
    const listed = async () => (await call("GET", "/api/push/devices", undefined, push)).body.devices.map((d: { deviceId: string }) => d.deviceId).sort();
    expect(await listed()).toEqual(["my-mac", "my-phone"]);
    expect((await call("POST", "/api/push/devices/prefs", { deviceId: "giulia-phone", enabled: false }, push)).status).toBe(404);
    identity = { role: "owner", deviceId: "phone-giulia" };
    expect(await listed()).toEqual(["giulia-phone"]);
    expect((await call("POST", "/api/push/devices/prefs", { deviceId: "my-phone", enabled: false }, push)).status).toBe(404);
    expect((await call("POST", "/api/push/devices/prefs", { deviceId: "giulia-phone", whenOpen: "in-app" }, push)).status).toBe(200);
    await call("POST", "/api/push/devices/prefs", { deviceId: "giulia-phone", whenOpen: "native" }, push);
    expect(subscriptions()).toEqual(before as never);
  });
});

describe("one change to several types", () => {
  const many = (body: unknown, who?: Parameters<typeof personRequest>[2]) => call("PUT", "/api/notifications/preferences", body, notifications, who);
  const NIGHT = { from: "22:00", to: "08:00", tz: null };

  test("writes them together, leaves the others and what it does not name", async () => {
    await choose("look", { phone: false });
    const { status, body } = await many({ types: ["look", "finished"], patch: { sound: { quietHours: NIGHT, volume: 30 } } });
    expect(status).toBe(200);
    const of = (type: string) => body.types.find((t: { type: string }) => t.type === type);
    expect(of("look")).toMatchObject({ phone: false, sound: { volume: 30, quietHours: NIGHT, id: "classic", on: true } });
    expect(of("finished").sound.quietHours).toEqual(NIGHT);
    expect(of("decide").sound).toMatchObject({ volume: 50, quietHours: null });
  });

  test("a value that is wrong for one changes none, and an agent is refused", async () => {
    for (const body of [{ types: [], patch: { mac: false } }, { types: ["look", "nope"], patch: { mac: false } }, { types: ["look"], patch: { sound: { volume: 101 } } }, { types: ["look"] }]) {
      expect((await many(body)).status).toBe(400);
    }
    expect((await many({ types: ["look"], patch: { mac: false } }, { headers: { "x-agent-token": "a".repeat(64) } })).status).toBe(403);
    expect(getDatabase().query("SELECT COUNT(*) AS n FROM notice_preferences").get()).toEqual({ n: 0 });
  });
});

describe("a change of its own for each type", () => {
  const each = (changes: unknown) => call("PUT", "/api/notifications/preferences", { changes });

  test("writes them together, and a wrong value in one changes none", async () => {
    const { status, body } = await each({ look: { mac: false }, finished: { sound: { volume: 30 } } });
    expect(status).toBe(200);
    const of = (answer: typeof body, type: string) => answer.types.find((t: { type: string }) => t.type === type);
    expect(of(body, "look")).toMatchObject({ mac: false, sound: { volume: 50 } });
    expect(of(body, "finished")).toMatchObject({ mac: true, sound: { volume: 30 } });
    expect(of(body, "decide")).toMatchObject({ mac: true, sound: { volume: 50 } });
    for (const wrong of [{}, { nope: { mac: false } }, { look: { mac: true }, finished: { sound: { volume: 101 } } }]) {
      expect((await each(wrong)).status).toBe(400);
    }
    expect(of((await call("GET", "/api/notifications/preferences")).body, "look")).toMatchObject({ mac: false });
  });
});

describe("who may choose", () => {
  const as = (who: Parameters<typeof personRequest>[2]) => call("PUT", "/api/notifications/preferences/finished", { mac: false }, notifications, who);
  const chosen = () => getDatabase().query("SELECT COUNT(*) AS n FROM notice_preferences").get() as { n: number };
  const AGENT = { "x-agent-token": "a".repeat(64) };
  beforeEach(clearTestKey);
  afterEach(() => { clearTestKey(); setRootAnchorForTests(undefined); delete process.env.TOPICS_REQUIRE_PERSON_SIGNATURE; });

  for (const keyed of [false, true]) {
    test(`an agent with its token, dressed as the interface or not: refused, key registered ${keyed}`, async () => {
      if (keyed) await enrollTestKey();
      for (const headers of [AGENT, { ...AGENT, ...INTERFACE_MARK }]) {
        const refused = await as({ headers });
        expect([refused.status, refused.body.code]).toEqual([403, "person_only"]);
      }
      expect(chosen()).toEqual({ n: 0 });
    });
    test(`a request with no credential: refused, key registered ${keyed}`, async () => {
      if (keyed) await enrollTestKey();
      expect((await as({})).status).toBe(403);
      expect(chosen()).toEqual({ n: 0 });
    });
  }

  test("a process imitating the interface: refused once the person has a key", async () => {
    await enrollTestKey();
    expect((await as({ headers: INTERFACE_MARK })).status).toBe(403);
    expect(chosen()).toEqual({ n: 0 });
  });

  test("the person with a key: the signed request passes, a signature for another type does not", async () => {
    const key = await enrollTestKey();
    expect((await as({ headers: INTERFACE_MARK, key: key.privateKey, sign: { signedTarget: "/api/notifications/preferences/look" } })).status).toBe(403);
    expect((await as({ headers: INTERFACE_MARK, key: key.privateKey })).body).toMatchObject({ type: "finished", mac: false, phone: true });
    expect(chosen()).toEqual({ n: 1 });
  });

  test("a paired phone's cookie is not a signature, on any system: refused once the person has a key", async () => {
    await enrollTestKey();
    getDatabase().run("INSERT OR IGNORE INTO installation_owners (person_id, added_at, is_default) VALUES ('giulia', 1, 0)");
    getDatabase().run("UPDATE devices SET token_hash = ? WHERE id = 'phone-giulia'", [hashToken("cookie-giulia")]);
    const headers = { ...INTERFACE_MARK, cookie: "topics_device=cookie-giulia" };
    try { expect((await as({ headers })).status).toBe(403); }
    finally { getDatabase().run("DELETE FROM installation_owners WHERE person_id = 'giulia'"); }
  });

  test("the person without a key is not locked out, on a new Mac too", async () => {
    expect((await as({ headers: INTERFACE_MARK })).status).toBe(200);
    // A new Mac: the root anchor is on and nothing is registered behind it.
    setRootAnchorForTests(join(root, "nowhere", "person-key.pub"));
    expect((await as({ headers: INTERFACE_MARK })).status).toBe(200);
    expect((await as({ headers: { ...AGENT, ...INTERFACE_MARK } })).status).toBe(403);
    expect((await as({})).status).toBe(403);
  });

  test("an installation that demands the signature gets it", async () => {
    process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = "1";
    expect((await as({ headers: INTERFACE_MARK })).status).toBe(403);
  });

  test("reading stays open; a test and its answer refuse an agent and never ask the person for a signature", async () => {
    await enrollTestKey();
    expect((await call("GET", "/api/notifications/preferences", undefined, notifications, {})).status).toBe(200);
    for (const [path, body] of [["/api/notifications/test", { type: "decide" }], ["/api/notifications/test/x/answer", { banner: "delivered", sound: "delivered" }]] as const) {
      for (const headers of [{}, AGENT, { ...AGENT, ...INTERFACE_MARK }]) expect((await call("POST", path, body, notifications, { headers })).status).toBe(403);
    }
    expect(reached).toEqual([]);
    expect((await call("POST", "/api/notifications/test", { type: "decide" })).status).toBe(200);
  });
});

describe("a sound of one's own", () => {
  /** A WAV as the client writes it, silent. */
  function wav(samples: number, rate = 44_100): string {
    const b = Buffer.alloc(44 + samples * 2);
    b.write("RIFF", 0); b.writeUInt32LE(36 + samples * 2, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
    b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(samples * 2, 40);
    return b.toString("base64");
  }
  const PATH = "/api/notifications/own-sound";
  const read = async () => {
    const res = await notifications(new Request(`http://localhost${PATH}`), new URL(`http://localhost${PATH}`), PATH, "GET");
    return { status: res!.status, type: res!.headers.get("content-type"), bytes: Buffer.from(await res!.arrayBuffer()).toString("base64") };
  };

  test("is kept, given to the type it was chosen for, and read back only by its person", async () => {
    await choose("look", { phone: false, sound: { on: false } });
    const five = wav(5 * 44_100);
    const kept = await call("PUT", PATH, { type: "look", name: " Bell ", wav: five });
    expect([kept.status, kept.body.ownSound]).toEqual([200, "Bell"]);
    expect(kept.body.types[3]).toMatchObject({ type: "look", phone: false, sound: { on: true, id: "own" } });
    expect(kept.body.types[0].sound.id).toBe("classic");
    expect(await read()).toEqual({ status: 200, type: "audio/wav", bytes: five });
    expect((await choose("decide", { sound: { id: "own" } })).status).toBe(200);

    identity = { role: "guest", deviceId: "phone-giulia" };
    expect((await read()).status).toBe(404);
    expect((await call("GET", "/api/notifications/preferences")).body.ownSound).toBeNull();
    expect((await choose("decide", { sound: { id: "own" } })).status).toBe(400);
  });

  test("a wrong file, name or type writes nothing", async () => {
    const good = { type: "look", name: "Bell", wav: wav(10) };
    for (const wrong of [{ wav: wav(5 * 44_100 + 1) }, { wav: wav(10, 48_000) }, { wav: wav(0) }, { wav: "not a wav" }, { wav: 3 }, { name: "  " }, { name: "x".repeat(81) }, { type: "bell" }]) {
      expect((await call("PUT", PATH, { ...good, ...wrong })).status).toBe(400);
    }
    expect((await call("PUT", PATH, null)).status).toBe(400);
    expect((await read()).status).toBe(404);
    expect(readNoticePreference(getDatabase(), owner, "look").sound.id).toBe("classic");
  });

  test("an agent cannot put one, and with a key registered the interface alone is not enough", async () => {
    const good = { type: "look", name: "Bell", wav: wav(10) };
    expect((await call("PUT", PATH, good, notifications, { headers: { "X-Topics-Session-Token": "an-agent", ...INTERFACE_MARK } })).status).toBe(403);
    await enrollTestKey();
    try { expect((await call("PUT", PATH, good)).status).toBe(403); } finally { clearTestKey(); }
    expect((await read()).status).toBe(404);
  });
});

describe("a chat that ends in an error", () => {
  afterEach(() => { resetAttentionStore(); });
  test("is broken, on the push and on the announce: turning «finished» off does not hide it", async () => {
    const types: unknown[] = [];
    configureAttentionStore({
      db: () => null, recordRow: () => null, describe: () => ({ name: "Menu della settimana", silenced: false }),
      sendPush: (_payload, type) => { types.push(type); },
      broadcast: (f) => { const a = (f as { announce?: { noticeType?: string } }).announce; if (a) types.push(a.noticeType); },
    });
    for (const outcome of ["error", "done"] as const) {
      turnStarted(`topic:${outcome}`);
      turnEnded(`topic:${outcome}`, { turnId: outcome, outcome, detail: "x" });
    }
    expect(types).toEqual(["broken", "broken", "finished", "finished"]);
  });
});

describe("send a test", () => {
  const send = (type: string) => call("POST", "/api/notifications/test", { type });
  /** A window that answers like the real one, on the route. */
  const answering = (banner: string, sound: string) => (_person: string, m: Record<string, unknown>) => {
    void call("POST", `/api/notifications/test/${m.id}/answer`, { banner, sound });
    return 1;
  };
  const withoutMyMac = async (fn: () => Promise<void>) => {
    getDatabase().run("UPDATE push_subscriptions SET enabled = 0 WHERE device_id = 'my-mac'");
    try { await fn(); } finally { getDatabase().run("UPDATE push_subscriptions SET enabled = 1 WHERE device_id = 'my-mac'"); }
  };

  test("reaches the person's own devices only, and says how each channel went", () => withoutMyMac(async () => {
    windows = answering("delivered", "delivered");
    expect((await send("decide")).body).toEqual({ type: "decide", channels: { mac: "delivered", phone: "delivered", sound: "delivered" } });
    expect(reached).toEqual(["my-phone"]);
    windows = answering("denied", "delivered");
    expect((await send("decide")).body.channels.mac).toBe("denied");
    windows = () => 0;
    expect((await send("decide")).body.channels).toEqual({ mac: "no_device", phone: "delivered", sound: "no_device" });
  }));

  test("a test for one channel leaves the other alone", async () => {
    let asked = 0;
    windows = () => { asked++; return 0; };
    const to = (channel: unknown) => call("POST", "/api/notifications/test", { type: "decide", channel });
    expect((await to("phone")).body.channels).toEqual({ mac: "off", phone: "delivered", sound: "off" });
    expect([asked, reached]).toEqual([0, ["my-phone"]]);
    expect((await to("mac")).body.channels.phone).toBe("off");
    expect((await to("tablet")).status).toBe(400);
  });

  test("a channel not chosen stays quiet and says so", async () => {
    await choose("look", { mac: false, phone: false });
    let asked = 0;
    windows = () => { asked++; return 1; };
    expect((await send("look")).body.channels).toEqual({ mac: "off", phone: "off", sound: "off" });
    expect([asked, reached.length]).toEqual([0, 0]);
  });

  test("a person with no phone, and a push service that refuses", async () => {
    identity = { role: "guest", deviceId: "phone-guest" };
    expect((await send("decide")).body.channels.phone).toBe("no_device");
    identity = { role: "owner", deviceId: "phone-giulia" };
    const row = "WHERE device_id = 'giulia-phone'";
    getDatabase().run(`UPDATE push_subscriptions SET endpoint = replace(endpoint, '/ok/', '/broken/') ${row}`);
    try { expect((await send("decide")).body.channels.phone).toBe("failed"); }
    finally { getDatabase().run(`UPDATE push_subscriptions SET endpoint = replace(endpoint, '/broken/', '/ok/') ${row}`); }
  });

  test("another person cannot answer for the window", () => withoutMyMac(async () => {
    let status = 0;
    windows = (_p, m) => {
      identity = { role: "owner", deviceId: "phone-giulia" };
      void call("POST", `/api/notifications/test/${m.id}/answer`, { banner: "denied", sound: "off" }).then(async (r) => {
        status = r.status;
        identity = null;
        await call("POST", `/api/notifications/test/${m.id}/answer`, { banner: "delivered", sound: "delivered" });
      });
      return 1;
    };
    expect((await send("decide")).body.channels.mac).toBe("delivered");
    expect(status).toBe(404);
  }));

  test("the seventh in a minute waits, another person is not held by it", async () => {
    for (let i = 0; i < 6; i++) expect((await send("decide")).status).toBe(200);
    const refused = await send("decide");
    expect(refused.status).toBe(429);
    expect(refused.body.retryAfterMs).toBeGreaterThan(0);
    identity = { role: "owner", deviceId: "phone-giulia" };
    expect((await send("decide")).status).toBe(200);
    expect((await send("nothing")).status).toBe(400);
  });
});
