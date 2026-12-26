/**
 * The agent routes ported to Rust against Bun, byte for byte: two servers, the
 * same files, the same requests. It covers what the contract golden does not
 * (a full registry, agent creation, odd inputs).
 *
 *   cargo build --release --manifest-path server-rs/Cargo.toml
 *   bun test ./native/server-agents/parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { REPO, startTarget, type Target } from "../../tests/contract/target";

const FRONT = process.env.TOPICS_RUST_FRONT_BIN ?? join(REPO, "server-rs/target/release/topics-server-rs");
const NOW = Date.now();

const write = (file: string, content: unknown): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
};
const channelsHome = (t: Target) => join(t.home, "Library/Application Support/jarvis-channels");

function fixtures(t: Target): void {
  const channels = channelsHome(t);
  const ws = (name: string) => join(t.home, "agents", name);
  write(join(channels, "engine.json"), {
    model: "engine-model",
    policy: "~/policy.md",
    agents: {
      main: { workspace: "~/agents/main", owner: { files: ["TOOLS.md", "~/policy.md", "missing.md"], blocks: [" block ", ""] } },
      second: { workspace: ws("second"), account: "bot2" },
      "7": { workspace: ws("seven") },
      empty: {},
    },
  });
  write(join(t.home, "policy.md"), "Policy line.\n");
  write(join(channels, "RULES.md"), "Rules 🕒 and accents: è.\n");
  write(join(ws("main"), "IDENTITY.md"), "# IDENTITY.md\r\n- **Name:** Ada (id `main`)\r\n- **Creature:** keeps the books\r\n");
  write(join(ws("main"), "SOUL.md"), "Soul.\n");
  write(join(ws("main"), "AGENTS.md"), "Operating rules.\n");
  write(join(ws("main"), "TOOLS.md"), "Tools.\n");
  write(join(ws("main"), "USER.md"), "The person.\n");
  write(join(ws("second"), "IDENTITY.md"), "# Second\n\nAnswers mail\n");
  write(join(channels, "config.json"), {
    owners: ["o1", 5, "o2"],
    trusted: "not a list",
    channels: { discord: { default: { token: "keychain:main" }, bot2: { token: "abc" }, stray: {} }, whatsapp: { store: "~/wa" } },
    rules: {
      groups: [
        { channel: "discord", chat: "1001", active: true, mention: true, senders: ["o1"], system: "be short", category: "ops" },
        { channel: "discord", chat: "1001", account: "bot2", active: false, mention: true },
        { channel: "discord", chat: "*", active: true },
        { channel: "discord", chat: "*", account: "bot2" },
        { channel: "whatsapp", chat: "a@g.us" },
        { channel: "whatsapp", chat: "a@g.us" },
      ],
      agents: [{ channel: "discord", chat: "1001", agent: "second" }, { channel: "whatsapp" }],
      models: { discord: { "+39123": "a", "39123": "b", "*": "c" }, whatsapp: { "1@s": "a" } },
    },
  });
  write(join(channels, "jobs.json"), [
    { id: "j1", name: "Morning", run: { kind: "agent" }, schedule: { kind: "cron", expr: "0 8 * * *" }, deliver: { channel: "discord", chat: "1001" } },
    { id: "j2", run: { kind: "agent", agent: "second", model: "m" }, schedule: { kind: "every", minutes: 5 }, paused: 1 },
    { id: 3, name: "Once", run: { kind: "shell" }, schedule: { kind: "at", at: "2026-01-01T00:00:00Z" } },
    { id: "j4" },
  ]);
  const db = new Database(join(channels, "channels.sqlite"));
  db.run("CREATE TABLE threads (chat TEXT, thread TEXT, title TEXT, link TEXT, card TEXT)");
  db.run("CREATE TABLE turns (id INTEGER PRIMARY KEY, chat TEXT, thread TEXT, channel TEXT, status TEXT, error TEXT, created INTEGER, text TEXT, meta TEXT)");
  db.run("CREATE TABLE log (t INTEGER NOT NULL, what TEXT NOT NULL, detail TEXT)");
  db.run("INSERT INTO threads VALUES ('1001', '30', 'Fresh thread', 'https://example.com/30', 'c0c0c0c0'), ('1001', '31', '#Other', 'l', NULL), ('55', '1', 'Alone', 'l', 'c0c0c0c0-long')");
  const turn = db.query("INSERT INTO turns (chat, thread, channel, status, error, created, text, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const meta = (more: object) => JSON.stringify(more);
  turn.run("1001", null, "discord", "done", null, NOW - 5000, "first", meta({ chat_title: "#room", guild_title: "Guild", sender_name: "Someone" }));
  turn.run("1001", "20", "discord", "failed", "boom".repeat(120), NOW - 4000, "x".repeat(2100), meta({ chat_title: "#topic", agent: "second", error: "from meta" }));
  turn.run("1001", "", "discord", "pending", null, NOW - 3000, "waiting", meta({ chat_title: "#room renamed" }));
  turn.run("9", null, null, "quota", null, NOW - 2000, "q", meta({ chat_title: "Nine" }));
  turn.run("9", null, null, "unito", null, NOW - 1000, "u", meta({}));
  turn.run("2", null, "whatsapp", "done", null, NOW - 30 * 86_400_000, "old", meta({ chat_title: "Old" }));
  const log = db.query("INSERT INTO log VALUES (?, ?, ?)");
  log.run(1, "fermato:senza_menzione", "discord:default:1001 someone «private»"); // allow-italian: literal engine values
  log.run(2, "fermato:gruppo_spento", "discord:bot2:1001:20 someone"); // allow-italian: literal engine values
  log.run(3, "FERMATO:other", "garbage"); // allow-italian: literal engine values
  log.run(4, "answered", "discord:default:1 x");
  db.close();

  const stub = join(t.home, ".local/bin/jarvis-channels");
  write(stub, "#!/bin/sh\nprintf '⚠ one thing to look at\\n'\n");
  chmodSync(stub, 0o755);

  write(join(t.home, ".claude/skills/plain/SKILL.md"), "Do it.\n");
  write(join(t.home, ".claude/skills/long/SKILL.md"), `${"a".repeat(59_999)}🕒${"b".repeat(10)}`);
  write(join(t.home, ".claude/skills/shadowed/SKILL.md"), "Skill.\n");
  write(join(t.home, ".claude/commands/shadowed.md"), "Command.\n");
  write(join(t.appDataDir, "mcp-gateway.json"), { children: [{ name: "a", command: "x" }, { name: "" }, null, "no"], skillsDir: "s", idleParkMinutes: "7.5", extra: 1 });
  write(join(t.dataDir, ".state/direct-endpoints.json"), [
    { label: "One", baseUrl: "http://127.0.0.1:9/v1/", auth: "bearer", contextWindows: { m: 10, "2": 3 } },
    { label: "One", baseUrl: "http://127.0.0.1:9" },
    { label: "Bad", baseUrl: "ftp://x" },
    { label: "Città Due", baseUrl: "HTTPS://EXAMPLE.com:443", modelFilter: [" m "], timeoutMs: 5000, includeUsage: false },
  ]);
  write(join(t.dataDir, ".topics-secrets/direct-endpoint-secrets.json"), { one: "secret" });
}

type Ask = { name: string; path: string; method?: string; body?: unknown; token?: boolean; headers?: Record<string, string> };

const agents = (body: unknown, name: string): Ask => ({ name, path: "/api/agents", method: "POST", body });
const skill = (name: unknown): Ask => ({ name: `skill ${String(name)}`, path: "/api/skills/load", method: "POST", body: { name }, token: true });

const ASKS: Ask[] = [
  { name: "agents", path: "/api/agents" },
  { name: "config", path: "/api/agent-config" },
  { name: "persona", path: "/api/agent-config/persona?agent=main" },
  { name: "persona for the owner in private", path: "/api/agent-config/persona?agent=main&owner=1&private=1" },
  { name: "persona behind the wall", path: "/api/agent-config/persona?agent=main&walled=1" },
  { name: "persona without SOUL", path: "/api/agent-config/persona?agent=second&owner=1&private=1" },
  { name: "persona of nobody", path: "/api/agent-config/persona?agent=empty" },
  { name: "permissions", path: "/api/agent-permissions?agent=main" },
  { name: "permissions of the second", path: "/api/agent-permissions?agent=second" },
  { name: "permissions, empty name", path: "/api/agent-permissions?agent=" },
  { name: "stopped", path: "/api/agent-permissions/stopped" },
  { name: "stopped, filtered", path: "/api/agent-permissions/stopped?agent=second&reason=gruppo_spento" }, // allow-italian: literal engine values
  { name: "stopped, odd paging", path: "/api/agent-permissions/stopped?page=1.5&pageSize=1" },
  { name: "stopped, silly paging", path: "/api/agent-permissions/stopped?page=-3&pageSize=abc" },
  { name: "titles", path: "/api/agent-channels" },
  { name: "places", path: "/api/agent-channels/places" },
  { name: "activity", path: "/api/agent-channels/activity" },
  { name: "messages", path: "/api/agent-channels/messages?chat=1001" },
  { name: "messages, limited", path: "/api/agent-channels/messages?chat=1001&limit=1" },
  { name: "messages, fractional limit", path: "/api/agent-channels/messages?chat=1001&limit=1.5" },
  { name: "messages, no chat", path: "/api/agent-channels/messages" },
  { name: "card threads", path: "/api/agent-channels/card/c0c0c0c0-9999" },
  { name: "gateway settings", path: "/api/mcp/gateway/settings", token: true },
  { name: "gateway settings, x-daemon-token", path: "/api/mcp/gateway/settings", headers: { "x-daemon-token": "wrong" } },
  { name: "endpoints", path: "/api/providers/endpoints" },
  skill("plain"), skill("long"), skill("shadowed"), skill("../plain"), skill(7), skill(null), skill(["plain"]),
  { name: "skill without a name", path: "/api/skills/load", method: "POST", body: {}, token: true },
  { name: "skill, body is a list", path: "/api/skills/load", method: "POST", body: [], token: true },
  { name: "skill, body is a number", path: "/api/skills/load", method: "POST", body: 4, token: true },
  { name: "empty note", path: "/api/stt/vuota", method: "POST", body: null },
  agents("nope", "create: broken body"),
  agents(null, "create: null body"),
  agents({}, "create: nothing"),
  agents({ name: "X" }, "create: no job"),
  agents({ name: "***", job: "j" }, "create: no id"),
  agents({ name: "Main", job: "j" }, "create: taken"),
  agents({ name: "constructor", job: "j" }, "create: a prototype name"),
  agents({ name: " Città Nuova ", job: ["a", 1], character: "calm" }, "create: done"),
  agents({ name: 12, job: true }, "create: numbers"),
  { name: "agents after", path: "/api/agents" },
  { name: "config after", path: "/api/agent-config" },
  { name: "desktop shell", path: "/api/agents", headers: { origin: "tauri://localhost" } },
  { name: "another method stays with Bun", path: "/api/agent-permissions", method: "DELETE" },
];

async function ask(t: Target, a: Ask) {
  const res = await fetch(t.base + a.path, {
    method: a.method ?? "GET",
    headers: { "content-type": "application/json", ...(a.token ? { authorization: `Bearer ${t.daemonToken()}` } : {}), ...a.headers },
    body: a.body === undefined ? undefined : a.body === "nope" ? "{" : JSON.stringify(a.body),
  });
  const root = dirname(t.home);
  const shown = ["content-type", "cache-control", "access-control-allow-origin", "vary", "content-encoding"];
  return {
    status: res.status,
    headers: Object.fromEntries(shown.flatMap((h) => (res.headers.has(h) ? [[h, res.headers.get(h)]] : []))),
    body: (await res.text()).replaceAll(root, "<root>"),
  };
}

describe("agent routes, Rust against Bun", () => {
  let bun: Target;
  let rust: Target;

  beforeAll(async () => {
    bun = await startTarget();
    const before = process.env.TOPICS_CONTRACT_SERVER_CMD;
    process.env.TOPICS_CONTRACT_SERVER_CMD = JSON.stringify(["env", "TOPICS_RUST_GATE=1", "TOPICS_RUST_SLICES=agents", FRONT]);
    try {
      rust = await startTarget();
    } finally {
      if (before === undefined) delete process.env.TOPICS_CONTRACT_SERVER_CMD;
      else process.env.TOPICS_CONTRACT_SERVER_CMD = before;
    }
    for (const t of [bun, rust]) fixtures(t);
  }, 180_000);

  afterAll(async () => {
    await Promise.all([bun?.stop(), rust?.stop()]);
  }, 60_000);

  test("the Rust server claims these routes", () => expect(rust.log()).toContain("slices on: agents"));

  // Bun throws on these and shows its error page; Rust has no page to show.
  const THROWS = new Set(["empty note"]);

  for (const a of ASKS) {
    if (THROWS.has(a.name)) {
      test(`${a.name}: both fail`, async () => {
        expect([(await ask(rust, a)).status, (await ask(bun, a)).status]).toEqual([500, 500]);
      }, 30_000);
      continue;
    }
    test(a.name, async () => expect(await ask(rust, a)).toEqual(await ask(bun, a)), 30_000);
  }

  test("creating agents left the same files", () => {
    const left = (t: Target) => {
      const root = dirname(t.home);
      const engine = readFileSync(join(channelsHome(t), "engine.json"), "utf8").replaceAll(root, "<root>");
      const sheet = join(t.appDataDir, "agents/citta-nuova/IDENTITY.md");
      return {
        engine,
        sheet: existsSync(sheet) ? readFileSync(sheet, "utf8") : null,
        backups: readdirSync(join(channelsHome(t), "backups")).map((f) => f.replace(/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z/, "<stamp>")),
      };
    };
    expect(left(rust)).toEqual(left(bun));
  });

  test("another machine gets the same bytes compressed", async () => {
    if (!bun.lanBase || !rust.lanBase) return;
    const get = async (t: Target) => {
      const res = await fetch(`${t.lanBase}/api/agent-config`, { headers: { "accept-encoding": "br" } });
      return { status: res.status, encoding: res.headers.get("content-encoding"), body: (await res.text()).replaceAll(dirname(t.home), "<root>") };
    };
    const [theirs, ours] = [await get(bun), await get(rust)];
    expect(ours).toEqual(theirs);
  });
});
