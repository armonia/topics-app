// Il ponte per i turni murati: vive fuori dai sandbox quanto il turno e ci passano le cose che dal muro non si possono
// fare da sole.
//  - i comandi Bash dell'ospite: claude gira nel suo sandbox (`claudeProfile`), e macOS non apre un secondo sandbox dentro
//    il primo; il comando lo esegue il ponte (`/run`), nel profilo del Bash, con un ambiente intero a elenco;
//  - git e gh (broker.mjs): il token di gh resta qui fuori, e vale solo per i repo del gruppo;
//  - `jarvis-channels send`: la chat la fissa il motore all'avvio del ponte (JARVIS_TURN_*), non l'ospite.
//    Prima il sandbox apriva tutta la cartella di stato perché `send` scrivesse nel database: un ospite poteva
//    leggere la sessione WhatsApp, scrivere jobs.json e mandare messaggi a qualunque chat (03/11).
// Scrive i due profili del turno (claude e Bash), stampa il suo indirizzo e quello del proxy di claude, e vive finché il
// sorvegliante tiene aperto stdin.
// Uso: node bridge.mjs <cartella-di-stato>   (il resto dall'ambiente che fissa il motore)
import { execFile, execFileSync, spawn } from "node:child_process";
import { appendFileSync, chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { makeAcme } from "./quadra.mjs";
import { startEgress } from "./egress.mjs";
import { startBroker, repoName } from "./broker.mjs";
import { MKTEMP_SHIM, claudeProfile, copyInside, ghProfile, guestRun, seatbeltProfile, turnScope } from "./guest-policy.mjs";

// il percorso vero: i profili di sandbox confrontano percorsi risolti (/var → /private/var)
const home = realpathSync.native(process.argv[2]);
// cartelle e allegati del turno, fissati dal motore: comandi e `send --file` solo da lì
const scope = turnScope();
const env = process.env;
// gli shim del muro (jc, gh, quadra, mktemp): l'unica cartella fuori da quelle del gruppo che il sandbox del Bash legge
const SHIM_DIR = path.join(home, "guest-bin");
const dir = path.join(home, "gh");
mkdirSync(dir, { recursive: true, mode: 0o700 });
const log = path.join(home, "wall.log");
const note = (k, t, w) => appendFileSync(log, `${new Date().toISOString()}\t${k}\t${t}\t${w}\n`);
const writeIfChanged = (file, text, mode = 0o755) => {
  let same = false;
  try { same = readFileSync(file, "utf8") === text; } catch { /* nuovo */ }
  if (!same) {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, text, { mode });
    chmodSync(tmp, mode);
    execFileSync("/bin/mv", ["-f", tmp, file]);
  }
};

// I repo GitHub del turno: l'origin di ogni cartella delle `paths` che è un repo. Le `paths` nei profili del turno sono
// di sola lettura, quindi qui c'è ciò che ha messo il proprietario, non l'ospite.
function readHomes(dirs) {
  const out = {};
  for (const d of dirs) {
    try {
      const g = path.join(d, ".git");
      const c = path.join(g, "config");
      if (!lstatSync(g).isDirectory() || !lstatSync(c).isFile()) continue;
      const text = readFileSync(c, "utf8");
      const sec = text.split(/^\[/m).find((x) => /^remote\s+"origin"\]/.test(x));
      const url = sec?.match(/^\s*url\s*=\s*(.+)$/m)?.[1];
      const repo = repoName(url);
      if (repo) out[d] = repo;
    } catch { /* non è un repo */ }
  }
  return out;
}
const homes = readHomes(scope.dirs.slice(1));

const ghSb = path.join(dir, `gh-${process.pid}.sb`);
writeFileSync(ghSb, ghProfile({ dirs: scope.dirs, state: dir }), { mode: 0o600 });
const broker = await startBroker({ ghProfile: ghSb, stateDir: dir, note, dirs: scope.dirs, homes, branchesFile: path.join(home, "guest-branches.json") });

const SHIM = `#!/bin/sh
# jarvis-channels nei turni di gruppo: c'è solo \`send\`, verso la chat del turno, e lo esegue il ponte
# fuori dal sandbox. Fuori dal sandbox questo shim non è nel PATH.
case "$1" in send|invia|s) ;; *) echo "muro: nelle chat di gruppo c'è solo \\\`jc s\\\`" >&2; exit 2 ;; esac
shift
[ -n "$JC_SEND" ] || { echo "muro: ponte non disponibile" >&2; exit 1; }
d=$(/usr/bin/mktemp -d "\${TMPDIR:-/tmp}/jc-send.XXXXXX") || exit 1
file=""; sep=""; : > "$d/t"
while [ $# -gt 0 ]; do
  case "$1" in
    --file) file="$2"; shift 2 ;;
    --file=*) file="\${1#--file=}"; shift ;;
    --turn|--turno|-t) shift 2 ;;
    *) printf '%s%s' "$sep" "$1" >> "$d/t"; sep=" "; shift ;;
  esac
done
[ -s "$d/t" ] || [ -n "$file" ] || /bin/cat > "$d/t"
case "$file" in ""|/*) ;; *) file="$(pwd -P)/$file" ;; esac
/usr/bin/curl -sS --noproxy "*" -o "$d/b" -D "$d/h" --data-urlencode "file=$file" --data-urlencode "text@$d/t" "$JC_SEND/send" || { /bin/rm -rf "$d"; exit 1; }
/bin/cat "$d/b"
code=$(/usr/bin/sed -n 's/^[Xx]-[Ee]xit: *\\([0-9]*\\).*/\\1/p' "$d/h")
/bin/rm -rf "$d"
exit "\${code:-1}"
`;
mkdirSync(SHIM_DIR, { recursive: true });
// `jc` è il nome corto che usano i prompt (06/11), `jarvis-channels` resta per le sessioni già avviate
for (const n of ["jarvis-channels", "jc"]) writeIfChanged(path.join(SHIM_DIR, n), SHIM);

// `quadra` nel muro: chiede al ponte uno strumento di Acme; per chi lo decide il ponte (mittente del turno).
const QUADRA_SHIM = `#!/bin/sh
# quadra catalogo              gli strumenti che la persona che ti scrive ha in Acme
# quadra <strumento> ['{json}']  esegue uno strumento come quella persona
[ -n "$JC_SEND" ] || { echo "muro: ponte non disponibile" >&2; exit 1; }
case "$1" in
  ""|-h|--help) /usr/bin/sed -n 2,3p "$0" | /usr/bin/cut -c3-; exit 2 ;;
  catalogo|catalog) body='{"op":"catalog"}' ;;
  *) args="$2"; [ -n "$args" ] || args='{}'; body=$(printf '{"op":"tool","name":"%s","args":%s}' "$1" "$args") ;;
esac
d=$(/usr/bin/mktemp -d "\${TMPDIR:-/tmp}/jc-quadra.XXXXXX") || exit 1
/usr/bin/curl -sS --noproxy "*" -o "$d/b" -D "$d/h" -H "content-type: application/json" --data-binary "$body" "$JC_SEND/quadra" || { /bin/rm -rf "$d"; exit 1; }
/bin/cat "$d/b"
code=$(/usr/bin/sed -n 's/^[Xx]-[Ee]xit: *\\([0-9]*\\).*/\\1/p' "$d/h")
/bin/rm -rf "$d"
exit "\${code:-1}"
`;
writeIfChanged(path.join(SHIM_DIR, "quadra"), QUADRA_SHIM);

// gh nel muro: lo esegue il broker con il token che il sandbox non vede (con la cartella temporanea del turno: /tmp nel
// muro non si scrive)
const GH_SHIM = `#!/bin/sh
[ -n "$GG_BROKER" ] || { echo "muro: broker non disponibile" >&2; exit 1; }
d=$(/usr/bin/mktemp -d "\${TMPDIR:-/tmp}/gg-gh.XXXXXX") || exit 1
{ printf '%s\\0' "$(pwd -P)"; for a in "$@"; do printf '%s\\0' "$a"; done; } |
  /usr/bin/curl -sS --noproxy "*" -o "$d/b" -D "$d/h" --data-binary @- "$GG_BROKER/gh" || { /bin/rm -rf "$d"; exit 1; }
/bin/cat "$d/b"
code=$(/usr/bin/sed -n 's/^[Xx]-[Ee]xit: *\\([0-9]*\\).*/\\1/p' "$d/h")
/bin/rm -rf "$d"
exit "\${code:-1}"
`;
writeIfChanged(path.join(SHIM_DIR, "gh"), GH_SHIM);
writeIfChanged(path.join(SHIM_DIR, "mktemp"), MKTEMP_SHIM);

const turn = { JARVIS_TURN_ID: "", JARVIS_TURN_CHANNEL: "", JARVIS_TURN_CHAT: "", JARVIS_TURN_THREAD: "" };
for (const k of Object.keys(turn)) turn[k] = process.env[k] || "";
const bin = process.env.JARVIS_CHANNELS_BIN || "jarvis-channels";
// Il segreto del caller sta nel Portachiavi e lo legge solo il ponte, una volta per turno, alla prima chiamata.
let quadraKey;
const quadraSecret = () => {
  if (quadraKey === undefined) {
    try {
      quadraKey = execFileSync("/usr/bin/security", ["find-generic-password", "-s", "quadra", "-a", "agent-caller-jarvis", "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
    } catch {
      quadraKey = null;
    }
  }
  return quadraKey;
};
const quadra = makeAcme({
  base: process.env.JARVIS_QUADRA_URL || "",
  secret: quadraSecret,
  turn: { channel: process.env.JARVIS_TURN_CHANNEL || "", sender: process.env.JARVIS_TURN_SENDER || "", chatType: process.env.JARVIS_TURN_TYPE || "" },
});

const reply = (res, code, body) => {
  res.writeHead(200, { "x-exit": String(code), "content-type": "text/plain; charset=utf-8" });
  res.end(body);
};
// il segreto nel percorso: un ospite non usa il ponte di un altro gruppo provando le porte di 127.0.0.1
const secret = randomBytes(16).toString("hex");
function quadraRoute(req, res) {
  let raw = "";
  req.setEncoding("utf8");
  req.on("data", (c) => { raw += c; if (raw.length > 64 * 1024) req.destroy(); });
  req.on("end", async () => {
    let body;
    try { body = JSON.parse(raw); } catch { return reply(res, 2, "quadra: argomenti non in JSON\n"); }
    try {
      const r = await quadra(body);
      note("quadra", turn.JARVIS_TURN_CHAT, `${body?.op ?? "?"} ${body?.name ?? ""} → ${r.code}`);
      reply(res, r.code, r.body);
    } catch (e) {
      note("quadra", turn.JARVIS_TURN_CHAT, `errore ${e?.name ?? ""}`);
      reply(res, 1, "quadra: Acme non raggiungibile\n");
    }
  });
}
// I comandi Bash dell'ospite: sandbox-exec col profilo del Bash (scritto qui sotto, con le porte), un gruppo di processi
// a sé, uscita e errori nella risposta, l'esito in coda (trailer x-exit). Chi chiama che chiude la connessione ferma il
// comando; a fine turno si fermano tutti, e il sorvegliante ritrova anche quelli staccati (`reap_sandboxed`).
// i gruppi di tutti i comandi del turno: ciò che un comando lascia in background (un server di prova) vive fino alla fine
// del turno, come in un terminale, e lì si ferma
const groups = new Set();
const killGroup = (pid) => { try { process.kill(-pid, "SIGKILL"); } catch { /* già finito */ } };
let bashProfile = "";
function runRoute(req, res) {
  let raw = "";
  req.setEncoding("utf8");
  req.on("data", (c) => { raw += c; if (raw.length > 4 << 20) req.destroy(); });
  req.on("end", () => {
    let body;
    try { body = JSON.parse(raw); } catch { return reply(res, 2, "muro: comando non leggibile\n"); }
    if (typeof body?.cmd !== "string" || !scope.work) return reply(res, 2, "muro: comando senza testo o turno senza cartella\n");
    const r = guestRun(body.cmd, { profilePath: bashProfile, broker: broker.url, send: sendUrl, proxy: egress.url, work: scope.work, bin: SHIM_DIR, dirs: scope.dirs, cwd: body.cwd });
    const p = spawn(r.file, r.args, { cwd: r.cwd, env: r.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    if (p.pid) groups.add(p.pid);
    res.writeHead(200, { "content-type": "application/octet-stream", trailer: "x-exit" });
    let done = false;
    p.stdout.on("data", (c) => { if (!done) res.write(c); });
    p.stderr.on("data", (c) => { if (!done) res.write(c); });
    res.on("close", () => { if (!done && p.pid) killGroup(p.pid); });
    p.on("error", (e) => { res.write(`muro: ${e.message}\n`); });
    // l'esito quando il comando esce: un processo lasciato in background che tiene aperta l'uscita (un server, un
    // demone) non deve tenere fermo claude, come in un terminale. Ciò che scrive dopo si perde
    const finish = (code, sig) => {
      if (done) return;
      done = true;
      res.addTrailers({ "x-exit": String(code ?? (sig ? 128 + 9 : 1)) });
      res.end();
    };
    p.on("close", finish);
    p.on("exit", (code, sig) => setTimeout(() => finish(code, sig), 300));
  });
}

const sender = createServer((req, res) => {
  if (req.method === "POST" && req.url === `/${secret}/quadra`) return quadraRoute(req, res);
  if (req.method === "POST" && req.url === `/${secret}/run`) return runRoute(req, res);
  if (req.method !== "POST" || req.url !== `/${secret}/send`) return reply(res, 2, "muro: richiesta sconosciuta\n");
  let raw = "";
  req.setEncoding("utf8");
  req.on("data", (c) => { raw += c; if (raw.length > 1 << 20) req.destroy(); });
  req.on("end", () => {
    const q = new URLSearchParams(raw);
    const text = (q.get("text") || "").replace(/\n+$/, "");
    let file = q.get("file") || "";
    if (!turn.JARVIS_TURN_CHAT) return reply(res, 2, "send: si usa solo dentro un turno\n");
    if (file) {
      // la coda legge il file più tardi: si manda una copia fatta adesso, dal file controllato (vedi `copyInside`)
      const c = copyInside(file, scope, path.join(home, "media", "muro"));
      if (c.error) return reply(res, 2, `${c.error}\n`);
      file = c.copy;
    }
    if (!text.trim() && !file) return reply(res, 2, "send: niente da mandare\n");
    // le righe `MEDIA:` del testo restano testo: la coda non le allega per i turni murati (`turn::origin_walled`)
    const args = ["send", ...(file ? ["--file", file] : []), ...(text ? [text] : [])];
    execFile(bin, args, { env: { ...process.env, ...turn }, timeout: 30_000 }, (err, stdout, stderr) => {
      note("send", turn.JARVIS_TURN_CHAT, err ? `errore ${err.code ?? ""}` : "ok");
      reply(res, err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout + stderr);
    });
  });
});
await new Promise((r) => sender.listen(0, "127.0.0.1", r));
const sendUrl = `http://127.0.0.1:${sender.address().port}/${secret}`;
// la rete del Bash esce solo da qui, verso i domini che il motore passa in JARVIS_EGRESS_ALLOW
const egress = await startEgress({ list: (env.JARVIS_EGRESS_ALLOW || "").split(","), note: (k, h, w) => note(k, turn.JARVIS_TURN_CHAT, `${h} ${w}`) });
// quella di claude (WebFetch, server MCP remoti) da un proxy suo, verso i soli indirizzi pubblici
const claudeEgress = await startEgress({ publicOnly: true, note: (k, h, w) => note(k, turn.JARVIS_TURN_CHAT, `claude ${h} ${w}`) });
const portOf = (u) => new URL(u).port;
const mark = env.JARVIS_SANDBOX_MARK || "";
bashProfile = path.join(home, `wall-${sender.address().port}.sb`);
// il segno che il profilo è vivo: `sweep_wall_profiles` del motore toglie solo i profili senza
const liveFile = path.join(dir, `send-${sender.address().port}.url`);
writeFileSync(liveFile, sendUrl, { mode: 0o600 });
writeFileSync(bashProfile, seatbeltProfile({ dirs: scope.dirs, files: scope.files, bin: SHIM_DIR, ports: [portOf(broker.url), sender.address().port, portOf(egress.url)], mark }), { mode: 0o600 });
// il profilo di claude: le sue porte sono il proxy degli account, questo ponte (per i comandi) e il suo proxy
if (env.JARVIS_CLAUDE_PROFILE) {
  writeFileSync(env.JARVIS_CLAUDE_PROFILE, claudeProfile({
    dirs: scope.dirs, files: scope.files, own: [env.JARVIS_CLAUDE_OWN], exec: [env.JARVIS_CLAUDE_EXEC].filter(Boolean),
    read: [env.JARVIS_CLAUDE_READ].filter(Boolean), ports: [env.JARVIS_ACCOUNTS_PORT, sender.address().port, portOf(claudeEgress.url)].filter(Boolean), mark,
    run: path.dirname(env.JARVIS_CLAUDE_PROFILE),
  }), { mode: 0o600 });
}

// una riga: l'indirizzo del ponte (prende il posto di BRIDGE_URL) e il proxy di claude (di BRIDGE_PROXY)
process.stdout.write(`${sendUrl} ${claudeEgress.url}\n`);
process.stdin.resume();
process.stdin.on("end", () => {
  for (const pid of groups) killGroup(pid);
  rmSync(bashProfile, { force: true });
  rmSync(liveFile, { force: true });
  rmSync(ghSb, { force: true });
  egress.close();
  claudeEgress.close();
  broker.close();
  sender.close();
  process.exit(0);
});
