/**
 * S8, agents, context, memory, MCP and voice.
 *
 * Everything runs on the scratch home of the server under contract. Where a
 * route calls another service, either the branch that stays on the machine is
 * recorded, or the other side is a fake served by this process on loopback.
 *
 * NOT RECORDED, each because it needs a real outside service or program:
 * - POST /api/stt/realtime-token, 200 and 502: a token from ElevenLabs.
 * - POST /api/stt, 200 and 500: a transcription engine (a paid API or whisper.cpp).
 * - POST /api/tts, 200 and 502: ElevenLabs. "invalid voiceId" is checked after the key, so it needs one too.
 * - POST /api/voice/intent, `source: "groq"`: Groq. The keyword fallback is what is recorded.
 * - POST /api/providers/(openai|claude)/configure, 200 and a rejected key: the vendor's API.
 * - POST /api/mcp/oauth/start, 200: somebody's authorization server, and a browser sign-in.
 * - POST /api/reasoning/translate with sentences: Apple's on-device translator. On macOS
 *   the recorded Linux answer (`available: false`) does not hold.
 *
 * NOT RECORDED for another reason:
 * - the 403 `guest_forbidden` of harness-startup/switch and tool-sources/park: needs a paired guest
 *   (the access gate is `boundary.test.ts`).
 * - the 403 `orchestrator_topic_invariant` of the memory and context-preview routes: needs the
 *   global coordinator, which no S8 route creates.
 *
 * A COMMON ADDITION would help (not made here: shared files are frozen for this card): `Case`
 * has no `setup` hook and no normalization of its own, so this file does both with getters and `keep`.
 * And `scripts/rust-port/map.ts` credits a request to the first claim that matches: GET and POST
 * /api/providers/endpoints go to the `/api/providers/:name` claim, and POST /api/handoffs, GET
 * /api/handoffs and GET /api/handoffs/next to the claim that lists both methods. All five have their
 * cases below, but the map shows them as not under contract.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import type { Target } from "../target";
import type { Case } from "../cases";

/** A local port nothing listens on: the "the other side does not answer" branch. */
const CLOSED = "http://127.0.0.1:9";
const CLAUDE_SESSION = "11111111-2222-4333-8444-555555555555";
const CARD_ID = "c0c0c0c0-1111-4222-8333-444444444444";
const NO_TOPIC = "00000000-0000-4000-8000-000000000000";

const write = (file: string, content: unknown): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
};

/**
 * Backup and archive names carry the day or the time with dashes, which the common normalization does not see.
 * Two backups of one millisecond are told apart by `-N`: that is timing too.
 */
export function maskStamps(value: any): void {
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") value[key] = item.replace(/\d{4}-\d{2}-\d{2}(T\d{2}-\d{2}-\d{2}-\d{3}Z(-\d+(?=\.bak$))?)?/g, "<stamp>");
    else maskStamps(item);
  }
}

/** The files the server reads: agents, channel engine, memories, skills, gateways. */
function writeFixtures(target: Target, repo: string, fake: string): void {
  const { home, appDataDir } = target;
  const channels = join(home, "Library/Application Support/jarvis-channels");
  const workspace = join(home, "agents/contract");

  write(join(channels, "engine.json"), { policy: join(channels, "policy.md"), agents: { contract: { workspace } } });
  write(join(channels, "policy.md"), "Answer only when asked.\n");
  write(join(channels, "config.json"), {
    owners: ["owner-1"],
    trusted: ["trusted-1"],
    rules: { groups: [{ channel: "discord", chat: "1001", active: true, mention: true, senders: ["owner-1"], denied: [] }] },
  });
  write(join(channels, "memory-stores.json"), {
    outside: [
      { id: "old-notes", label: "Old notes", role: "retired", injects: false, dataDir: join(home, "old-notes"), settingsFile: join(home, "old-notes-settings.json") },
      { id: "live-index", label: "Live index", role: "reader", injects: false },
    ],
  });
  write(join(home, "old-notes/note.txt"), "kept\n");
  write(join(home, "old-notes-settings.json"), { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "old-notes start" }, { type: "command", command: "other" }] }] } });
  write(join(workspace, "memory/MEMORY.md"), "# Memory\n\n- [Heron](heron.md): the fixture bird\n");
  write(join(workspace, "memory/heron.md"), "---\nname: heron\ndescription: the fixture bird\n---\n\nThe heron stands on one leg.\n");

  const db = new Database(join(channels, "channels.sqlite"));
  db.run("CREATE TABLE threads (chat TEXT, thread TEXT, title TEXT, link TEXT, card TEXT)");
  db.run("CREATE TABLE turns (id INTEGER PRIMARY KEY, chat TEXT, thread TEXT, meta TEXT)");
  db.run("CREATE TABLE log (t INTEGER NOT NULL, what TEXT NOT NULL, detail TEXT)");
  db.run("INSERT INTO threads VALUES ('1001', '2002', 'Contract thread', 'https://example.com/t/2002', ?)", [CARD_ID.slice(0, 8)]);
  db.run(`INSERT INTO turns (chat, meta) VALUES ('1001', '{"chat_title":"Contract room"}')`);
  db.run("INSERT INTO log VALUES (1767323045000, 'fermato:senza_menzione', 'discord:default:1001 someone')"); // allow-italian: literal engine values
  db.run("INSERT INTO log VALUES (1767323046000, 'fermato:gruppo_spento', 'discord:default:1002 someone')"); // allow-italian: literal engine values
  db.close();

  write(join(home, ".claude/skills/contract-skill/SKILL.md"), "---\nname: contract-skill\ndescription: fixture\n---\n\nDo the contract thing.\n");
  write(join(home, ".claude/settings.json"), { permissions: { deny: [] } });
  write(join(home, ".claude/projects/contract", `${CLAUDE_SESSION}.jsonl`), `${JSON.stringify({
    type: "user", cwd: repo, sessionId: CLAUDE_SESSION, uuid: "aaaaaaaa-0000-4000-8000-000000000001",
    timestamp: "2026-01-02T03:04:05.000Z", message: { role: "user", content: "hello" },
  })}\n`);
  write(join(appDataDir, "tool-sources.json"), {
    gateways: [
      { server: "contract-gateway", url: `${fake}/gateway`, listOp: "list", parkOp: "park", mountOp: "mount" },
      { server: "down-gateway", url: `${CLOSED}/gateway`, listOp: "list", parkOp: "park", mountOp: "mount" },
    ],
  });
}

/** An OpenAI-compatible endpoint and a tool gateway, both on loopback. */
function fakeServices(): string {
  let parked = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/gateway") return Response.json({ object: "list", data: [{ id: "contract-model", object: "model" }] });
      const { op } = (await req.json()) as { op: string };
      if (op === "park") parked = true;
      if (op === "mount") parked = false;
      return Response.json({ children: [{ name: "contract-child", parked }] });
    },
  });
  server.unref();
  return `http://127.0.0.1:${server.port}`;
}

export function cases(target: Target, repo: string): Case[] {
  // Names are read once with a placeholder target, which has nothing to write to.
  const real = Boolean(target.appDataDir);
  const fake = real ? fakeServices() : CLOSED;
  if (real) writeFixtures(target, repo, fake);

  const kept: Record<string, string> = {};
  type Lazy = Omit<Case, "path" | "body" | "headers" | "match"> & {
    path: string | (() => string);
    body?: unknown;
    headers?: Record<string, string> | (() => Record<string, string>);
    match?: Case["match"];
  };
  /** A case whose path, body or headers are read when it runs, after the cases before it. */
  const c = ({ path, body, headers, match = "value", ...rest }: Lazy): Case => ({
    ...rest,
    match,
    get path() { return typeof path === "function" ? path() : path; },
    get body() { return typeof body === "function" ? body() : body; },
    get headers() { return typeof headers === "function" ? headers() : headers; },
  });
  const get = (name: string, path: Lazy["path"], more: Partial<Lazy> = {}) => c({ name, method: "GET", path, ...more });
  const post = (name: string, path: Lazy["path"], body?: unknown, more: Partial<Lazy> = {}) => c({ name, method: "POST", path, body, ...more });
  const put = (name: string, path: Lazy["path"], body?: unknown, more: Partial<Lazy> = {}) => c({ name, method: "PUT", path, body, ...more });
  const del = (name: string, path: Lazy["path"], more: Partial<Lazy> = {}) => c({ name, method: "DELETE", path, ...more });

  const daemon = () => ({ authorization: `Bearer ${target.daemonToken()}` });
  const hookToken = () => readFileSync(join(target.home, "..", "topics-home/claude-hooks/hook-token"), "utf8").trim();
  const hook = () => ({ authorization: `Bearer ${hookToken()}` });
  const formHeaders = { "content-type": "multipart/form-data; boundary=contract" };
  const form = (field: string, filename: string, content: string) =>
    `--contract\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: audio/webm\r\n\r\n${content}\r\n--contract--\r\n`;
  const topic = () => kept.topic!;
  const sessionKey = () => kept.session!;
  const memory = (suffix = "") => () => `/api/memory/${topic()}${suffix}`;
  const stores = "/api/memory-stores";
  const card = (suffix = "") => `${stores}/agent%3Acontract/cards/heron.md${suffix}`;
  const endpoint = () => ({ label: "Contract endpoint", baseUrl: `${fake}/v1`, auth: "bearer", token: "contract-token" });
  /** The fake's port changes on every run. */
  const maskEndpoints = (body: any) => {
    for (const e of body.endpoints ?? (body.endpoint ? [body.endpoint] : [])) e.baseUrl = e.baseUrl.replace(/:\d+\//, ":<port>/");
  };
  /** The registry of providers follows what is installed and connected: keep the choice, and that it is listed. */
  const onlyChoice = (body: any) => {
    body.providers = body.providers.map((p: any) => p.name).filter((name: string) => name === body.default);
  };
  /** The other agents answer for the machine: keep what the override of one CLI changes. */
  const onlyCodex = (body: any) => {
    body.agents = body.agents
      .filter((a: any) => a.id === "codex")
      .map(({ id, installed, path, manualPath, manualPathBroken }: any) => ({ id, installed, path, manualPath, manualPathBroken }));
  };
  /** The usage scan runs in the background: keep the children of the gateway and their lever. */
  const onlyChildren = (body: any) => {
    for (const key of Object.keys(body)) if (key !== "sources") delete body[key];
    body.sources = body.sources.filter((source: any) => source.kind === "gateway-child").map(({ id, label, lever }: any) => ({ id, label, lever }));
  };

  return [
    // ── Voice ────────────────────────────────────────────────────────────
    post("realtime token without a transcription engine", "/api/stt/realtime-token"),
    post("report an empty voice note", "/api/stt/vuota", { spezzoni: 0, byte: 0, mimeType: "audio/webm", superficie: "contract" }),
    post("report an empty voice note with a broken body", "/api/stt/vuota", "not json"),
    post("transcribe a form without audio", "/api/stt", form("other", "a.webm", "x"), { headers: formHeaders }),
    // The reasons name the programs the machine lacks: only the fields are compared.
    post("transcribe without any engine", "/api/stt", form("audio", "a.webm", "x"), { headers: formHeaders, match: "keys" }),
    post("transcribe audio over the limit", "/api/stt", () => form("audio", "a.webm", "x".repeat(25 * 1024 * 1024 + 1)), { headers: formHeaders }),
    // Bun answers 500 to what is the caller's mistake: recorded as it is today.
    post("transcribe a body that is not a form", "/api/stt", { audio: "x" }, { match: "keys" }),
    post("speech without text", "/api/tts", {}),
    post("speech of a text over the limit", "/api/tts", { text: "x".repeat(5001) }),
    post("speech without a key", "/api/tts", { text: "hello" }),
    post("voice intent: approve", "/api/voice/intent", { text: "ok, looks good" }),
    post("voice intent: close", "/api/voice/intent", { text: "stop" }),
    post("voice intent: feedback", "/api/voice/intent", { text: "the header is still misaligned" }),
    post("voice intent without text", "/api/voice/intent", { text: "  " }),

    // ── A chat to ask about ──────────────────────────────────────────────
    post("setup: create a topic", "/api/topics", { name: "Contract S8" }, {
      match: "keys",
      keep: (b) => { kept.topic = b.id; kept.session = b.sessionKey; },
    }),
    post("setup: seed a question", "/api/test/seed-message", () => ({ sessionKey: sessionKey(), role: "user", content: "What is the answer?", sortOrder: 0 }), { match: "shape" }),

    // ── Context ──────────────────────────────────────────────────────────
    get("analyze the context of a chat", () => `/api/context/analyze?topicId=${topic()}`, { match: "shape" }),
    get("analyze the context without a chat", "/api/context/analyze"),
    get("analyze the context of a missing chat", `/api/context/analyze?topicId=${NO_TOPIC}`),
    get("preview the context", () => `/api/topics/${topic()}/context-preview`, { match: "shape" }),
    get("preview the context of a missing chat", `/api/topics/${NO_TOPIC}/context-preview`),
    get("context snapshots", () => `/api/topics/${topic()}/context-snapshots`),
    get("context snapshots of a missing chat", `/api/topics/${NO_TOPIC}/context-snapshots`),
    del("clear the context snapshots", () => `/api/topics/${topic()}/context-snapshots`),
    get("context snapshots after the clear", () => `/api/topics/${topic()}/context-snapshots`),
    del("clear the snapshots of a missing chat", `/api/topics/${NO_TOPIC}/context-snapshots`),

    // ── Topic memory ─────────────────────────────────────────────────────
    get("memory of a chat, empty", memory()),
    get("memory of a missing chat", `/api/memory/${NO_TOPIC}`),
    put("write the memory", memory(), { content: "The heron is grey." }),
    get("memory after the write", memory()),
    put("write the memory without content", memory(), {}),
    put("write a memory over the limit", memory(), { content: "x".repeat(10 * 1024 + 1) }),
    put("write the memory of a missing chat", `/api/memory/${NO_TOPIC}`, { content: "x" }),
    post("append to the memory", memory("/append"), { content: "It fishes at dawn." }),
    get("memory after the append", memory()),
    post("append without content", memory("/append"), {}),
    post("append over the limit", memory("/append"), { content: "x".repeat(10 * 1024) }),
    post("append to the memory of a missing chat", `/api/memory/${NO_TOPIC}/append`, { content: "x" }),
    del("clear the memory", () => `/api/memory/topic/${topic()}`),
    get("memory after the clear", memory()),
    del("clear the memory of a missing chat", `/api/memory/topic/${NO_TOPIC}`),

    // ── MCP ──────────────────────────────────────────────────────────────
    post("gateway without the daemon token", "/api/mcp/gateway", { jsonrpc: "2.0", id: 1, method: "initialize" }),
    post("gateway initialize", "/api/mcp/gateway", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, { headers: daemon }),
    post("gateway call without a session", "/api/mcp/gateway", { jsonrpc: "2.0", id: 2, method: "tools/list" }, { headers: daemon }),
    post("gateway call with an unknown session", "/api/mcp/gateway", { jsonrpc: "2.0", id: 2, method: "tools/list" }, { headers: () => ({ ...daemon(), "mcp-session-id": "gone" }) }),
    get("gateway has no stream", "/api/mcp/gateway", { headers: daemon }),
    post("fleet call without the daemon token", "/api/mcp/call", { name: "mcp__none__tool" }),
    post("fleet call without a name", "/api/mcp/call", {}, { headers: daemon }),
    post("fleet call of a tool nobody mounted", "/api/mcp/call", { name: "mcp__none__tool", input: {} }, { headers: daemon }),
    post("topics tool without the daemon token", "/api/topics-tools/call", { name: "list_agents" }),
    post("topics tool without a name", "/api/topics-tools/call", {}, { headers: daemon }),
    post("topics tool without a session", "/api/topics-tools/call", { name: "list_agents" }, { headers: daemon }),
    post("run a topics tool", "/api/topics-tools/call", () => ({ name: "list_agents", input: {}, sessionKey: sessionKey() }), { headers: daemon }),
    post("run an unknown topics tool", "/api/topics-tools/call", () => ({ name: "no_such_tool", sessionKey: sessionKey() }), { headers: daemon }),
    post("load a skill without the daemon token", "/api/skills/load", { name: "contract-skill" }),
    post("load a skill", "/api/skills/load", { name: "contract-skill" }, { headers: daemon }),
    post("load an unknown skill", "/api/skills/load", { name: "no-such-skill" }, { headers: daemon }),
    post("load a skill with a broken body", "/api/skills/load", "not json", { headers: daemon }),
    post("park a server", "/api/agent-tools/settings", { park: "contract-server", extraSkillDirs: [] }),
    post("tool settings after the park", "/api/agent-tools/settings", {}),
    post("mount the server again", "/api/agent-tools/settings", { mount: "contract-server" }),
    post("set the filter of an agent", "/api/agent-tools/agent-filter", { agent: "contract", mode: "selected", servers: ["contract-server"] }),
    post("tool settings after the filter", "/api/agent-tools/settings", {}),
    post("set a filter without an agent", "/api/agent-tools/agent-filter", { mode: "all" }),
    post("set a filter with a wrong mode", "/api/agent-tools/agent-filter", { agent: "contract", mode: "some" }),
    post("refresh the fleet", "/api/mcp/fleet/refresh"),
    post("sign in without a server", "/api/mcp/oauth/start", {}),
    post("sign in to a server that is not configured", "/api/mcp/oauth/start", { server: "no-such-server" }),

    // ── Providers ────────────────────────────────────────────────────────
    post("refresh the snapshot of an unknown provider", "/api/providers/snapshot/refresh", { provider: "no-such-provider" }),
    post("configure openai without a key", "/api/providers/openai/configure", {}),
    post("configure openai with a broken body", "/api/providers/openai/configure", "not json"),
    // The Claude API base of the server under contract is a closed port: nothing leaves the machine.
    // Bun defect, recorded as it is today: an API that cannot be reached answers `api_key_rejected`.
    post("configure claude with the API unreachable", "/api/providers/claude/configure", { apiKey: "sk-contract" }),
    put("default provider without a name", "/api/providers/default", {}),
    put("default provider that is not registered", "/api/providers/default", { provider: "no-such-provider" }),
    post("configure claude-code without a model", "/api/providers/claude-code/configure", {}),
    post("configure claude-code", "/api/providers/claude-code/configure", { model: "contract-model" }),
    // The mode in force starts at the loosest one: tighten it first, or there is nothing to loosen.
    put("setup: tighten the permission mode", "/api/app-settings", { claudeCodePermissionMode: "default" }, { match: "keys" }),
    post("loosen the permission mode without a person", "/api/providers/claude-code/configure", { model: "contract-model", permissionMode: "bypassPermissions" }),
    put("set the default provider", "/api/providers/default", { provider: "claude-code" }),
    get("providers after the choice", "/api/providers", { keep: onlyChoice }),
    post("locate a CLI of an unknown agent", "/api/providers/cli/configure", { agent: "no-such-agent" }),
    post("locate a CLI at a path with nothing", "/api/providers/cli/configure", { agent: "codex", path: "/no/such/codex" }),
    post("locate a CLI", "/api/providers/cli/configure", () => ({ agent: "codex", path: join(target.home, ".local/bin/codex") }), { keep: onlyCodex }),
    get("agent CLIs after the path", "/api/providers/cli", { keep: onlyCodex }),
    post("forget the path of a CLI", "/api/providers/cli/configure", { agent: "codex", path: null }, { keep: onlyCodex }),

    // ── Direct endpoints ─────────────────────────────────────────────────
    get("endpoints, none", "/api/providers/endpoints"),
    post("test an endpoint without a name", "/api/providers/endpoints/test", {}),
    post("test an endpoint that does not answer", "/api/providers/endpoints/test", { label: "Contract endpoint", baseUrl: `${CLOSED}/v1` }),
    post("test an endpoint", "/api/providers/endpoints/test", () => endpoint()),
    post("save an endpoint without its token", "/api/providers/endpoints", () => ({ ...endpoint(), token: "" })),
    post("save an endpoint that does not answer", "/api/providers/endpoints", { label: "Contract endpoint", baseUrl: `${CLOSED}/v1` }),
    post("save an endpoint with a broken body", "/api/providers/endpoints", "not json"),
    post("save an endpoint", "/api/providers/endpoints", () => endpoint(), { keep: maskEndpoints }),
    get("endpoints after the save", "/api/providers/endpoints", { keep: maskEndpoints }),
    del("delete an endpoint", "/api/providers/endpoints/contract-endpoint"),
    get("endpoints after the delete", "/api/providers/endpoints"),
    del("delete an endpoint that is not there", "/api/providers/endpoints/contract-endpoint"),

    // ── Reasoning translation ────────────────────────────────────────────
    post("translate where no translator works", "/api/reasoning/translate", { text: "The heron waits by the water." }),
    post("translate without text", "/api/reasoning/translate", {}),
    post("translate a text over the limit", "/api/reasoning/translate", { text: "x".repeat(100_001) }),

    // ── Agent channels and permissions ───────────────────────────────────
    get("threads of a card", `/api/agent-channels/card/${CARD_ID}`),
    get("threads of a card without any", "/api/agent-channels/card/no-such-card"),
    get("the channels under no project", "/api/agent-channels/column"),
    get("a channel whose service keeps too little to be read", "/api/agent-channels/conversation?chat=1001"),
    get("permissions of an agent", "/api/agent-permissions?agent=contract"),
    get("permissions of an unknown agent", "/api/agent-permissions?agent=nobody"),
    get("permissions without an agent", "/api/agent-permissions"),
    get("turns the engine stopped", "/api/agent-permissions/stopped"),
    get("stopped turns by reason, second page", "/api/agent-permissions/stopped?agent=contract&reason=gruppo_spento&page=2&pageSize=1"), // allow-italian: literal engine values

    // ── Handoffs and memory stores ───────────────────────────────────────
    post("leave a handoff", "/api/handoffs", { fromSession: "topic:from", toSession: "topic:to", body: "Carry on from the tests." }),
    post("leave a handoff without a body", "/api/handoffs", { toSession: "topic:to" }),
    post("leave a handoff with a broken body", "/api/handoffs", "not json"),
    get("handoffs waiting", "/api/handoffs"),
    get("take the next handoff", "/api/handoffs/next?session=topic%3Ato"),
    get("take it again", "/api/handoffs/next?session=topic%3Ato"),
    get("take a handoff without naming who", "/api/handoffs/next"),
    get("handoffs after the delivery", "/api/handoffs"),

    post("retire an unknown system", `${stores}/retire`, { system: "no-such-system" }),
    post("retire a system not marked retired", `${stores}/retire`, { system: "live-index" }),
    post("retire with a broken body", `${stores}/retire`, "not json"),
    post("retire a system", `${stores}/retire`, { system: "old-notes" }, { keep: maskStamps }),
    post("retire it again", `${stores}/retire`, { system: "old-notes" }, { keep: maskStamps }),
    post("reindex the documents", `${stores}/docs-reindex`),
    get("documents after the reindex", `${stores}/docs-stats`),

    get("read a memory card", card()),
    get("read a card of an unknown store", `${stores}/agent%3Anobody/cards/heron.md`),
    post("write a memory card", card(), { content: "The heron flies south.\n" }, { keep: maskStamps }),
    get("card after the write", card()),
    post("write a card without content", card(), {}),
    post("write a card with a broken body", card(), "not json"),
    post("write a card that is not markdown", `${stores}/agent%3Acontract/cards/heron.txt`, { content: "x" }),
    post("archive a memory card", card("/archive"), undefined, { keep: maskStamps }),
    get("card after the archive", card()),
    get("archive file after the archive", `${stores}/agent%3Acontract/cards/ARCHIVE.md`),
    post("archive a card outside markdown", `${stores}/agent%3Acontract/cards/heron.txt/archive`),

    // ── Harness startup ──────────────────────────────────────────────────
    post("deny a tool", "/api/harness-startup/switch", { deny: "WebFetch", on: false }, { keep: maskStamps }),
    // The same switch again writes nothing and answers the settings it reads back.
    post("deny it again", "/api/harness-startup/switch", { deny: "WebFetch", on: false }),
    post("show a skill by name only", "/api/harness-startup/switch", { skill: "contract-skill", state: "name-only" }, { keep: maskStamps }),
    post("switch a skill to a state that does not exist", "/api/harness-startup/switch", { skill: "contract-skill", state: "off" }),
    post("switch nothing", "/api/harness-startup/switch", {}),
    post("switch with a broken body", "/api/harness-startup/switch", "not json"),
    c({
      name: "switch over settings that are not JSON",
      method: "POST",
      path: () => {
        write(join(target.home, ".claude/settings.json"), "{ broken\n");
        return "/api/harness-startup/switch";
      },
      body: { deny: "WebFetch", on: true },
    }),

    // ── Tool sources ─────────────────────────────────────────────────────
    post("park a gateway child", "/api/tool-sources/park", { gateway: "contract-gateway", child: "contract-child", parked: true }),
    get("tool sources after the park", "/api/tool-sources", { keep: onlyChildren }),
    post("mount the gateway child", "/api/tool-sources/park", { gateway: "contract-gateway", child: "contract-child", parked: false }),
    post("park with a gateway that does not answer", "/api/tool-sources/park", { gateway: "down-gateway", child: "contract-child", parked: true }),
    post("park on an unknown gateway", "/api/tool-sources/park", { gateway: "no-such-gateway", child: "contract-child", parked: true }),
    post("park without a child", "/api/tool-sources/park", { gateway: "contract-gateway" }),
    post("park with a broken body", "/api/tool-sources/park", "not json"),

    // ── Claude Code hooks and sessions ───────────────────────────────────
    post("setup: adopt a Claude Code session", "/api/topics/adopt-claude", { sessionId: CLAUDE_SESSION }, {
      match: "keys",
      keep: (b) => { kept.claude = b.sessionKey; },
    }),
    post("hook without the token", "/api/claude-hooks/SessionStart", { session_id: CLAUDE_SESSION }),
    post("hook with a wrong token", "/api/claude-hooks/SessionStart", { session_id: CLAUDE_SESSION }, { headers: { authorization: "Bearer 0000" } }),
    post("hook addressed to another host", "/api/claude-hooks/SessionStart", { session_id: CLAUDE_SESSION }, { headers: () => ({ ...hook(), host: "topics.example.com" }) }),
    // A body that does not parse reads as null: "Body must be JSON" is never answered.
    post("hook with a broken body", "/api/claude-hooks/SessionStart", "not json", { headers: hook }),
    post("hook without a session", "/api/claude-hooks/SessionStart", {}, { headers: hook }),
    post("hook of a session nobody tracks", "/api/claude-hooks/Stop", { session_id: "99999999-0000-4000-8000-000000000000" }, { headers: hook }),
    post("hook of an unknown event", "/api/claude-hooks/NoSuchEvent", { session_id: CLAUDE_SESSION }, { headers: hook }),
    post("hook: a prompt was sent", "/api/claude-hooks/UserPromptSubmit", { session_id: CLAUDE_SESSION, prompt: "hello" }, { headers: hook }),
    get("the Claude session of a chat after the hook", () => `/api/claude-sessions/by-key/${encodeURIComponent(kept.claude!)}`, {
      // The byte offsets follow the length of the scratch path. `jsonlOffset` also
      // follows the clock: 0 until the transcript tail has swept (every 1.5 s).
      keep: (b) => {
        if (!b.session) return;
        if (b.session.importOffset > 0) b.session.importOffset = "<n>";
        if (typeof b.session.jsonlOffset === "number") b.session.jsonlOffset = "<n>";
      },
    }),
    get("the Claude session of an unknown chat", "/api/claude-sessions/by-key/no-such-key"),
  ];
}
