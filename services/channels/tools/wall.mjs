#!/usr/bin/env node
// Hook PreToolUse di Claude Code per i turni degli ospiti (il muro). Le regole stanno in guest-policy.mjs: a elenco di
// cartelle PERMESSE. Claude stesso gira in un sandbox (`claudeProfile`): ciò che decide questo hook lo fa valere anche
// il kernel, e una corsa fra il controllo e l'apertura del file non porta fuori.
//   wall.mjs v3 <indirizzo-del-ponte>
// Le cartelle e gli allegati del turno arrivano dall'ambiente di claude (JARVIS_GUEST_DIRS, JARVIS_GUEST_FILES), che il
// motore fissa all'avvio del turno: l'ospite non lo può cambiare.
// Ogni errore nega: per Claude Code un hook che esce male lascia passare lo strumento, cioè lo farebbe girare fuori dal muro.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { publicTarget } from "./egress.mjs";
import { FILE_TOOLS, blockedCommand, fileDecision, turnScope } from "./guest-policy.mjs";

const out = (o) => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...o } }));
const deny = (reason) => out({ permissionDecision: "deny", permissionDecisionReason: reason });
const failClosed = (e) => {
  deny(`muro: controllo non riuscito (${String(e?.message || e).slice(0, 120)}), strumento negato.`);
  process.exit(0);
};
process.on("uncaughtException", failClosed);
process.on("unhandledRejection", failClosed);

const [mode, bridge] = process.argv.slice(2);
// Un turno partito prima dell'aggiornamento chiama questo file con gli argomenti di prima (policy.js, wall.sb, v2): si
// nega, non si indovina.
if (mode !== "v3" || !bridge) {
  deny("muro: il turno è partito con una versione precedente del muro. Ripeti la richiesta in un messaggio nuovo.");
  process.exit(0);
}

// Strumenti che non toccano file né shell fuori dal muro. Tutto il resto si nega: il 03/11 Monitor
// eseguiva comandi di shell senza sandbox-exec, perché il muro lasciava passare i nomi che non conosceva.
// Skill no (13/12): carica il testo delle skill da ~/.claude/skills, una cartella che il muro nega a Read e a Bash.
const SAFE = new Set(["WebSearch", "TodoWrite", "Agent", "Task", "BashOutput", "TaskOutput", "KillShell", "TaskStop"]);

const input = JSON.parse(readFileSync(0, "utf8"));
const tool = input.tool_name;

// WebFetch gira nel processo di claude: il suo proxy apre solo indirizzi pubblici, e qui lo si dice prima, con un motivo
// leggibile (127.0.0.1: gateway MCP, hub, docs-index, Beeper; la rete di casa; la tailnet).
async function webfetchDenied(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return "l'indirizzo non è valido"; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "solo indirizzi http o https";
  return (await publicTarget(u.hostname)).why ?? null;
}

if (tool === "WebFetch") {
  const why = await webfetchDenied(input.tool_input?.url);
  if (why) deny(`muro: WebFetch solo verso siti pubblici (${why}).`);
  process.exit(0);
}

// Server MCP: solo quelli che il motore ha dato a questo turno, dalla regola del gruppo (JARVIS_WALL_MCP, nomi separati da
// virgola; il motore li vuole senza «__» né virgole). Ogni altro mcp__ resta negato come prima.
const MCP_OK = (process.env.JARVIS_WALL_MCP || "").split(",").map((s) => s.trim()).filter(Boolean);
if (MCP_OK.some((n) => tool.startsWith(`mcp__${n}__`) && tool.length > `mcp__${n}__`.length)) process.exit(0);

const scope = turnScope();

if (FILE_TOOLS.has(tool)) {
  const d = fileDecision(tool, input.tool_input, { cwd: input.cwd, dirs: scope.dirs, files: scope.files });
  if (d) deny(d.reason);
  process.exit(0);
}

if (tool !== "Bash") {
  if (!SAFE.has(tool)) deny(`muro: lo strumento ${tool} non è disponibile nelle chat di gruppo.`);
  process.exit(0);
}

// Bash: il comando lo esegue il ponte, nel profilo del Bash (claude, già nel suo sandbox, non ne apre un secondo). Qui
// si riscrive la chiamata verso il client del ponte, col comando e la cartella corrente in base64.
const params = input.tool_input;
if (typeof params?.command !== "string") {
  deny("muro: comando Bash senza testo.");
  process.exit(0);
}
if (!scope.work) {
  deny("muro: questo turno non ha una cartella di lavoro.");
  process.exit(0);
}
const hit = blockedCommand(params.command);
if (hit) {
  deny(`muro: \`${hit}\` non è disponibile nelle chat di gruppo.`);
  process.exit(0);
}
let base;
try {
  base = new URL(bridge);
  if (base.hostname !== "127.0.0.1" || !/^\d+$/.test(base.port)) throw new Error("indirizzo non locale");
} catch (e) {
  deny(`muro: Bash chiuso perché il ponte del turno non è pronto (${String(e.message).slice(0, 120)}).`);
  process.exit(0);
}
// il prompt dell'ospite può citare il binario vero col percorso intero: nel sandbox non si esegue. Lo si riporta allo shim
let cmd = params.command;
const realBin = process.env.JARVIS_CHANNELS_BIN || "";
if (realBin) for (const q of [`"${realBin}"`, `'${realBin}'`, realBin.replaceAll(" ", "\\ ")]) cmd = cmd.split(q).join("jarvis-channels");
const b64 = (t) => Buffer.from(String(t ?? ""), "utf8").toString("base64");
const client = path.join(path.dirname(fileURLToPath(import.meta.url)), "run-client.mjs");
const q = (t) => `'${String(t).replace(/'/g, "'\\''")}'`;
const command = `${q(process.execPath)} ${q(client)} ${q(bridge)} ${b64(cmd)} ${b64(input.cwd || scope.work)}`;
out({ permissionDecision: "allow", updatedInput: { ...params, command } });
