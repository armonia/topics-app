/**
 * The settings slice of the Rust server held to what Bun answered to the same
 * questions over the same rows and files (`parity.cases.json`).
 *
 * The contract judges shapes where the values belong to the machine; here the
 * values are ours, and they are the awkward ones.
 *
 *   cargo build --release --manifest-path server-rs/Cargo.toml
 *   bun test ./native/server-prefs/parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startTarget, type Target } from "../../tests/contract/target";
import { recordedCases } from "../recorded";
import { stableAnswers } from "../recorded-stable";

const BINARY = join(import.meta.dir, "../../server-rs/target/release", process.platform === "win32" ? "topics-server-rs.exe" : "topics-server-rs");

let target: Target;
const cases = recordedCases(import.meta.path);
const STARTED = Date.now();
/** The answer as it is recorded: ids are counted from the start of each one. */
// The database stamps whole seconds, which can fall before the start of the run.
const stable = () => stableAnswers(STARTED - 60_000, () => ({
  root: join(target.home, ".."), encodedRoot: encodeURIComponent(join(target.home, "..")), server: `127.0.0.1:${target.port}`, local: `localhost:${target.port}`,
}));
const seen = (value: any): any => {
  const panes = new Map<string, string>();
  const text = JSON.stringify(typeof value?.body === "string" ? { ...value, body: agenda(value.body) } : value)
    // Made for this data folder or this publication.
    .replace(/(publicKey\\":\\")[\w-]+/g, "$1<key>")
    .replace(/\b[0-9a-f]{16}\b/g, "<view>")
    .replace(/topics-project-panes-[0-9a-z]+/g, (key) => panes.get(key) ?? (panes.set(key, `topics-project-panes-<${panes.size}>`), panes.get(key)!));
  return stable()(JSON.parse(text));
};
/** The agenda as the rules it was read from: which days they fall on moves with the calendar. */
function agenda(body: string): string {
  // The probe counts the occurrences of a window that moves with the calendar.
  if (body.startsWith('{"ok":true,"name":')) return body.replace(/"events":[1-9]\d*/, '"events":"<count>"');
  if (!body.startsWith('{"events":[')) return body;
  const read = JSON.parse(body) as { events: Array<Record<string, string>>; syncedAt: string | null };
  const clock = (series: string, at: string | undefined) =>
    at && new Date(at).toLocaleTimeString("en-GB", { timeZone: series === "daily" ? "Europe/Rome" : "UTC" });
  const events = read.events.map(({ id, start, end, ...rest }) => {
    const series = id!.split("@")[0]!;
    return JSON.stringify({ series, start: clock(series, start), end: clock(series, end), ...rest });
  });
  return JSON.stringify({ ...read, syncedAt: read.syncedAt && "<synced>", events: [...new Set(events)].sort().map((e) => JSON.parse(e)) });
}

const before = process.env.TOPICS_CONTRACT_SERVER_CMD;

/** The answers that are Bun's own, with the two ports and the moment of asking taken out. */
async function answer(base: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const now = Date.now();
  const text = (await res.text())
    .replace(/(127\.0\.0\.1|localhost):\d+/g, (host) => (host.endsWith(`:${target.port}`) && path.startsWith("/api/calendar") ? host : "<server>"))
    // A clock of this very moment, as a figure or as text: a tombstone, a sync stamp.
    .replace(/\b1\d{12}\b/g, (ms) => (Math.abs(now - Number(ms)) < 120_000 ? "<now>" : ms))
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, (iso) => (Math.abs(now - Date.parse(iso)) < 120_000 ? "<now>" : iso));
  return { status: res.status, type: res.headers.get("content-type"), cache: res.headers.get("cache-control"), body: text };
}

async function same(method: string, path: string, body?: unknown, headers?: Record<string, string>) {
  const rust = await answer(target.base, method, path, body, headers);
  expect(seen(rust)).toEqual(cases.take(`${method} ${path.replaceAll(String(target.port), "<port>").replace(/views\/[^/?]+/, "views/<view>").replace(/panes-[0-9a-z]+/, "panes-<pane>")}`));
  return rust;
}

function sql(statement: string, ...args: (string | number | null)[]) {
  const db = new Database(join(target.dataDir, "topics.db"));
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.query(statement).run(...args);
  } finally {
    db.close();
  }
}

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10).replace(/-/g, "");

function feed(): string {
  const event = (lines: string[]) => ["BEGIN:VEVENT", ...lines, "END:VEVENT"];
  return [
    "BEGIN:VCALENDAR", "X-WR-CALNAME:Rich\\, feed",
    ...event(["UID:daily", "SUMMARY:stand-up", "DTSTART;TZID=Europe/Rome:20240101T090000", "DURATION:PT15M", "RRULE:FREQ=DAILY", `EXDATE;TZID=Europe/Rome:${day(2)}T090000`, "X-GOOGLE-CONFERENCE:https://meet.google.com/abc"]),
    ...event(["UID:daily", "SUMMARY:moved", `RECURRENCE-ID;TZID=Europe/Rome:${day(3)}T090000`, `DTSTART;TZID=Europe/Rome:${day(3)}T110000`, `DTEND;TZID=Europe/Rome:${day(3)}T113000`]),
    ...event(["UID:weekly", "SUMMARY:Èlan", "DTSTART:20240103T120000Z", "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;INTERVAL=1", "LOCATION:https://zoom.us/j/1\\nroom"]),
    ...event(["UID:weekly2", "SUMMARY:elan", "DTSTART:20240103T120000Z", "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA,SU"]),
    ...event(["UID:monthly", "SUMMARY:review", "DTSTART:20240131T170000", "RRULE:FREQ=MONTHLY;BYDAY=-1FR,2TU"]),
    ...event(["UID:month-day", "SUMMARY:rent", "DTSTART;VALUE=DATE:20240101", `RRULE:FREQ=MONTHLY;BYMONTHDAY=${Number(day(1).slice(6))},-1`]),
    ...event(["UID:yearly", "SUMMARY:", "DTSTART;VALUE=DATE:2020" + day(4).slice(4), "RRULE:FREQ=YEARLY"]),
    ...event(["UID:counted", "SUMMARY:over", "DTSTART:20240101T100000Z", "RRULE:FREQ=DAILY;COUNT=3"]),
    ...event(["UID:gone", "SUMMARY:gone", `DTSTART:${day(1)}T100000Z`, "STATUS:CANCELLED"]),
    ...event(["SUMMARY:fold", " ed", `DTSTART;TZID=Not/AZone:${day(1)}T235959`, "DESCRIPTION:see https://teams.microsoft.com/l/x\\, now"]),
    "END:VCALENDAR", "",
  ].join("\r\n");
}

const views = [
  { view: "compare", title: "  Stays <&\"'> ", subtitle: "x".repeat(500), verdict: "the first", options: [
    { title: "A", subtitle: "s", price: 1234.5, currency: "eur", metrics: [{ label: "walk", value: 4, unit: "min", better: "lower" }, { label: "note", value: "ok" }], pros: ["p", "", 3], cons: ["c"], link: "https://example.com/a", recommended: true, images: [{ url: "https://example.com:443/x.jpg", alt: "cover" }, "ftp://no"] },
    { title: "B", price: "12,50 $", price_note: "a night", metrics: [{ label: "walk", value: 9, better: "lower" }, { label: "other", value: 1e-7 }], link: { url: "https://example.com/b", label: "Book" } },
    { title: "C", price: { amount: 3, currency: "£" } },
  ] },
  { view: "table", title: "Trains", footnote: "prices vary", columns: ["Train", { label: "Time", format: "duration", better: "lower" }, { label: "Price", format: "price", unit: "CHF", better: "lower" }, { label: "Km", unit: "km", better: "higher" }],
    rows: [["FR 1", 199, 45.5, 12345], { cells: ["FR 2", 45, 12345678, 1234.5678], note: "slow", recommended: true, link: "https://example.com" }, ["FR 3", 120, null]] },
  { view: "timeline", title: "Plan", steps: [{ title: "Bus", day: "Mon", time: "8.05", mode: "bus", duration: "32 min", price: "1,70", alternatives: [{ title: "Taxi", mode: "taxi", detail: "or so", price: { amount: 47, currency: "GBP", note: "to 53" } }] }, { title: "Gate", deadline: true, detail: "closes" }, { title: "Stay", day: "Tue" }] },
  // A rare currency, and a photo of this computer.
  { title: "Far", options: [{ title: "A", price: { amount: 1, currency: "KRW" } }, { title: "B" }] },
  { title: "Local", options: [{ title: "A", images: ["/nowhere/photo.png"] }, { title: "B" }] },
  { view: "compare", options: [{}, 4] },
  { view: "table", title: "t", columns: [], rows: [[1, 2], "no"] },
  { view: "timeline", title: "t", steps: [{ title: "a", time: "25:00", alternatives: [{}, {}, {}, {}] }] },
  { view: "pie" },
  [],
];

/** A trace line without the instant of its writing.*/
const traced = (line: string) => line.slice(line.indexOf("pane-attach"));

describe.skipIf(!existsSync(BINARY))("the settings slice, Rust against Bun", () => {
  beforeAll(async () => {
    process.env.TOPICS_CONTRACT_SERVER_CMD = JSON.stringify([BINARY]);
    target = await startTarget({ env: { TOPICS_RUST_PREFS: "1", TOPICS_RUST_GATE: "1", TZ: "UTC", TOPICS_RUST_SOLO: "1" } });
  }, 120_000);

  afterAll(async () => {
    await target?.stop();
    if (before === undefined) delete process.env.TOPICS_CONTRACT_SERVER_CMD;
    else process.env.TOPICS_CONTRACT_SERVER_CMD = before;
  }, 60_000);

  test("app settings and session defaults, unset and set", async () => {
    await same("GET", "/api/app-settings");
    await same("GET", "/api/session-defaults");
    sql("INSERT OR IGNORE INTO app_settings (id) VALUES (1)");
    sql("UPDATE app_settings SET claude_max_tokens = 4096, claude_code_enabled = 0, keep_awake_enabled = 1, time_zone = 'Europe/Rome', owner_names_json = ?, task_subagent_model = ' Opus ', session_default_provider = 'claude-code', session_default_fast = 1, quota_default_limit = 50", '["è \\u2028"]');
    await same("GET", "/api/app-settings");
    await same("GET", "/api/session-defaults");
  });

  test("push devices", async () => {
    const insert = "INSERT INTO push_subscriptions (endpoint, keys_p256dh, keys_auth, user_agent, device_id, device_label, enabled, when_open, last_seen_at) VALUES (?,?,?,?,?,?,?,?,?)";
    sql(insert, "https://a", "k", "a", "Mozilla (iPad; Mac OS X)", "one", "  ", 0, "in-app", "2026-01-01 10:00:00");
    sql(insert, "https://b", "k", "a", null, null, " Phone ", 1, "else", null);
    await same("GET", "/api/push/devices?deviceId=one");
    await same("GET", "/api/push/devices");
    await same("GET", "/api/push/vapid-public-key");
  });

  test("notifications", async () => {
    const insert = "INSERT INTO notification_log (id, created_at, kind, title, body, target_kind, target_id, target_url, source, dedupe_key, group_key, seen_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)";
    for (let i = 0; i < 60; i++) {
      sql(insert, `n${i}`, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), i % 2 ? "system" : "nothing", `t${i} è`, "b", i % 3 ? "task" : "x", "1", null, i % 4 ? "push" : "y", `k${i}`, i % 5 ? `g${i % 7}` : null, i % 6 ? null : "2026-01-02T00:00:00.000Z");
    }
    for (const query of ["", "?limit=3", "?limit=0", "?limit=-4", "?limit=9999", "?limit=2x", "?limit=0x10", "?before=2026-01-01T00:05:00.000Z&limit=2"]) {
      await same("GET", `/api/notifications${query}`);
    }
  });

  test("ui state, with a pane opened through a link", async () => {
    const real = join(target.home, "projects/real è");
    const link = join(target.home, "projects/link");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, link);
    const pane = `project:${encodeURIComponent(link)}`;
    const store = { panes: { [pane]: { projectPath: link }, "7": { n: 1.0, big: 12345678901234567000 } }, groups: { g: { paneIds: [pane, "7"] } }, closedStack: [{ projectPath: link }], tombstones: { old: 1 } };
    const hash = (path: string) => { let h = 0; for (let i = 0; i < path.length; i++) h = (path.charCodeAt(i) + ((h << 5) - h)) | 0; return Math.abs(h).toString(36); };
    const insert = "INSERT INTO ui_state (key, value, payload_version, server_seq) VALUES (?,?,2,?)";
    sql(insert, "pane-store-v2", JSON.stringify(store), 900);
    sql(insert, `topics-project-panes-${hash(link)}`, '{"nonChatPanes":[]}', 901);
    sql(insert, "odd", '{"b":1e21,"10":-0.0,"2":1e-7,"s":"\\u0007"}', 902);
    sql(insert, "theme", '"dark"', 903);
    await same("GET", "/api/ui-state");
    for (const key of ["pane-store-v2", `topics-project-panes-${hash(link)}`, `topics-project-panes-${hash(real)}`, "odd", "theme", "never%20written"]) {
      await same("GET", `/api/ui-state/${key}`);
    }
  });

  test("connections and the requests", async () => {
    await same("GET", "/api/connections");
    writeFileSync(join(target.dataDir, "connections.json"), JSON.stringify([{ id: "1", name: "n", kind: "oauth", checkCommand: ["a"], renewCommand: ["b"], status: "valid", extra: { z: 1, "3": 2 } }]));
    writeFileSync(join(target.dataDir, "connection-requests.json"), JSON.stringify([{ id: "a", status: "pending" }, { id: "b", status: "refused" }]));
    await same("GET", "/api/connections");
    await same("GET", "/api/connection-requests");
  });

  test("calendar: probe and agenda over a feed with every rule it reads", async () => {
    mkdirSync(join(target.dataDir, "uploads"), { recursive: true });
    writeFileSync(join(target.dataDir, "uploads/rich.ics"), feed());
    for (const url of [`${target.base}/uploads/rich.ics`, `${target.base}/uploads/none.ics`, "webcal://", "file:///etc/passwd", "http://127.0.0.1:1/x.ics"]) {
      await same("POST", "/api/calendar/probe", { url });
    }
    await same("GET", "/api/calendar/agenda");
    sql("UPDATE app_settings SET calendar_enabled = 1, calendar_feed_url = ?, calendar_horizon_days = 30", `${target.base}/uploads/rich.ics`);
    const agenda = await same("GET", "/api/calendar/agenda");
    expect((JSON.parse(agenda.body) as { events: unknown[] }).events.length).toBeGreaterThan(10);
  });

  test("views: published, listed and drawn in both languages", async () => {
    for (const lang of ["it", "en"]) {
      for (const view of views) {
        const rust = await answer(target.base, "POST", `/api/sessions/topic%3Ax/views?lang=${lang}`, view);
        const scrub = (a: typeof rust) => seen({ ...a, body: a.status === 201 ? a.body.replaceAll((JSON.parse(a.body) as { id: string }).id, "<id>") : a.body });
        expect(scrub(rust)).toEqual(cases.take("view published"));
        // Each view was published twice when the lists were recorded, once by each server.
        await Bun.sleep(5);
        await answer(target.base, "POST", `/api/sessions/topic%3Ax/views?lang=${lang}`, view);
        // Two publications of one millisecond would be listed in no order.
        await Bun.sleep(5);
        if (rust.status !== 201) continue;
        const { id } = JSON.parse(rust.body) as { id: string };
        await same("GET", `/api/views/${id}`);
        await same("GET", `/api/views/${id}/app?lang=${lang}`);
      }
    }
    await same("GET", "/api/views?limit=3");
    await same("GET", "/api/views?limit=abc");
    await same("POST", "/api/sessions/x/views", "{no");
  }, 60_000);

  test("the trace writes the same line on both sides", async () => {
    const batch = { events: [{ at: 1767323045123, event: "attach\né", fields: { "2": 1.0, a: "x".repeat(700) } }] };
    await same("POST", "/api/client-trace", batch, { "x-client-id": "window-0123456789" });
    await same("POST", "/api/client-trace", { events: [{ at: 1, event: 2 }] });
    await same("PUT", "/api/client-trace", {});
    await Bun.sleep(300);
    const lines = target.log().split("\n").filter((l) => l.includes("pane-attach"));
    expect(lines.map(traced)).toEqual([cases.take("trace line")]);
  });
});
