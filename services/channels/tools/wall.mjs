#!/usr/bin/env node
// Hook PreToolUse di Claude Code per i turni di gruppo degli ospiti: le stesse regole di group-guard,
// dalla stessa fonte (policy.js), senza copiarle. Blocca i file fuori portata e chiude Bash in sandbox-exec.
//   wall.mjs <policy.js> <profilo.sb> [ponte]
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import path from "node:path";

const [policyPath, profilePath, broker] = process.argv.slice(2);
const { decide } = await import(policyPath);

// nomi degli strumenti di Claude Code → nomi che policy.js conosce
const NAMES = { Bash: "bash", Read: "read", Write: "write", Edit: "edit", MultiEdit: "multi_edit", NotebookEdit: "notebook_edit", Grep: "grep", Glob: "glob", LS: "ls" };
// Strumenti che non toccano file né shell fuori dal muro. Tutto il resto si nega: il 03/11 Monitor
// eseguiva comandi di shell senza sandbox-exec, perché il muro lasciava passare i nomi che non conosceva.
const SAFE = new Set(["WebSearch", "Skill", "TodoWrite", "Agent", "Task", "BashOutput", "TaskOutput", "KillShell", "TaskStop"]);

const input = JSON.parse(readFileSync(0, "utf8"));
const out = (o) => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...o } }));
const deny = (reason) => out({ permissionDecision: "deny", permissionDecisionReason: reason });
const tool = input.tool_name;
const name = NAMES[tool];

// WebFetch gira nel processo di claude, fuori dal sandbox: senza questo controllo l'ospite leggerebbe
// 127.0.0.1 (gateway MCP, hub, docs-index, Beeper) e la rete di casa. Si ammettono solo nomi e indirizzi pubblici.
const PRIVATE = new BlockList();
for (const [o, n] of [[[0, 0, 0, 0], 8], [[10, 0, 0, 0], 8], [[100, 64, 0, 0], 10], [[127, 0, 0, 0], 8], [[169, 254, 0, 0], 16], [[172, 16, 0, 0], 12], [[192, 168, 0, 0], 16], [[224, 0, 0, 0], 4]]) PRIVATE.addSubnet(o.join("."), n, "ipv4");
const PRIVATE_SUFFIX = [".local", ".localhost", ".internal", ".lan", ".home.arpa", ".ts.net"];

// IPv6: si ammette solo l'unicast globale 2000::/3. Fuori restano loopback, privati, link-local, le forme che
// portano dentro un IPv4 (::ffff:a.b.c.d, ::ffff:0:a.b.c.d, ::a.b.c.d, 64:ff9b::/96) e, dentro 2000::/3, 6to4 (2002::/16)
// e Teredo (2001::/32), che incapsulano un IPv4 qualsiasi: un elenco di divieti ne dimenticherebbe una forma.
function isPrivateAddress(addr) {
  const fam = isIP(addr);
  if (fam === 4) return PRIVATE.check(addr, "ipv4");
  if (fam !== 6) return true;
  const first = parseInt(addr.split(":")[0] || "0", 16);
  const second = parseInt(addr.split(":")[1] || "0", 16);
  if (!(first >= 0x2000 && first <= 0x3fff)) return true;
  return first === 0x2002 || (first === 0x2001 && second === 0);
}
// null = si può andare; altrimenti il motivo
async function webfetchDenied(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return "l'indirizzo non è valido"; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "solo indirizzi http o https";
  const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (isIP(host)) return isPrivateAddress(host) ? "indirizzo locale o privato" : null;
  if (!host.includes(".") || /^[\d.]+$/.test(host) || PRIVATE_SUFFIX.some((s) => host.endsWith(s))) return "nome di rete locale";
  let addrs;
  try {
    addrs = await Promise.race([lookup(host, { all: true }), new Promise((_, ko) => setTimeout(() => ko(new Error("timeout")), 4000))]);
  } catch { return "il nome non si risolve"; }
  return !addrs.length || addrs.some((a) => isPrivateAddress(a.address)) ? "il nome porta a un indirizzo locale o privato" : null;
}

if (tool === "WebFetch") {
  const why = await webfetchDenied(input.tool_input?.url);
  if (why) deny(`muro: WebFetch solo verso siti pubblici (${why}).`);
  process.exit(0);
}

if (!name) {
  if (!SAFE.has(tool)) deny(`muro: lo strumento ${tool} non è disponibile nelle chat di gruppo.`);
  process.exit(0);
}

// Gli allegati del turno stanno in <stato>/media/in, sotto Application Support che il muro nega:
// senza questa eccezione l'ospite non vedeva le immagini che gli mandano. Solo Read, così la cartella non si elenca.
if (tool === "Read" && typeof input.tool_input?.file_path === "string") {
  const real = (p) => (existsSync(p) ? realpathSync(p) : path.resolve(p));
  const media = real(path.join(path.dirname(profilePath), "media", "in"));
  if (real(input.tool_input.file_path).startsWith(media + path.sep)) process.exit(0);
}

// Rete del sandbox: il profilo di base non esce da nessuna parte, e per questa chiamata si aprono solo le tre porte
// del turno su 127.0.0.1 (broker git, ponte di invio, proxy dei domini). Nessun socket unix: git, npm, node, python
// e curl passano tutti da quelle porte (provato con sandbox-exec), e gli agenti del proprietario hanno socket unix aperti.
const NET_OK = new Set(['(deny network-outbound)', '(deny network-outbound (literal "/private/var/run/mDNSResponder"))']);
const NET_DROP = new Set(['(allow network-outbound (remote ip "localhost:*"))', '(allow network-outbound (remote unix-socket))']);
function tightProfile(base, ports, brokerPort) {
  const lines = [];
  for (const l of readFileSync(base, "utf8").split("\n")) {
    const t = l.trim();
    if (NET_DROP.has(t)) continue;
    if (/network|unix-socket|remote/.test(t) && !NET_OK.has(t)) throw new Error(`riga di rete inattesa nel profilo: ${t.slice(0, 60)}`);
    lines.push(l);
  }
  const text = lines.join("\n").replace(/\n*$/, "\n");
  if (!text.includes("(deny network-outbound)\n")) throw new Error("il profilo non chiude la rete");
  const home = path.dirname(base);
  const out = text + ports.map((p) => `(allow network-outbound (remote ip "localhost:${p}"))\n`).join("") + deviceRules() + reapRules(home, brokerPort);
  const file = path.join(home, `wall-${brokerPort}.sb`);
  // già scritto identico da una chiamata precedente dello stesso turno: niente da fare
  if (!(existsSync(file) && readFileSync(file, "utf8") === out)) {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, out, { mode: 0o600 });
    renameSync(tmp, file);
  }
  return file;
}
// Devices: the base profile allows them all, and on 14/12 a guest read and wrote another terminal of the Mac
// (/dev/ttys*), where the owner's shells and agents run. Only the harmless ones stay open; /dev/fd/* are descriptors the
// command already holds. In seatbelt the last matching rule wins, so these lines go at the end.
const DEVICES_OPEN = ["/dev/null", "/dev/zero", "/dev/random", "/dev/urandom", "/dev/tty", "/dev/dtracehelper", "/dev/autofs_nowait"];
function deviceRules() {
  const lit = DEVICES_OPEN.map((d) => `(literal "${d}")`).join(" ");
  return [
    '(deny file-read* file-write* file-ioctl (subpath "/dev"))',
    '(allow file-read-metadata (subpath "/dev"))',
    `(allow file-read* file-write* ${lit} (regex #"^/dev/fd/"))`,
    '(allow file-ioctl (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/"))',
  ].join("\n") + "\n";
}

// The two files by which the service finds, at the end of the turn, the processes still running in this sandbox
// (wall_reap.rs): this profile alone reads the mark and not the decoy. They must exist, and live in the state folder,
// which the guest can neither read nor write.
function reapRules(home, port) {
  const mark = path.join(home, `wall-${port}.mark`);
  const decoy = path.join(home, `wall-${port}.decoy`);
  for (const f of [mark, decoy]) if (!existsSync(f)) writeFileSync(f, "", { mode: 0o600 });
  return `(allow file-read-data (literal ${JSON.stringify(mark)}))\n(deny file-read-data (literal ${JSON.stringify(decoy)}))\n`;
}

// The environment of the walled Bash: only these variables cross into the sandbox (`env -i`), the rest of what claude
// has stays out. On 14/12 the guest's Bash had CLAUDE_CODE_MESSAGING_TOKEN, SSH_AUTH_SOCK and every variable of the
// service. Bridge, broker and proxy variables are exported inside the command itself, after this.
// git gets an empty global configuration and a neutral identity: a guest's commit is not the owner's, and
// `git config user.name` does not answer with the owner's name.
const ENV_KEEP = ['PATH="$PATH"', 'HOME="$HOME"', 'USER="$USER"', 'LOGNAME="$LOGNAME"', 'SHELL="$SHELL"',
  '${LANG+"LANG=$LANG"}', '${LC_ALL+"LC_ALL=$LC_ALL"}', '${LC_CTYPE+"LC_CTYPE=$LC_CTYPE"}',
  "GIT_CONFIG_GLOBAL=/dev/null", "GIT_AUTHOR_NAME=Guest", "GIT_AUTHOR_EMAIL=guest@localhost", "GIT_COMMITTER_NAME=Guest", "GIT_COMMITTER_EMAIL=guest@localhost"];
const SANDBOX_EXEC = "/usr/bin/sandbox-exec -f ";
// null if the command does not have exactly one sandbox-exec to put the clean environment in front of
function withCleanEnv(command) {
  const parts = command.split(SANDBOX_EXEC);
  return parts.length === 2 ? `${parts[0]}/usr/bin/env -i ${ENV_KEEP.join(" ")} ${SANDBOX_EXEC}${parts[1]}` : null;
}

const portOf = (f) => {
  const u = new URL(readFileSync(f, "utf8").trim());
  if (u.hostname !== "127.0.0.1" || !/^\d+$/.test(u.port)) throw new Error("indirizzo non locale");
  return u.port;
};

// `jarvis-channels send` nel muro è lo shim del ponte (bridge.mjs): l'indirizzo di invio di questo turno
// lo scrive il ponte accanto a quello del broker, e qui entra nel comando prima del sandbox.
let params = input.tool_input;
let sandboxProfile = profilePath;
if (tool === "Bash" && typeof params?.command === "string") {
  if (!broker) {
    deny("muro: Bash senza il ponte del turno non è disponibile.");
    process.exit(0);
  }
  const gh = path.join(path.dirname(profilePath), "gh");
  const bp = new URL(broker).port;
  const sendFile = path.join(gh, `send-${bp}.url`);
  const proxyFile = path.join(gh, `proxy-${bp}.url`);
  try {
    if (!/^\d+$/.test(bp)) throw new Error("broker senza porta");
    sandboxProfile = tightProfile(profilePath, [bp, portOf(sendFile), portOf(proxyFile)], bp);
  } catch (e) {
    deny(`muro: Bash chiuso perché la rete del turno non è pronta (${String(e.message).slice(0, 120)}).`);
    process.exit(0);
  }
  // il prompt dell'ospite cita il binario vero col percorso intero: nel sandbox quello apre channels.sqlite e muore
  // («unable to open database file», 04/11, tre risposte perse nel canale Acme). Lo riportiamo allo shim nel PATH.
  const realBin = path.join(path.dirname(profilePath), "jarvis-channels");
  let cmd = params.command;
  for (const q of [`"${realBin}"`, `'${realBin}'`, realBin.replaceAll(" ", "\\ ")]) cmd = cmd.split(q).join("jarvis-channels");
  if (cmd !== params.command) params = { ...params, command: cmd };
  params = { ...params, command: `export JC_SEND='${readFileSync(sendFile, "utf8").trim()}'\n${params.command}` };
  // la rete del sandbox esce solo dal proxy del ponte (egress.mjs); 127.0.0.1 resta diretto per broker e ponte
  const u = readFileSync(proxyFile, "utf8").trim();
  const env = `export HTTPS_PROXY='${u}' HTTP_PROXY='${u}' https_proxy='${u}' http_proxy='${u}' ALL_PROXY='${u}' NO_PROXY='127.0.0.1,localhost' no_proxy='127.0.0.1,localhost' NODE_USE_ENV_PROXY=1`;
  params = { ...params, command: `${env}\n${params.command}` };
}

const d = decide(name, params, { cwd: input.cwd, profilePath: sandboxProfile, broker: broker || undefined });
if (!d) process.exit(0);
if (d.block) {
  deny(d.reason);
  process.exit(0);
}
let updated = d.params;
if (tool === "Bash") {
  const command = typeof updated?.command === "string" ? withCleanEnv(updated.command) : null;
  if (!command) {
    deny("muro: Bash chiuso perché il comando murato non ha la forma attesa.");
    process.exit(0);
  }
  updated = { ...updated, command };
}
out({ permissionDecision: "allow", updatedInput: updated });
