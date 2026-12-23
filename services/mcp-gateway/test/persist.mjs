#!/usr/bin/env node
/**
 * Config persistence - a real gateway rewrites its config file on every gateway_mount and
 * gateway_unmount. Fields it does not interpret (platforms, reason, anything a newer version adds), the
 * children left out on this platform and the other top-level keys must come back unchanged.
 * Also proves ${HOME} is expanded when the child is spawned (args point at ${HOME}/fake-child.mjs).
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
const PORT = 23900 + Math.floor(Math.random() * 500);
let failures = 0;
const ok = (cond, label, detail) => {
  if (cond) { console.log(`  ✓ ${label}`); return; }
  failures++;
  console.log(`  ✗ ${label}${detail ? ` - ${detail}` : ""}`);
};
const text = (r) => r?.content?.[0]?.text ?? "";

const dir = mkdtempSync(join(tmpdir(), "gw-persist-"));
const configPath = join(dir, "gateway-config.json");
const fakeChild = { name: "fake", transport: "stdio", command: process.execPath, args: ["${HOME}/fake-child.mjs"],
  platforms: ["linux", "darwin"], reason: "kept on purpose", futureField: { nested: [1, 2] } };
const macOnly = { name: "macOnly", transport: "stdio", command: "/nonexistent/bin", autoMount: false,
  platforms: ["darwin"], reason: "needs the desktop" };
writeFileSync(configPath, JSON.stringify({ note: "top-level key", children: [fakeChild, macOnly] }, null, 2));

let stderrBuf = "";
const gateway = spawn(process.execPath, [join(__dirname, "..", "index.mjs")], {
  // HOME points at the test folder: the child path only resolves if ${HOME} is expanded at spawn time.
  env: { ...process.env, HOME: __dirname, MCP_GATEWAY_CONFIG: configPath, MCP_GATEWAY_PLATFORM: "linux", GATEWAY_HTTP_PORT: String(PORT) },
  stdio: ["ignore", "ignore", "pipe"],
});
gateway.stderr.on("data", (d) => { stderrBuf += d.toString(); });
process.on("exit", () => {
  try { gateway.kill(); } catch { /* already gone */ }
  if (failures === 0) rmSync(dir, { recursive: true, force: true });
});

const client = new Client({ name: "persist", version: "1.0.0" }, { capabilities: {} });
let connected = false;
for (let i = 0; i < 50 && !connected; i++) {
  try { await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`))); connected = true; }
  catch { await new Promise((r) => setTimeout(r, 100)); }
}
if (!connected) { console.error("gateway did not come up on port", PORT, "\n", stderrBuf); process.exit(1); }

const onDisk = () => JSON.parse(readFileSync(configPath, "utf8"));
const byName = (cfg, n) => cfg.children.find((c) => c.name === n);
// Everything the file carried before must still be there, whatever the gateway toggled (autoMount).
const checkIntact = (when) => {
  const cfg = onDisk();
  const f = byName(cfg, "fake");
  ok(JSON.stringify(f?.platforms) === '["linux","darwin"]', `${when}: platforms kept on the active child`, JSON.stringify(f));
  ok(f?.reason === "kept on purpose", `${when}: reason kept on the active child`);
  ok(JSON.stringify(f?.futureField) === '{"nested":[1,2]}', `${when}: unknown fields kept on the active child`);
  ok(f?.args?.[0] === "${HOME}/fake-child.mjs", `${when}: placeholders are written back, never the expanded path`, JSON.stringify(f?.args));
  ok(JSON.stringify(byName(cfg, "macOnly")) === JSON.stringify(macOnly), `${when}: the child left out on this platform is written back verbatim`, JSON.stringify(byName(cfg, "macOnly")));
  ok(cfg.note === "top-level key", `${when}: other top-level keys kept`);
  ok(cfg.children.length === 2, `${when}: no child duplicated or lost`, String(cfg.children.length));
};

console.log("\nboot");
{
  const { tools } = await client.listTools();
  ok(tools.some((t) => t.name === "fake__echo"), "child mounted: ${HOME} in args expanded at spawn", stderrBuf.slice(-300));
  ok(!tools.some((t) => t.name.startsWith("macOnly__")), "child restricted to darwin is not mounted on linux");
  ok(/macOnly not mounted on this platform .*needs the desktop/.test(stderrBuf), "the exclusion is logged with its reason");
}

console.log("\nunmount rewrites the file");
{
  await client.callTool({ name: "gateway_unmount", arguments: { name: "fake" } });
  checkIntact("after unmount");
  ok(byName(onDisk(), "fake")?.autoMount === false, "unmount parks the child (autoMount:false)");
}

console.log("\nmount rewrites the file");
{
  const r = await client.callTool({ name: "gateway_mount", arguments: { name: "fake" } });
  ok(!r.isError, "bare mount of the parked child works", text(r));
  checkIntact("after mount");
  const bad = await client.callTool({ name: "gateway_mount", arguments: { name: "macOnly", transport: "stdio", command: "x" } });
  ok(bad.isError === true && /not available on this platform/.test(text(bad)), "a name left out on this platform cannot be re-registered", text(bad));
  checkIntact("after the refused mount");
}

process.exit(failures ? 1 : 0);
