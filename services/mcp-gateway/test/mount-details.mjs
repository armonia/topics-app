#!/usr/bin/env node
/**
 * gateway_mount su una config che ha già campi nostri.
 *  1. Con i dettagli di connessione (name, transport, command, args) la voce montata e tutte le altre
 *     tornano su disco con ogni campo (platforms, reason, autoMount, sconosciuti) e con ${HOME} com'era.
 *  2. Per solo nome, un figlio scritto nel file dopo l'avvio (a mano) si rilegge e si monta; un nome che
 *     nel file non c'è dà un errore che dice cosa fare, non «The "file" argument must be of type string».
 * Exits non-zero on the first failed assertion.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { spawn } from "child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = 24500 + Math.floor(Math.random() * 400);
let failures = 0;
const ok = (cond, label, detail) => {
  if (cond) { console.log(`  ✓ ${label}`); return; }
  failures++;
  console.log(`  ✗ ${label}${detail ? ` - ${detail}` : ""}`);
};
const text = (r) => r?.content?.[0]?.text ?? "";

const dir = mkdtempSync(join(tmpdir(), "gw-mount-details-"));
const configPath = join(dir, "gateway-config.json");
const childArgs = ["${HOME}/fake-child.mjs"];
const fake = { name: "fake", transport: "stdio", command: process.execPath, args: childArgs,
  platforms: ["linux", "darwin"], reason: "tenuto di proposito", futureField: { nested: [1, 2] } };
const games = { name: "games", transport: "stdio", command: process.execPath, args: childArgs, autoMount: false,
  platforms: ["linux", "darwin"], reason: "giochi, a richiesta", futureField: "x" };
const other = { name: "other", transport: "stdio", command: "/nonexistent/bin", autoMount: false,
  platforms: ["linux", "darwin"], reason: "parcheggiato" };
writeFileSync(configPath, JSON.stringify({ note: "top-level key", children: [fake, games, other] }, null, 2));

let stderrBuf = "";
const gateway = spawn(process.execPath, [join(__dirname, "..", "index.mjs")], {
  // HOME punta alla cartella dei test: ${HOME}/fake-child.mjs esiste solo se si espande al lancio.
  env: { ...process.env, HOME: __dirname, MCP_GATEWAY_CONFIG: configPath, MCP_GATEWAY_PLATFORM: "linux", GATEWAY_HTTP_PORT: String(PORT) },
  stdio: ["ignore", "ignore", "pipe"],
});
gateway.stderr.on("data", (d) => { stderrBuf += d.toString(); });
process.on("exit", () => {
  try { gateway.kill(); } catch { /* already gone */ }
  if (failures === 0) rmSync(dir, { recursive: true, force: true });
});

const client = new Client({ name: "mount-details", version: "1.0.0" }, { capabilities: {} });
let connected = false;
for (let i = 0; i < 50 && !connected; i++) {
  try { await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`))); connected = true; }
  catch { await new Promise((r) => setTimeout(r, 100)); }
}
if (!connected) { console.error("gateway did not come up on port", PORT, "\n", stderrBuf); process.exit(1); }

const onDisk = () => JSON.parse(readFileSync(configPath, "utf8"));
const byName = (cfg, n) => cfg.children.find((c) => c.name === n);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

console.log("\nmount con i dettagli");
{
  const r = await client.callTool({ name: "gateway_mount", arguments: {
    name: "games", transport: "stdio", command: process.execPath, args: childArgs } });
  ok(!r.isError, "il figlio si monta", text(r) + stderrBuf.slice(-300));
  const cfg = onDisk();
  ok(same(byName(cfg, "games"), games), "il figlio montato tiene autoMount, platforms, reason e campi sconosciuti, args con ${HOME}", JSON.stringify(byName(cfg, "games")));
  ok(same(byName(cfg, "fake"), fake), "un altro figlio attivo resta com'era", JSON.stringify(byName(cfg, "fake")));
  ok(same(byName(cfg, "other"), other), "un altro figlio parcheggiato resta com'era", JSON.stringify(byName(cfg, "other")));
  ok(cfg.note === "top-level key" && cfg.children.length === 3, "chiavi di primo livello e numero di figli invariati");
}

console.log("\nmount per solo nome di un figlio scritto nel file dopo l'avvio");
{
  const late = { name: "late", transport: "stdio", command: process.execPath, args: childArgs, autoMount: false,
    platforms: ["linux", "darwin"], reason: "aggiunto a mano" };
  const cfg = onDisk();
  cfg.children.push(late);
  writeFileSync(configPath, JSON.stringify(cfg, null, 2));
  const r = await client.callTool({ name: "gateway_mount", arguments: { name: "late" } });
  ok(!r.isError, "il figlio si rilegge dal file e si monta", text(r));
  ok(!/must be of type string/.test(text(r)), "niente errore da Node sull'argomento «file»");
  const after = onDisk();
  ok(same(byName(after, "late"), late), "la voce riletta resta com'era", JSON.stringify(byName(after, "late")));
  ok(after.children.length === 4, "nessun figlio perso o doppio", String(after.children.length));

  const ghost = await client.callTool({ name: "gateway_mount", arguments: { name: "ghost" } });
  ok(ghost.isError === true && /figlio non nella config caricata: riavvia il gateway o passa i dettagli/.test(text(ghost)),
    "un nome che nel file non c'è dà un errore che dice cosa fare", text(ghost));
  ok(onDisk().children.length === 4, "l'errore non scrive niente sul file");
}

process.exit(failures ? 1 : 0);
