#!/usr/bin/env node
/**
 * mcp-gateway - a dynamic MCP "MCP of MCPs".
 *
 * Loaded ONCE at session boot as a normal stdio MCP server. From then on it can
 * mount/unmount *child* MCP servers at runtime and proxy their tools, emitting
 * `notifications/tools/list_changed` so the client (Claude Code) picks up new
 * tools WITHOUT restarting the session.
 *
 * Child tools are exposed namespaced as `<child>__<tool>`. Three always-on meta
 * tools manage the registry:
 *   - gateway_list                     → mounted children + their tools
 *   - gateway_mount {name, ...config}  → connect a child, register its tools, notify
 *   - gateway_unmount {name}           → disconnect a child, drop its tools, notify
 *
 * Children persist in gateway-config.json so they reconnect on next boot.
 * It also writes a flat registry to ../../state/mcp-gateway-tools.json for the
 * dashboard to read (server → tools).
 *
 * Child transports supported: stdio ({command,args,env}) and http ({url,headers}).
 */

// The low-level Server is marked deprecated in favour of McpServer, but McpServer
// registers tools declaratively - this gateway's tool list changes at runtime and
// it forwards raw CallTool requests to children, so the raw request handlers are
// the right primitive here. Do not "modernise" this to McpServer.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  isInitializeRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "http";
import { randomUUID, timingSafeEqual } from "crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { splitByPlatform } from "./platform-filter.mjs";
import { expandEnv, serializeConfig } from "./config.mjs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { idleChildren, idleParkMs, ownIdleMs } from "./idle-park.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
// Where the persistent child registry lives. Override with MCP_GATEWAY_CONFIG.
const CONFIG_PATH = process.env.MCP_GATEWAY_CONFIG || join(__dirname, "gateway-config.json");
// Optional: a flat server→tools snapshot for external dashboards to read.
// Disabled unless MCP_GATEWAY_REGISTRY is set to a writable path.
const REGISTRY_PATH = process.env.MCP_GATEWAY_REGISTRY || null;
const SEP = "__"; // namespace separator: <child>__<tool>
// One trace line per proxied call. Proxying is the only thing this process does
// at runtime, so without it a slow or wedged child is indistinguishable from
// silence. Set GATEWAY_LOG_CALLS=0 to mute.
const LOG_CALLS = process.env.GATEWAY_LOG_CALLS !== "0";
// Un figlio parcheggiato in config (autoMount:false) e montato al volo torna a
// riposo dopo tanto senza chiamate; 0 = mai. Chi accende deve anche spegnere.
const IDLE_PARK_MS = idleParkMs(process.env.GATEWAY_IDLE_PARK_MINUTES);

const log = (...a) => console.error("[mcp-gateway]", ...a);

// ---- persistence ----
// Children left out on this platform: kept verbatim so persistConfig writes them back.
const excludedByPlatform = [];
// Top-level keys of the file other than `children`, written back as they were.
let configRest = {};
function loadConfig() {
  if (!existsSync(CONFIG_PATH)) return { children: [] };
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    const { active, excluded } = splitByPlatform(raw.children || [], process.env.MCP_GATEWAY_PLATFORM || process.platform);
    excludedByPlatform.push(...excluded);
    for (const c of excluded) log(`${c.name} not mounted on this platform (${(c.platforms || []).join(",")} only): ${c.reason || "no reason given"}`);
    const { children: _children, ...rest } = raw;
    configRest = rest;
    return { ...raw, children: active };
  }
  catch (e) { log("config parse error:", e.message); return { children: [] }; }
}
// Una voce del file per nome, com'è scritta, se vale su questa piattaforma. null se non c'è.
function readChildFromFile(name) {
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    const { active } = splitByPlatform(raw.children || [], process.env.MCP_GATEWAY_PLATFORM || process.platform);
    return active.find((c) => c.name === name) || null;
  } catch { return null; }
}
// Persist the CONFIGURED set (source of truth), not just what's mounted - so a
// child parked with autoMount:false survives restarts instead of being pruned.
// Children are written whole (see serializeConfig): unknown fields such as
// platforms/reason must not be lost by a gateway_mount or gateway_unmount.
function persistConfig() {
  writeFileSync(CONFIG_PATH, serializeConfig({ configured: state.configured, excluded: excludedByPlatform, rest: configRest }));
}
function writeRegistry(state) {
  if (!REGISTRY_PATH) return;
  try {
    mkdirSync(dirname(REGISTRY_PATH), { recursive: true });
    const out = {};
    for (const [name, c] of state.children) {
      out[name] = { transport: c.cfg.transport, tools: c.tools.map((t) => t.name), error: c.error || null };
    }
    writeFileSync(REGISTRY_PATH, JSON.stringify({ updatedAt: new Date().toISOString(), children: out }, null, 2) + "\n");
  } catch (e) { log("registry write error:", e.message); }
}

// ---- runtime state ----
const state = {
  configured: new Map(),     // name -> raw cfg (persisted source of truth, may carry autoMount:false)
  children: new Map(),       // name -> { cfg, client, tools:[{name,description,inputSchema}], error } - currently MOUNTED
  toolIndex: new Map(),      // prefixedName -> { child, original }
  stats: new Map(),          // name -> call counters; keyed by child NAME, not by the
                             // mounted object, so park/remount doesn't reset the history.
  mounting: new Map(),       // name -> promessa del montaggio in corso: uno per nome alla volta
  respawn: new Map(),        // name -> { attempt, timer } rimontaggio automatico di un figlio eager morto
};

// ---- call metrics ----
// Deliberately records the tool NAME and outcome only. Arguments are never
// logged or retained: children receive bearer tokens, mail bodies and file
// paths, and this log is a plain file read by the dashboard.
function statsFor(child) {
  let s = state.stats.get(child);
  if (!s) {
    s = { calls: 0, errors: 0, inFlight: 0, lastTool: null, lastMs: null, lastAt: null, lastError: null };
    state.stats.set(child, s);
  }
  return s;
}

function recordCall(child, tool, ms, error) {
  const s = statsFor(child);
  s.calls++;
  s.lastTool = tool;
  s.lastMs = ms;
  s.lastAt = new Date().toISOString();
  if (error) { s.errors++; s.lastError = error; }
  if (LOG_CALLS) log(`${child}.${tool} ${error ? `err - ${error}` : "ok"} ${ms}ms`);
}

function rebuildToolIndex() {
  state.toolIndex.clear();
  for (const [name, c] of state.children) {
    for (const t of c.tools) {
      state.toolIndex.set(`${name}${SEP}${t.name}`, { child: name, original: t.name });
    }
  }
}

function makeTransport(rawCfg) {
  // Expand ${VAR} at spawn time only, so the persisted cfg keeps placeholders
  // and saveConfig never writes resolved secrets back to disk.
  const cfg = expandEnv(rawCfg, { warn: log });
  if (cfg.transport === "stdio") {
    return new StdioClientTransport({
      command: cfg.command,
      args: cfg.args || [],
      env: { ...process.env, ...(cfg.env || {}) },
    });
  }
  if (cfg.transport === "http") {
    const opts = cfg.headers ? { requestInit: { headers: cfg.headers } } : undefined;
    return new StreamableHTTPClientTransport(new URL(cfg.url), opts);
  }
  if (cfg.transport === "sse") {
    const opts = cfg.headers ? { requestInit: { headers: cfg.headers } } : undefined;
    return new SSEClientTransport(new URL(cfg.url), opts);
  }
  throw new Error(`unknown transport: ${cfg.transport}`);
}

async function connectChild(cfg) {
  const client = new Client({ name: `gateway->${cfg.name}`, version: "1.0.0" }, { capabilities: {} });
  const transport = makeTransport(cfg);
  const entry = { cfg, client, transport, tools: [], error: null, lastUsedAt: 0, mountedAt: Date.now() };
  // Processo del figlio morto da solo (crash, kill a mano): si stacca, i client ricevono
  // list_changed (i suoi tool non ci sono più) e un figlio che parte al boot si rimonta da
  // solo con attesa crescente; uno parcheggiato lo rimonta la chiamata dopo. Il controllo
  // d'identità lascia stare chi lo chiude il gateway (già staccato) e il vecchio processo
  // che chiude in ritardo dopo un rimontaggio: senza, staccherebbe quello nuovo.
  client.onclose = () => {
    if (state.children.get(cfg.name) !== entry) return;
    detachChild(cfg.name);
    writeRegistry(state);
    log(`${cfg.name} exited on its own - ${cfg.autoMount === false ? "remounts on the next call" : "restarting"}`);
    broadcastToolListChanged();
    if (cfg.autoMount !== false) scheduleRespawn(cfg.name, Date.now() - entry.mountedAt);
  };
  try {
    await client.connect(transport); // se initialize fallisce, l'SDK chiude da solo
    const { tools } = await client.listTools();
    entry.tools = tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  } catch (e) {
    // Il processo è già partito ma l'elenco dei tool non è arrivato (timeout, errore): non entra
    // in state.children, quindi nessuno lo troverebbe più per fermarlo. Si chiude qui.
    await client.close().catch(() => {});
    throw e;
  }
  entry.lastUsedAt = Date.now(); // l'orologio del parcheggio per inattività parte dal montaggio
  return entry;
}

// Rimontaggio automatico di un figlio che parte al boot e muore: 1 s, 2 s, 4 s … fino a 60 s.
// Il contatore riparte da zero solo se l'ultimo processo è vissuto almeno 2 minuti, così chi
// muore appena nato non gira in tondo a ogni secondo.
const RESPAWN_MAX_MS = 60_000;
function scheduleRespawn(name, livedMs = 0) {
  const prev = state.respawn.get(name);
  const attempt = livedMs >= 120_000 || !prev ? 0 : prev.attempt + 1;
  const delay = Math.min(1000 * 2 ** attempt, RESPAWN_MAX_MS);
  clearTimeout(prev?.timer);
  const timer = setTimeout(async () => {
    const cfg = state.configured.get(name);
    // Tornato da solo (chiamata, gateway_mount), parcheggiato o dimenticato nel frattempo: niente da fare.
    if (!cfg || cfg.autoMount === false || state.children.has(name)) { state.respawn.delete(name); return; }
    try { await mountChild({ ...cfg }, " (restart)"); }
    catch (e) {
      log(`restart of ${name} failed: ${e.message} - trying again later`);
      scheduleRespawn(name, 0);
    }
  }, delay);
  timer.unref();
  state.respawn.set(name, { attempt, timer });
}

async function swapInChild(cfg) {
  await unmountChild(cfg.name);
  const c = await connectChild(cfg);
  // Un figlio comparso intanto si chiude, non si sovrascrive: sovrascritto, il suo
  // processo resterebbe vivo senza che parcheggio o unmount lo trovino più.
  const stale = detachChild(cfg.name);
  if (stale) stale.client?.close().catch(() => {});
  state.children.set(cfg.name, c);
  // Remember it as configured so it persists; mounting never prunes the parked set.
  if (!state.configured.has(cfg.name)) state.configured.set(cfg.name, cfg);
  rebuildToolIndex();
  return c;
}

// Ogni montaggio di un nome passa da qui (boot, gateway_mount, chiamata a un figlio
// parcheggiato), uno alla volta per nome. Chi chiede lo stesso figlio mentre un
// montaggio è in corso lo aspetta e ne prende il risultato (join): due montaggi
// insieme lasciavano un processo figlio senza padrone. Una config nuova
// (gateway_mount con i dettagli) si mette in fila dietro a quello in corso.
// `how` finisce nella riga di log, una per processo davvero avviato.
function mountChild(cfg, how, { join = true } = {}) {
  const running = state.mounting.get(cfg.name);
  if (running && join) return running;
  const p = (running ? running.catch(() => {}) : Promise.resolve())
    .then(() => swapInChild(cfg))
    .then(async (c) => {
      writeRegistry(state);
      await broadcastToolListChanged();
      log(`mounted ${cfg.name}${how} - ${c.tools.length} tools`);
      return c;
    })
    .finally(() => { if (state.mounting.get(cfg.name) === p) state.mounting.delete(cfg.name); });
  state.mounting.set(cfg.name, p);
  return p;
}

// Prima si stacca, poi si chiude: una chiamata che arriva durante la chiusura
// non deve finire sul client che sta morendo, ma rimontare un figlio nuovo.
function detachChild(name) {
  const c = state.children.get(name);
  if (!c) return null;
  state.children.delete(name);
  rebuildToolIndex();
  return c;
}

async function unmountChild(name) {
  const c = detachChild(name);
  if (!c) return false;
  try { await c.client.close(); } catch { /* ignore */ }
  return true;
}

// Una chiamata a <figlio>__<tool> di un figlio configurato ma non montato
// (parcheggiato, morto, o a metà di un rimontaggio) lo rimonta da sola: serve ai
// client che tengono la lista dei tool di prima e a chi chiama mentre il
// parcheggio è appena scattato. Passa da mountChild, quindi le chiamate in
// parallelo e una gateway_mount in corso condividono un solo montaggio.
function parkedOwner(toolName) {
  for (const n of state.configured.keys()) {
    if (toolName.startsWith(`${n}${SEP}`) && !state.children.has(n)) return n;
  }
  return null;
}

const remountOnCall = (name) => mountChild({ ...state.configured.get(name) }, " on call");

// Un giro del parcheggio: chi è inattivo si stacca tutto insieme, senza await
// fra la decisione e lo stacco, così nessuna chiamata ci si infila in mezzo.
async function parkIdleChildren(now = Date.now()) {
  const detached = idleChildren(state, now, IDLE_PARK_MS).map((n) => [n, detachChild(n)]);
  if (!detached.length) return;
  writeRegistry(state);
  await broadcastToolListChanged();
  for (const [n, c] of detached) {
    try { await c.client.close(); } catch { /* ignore */ }
    log(`parked ${n} - no calls for ${(ownIdleMs(c.cfg) ?? IDLE_PARK_MS) / 60_000} min`);
  }
}

// ---- build the gateway server(s) ----
// One lightweight Server facade per connected client, all sharing the singleton
// child pool (state.children). N Claude sessions => ONE set of child subprocesses.
const facades = new Set();

async function broadcastToolListChanged() {
  for (const s of facades) {
    try { await s.sendToolListChanged(); } catch { /* client gone */ }
  }
}

const META_TOOLS = [
  {
    name: "gateway_list",
    description: "List configured child MCP servers (mounted AND parked) and the tools each exposes. Parked children (mounted:false) can be brought online with gateway_mount({name}).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "gateway_mount",
    description:
      "Mount a child MCP server and expose its tools (namespaced <name>__<tool>). " +
      "To bring a PARKED child online, pass just its {name} - its stored config is reused. " +
      "To register a NEW child, also pass connection details: stdio → transport='stdio', command, args[], env{}; http/sse → transport, url, headers{}. " +
      "Tools appear immediately via tools/list_changed - no session restart needed." +
      (IDLE_PARK_MS ? ` A parked child mounted by name parks itself again after ${IDLE_PARK_MS / 60_000} min without calls; calling one of its tools remounts it.` : ""),
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Unique child name (becomes the tool prefix)" },
        transport: { type: "string", enum: ["stdio", "http", "sse"], default: "stdio" },
        command: { type: "string", description: "stdio: executable" },
        args: { type: "array", items: { type: "string" }, description: "stdio: arguments" },
        env: { type: "object", description: "stdio: extra env vars" },
        url: { type: "string", description: "http/sse: endpoint URL" },
        headers: { type: "object", description: "http/sse: request headers (e.g. Authorization)" },
      },
      required: ["name"],
    },
  },
  {
    name: "gateway_unmount",
    description: "Stop a child MCP server and remove its tools (emits tools/list_changed). By default the child is PARKED (kept in config, autoMount:false) so it can be remounted by name. Pass forget:true to remove it from config entirely.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, forget: { type: "boolean", description: "Remove from config instead of parking", default: false } },
      required: ["name"],
    },
  },
];

function allTools() {
  const out = [...META_TOOLS];
  for (const [name, c] of state.children) {
    for (const t of c.tools) {
      out.push({
        name: `${name}${SEP}${t.name}`,
        description: `[${name}] ${t.description || ""}`.trim(),
        inputSchema: t.inputSchema || { type: "object", properties: {} },
      });
    }
  }
  return out;
}

const handleListTools = async () => ({ tools: allTools() });

const handleCallTool = async (req) => {
  const { name, arguments: args = {} } = req.params;

  // ---- meta tools ----
  if (name === "gateway_list") {
    // Report every configured child, whether mounted or parked, so the caller
    // knows what it can bring online with gateway_mount({name}).
    const children = [...state.configured.entries()].map(([n, cfg]) => {
      const c = state.children.get(n);
      const s = state.stats.get(n);
      return {
        name: n,
        transport: cfg.transport,
        mounted: !!c,
        autoMount: cfg.autoMount !== false,
        error: c ? (c.error || null) : null,
        tools: c ? c.tools.map((t) => t.name) : [],
        // pid del processo figlio (solo stdio): serve a misurarne la memoria da fuori
        ...(c && c.transport && c.transport.pid ? { pid: c.transport.pid } : {}),
        // Survives park/remount, resets only when the gateway itself restarts.
        ...(s ? { stats: s } : {}),
      };
    });
    return { content: [{ type: "text", text: JSON.stringify({ children }, null, 2) }] };
  }

  if (name === "gateway_mount") {
    try {
      if (!args.name) throw new Error("name is required");
      // A name left out on this platform stays in the file; mounting another child under it
      // would write two entries with the same name.
      const left = excludedByPlatform.find((c) => c.name === args.name);
      if (left) throw new Error(`${args.name} is not available on this platform: ${left.reason || "no reason given"}`);
      // Bare {name} → mount a child already configured (e.g. one parked with
      // autoMount:false). Full args → register/replace a child, active by default.
      const hasConn = args.transport || args.command || args.url;
      // Un figlio scritto nel file a mano dopo l'avvio non è in memoria: lo si rilegge da lì.
      if (!hasConn && !state.configured.has(args.name)) {
        const fromFile = readChildFromFile(args.name);
        if (fromFile) state.configured.set(fromFile.name, fromFile);
      }
      const bare = !hasConn && state.configured.has(args.name);
      if (!hasConn && !bare) {
        throw new Error(`${args.name}: figlio non nella config caricata: riavvia il gateway o passa i dettagli (transport, command/url)`);
      }
      let cfg;
      if (bare) {
        cfg = { ...state.configured.get(args.name) };
      } else {
        // Sopra la voce che c'è già: platforms, reason, autoMount e i campi che non conosciamo
        // restano, cambiano solo i dettagli di connessione passati. Mai una voce rifatta da zero.
        const given = {
          transport: args.transport || "stdio",
          command: args.command, args: args.args, env: args.env,
          url: args.url, headers: args.headers,
        };
        for (const k of Object.keys(given)) if (given[k] === undefined) delete given[k];
        cfg = { ...state.configured.get(args.name), name: args.name, ...given };
        state.configured.set(cfg.name, cfg); // new child persists as eager; an existing one keeps its autoMount
      }
      // Per nome si aggancia a un montaggio già in corso; una config nuova si mette in fila.
      const c = await mountChild(cfg, ` (${cfg.transport}) on demand`, { join: bare });
      persistConfig();
      return { content: [{ type: "text", text: JSON.stringify({ mounted: cfg.name, tools: c.tools.map((t) => `${cfg.name}${SEP}${t.name}`) }, null, 2) }] };
    } catch (e) {
      return { content: [{ type: "text", text: `Error mounting: ${e.message}` }], isError: true };
    }
  }

  if (name === "gateway_unmount") {
    try {
      const ok = await unmountChild(args.name);
      // Default: park it (stays configured, autoMount:false) so it's mountable
      // again by name. forget:true fully removes it from the configured set.
      let parked = false;
      if (state.configured.has(args.name)) {
        if (args.forget) {
          state.configured.delete(args.name);
        } else {
          state.configured.set(args.name, { ...state.configured.get(args.name), autoMount: false });
          parked = true;
        }
      }
      persistConfig();
      writeRegistry(state);
      await broadcastToolListChanged();
      if (ok) log(`unmounted ${args.name}${parked ? " (parked)" : " (forgotten)"}`);
      return { content: [{ type: "text", text: JSON.stringify({ unmounted: ok ? args.name : null, found: ok, parked }, null, 2) }] };
    } catch (e) {
      return { content: [{ type: "text", text: `Error unmounting: ${e.message}` }], isError: true };
    }
  }

  // ---- proxied child tool ----
  let entry = state.toolIndex.get(name);
  const owner = entry ? null : parkedOwner(name);
  if (owner) {
    try { await remountOnCall(owner); }
    catch (e) { return { content: [{ type: "text", text: `Error mounting ${owner}: ${e.message}` }], isError: true }; }
    entry = state.toolIndex.get(name);
  }
  if (!entry) {
    return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  }
  const child = state.children.get(entry.child);
  if (!child) {
    return { content: [{ type: "text", text: `Child ${entry.child} not mounted` }], isError: true };
  }
  const t0 = Date.now();
  // inFlight: chi rimonta un figlio da fuori (il freno del Mac nell'usage-hub) non deve tagliare una chiamata a metà
  const st = statsFor(entry.child);
  st.inFlight++;
  child.lastUsedAt = Date.now();
  try {
    const result = await child.client.callTool({ name: entry.original, arguments: args });
    // A child reports a *tool-level* failure as isError on an otherwise
    // successful response - count it, or the error rate reads as zero while
    // every call is failing.
    const failed = result?.isError === true;
    recordCall(entry.child, entry.original, Date.now() - t0, failed ? "tool reported isError" : null);
    return result;
  } catch (e) {
    recordCall(entry.child, entry.original, Date.now() - t0, e.message);
    return { content: [{ type: "text", text: `Proxy error (${entry.child}.${entry.original}): ${e.message}` }], isError: true };
  } finally {
    st.inFlight = Math.max(0, st.inFlight - 1);
    child.lastUsedAt = Date.now(); // l'inattività si conta dalla fine della chiamata
  }
};

// A fresh facade per connected client; all facades share the singleton state.
function buildFacade() {
  const server = new Server(
    { name: "gateway", version: "1.0.0" },
    { capabilities: { tools: { listChanged: true } } },
  );
  server.setRequestHandler(ListToolsRequestSchema, handleListTools);
  server.setRequestHandler(CallToolRequestSchema, handleCallTool);
  facades.add(server);
  return server;
}

// ---- HTTP daemon (Streamable HTTP, stateful per-session) ----
function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => { data += c; });
    req.on("end", () => { try { resolve(data ? JSON.parse(data) : undefined); } catch { resolve(undefined); } });
    req.on("error", () => resolve(undefined));
  });
}

function startHttpDaemon(port) {
  const TOKEN = process.env.GATEWAY_HTTP_TOKEN || null; // optional bearer; the 127.0.0.1 bind + Host/Origin guard are the primary boundary
  const expectedAuth = TOKEN ? `Bearer ${TOKEN}` : null;
  const bearerOk = (got) => {
    if (!expectedAuth) return true;
    const a = Buffer.from(String(got || "")), b = Buffer.from(expectedAuth);
    return a.length === b.length && timingSafeEqual(a, b); // constant-time, length-safe
  };
  const sessions = new Map(); // sessionId -> { transport, server }
  // Session id sconosciuto (il gateway è ripartito e la mappa è vuota) → 404
  // -32001 come dice la spec: è il segnale su cui il client rifà initialize da
  // solo. Il vecchio 400 «No valid session» Claude Code non lo riconosceva come
  // sessione scaduta, e un riavvio lasciava le sessioni aperte senza gateway.
  const noSession = (res, sid) => {
    const [status, code, message] = sid
      ? [404, -32001, "Session not found"]
      : [400, -32000, "Bad Request: Mcp-Session-Id header is required"];
    res.writeHead(status, { "content-type": "application/json" })
       .end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
  };

  const hostOk = new RegExp(`^(127\\.0\\.0\\.1|localhost|\\[::1\\]):${port}$`);

  const httpServer = createServer(async (req, res) => {
    const path = (req.url || "").split("?")[0];
    if (path !== "/mcp") { res.writeHead(404).end(); return; }
    // DNS-rebinding / CSRF guard. We bind to 127.0.0.1, but a browser on this
    // machine can still reach us - so a visited page must not be able to POST MCP
    // commands here (CSRF) or read them back via a rebound DNS name. Pin Host to
    // localhost and reject any browser-originated request: browsers always attach
    // Origin/Referer/Sec-Fetch-Site on a cross-origin request, while node MCP
    // clients (the only legitimate callers) attach none of them.
    if (!hostOk.test(String(req.headers.host || ""))) {
      res.writeHead(421, { "content-type": "application/json" })
         .end(JSON.stringify({ error: "bad host (DNS-rebinding guard)" }));
      return;
    }
    if (req.headers.origin || req.headers.referer || req.headers["sec-fetch-site"]) {
      res.writeHead(403, { "content-type": "application/json" })
         .end(JSON.stringify({ error: "forbidden: browser-originated request" }));
      return;
    }
    if (TOKEN && !bearerOk(req.headers["authorization"])) { res.writeHead(401).end(); return; }
    try {
      if (req.method === "POST") {
        const body = await readBody(req);
        const sid = req.headers["mcp-session-id"];
        const entry = sid ? sessions.get(sid) : null;
        if (!entry && isInitializeRequest(body)) {
          const server = buildFacade();
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (id) => { sessions.set(id, { transport, server }); },
          });
          transport.onclose = () => {
            if (transport.sessionId) sessions.delete(transport.sessionId);
            facades.delete(server);
          };
          await server.connect(transport);
          await transport.handleRequest(req, res, body);
          return;
        }
        if (!entry) { noSession(res, sid); return; }
        await entry.transport.handleRequest(req, res, body);
        return;
      }
      if (req.method === "GET" || req.method === "DELETE") {
        const sid = req.headers["mcp-session-id"];
        const entry = sid ? sessions.get(sid) : null;
        if (!entry) { noSession(res, sid); return; }
        await entry.transport.handleRequest(req, res);
        return;
      }
      res.writeHead(405).end();
    } catch (e) {
      log("http handler error:", e.message);
      if (!res.headersSent) res.writeHead(500).end();
    }
  });

  httpServer.listen(port, "127.0.0.1", () => {
    log(`ready (http) - 127.0.0.1:${port}/mcp - ${state.children.size} children, ${state.toolIndex.size} proxied tools + 3 meta`);
  });
}

// ---- boot ----
const cfg = loadConfig();
for (const childCfg of cfg.children || []) {
  // Register every child as configured; only auto-mount those not parked.
  state.configured.set(childCfg.name, childCfg);
  if (childCfg.autoMount === false) {
    log(`parked ${childCfg.name} (${childCfg.transport}) - mount on demand with gateway_mount`);
    continue;
  }
  try {
    await mountChild(childCfg, ` (${childCfg.transport})`);
  } catch (e) {
    log(`failed to mount ${childCfg.name}: ${e.message}`);
    state.children.set(childCfg.name, { cfg: childCfg, client: null, tools: [], error: e.message });
  }
}
rebuildToolIndex();
writeRegistry(state);

if (IDLE_PARK_MS) {
  // Un giro ogni metà soglia, al più ogni minuto: un figlio inattivo si parcheggia fra N e N+1 min.
  setInterval(() => parkIdleChildren().catch((e) => log("idle park error:", e.message)),
              Math.min(60_000, IDLE_PARK_MS / 2)).unref();
}
// Le soglie proprie stanno nella stessa riga: lo script del riavvio notturno la legge.
const ownThresholds = [...state.configured.values()]
  .filter((c) => c.autoMount === false && ownIdleMs(c) !== null)
  .map((c) => `${c.name}=${ownIdleMs(c) ? `${ownIdleMs(c) / 60_000} min` : "never"}`);
log(IDLE_PARK_MS
  ? `idle park: on-demand children park after ${IDLE_PARK_MS / 60_000} min without calls${ownThresholds.length ? ` (own threshold: ${ownThresholds.join(", ")})` : ""}`
  : "idle park: off");

const HTTP_PORT = Number(process.env.GATEWAY_HTTP_PORT) || 23371;
startHttpDaemon(HTTP_PORT);
