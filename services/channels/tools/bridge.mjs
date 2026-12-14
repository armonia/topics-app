// Il ponte per i turni di gruppo: vive fuori dal sandbox quanto il turno e ci passano le due cose che dal muro
// non si possono fare da sole.
//  - git e gh, lo stesso broker di group-guard: il token di gh resta qui fuori.
//  - `jarvis-channels send`: la chat la fissa il motore all'avvio del ponte (JARVIS_TURN_*), non l'ospite.
//    Prima il sandbox apriva tutta la cartella di stato perché `send` scrivesse nel database: un ospite poteva
//    leggere la sessione WhatsApp, scrivere jobs.json e mandare messaggi a qualunque chat (03/11).
// Stampa l'indirizzo del broker e vive finché il motore tiene aperto stdin.
// Uso: node bridge.mjs <cartella-di-group-guard> <cartella-di-stato>
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { makeAcme } from "./quadra.mjs";
import { startEgress } from "./egress.mjs";

const [guard, home] = process.argv.slice(2);
const { startBroker } = await import(path.join(guard, "broker.js"));
const { seatbeltProfile, readDenied, SHIM_DIR } = await import(path.join(guard, "policy.js"));
const dir = path.join(home, "gh");
const profile = path.join(home, "gh.sb");
mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(profile, seatbeltProfile([dir]));
const log = path.join(home, "wall.log");
const note = (k, t, w) => appendFileSync(log, `${new Date().toISOString()}\t${k}\t${t}\t${w}\n`);
// the folders of the turn, fixed by the engine: git and gh with the owner's token reach only the repos checked out there
// (an older group-guard ignores the option and keeps ~/Projects)
const guestDirs = (process.env.JARVIS_GUEST_DIRS || "").split("\n").filter(Boolean);
const broker = await startBroker({ ghProfile: profile, stateDir: dir, note, dirs: guestDirs });

const SHIM = `#!/bin/sh
# jarvis-channels nei turni di gruppo: c'è solo \`send\`, verso la chat del turno, e lo esegue il ponte
# fuori dal sandbox. Fuori dal sandbox questo shim non è nel PATH.
case "$1" in send|invia|s) ;; *) echo "muro: nelle chat di gruppo c'è solo \\\`jc s\\\`" >&2; exit 2 ;; esac
shift
[ -n "$JC_SEND" ] || { echo "muro: ponte non disponibile" >&2; exit 1; }
d=$(/usr/bin/mktemp -d /tmp/jc-send.XXXXXX) || exit 1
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
for (const n of ["jarvis-channels", "jc"]) {
  writeFileSync(path.join(SHIM_DIR, n), SHIM);
  chmodSync(path.join(SHIM_DIR, n), 0o755);
}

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
d=$(/usr/bin/mktemp -d /tmp/jc-quadra.XXXXXX) || exit 1
/usr/bin/curl -sS --noproxy "*" -o "$d/b" -D "$d/h" -H "content-type: application/json" --data-binary "$body" "$JC_SEND/quadra" || { /bin/rm -rf "$d"; exit 1; }
/bin/cat "$d/b"
code=$(/usr/bin/sed -n 's/^[Xx]-[Ee]xit: *\\([0-9]*\\).*/\\1/p' "$d/h")
/bin/rm -rf "$d"
exit "\${code:-1}"
`;
writeFileSync(path.join(SHIM_DIR, "quadra"), QUADRA_SHIM);
chmodSync(path.join(SHIM_DIR, "quadra"), 0o755);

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
const sender = createServer((req, res) => {
  if (req.method === "POST" && req.url === `/${secret}/quadra`) return quadraRoute(req, res);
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
      if (!existsSync(file)) return reply(res, 2, `send: ${file} non esiste\n`);
      file = realpathSync(file);
      if (readDenied(file)) return reply(res, 2, `muro: ${file} è fuori portata nelle chat di gruppo.\n`);
      // la coda legge il file più tardi: si manda una copia fatta adesso, o l'ospite potrebbe sostituirlo
      // con un collegamento a whatsapp.db fra il controllo e l'invio
      const out = path.join(home, "media", "muro");
      mkdirSync(out, { recursive: true, mode: 0o700 });
      const copy = path.join(out, `${Date.now()}-${randomBytes(4).toString("hex")}${path.extname(file)}`);
      copyFileSync(file, copy);
      file = copy;
    }
    if (!text.trim() && !file) return reply(res, 2, "send: niente da mandare\n");
    const args = ["send", ...(file ? ["--file", file] : []), ...(text ? [text] : [])];
    execFile(bin, args, { env: { ...process.env, ...turn }, timeout: 30_000 }, (err, stdout, stderr) => {
      note("send", turn.JARVIS_TURN_CHAT, err ? `errore ${err.code ?? ""}` : "ok");
      reply(res, err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout + stderr);
    });
  });
});
await new Promise((r) => sender.listen(0, "127.0.0.1", r));
// wall.mjs conosce solo l'indirizzo del broker: da quello ritrova il ponte di invio di questo turno
const sendFile = path.join(dir, `send-${new URL(broker.url).port}.url`);
writeFileSync(sendFile, `http://127.0.0.1:${sender.address().port}/${secret}`, { mode: 0o600 });
// la rete del sandbox esce solo da qui, verso i domini che il motore passa in JARVIS_EGRESS_ALLOW
const egress = await startEgress({ list: (process.env.JARVIS_EGRESS_ALLOW || "").split(","), note: (k, h, w) => note(k, turn.JARVIS_TURN_CHAT, `${h} ${w}`) });
const proxyFile = path.join(dir, `proxy-${new URL(broker.url).port}.url`);
writeFileSync(proxyFile, egress.url, { mode: 0o600 });

process.stdout.write(broker.url + "\n");
process.stdin.resume();
process.stdin.on("end", () => {
  rmSync(sendFile, { force: true });
  rmSync(proxyFile, { force: true });
  // il profilo stretto che wall.mjs ha scritto per questo turno (vedi `sweep_wall_profiles`, che prende quelli rimasti)
  rmSync(path.join(home, `wall-${new URL(broker.url).port}.sb`), { force: true });
  egress.close();
  broker.close();
  sender.close();
  process.exit(0);
});
