/**
 * The settings slice of the Rust server, running without Bun
 * (`TOPICS_RUST_SOLO=1`), held to what Bun answered to the same questions on the
 * same seed (`parity.cases.json`).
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
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { startTarget, type Target } from "../../tests/contract/target";
import { recordedCases } from "../recorded";

const BINARY = join(import.meta.dir, "../../server-rs/target/release", process.platform === "win32" ? "topics-server-rs.exe" : "topics-server-rs");

const cases = recordedCases(import.meta.path);
let target: Target;
const viewIds: string[] = [];

/** The hash the client files a project's panes under. */
const paneHash = (path: string) => { let h = 0; for (let i = 0; i < path.length; i++) h = (path.charCodeAt(i) + ((h << 5) - h)) | 0; return Math.abs(h).toString(36); };

/** What names one run: its folders, its port, the ids of its views and the moment of asking. */
function still(t: Target, text: string): string {
  const now = Date.now();
  let out = text.replace(/(127\.0\.0\.1|localhost):\d+/g, "<server>");
  for (const [name, path] of [["link", join(t.home, "projects/link")], ["real", join(t.home, "projects/real è")]] as const) {
    out = out.replaceAll(`topics-project-panes-${paneHash(path)}`, `topics-project-panes-<${name}>`);
  }
  for (const id of viewIds) out = out.replaceAll(id, "<view>");
  return out.replaceAll(dirname(t.home), "<root>").replaceAll(encodeURIComponent(dirname(t.home)), "<root>")
    // A key pair of this installation alone.
    .replace(/"publicKey":"[\w-]+"/g, '"publicKey":"<key>"')
    // A clock of this very moment, as a figure or as text: a tombstone, a sync stamp.
    .replace(/\b1\d{12}\b/g, (ms) => (Math.abs(now - Number(ms)) < 120_000 ? "<now>" : ms))
    .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d{3})?Z?/g, (iso) => (Math.abs(now - Date.parse(iso.replace(" ", "T").replace(/Z?$/, "Z"))) < 120_000 ? "<now>" : iso));
}

async function answer(t: Target, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(t.base + path, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, type: res.headers.get("content-type"), cache: res.headers.get("cache-control"), body: await res.text() };
}
type Answer = Awaited<ReturnType<typeof answer>>;

/** A long body is held by its length and its hash. */
const short = (a: Answer) => (a.body.length > 4000 ? { ...a, body: `${a.body.length} chars, ${Bun.hash(a.body).toString(36)}` } : a);

/** Holds `got` to Bun's recorded answer for `key`. */
function held<T>(key: string, got: T): void {
  expect({ key, got }).toEqual({ key, got: cases.take<T>(key) });
}

/** Rust's answer, held to Bun's; `shape` keeps what does not move with the day. */
async function same(method: string, path: string, body?: unknown, headers?: Record<string, string>, shape: (b: string) => string = (b) => b): Promise<Answer> {
  const rust = await answer(target, method, path, body, headers);
  held(`${method} ${still(target, path)}`, short({ ...rust, body: shape(still(target, rust.body)) }));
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
    ...event(["UID:tie-b", "SUMMARY:ètage", `DTSTART:${day(5)}T070000Z`]),
    ...event(["UID:tie-a", "SUMMARY:etage", `DTSTART:${day(5)}T070000Z`]),
    ...event(["UID:yearly", "SUMMARY:", "DTSTART;VALUE=DATE:2020" + day(4).slice(4), "RRULE:FREQ=YEARLY"]),
    ...event(["UID:counted", "SUMMARY:over", "DTSTART:20240101T100000Z", "RRULE:FREQ=DAILY;COUNT=3"]),
    ...event(["UID:gone", "SUMMARY:gone", `DTSTART:${day(1)}T100000Z`, "STATUS:CANCELLED"]),
    ...event(["SUMMARY:fold", " ed", `DTSTART;TZID=Not/AZone:${day(1)}T235959`, "DESCRIPTION:see https://teams.microsoft.com/l/x\\, now"]),
    "END:VCALENDAR", "",
  ].join("\r\n");
}

/** The rules whose dates fall where the calendar of the day puts them: not recorded, checked below. */
const BY_CALENDAR = ["weekly", "monthly", "month-day"];
/** Timed events of these follow Rome's clock (their own zone, or the app's for a floating time). */
const IN_ROME = ["daily", "monthly", "month-day", "yearly"];

interface Event { id: string; start: string; end: string; [field: string]: unknown }
const uid = (e: Event) => e.id.slice(0, e.id.lastIndexOf("@"));
const local = (iso: string, zone: string) => new Intl.DateTimeFormat("sv-SE", { timeZone: zone, dateStyle: "short", timeStyle: "short" }).format(new Date(iso));
const offset = (date: string) => Math.round((Date.parse(`${date.slice(0, 10)}T00:00:00Z`) - Math.floor(Date.now() / 86_400_000) * 86_400_000) / 86_400_000);

/** The agenda with its dates counted from today, whole days inside the window only. */
function steady(body: string): string {
  const agenda = JSON.parse(body) as { events: Event[] };
  if (!agenda.events?.length) return body;
  const events = agenda.events.filter((e) => !BY_CALENDAR.includes(uid(e))).flatMap((e) => {
    const at = (iso: string) => {
      if (iso.length === 10) return `day${offset(iso)}`;
      if (iso === "<now>") return iso;
      const shown = local(iso, IN_ROME.includes(uid(e)) ? "Europe/Rome" : "UTC");
      return `day${offset(shown)} ${shown.slice(11)}`;
    };
    // The day of the app's own zone: a whole-day event starts at its midnight.
    const day = offset(local(e.start, "Europe/Rome"));
    return day < 1 || day > 12 ? [] : [{ ...e, id: uid(e), start: at(e.start), end: at(e.end) }];
  });
  return JSON.stringify({ ...agenda, events });
}

/** How many events a probe finds moves with the month. */
const counted = (body: string) => body.replace(/"events":\d+/, '"events":"<count>"');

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

describe("the settings slice, against what Bun answered", () => {
  beforeAll(async () => {
    const before = process.env.TOPICS_CONTRACT_SERVER_CMD;
    process.env.TOPICS_CONTRACT_SERVER_CMD = JSON.stringify(["env", "TOPICS_RUST_SOLO=1", "TOPICS_RUST_GATE=1", "TOPICS_RUST_PREFS=1", BINARY]);
    try {
      target = await startTarget();
    } finally {
      if (before === undefined) delete process.env.TOPICS_CONTRACT_SERVER_CMD;
      else process.env.TOPICS_CONTRACT_SERVER_CMD = before;
    }
  }, 120_000);

  afterAll(async () => {
    await target?.stop();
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
    const paths = (t: Target) => ({ real: join(t.home, "projects/real è"), link: join(t.home, "projects/link") });
    const { real, link } = paths(target);
    mkdirSync(real, { recursive: true });
    symlinkSync(real, link);
    const pane = `project:${encodeURIComponent(link)}`;
    const store = { panes: { [pane]: { projectPath: link }, "7": { n: 1.0, big: 12345678901234567000 } }, groups: { g: { paneIds: [pane, "7"] } }, closedStack: [{ projectPath: link }], tombstones: { old: 1 } };
    const insert = "INSERT INTO ui_state (key, value, payload_version, server_seq) VALUES (?,?,2,?)";
    sql(insert, "pane-store-v2", JSON.stringify(store), 900);
    sql(insert, `topics-project-panes-${paneHash(link)}`, '{"nonChatPanes":[]}', 901);
    sql(insert, "odd", '{"b":1e21,"10":-0.0,"2":1e-7,"s":"\\u0007"}', 902);
    sql(insert, "theme", '"dark"', 903);
    await same("GET", "/api/ui-state");
    for (const key of ["pane-store-v2", `topics-project-panes-${paneHash(link)}`, `topics-project-panes-${paneHash(real)}`, "odd", "theme", "never%20written"]) {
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
    const probe = async (url: string, key: string) => {
      const a = await answer(target, "POST", "/api/calendar/probe", { url });
      held(`probe ${key}`, { ...a, body: counted(still(target, a.body)) });
    };
    await probe(`${target.base}/uploads/rich.ics`, "the feed");
    await probe(`${target.base}/uploads/none.ics`, "no feed there");
    for (const url of ["webcal://", "file:///etc/passwd", "http://127.0.0.1:1/x.ics"]) await probe(url, url);
    await same("GET", "/api/calendar/agenda");
    sql("UPDATE app_settings SET calendar_enabled = 1, calendar_feed_url = ?, calendar_horizon_days = 14", `${target.base}/uploads/rich.ics`);
    const agenda = await same("GET", "/api/calendar/agenda", undefined, undefined, steady);
    const events = (JSON.parse(agenda.body) as { events: Event[] }).events;
    expect(events.length).toBeGreaterThan(10);

    // The rules that pick days of the calendar: every day of the window they name, and no other.
    const inside = Array.from({ length: 12 }, (_, i) => new Date((Math.floor(Date.now() / 86_400_000) + 1 + i) * 86_400_000));
    const days = (rule: string) => events.filter((e) => uid(e) === rule).map((e) => local(e.start, "Europe/Rome").slice(0, 10))
      .filter((d) => offset(d) >= 1 && offset(d) <= 12);
    const named = (keep: (d: Date, month: number) => boolean) => inside
      .filter((d) => keep(d, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate())).map((d) => d.toISOString().slice(0, 10));
    expect(days("weekly")).toEqual(named((d) => [1, 3, 5].includes(d.getUTCDay())));
    expect(days("monthly")).toEqual(named((d, last) => (d.getUTCDay() === 5 && d.getUTCDate() > last - 7) || (d.getUTCDay() === 2 && Math.ceil(d.getUTCDate() / 7) === 2)));
    const dom = Number(day(1).slice(6));
    expect(days("month-day")).toEqual(named((d, last) => d.getUTCDate() === dom || d.getUTCDate() === last));
  });

  test("views: published, listed and drawn in both languages", async () => {
    for (const lang of ["it", "en"]) {
      for (const view of views) {
        const path = `/api/sessions/topic%3Ax/views?lang=${lang}`;
        const post = async () => {
          const a = await answer(target, "POST", path, view);
          const id = a.status === 201 ? (JSON.parse(a.body) as { id: string }).id : null;
          if (id) viewIds.push(id);
          return { id, said: { ...a, body: still(target, a.body) } };
        };
        const rust = await post();
        expect(rust.said).toEqual(cases.take(`publish ${lang} ${JSON.stringify(view).slice(0, 80)}`));
        if (!rust.id) continue;
        for (const [name, tail] of [["view", ""], ["app", `/app?lang=${lang}`]] as const) {
          const a = await answer(target, "GET", `/api/views/${rust.id}${tail}`);
          held(`${name} ${lang} ${JSON.stringify(view).slice(0, 80)}`, short({ ...a, body: still(target, a.body) }));
        }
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
    const lines = target.log().split("\n").filter((l) => l.includes("pane-attach")).map((l) => still(target, l.slice(l.indexOf("pane-attach"))));
    held("the trace lines", lines);
  });
});
