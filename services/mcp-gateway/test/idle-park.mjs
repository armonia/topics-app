#!/usr/bin/env node
/**
 * Idle parking - un figlio nato parcheggiato (autoMount:false) e montato al volo
 * torna a riposo da solo dopo N minuti senza chiamate, e la prima chiamata a un
 * suo tool lo rimonta.
 *
 * Due parti: la decisione pura contro un orologio finto, poi il cablaggio vero
 * con un gateway su HTTP e una soglia di 1,8 s. Esce non-zero al primo errore.
 * I processi figli si contano davvero, per ppid: un montaggio doppio o un figlio
 * sovrascritto si vedono solo così.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { spawn, execFileSync } from "child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { idleChildren, idleParkMs } from "../idle-park.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const PORT = 23900 + Math.floor(Math.random() * 500);

let failures = 0;
const ok = (cond, label, detail) => {
  if (cond) { console.log(`  ✓ ${label}`); return; }
  failures++;
  console.log(`  ✗ ${label}${detail ? ` - ${detail}` : ""}`);
};
const text = (r) => r?.content?.[0]?.text ?? "";
const json = (r) => { try { return JSON.parse(text(r)); } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log("\ndecision (fake clock)");
{
  const MIN = 60_000;
  const T0 = 1_000_000;
  // lazy: nato parcheggiato, montato a T0 · eager: parte al boot · busy: parcheggiato con una chiamata in corso
  const state = {
    configured: new Map([
      ["lazy", { name: "lazy", autoMount: false }],
      ["eager", { name: "eager" }],
      ["busy", { name: "busy", autoMount: false }],
    ]),
    children: new Map([
      ["lazy", { lastUsedAt: T0 }],
      ["eager", { lastUsedAt: T0 }],
      ["busy", { lastUsedAt: T0 }],
    ]),
    stats: new Map([["busy", { inFlight: 1 }]]),
  };
  ok(idleChildren(state, T0 + 15 * MIN - 1, 15 * MIN).length === 0, "nobody parks one ms before the threshold");
  const due = idleChildren(state, T0 + 15 * MIN, 15 * MIN);
  ok(due.includes("lazy"), "an on-demand child parks once the threshold is reached", due.join(","));
  ok(!due.includes("eager"), "a child that mounts at boot (autoMount not false) is never parked", due.join(","));
  ok(!due.includes("busy"), "a child with a call in flight is never parked, however long", due.join(","));

  state.children.get("lazy").lastUsedAt = T0 + 10 * MIN; // una chiamata finita a T0+10
  ok(!idleChildren(state, T0 + 20 * MIN, 15 * MIN).includes("lazy"), "the clock restarts from the end of the last call");
  ok(idleChildren(state, T0 + 999 * MIN, 0).length === 0, "threshold 0 turns parking off");

  // Soglia per figlio: idleParkMinutes vince sulla globale, 0 = mai.
  state.configured.set("keep", { name: "keep", autoMount: false, idleParkMinutes: 0 });
  state.children.set("keep", { lastUsedAt: T0 });
  state.configured.set("short", { name: "short", autoMount: false, idleParkMinutes: 1 });
  state.children.set("short", { lastUsedAt: T0 });
  ok(!idleChildren(state, T0 + 999 * MIN, 15 * MIN).includes("keep"), "a child with idleParkMinutes 0 never parks");
  ok(idleChildren(state, T0 + MIN, 15 * MIN).includes("short"), "a child's own idleParkMinutes beats the global threshold");
  ok(idleChildren(state, T0 + 999 * MIN, 0).length === 0, "global 0 turns parking off even for children with their own threshold");

  ok(idleParkMs(undefined) === 15 * MIN, "default threshold is 15 min", idleParkMs(undefined));
  ok(idleParkMs("0.5") === 30_000, "GATEWAY_IDLE_PARK_MINUTES accepts fractions", idleParkMs("0.5"));
  ok(idleParkMs("0") === 0 && idleParkMs("off") === 0, "0 or a non-number turns it off");
}

// ---- cablaggio vero: un figlio parcheggiato e uno che parte al boot ----
const dir = mkdtempSync(join(tmpdir(), "gw-idle-"));
const configPath = join(dir, "gateway-config.json");
// Il nome in argv serve solo a contarne i processi con ps.
const child = (name, extra = {}) => ({
  name, transport: "stdio", command: process.execPath, args: [join(__dirname, "fake-child.mjs"), name], ...extra,
});
const closingMark = join(dir, "slow-closing");
const lateMark = join(dir, "late-closing");
const slowExit = { EXIT_DELAY_MS: "1500" }; // come un server vero carico: esce 1,5 s dopo la fine di stdin
writeFileSync(configPath, JSON.stringify({ children: [
  child("eager"),
  child("lazy", { autoMount: false }),
  child("keep", { autoMount: false, idleParkMinutes: 0 }),
  child("slow", { autoMount: false, env: { ...slowExit, EXIT_MARK: closingMark } }),
  child("slowkeep", { autoMount: false, idleParkMinutes: 0, env: slowExit }),
  child("flaky", { autoMount: false, env: { LIST_FAIL: "1" } }), // initialize riesce, tools/list no
  child("late", { autoMount: false, idleParkMinutes: 0, env: { ...slowExit, EXIT_MARK: lateMark } }),
] }, null, 2));

const IDLE_MIN = 0.03; // 1,8 s: un giro del parcheggio ogni 0,9 s
const IDLE_MS = IDLE_MIN * 60_000;
let stderrBuf = "";
const gateway = spawn(process.execPath, [join(ROOT, "index.mjs")], {
  env: { ...process.env, MCP_GATEWAY_CONFIG: configPath, GATEWAY_HTTP_PORT: String(PORT), GATEWAY_IDLE_PARK_MINUTES: String(IDLE_MIN) },
  stdio: ["ignore", "ignore", "pipe"],
});
gateway.stderr.on("data", (d) => { stderrBuf += d.toString(); });
// A fine test la cartella temporanea sparisce; se qualcosa è rosso resta, col log del gateway dentro.
process.on("exit", () => {
  try { gateway.kill(); } catch { /* already gone */ }
  if (failures === 0) rmSync(dir, { recursive: true, force: true });
});

const client = new Client({ name: "idle-test", version: "1.0.0" }, { capabilities: {} });
let listChanged = 0;
client.setNotificationHandler(ToolListChangedNotificationSchema, () => { listChanged++; });
let connected = false;
for (let i = 0; i < 50 && !connected; i++) {
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`)));
    connected = true;
  } catch { await sleep(100); }
}
if (!connected) { console.error("gateway did not come up on port", PORT, "\n", stderrBuf); process.exit(1); }

const listed = async (n) => (json(await client.callTool({ name: "gateway_list", arguments: {} }))?.children || []).find((c) => c.name === n);
const waitFor = async (cond, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(150); } return false; };
const mountsOnCall = () => (stderrBuf.match(/mounted lazy on call/g) || []).length;
// Processi davvero avviati: una riga «mounted <nome> …» per spawn, qualunque sia la via.
const spawns = (n) => (stderrBuf.match(new RegExp(`mounted ${n} `, "g")) || []).length;
// Processi figli vivi sotto il gateway con quel nome: la verità, qualunque cosa dica gateway_list.
const procs = (n) => execFileSync("ps", ["-axo", "ppid=,pid=,args="]).toString().split("\n")
  .map((l) => l.trim().split(/\s+/))
  .filter(([ppid, , ...cmd]) => Number(ppid) === gateway.pid && cmd.join(" ").endsWith(`fake-child.mjs ${n}`))
  .map(([, pid]) => Number(pid));
const call = (n, t) => client.callTool({ name: `${n}__echo`, arguments: { text: t } });

console.log("\nremount on call");
{
  ok((await listed("lazy"))?.mounted === false, "lazy child starts parked");
  const before = listChanged;
  const r = await client.callTool({ name: "lazy__echo", arguments: { text: "hi" } });
  ok(text(r) === "hi", "calling a parked child's tool mounts it and answers", text(r));
  ok(await waitFor(async () => listChanged > before, 2000), "the remount emits tools/list_changed");
  ok((await client.listTools()).tools.some((t) => t.name === "lazy__echo"), "its tools are listed again");
  ok(text(await call("keep", "k")) === "k", "a child with its own threshold mounts on call too");
}

console.log("\nidle parking");
{
  const before = listChanged;
  ok(await waitFor(async () => (await listed("lazy"))?.mounted === false, IDLE_MS * 4), "on-demand child parks itself after the idle threshold");
  ok(listChanged > before, "parking emits tools/list_changed");
  ok(!(await client.listTools()).tools.some((t) => t.name.startsWith("lazy__")), "parked child's tools disappear");
  ok((await listed("eager"))?.mounted === true, "a boot-mounted child idle just as long stays mounted");
  ok((await listed("keep"))?.mounted === true, "an on-demand child with idleParkMinutes 0 stays mounted just as long");
  const saved = JSON.parse(readFileSync(configPath, "utf8")).children.find((c) => c.name === "lazy");
  ok(saved?.autoMount === false, "the child stays configured as parked");
}

console.log("\nparallel calls to a parked child");
{
  const n0 = mountsOnCall();
  const rs = await Promise.all([1, 2, 3].map((i) => client.callTool({ name: "lazy__echo", arguments: { text: `p${i}` } })));
  ok(rs.map(text).join(",") === "p1,p2,p3", "every call is answered", rs.map(text).join(","));
  ok(mountsOnCall() - n0 === 1, "they share ONE mount: no second child process left without an owner", `mounts=${mountsOnCall() - n0}`);
}

console.log("\nmount and call of the same child at once");
{
  ok(await waitFor(async () => (await listed("lazy"))?.mounted === false, IDLE_MS * 4), "lazy is parked again before the race");
  let s0 = spawns("lazy");
  // Il freno dell'usage-hub (gateway_mount per nome) e un agente che chiama, nello stesso istante.
  const [m, c] = await Promise.all([client.callTool({ name: "gateway_mount", arguments: { name: "lazy" } }), call("lazy", "r")]);
  ok(!m.isError && text(c) === "r", "both the mount and the call succeed", `${text(m).slice(0, 60)} | ${text(c)}`);
  ok(spawns("lazy") - s0 === 1, "they share one mount", `spawns=${spawns("lazy") - s0}`);
  ok(procs("lazy").length === 1, "exactly one child process under the gateway", `procs=${procs("lazy")}`);

  // Due gateway_mount per nome insieme su un figlio montato (due sessioni, o il freno due volte).
  s0 = spawns("lazy");
  const ms = await Promise.all([1, 2].map(() => client.callTool({ name: "gateway_mount", arguments: { name: "lazy" } })));
  ok(ms.every((r) => !r.isError), "two concurrent gateway_mount both succeed");
  ok(spawns("lazy") - s0 === 1, "two concurrent gateway_mount restart the child once", `spawns=${spawns("lazy") - s0}`);
  ok(await waitFor(async () => procs("lazy").length === 1, 2500), "still exactly one child process", `procs=${procs("lazy")}`);
  ok((await listed("lazy"))?.pid === procs("lazy")[0], "the gateway owns the process that is alive");

  const saved = JSON.parse(readFileSync(configPath, "utf8")).children.find((c) => c.name === "keep");
  ok(saved?.idleParkMinutes === 0, "idleParkMinutes survives the config rewrite of gateway_mount", JSON.stringify(saved));

  ok(await waitFor(async () => procs("lazy").length === 0, IDLE_MS * 4 + 2500), "after the idle park no process is left", `procs=${procs("lazy")}`);
}

console.log("\na long call is never cut");
{
  // Dura più di soglia + un giro + i 2 s che l'SDK concede prima del SIGTERM:
  // se il parcheggio la tagliasse, il figlio morirebbe prima di rispondere.
  const r = await client.callTool({ name: "lazy__sleep", arguments: { ms: Math.round(IDLE_MS * 2 + 3000) } });
  ok(text(r) === "slept" && !r.isError, "a call longer than the threshold completes", text(r));
  // Più di un giro del parcheggio (0,9 s), meno della soglia (1,8 s): se l'orologio
  // contasse dall'inizio della chiamata, il figlio sarebbe già parcheggiato.
  await sleep(IDLE_MS * 2 / 3);
  ok((await listed("lazy"))?.mounted === true, "the idle clock restarts when the call ends");
}

console.log("\ndetached before it is closed");
{
  ok(text(await call("slow", "s")) === "s", "slow-exiting child mounts on call");
  // EXIT_MARK compare quando il gateway gli chiude stdin: il parcheggio è a metà
  // chiusura, e il processo vive ancora 1,5 s. Una chiamata adesso deve trovare
  // il figlio già staccato e rimontarlo, non il client che sta morendo.
  ok(await waitFor(async () => existsSync(closingMark), IDLE_MS * 4), "the park starts closing it");
  const r = await call("slow", "during");
  ok(text(r) === "during" && !r.isError, "a call during the close is answered by a fresh mount", text(r));
  ok(await waitFor(async () => procs("slow").length === 1, 3000), "the closing process exits, the fresh one stays", `procs=${procs("slow")}`);
}

console.log("\nremount of a mounted child with a call in the middle");
{
  ok(text(await call("slowkeep", "a")) === "a", "slow-exiting child that never idles is mounted");
  const s0 = spawns("slowkeep");
  // Il freno rimonta (chiusura lenta, 1,5 s) e un agente chiama a metà.
  const brake = client.callTool({ name: "gateway_mount", arguments: { name: "slowkeep" } });
  await sleep(200);
  const [b, c] = await Promise.all([brake, call("slowkeep", "mid")]);
  ok(!b.isError && text(c) === "mid", "the remount and the call both succeed", `${text(b).slice(0, 60)} | ${text(c)}`);
  ok(spawns("slowkeep") - s0 === 1, "the call waits for the remount instead of spawning its own", `spawns=${spawns("slowkeep") - s0}`);
  ok(procs("slowkeep").length === 1 && (await listed("slowkeep"))?.pid === procs("slowkeep")[0],
     "one process, and it is the one the gateway knows", `procs=${procs("slowkeep")}`);
  await client.callTool({ name: "gateway_unmount", arguments: { name: "slowkeep" } });
  ok(procs("slowkeep").length === 0, "gateway_unmount leaves no process", `procs=${procs("slowkeep")}`);
}

console.log("\na child that dies is remounted on the next call");
{
  const pid = (await listed("keep"))?.pid;
  ok(Number.isInteger(pid), "keep is mounted with a pid", String(pid));
  if (Number.isInteger(pid)) process.kill(pid, "SIGKILL"); // come chi chiude a mano i processi rimasti
  ok(await waitFor(async () => (await listed("keep"))?.mounted === false, 2000), "the gateway notices and detaches it");
  const r = await call("keep", "back");
  ok(text(r) === "back" && !r.isError, "the next call remounts it and answers", text(r));
  ok(procs("keep").length === 1, "one live process again", `procs=${procs("keep")}`);
}

console.log("\na mount whose tools/list fails leaves no process");
{
  // initialize riesce e l'elenco dei tool no (wigolo va in timeout a 60 s): il figlio non
  // entra in state.children, quindi gateway_list, parcheggio e unmount non lo vedrebbero mai.
  const m = await client.callTool({ name: "gateway_mount", arguments: { name: "flaky" } });
  ok(m.isError === true, "gateway_mount reports the failure", text(m).slice(0, 80));
  ok(await waitFor(async () => procs("flaky").length === 0, 4000), "no child process is left after a failed gateway_mount", `procs=${procs("flaky")}`);
  const c = await call("flaky", "x");
  ok(c.isError === true, "a call that cannot mount it fails cleanly", text(c).slice(0, 80));
  ok(await waitFor(async () => procs("flaky").length === 0, 4000), "and a failed mount on call leaves no process either, however many calls", `procs=${procs("flaky")}`);
  ok((await listed("flaky"))?.mounted === false, "the child stays unmounted");
}

console.log("\nan old process that closes late does not take the new one with it");
{
  ok(text(await call("late", "a")) === "a", "late-exiting child is mounted");
  const old = procs("late")[0];
  const unmount = client.callTool({ name: "gateway_unmount", arguments: { name: "late" } });
  ok(await waitFor(async () => existsSync(lateMark), 3000), "the old process starts closing (takes 1.5 s to exit)");
  const r = await call("late", "fresh"); // rimonta mentre il vecchio è ancora vivo
  ok(text(r) === "fresh" && !r.isError, "a call during the close mounts a fresh process", text(r));
  ok(await waitFor(async () => !procs("late").includes(old), 4000), "the old process exits", `procs=${procs("late")}`);
  await unmount;
  await sleep(300);
  const l = await listed("late");
  ok(l?.mounted === true && l.pid === procs("late")[0], "the late close of the old one leaves the fresh one mounted and known",
     `mounted=${l?.mounted} pid=${l?.pid} procs=${procs("late")}`);
}

console.log("\nan eager child that dies comes back by itself");
{
  // An eager child that dies: it is detached by telling the clients, then remounted without
  // waiting for a call, with a backoff that grows if it keeps dying.
  const back = async (label, minMs, maxMs) => {
    const pid = (await listed("eager"))?.pid;
    const before = listChanged;
    const t0 = Date.now();
    process.kill(pid, "SIGKILL");
    if (label === "first") ok(await waitFor(async () => listChanged > before, 600), "its death emits tools/list_changed at once, not at the remount");
    const up = await waitFor(async () => { const l = await listed("eager"); return l?.mounted === true && l.pid !== pid; }, maxMs);
    const took = Date.now() - t0;
    ok(up, `${label} death: remounted with no call`, `after ${took} ms`);
    ok(took >= minMs, `${label} death: waited at least ${minMs} ms before restarting (backoff)`, `after ${took} ms`);
    ok((await client.listTools()).tools.some((t) => t.name === "eager__echo"), `${label} death: its tools are listed again`);
  };
  await back("first", 700, 5000);
  await back("second", 1700, 8000); // morto di nuovo subito: attesa raddoppiata
}

await client.close();
gateway.kill();
writeFileSync(join(dir, "stderr.log"), stderrBuf);
console.log(failures === 0 ? "\nall green\n" : `\n${failures} failing assertion(s) - gateway stderr at ${join(dir, "stderr.log")}\n`);
process.exit(failures === 0 ? 0 : 1);
