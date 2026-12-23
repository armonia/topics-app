/**
 * The notice preferences from the table to each channel: what a choice turns
 * off, whose it is, and what a test notice answers. Real migrations on a
 * synthetic database, a fake push service on loopback.
 *
 * @covers NOTIF-ROUTE-01
 * @covers NOTIF-ROUTE-02
 * @covers NOTIF-ROUTE-03
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOTICE_TYPES, noticeChannelOfDevice, noticeTypeOfSubject } from "../../shared/notice-routing";
import type { OutboundMessage } from "../../shared/ws-outbound";
import { closeDatabase, getDatabase, initDatabase } from "../db";
import { sendNotice } from "../push-service";
import { createNotificationsRouter } from "../routes/notifications";
import { createPushRouter } from "../routes/push";
import type { AppContext } from "../types";
import { announceForEachPerson } from "./person-announce";
import { noticePersonOf, readNoticePreference } from "./preferences";
import { DEFAULT_NOTICE_PREFERENCE, routeNotice } from "./routing";

const MIGRATION = "20261223135516-notice-preferences.sql";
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
  const target = join(root, "server", "db", "migrations");
  mkdirSync(target, { recursive: true });
  const real = join(import.meta.dir, "..", "db", "migrations");
  const copy = (f: string) => writeFileSync(join(target, f), readFileSync(join(real, f), "utf-8"));
  // An installation of yesterday, with its data, that updates.
  for (const f of readdirSync(real)) if (f.endsWith(".sql") && f !== MIGRATION) copy(f);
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
async function call(method: string, path: string, body?: unknown, handler = notifications): Promise<{ status: number; body: any }> {
  const req = new Request(`http://localhost${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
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
    await choose("decide", { mac: false, sound: { id: "low", volume: 80, repeat: 3 } });
    const frame = { type: "attention:updated", live: true, row: {}, announce: { title: "T", body: "B", tag: "t", url: "/", noticeType: "decide" } } as unknown as OutboundMessage;
    const own = announceForEachPerson(getDatabase(), frame)!;
    const route = (deviceId: string | null) => (own(deviceId) as unknown as { announce: { route: unknown } }).announce.route;
    expect(route(null)).toEqual({ mac: false, phone: true, sound: { id: "low", volume: 80, repeat: 3 } });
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
    expect(body.types[2]).toEqual({ type: "quota", mac: false, phone: true, sound: { on: true, id: "classic", volume: 10, repeat: 1, quietHours: null } });
    expect(body.sounds).toEqual(["classic", "rise", "low"]);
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
