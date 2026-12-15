// Il muro degli ospiti a elenco di cartelle PERMESSE: un turno murato legge e scrive solo nelle cartelle del suo gruppo
// (la cartella di lavoro che il motore crea per la chat, più le `paths` della regola) e legge gli allegati del suo turno.
// Fino al 13/12 il muro era un elenco di cartelle VIETATE (group-guard/policy.js): tutto ciò che l'elenco dimenticava
// restava aperto, dalla radice della home a ~/Projects intero per qualunque gruppo.
// Due strade, la stessa regola:
//   - gli strumenti di file di Claude Code (Read, Write, Edit, MultiEdit, NotebookEdit, Glob, Grep, LS): `fileDecision`,
//     chiamata da wall.mjs prima dello strumento, sul percorso risolto (realpath);
//   - Bash: gira in sandbox-exec col profilo di `seatbeltProfile`, che nega lettura e scrittura di default e apre solo
//     i percorsi di sistema per eseguire i programmi e le cartelle del gruppo. Seatbelt controlla il percorso vero del
//     file aperto, quindi un collegamento che porta fuori resta negato.
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";

const HOME = process.env.HOME || "";

// Homebrew: programmi e librerie, mai `var` (i dati dei database locali, es. postgresql) né `etc`.
const BREW = ["bin", "Cellar", "opt", "lib", "share", "Frameworks"].map((d) => `/opt/homebrew/${d}`);
// Percorsi di sistema che Bash legge per eseguire i programmi: niente dati di persone né di altri programmi.
export const SYSTEM_READ = ["/usr/lib", "/usr/libexec", "/usr/share", "/usr/bin", "/usr/sbin", "/bin", "/sbin", "/System/Library",
  "/System/Cryptexes", "/System/Volumes/Preboot/Cryptexes", "/Library/Developer/CommandLineTools", "/private/var/db/timezone", "/private/etc/ssl", ...BREW];
const SYSTEM_READ_FILES = ["/private/etc/hosts", "/private/etc/services", "/private/etc/protocols", "/private/etc/localtime", "/private/etc/gitconfig",
  "/private/var/select/sh", "/dev/random", "/dev/urandom"];
// i collegamenti di sistema che portano in /private: si risolvono con la sola metadata
const SYSTEM_LINKS = ["/etc", "/var", "/tmp"];
// Da dove si eseguono programmi: sistema, strumenti da riga di comando, Homebrew (più le cartelle del gruppo e gli shim).
const EXEC = ["/usr/bin", "/usr/sbin", "/usr/libexec", "/bin", "/sbin", "/Library/Developer/CommandLineTools/usr", "/opt/homebrew/bin", "/opt/homebrew/Cellar", "/opt/homebrew/opt", "/System/Library"];
// Doppia cintura sui comandi che parlano coi servizi del Mac: aprire app (open, che le avvia fuori dal sandbox),
// preferenze delle app, appunti, launchd, portachiavi. Senza i loro mach-lookup non funzionerebbero comunque.
const EXEC_DENY = ["/usr/bin/open", "/usr/bin/osascript", "/usr/bin/defaults", "/usr/bin/pbpaste", "/usr/bin/pbcopy", "/bin/launchctl",
  "/usr/bin/security", "/usr/bin/sudo", "/usr/bin/su", "/usr/bin/login", "/usr/bin/lsappinfo", "/usr/bin/shortcuts", "/usr/sbin/screencapture"];
// I soli servizi di sistema (mach-lookup) che il muro lascia raggiungere, misurati coi comandi di tutti i giorni
// (git, node, python3, curl verso il proxy, jq): vedi la nota in fondo al profilo.
export const MACH = [];
// Comandi che non hanno motivo di girare in un gruppo: il sandbox li ferma comunque, questo dà un motivo leggibile.
const BLOCKED_COMMANDS = ["security", "gws", "gws-mail", "edm", "osascript", "memgit", "memrecall", "himalaya", "gog"];

export const inside = (p, roots) => roots.some((r) => p === r || p.startsWith(r.endsWith(path.sep) ? r : r + path.sep));

// Il percorso vero, o null se non si può sapere dove porta. Si risolve il prefisso più lungo che esiste (realpath) e
// gli si attacca la parte che ancora non c'è. Se quel prefisso è un collegamento che non porta da nessuna parte (verso un
// file che non c'è), il percorso è null: risolverlo «come se fosse dentro» (fino al 13/12) faceva scrivere Write nel
// bersaglio, fuori.
export function resolveReal(p, cwd) {
  let abs = path.resolve(cwd || "/", p.startsWith("~") ? path.join(HOME, p.slice(1)) : p);
  const tail = [];
  for (;;) {
    let st = null;
    try { st = lstatSync(abs); } catch { /* non c'è: si sale */ }
    if (st) {
      try {
        return path.join(realpathSync.native(abs), ...tail.reverse());
      } catch {
        return null; // c'è ma non si risolve: un collegamento rotto, o un antenato che non si attraversa
      }
    }
    const parent = path.dirname(abs);
    if (parent === abs) return path.join(abs, ...tail.reverse());
    tail.push(path.basename(abs));
    abs = parent;
  }
}

// Le cartelle e i file del turno dall'ambiente che il motore fissa (JARVIS_GUEST_DIRS, JARVIS_GUEST_FILES, un percorso
// per riga, la prima cartella è quella di lavoro). Si risolvono anche qui: il controllo confronta percorsi veri.
export function turnScope(env = process.env) {
  const list = (v) => String(v || "").split("\n").map((s) => s.trim()).filter((s) => s && path.isAbsolute(s));
  const real = (p) => { try { return realpathSync.native(p); } catch { return null; } };
  const dirs = list(env.JARVIS_GUEST_DIRS).map(real).filter(Boolean);
  const files = list(env.JARVIS_GUEST_FILES).map(real).filter(Boolean);
  return { dirs, files, work: dirs[0] || null };
}

// La copia di un file che l'ospite manda con `send --file`, fatta dal ponte FUORI dal muro: deve copiare proprio il file
// controllato. Si apre una volta sola, senza seguire un collegamento all'ultimo passo (O_NOFOLLOW), e si confronta il
// file aperto (fstat: device e inode) con il percorso risolto di nuovo dopo l'apertura: se fra il controllo e
// l'apertura un antenato è diventato un collegamento verso fuori, non coincidono e niente parte. Si copia da quel
// descrittore. Un file con più nomi (link fisico) non parte. Ritorna {copy} o {error}.
export function copyInside(file, { dirs, files = [] }, outDir) {
  let fd;
  try {
    const real = realpathSync.native(file);
    if (!inside(real, dirs) && !files.includes(real)) return { error: `muro: ${real} è fuori dalle cartelle di questo gruppo.` };
    if (isSecretFile(real) && !files.includes(real)) return { error: `muro: ${real} è un file di segreti (.env, chiavi, credenziali): non parte dal muro.` };
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    const again = realpathSync.native(file);
    const now = statSync(again);
    if (!st.isFile()) return { error: `send: ${file} non è un file.` };
    if (st.nlink > 1) return { error: `muro: ${real} ha più nomi sul disco (link fisico): non parte dal muro.` };
    if (again !== real || now.dev !== st.dev || now.ino !== st.ino) return { error: `muro: ${file} è cambiato durante l'invio: non parte.` };
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    const copy = path.join(outDir, `${Date.now()}-${randomBytes(4).toString("hex")}${path.extname(real)}`);
    writeFileSync(copy, readFileSync(fd), { mode: 0o600 });
    return { copy };
  } catch (e) {
    return { error: e?.code === "ENOENT" ? `send: ${file} non esiste` : `send: ${file} non si legge (${e?.code || "errore"})` };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const READ_TOOLS = new Set(["Read"]);
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const SEARCH_TOOLS = new Set(["Glob", "Grep", "LS"]);
export const FILE_TOOLS = new Set([...READ_TOOLS, ...WRITE_TOOLS, ...SEARCH_TOOLS]);
const PATH_KEYS = ["file_path", "path", "notebook_path"];

const out = (real) => ({ block: true, reason: `muro: ${real} è fuori dalle cartelle di questo gruppo. Lavora nella cartella di lavoro del gruppo.` });
const secret = (real) => ({ block: true, reason: `muro: ${real} è un file di segreti (.env, chiavi, credenziali): dal muro non si apre.` });

// null = si può; altrimenti {block, reason}. Ogni percorso dello strumento si risolve e deve stare in una cartella del
// turno; Read ammette anche gli allegati del turno, file per file. Un file con più nomi (link fisico) si nega: il suo
// percorso sta dentro, il contenuto può venire da fuori.
export function fileDecision(tool, params, { cwd, dirs, files = [] }) {
  if (!FILE_TOOLS.has(tool)) return null;
  if (!dirs?.length) return { block: true, reason: "muro: questo turno non ha una cartella di lavoro." };
  const paths = PATH_KEYS.map((k) => params?.[k]).filter((v) => typeof v === "string" && v);
  // Glob e Grep: anche gli schemi. Uno assoluto conta per il suo prefisso fisso; «..» uscirebbe dalla cartella di partenza
  for (const k of ["pattern", "glob"]) {
    const v = params?.[k];
    if (typeof v !== "string" || !SEARCH_TOOLS.has(tool)) continue;
    if (v.split(/[\\/]/).includes("..")) return { block: true, reason: "muro: niente «..» negli schemi di ricerca." };
    if (k === "pattern" && tool === "Glob" && path.isAbsolute(v)) paths.push(v.replace(/[*?[{].*$/, "") || "/");
  }
  // senza percorso Glob, Grep e LS cercano nella cwd del turno
  if (paths.length === 0) paths.push(cwd || "/");
  for (const p of paths) {
    const real = resolveReal(p, cwd);
    if (real === null) return { block: true, reason: `muro: ${p} è un collegamento che non porta da nessuna parte: non si apre dal muro.` };
    const ok = inside(real, dirs) || (READ_TOOLS.has(tool) && files.includes(real));
    if (!ok) return out(real);
    if (isSecretFile(real) && !files.includes(real)) return secret(real);
    if (WRITE_TOOLS.has(tool) && isAutoRunPath(real, dirs.slice(1))) return { block: true, reason: `muro: ${real} è un file che il proprietario esegue da solo (hook, impostazioni degli agenti o dell'editor): dal muro non si scrive.` };
    if (READ_TOOLS.has(tool) || WRITE_TOOLS.has(tool)) {
      try {
        const st = statSync(real);
        if (st.isFile() && st.nlink > 1) return { block: true, reason: `muro: ${real} ha più nomi sul disco (link fisico): non si apre dal muro.` };
      } catch { /* non esiste ancora: Write lo crea dentro la cartella */ }
    }
  }
  return null;
}

export function blockedCommand(cmd) {
  for (const c of BLOCKED_COMMANDS) {
    const re = new RegExp(`(^|[\\s;&|(\`/])${c.replace("-", "\\-")}(?=$|[\\s;&|)\`])`);
    if (re.test(cmd)) return c;
  }
  return null;
}

// mktemp nel muro: quello di macOS senza modello (o con -t) scrive nella cartella temporanea dell'utente in /var/folders
// e ignora TMPDIR; quella cartella è di tutti i programmi del Mac e nel muro non si apre. Lo shim, primo nel PATH,
// aggiunge -p "$TMPDIR" quando non c'è un modello; con un modello passa tutto com'è.
export const MKTEMP_SHIM = `#!/bin/sh
skip=0; tpl=0
for a in "$@"; do
  if [ $skip = 1 ]; then skip=0; continue; fi
  case "$a" in -t|-p) skip=1 ;; -*) ;; *) tpl=1 ;; esac
done
[ $tpl = 1 ] && exec /usr/bin/mktemp "$@"
exec /usr/bin/mktemp -p "\${TMPDIR:-/tmp}" "$@"
`;

const q = (s) => JSON.stringify(s);
const sub = (list) => list.map((p) => `(subpath ${q(p)})`).join(" ");
const lit = (list) => list.map((p) => `(literal ${q(p)})`).join(" ");
// a regex anchored on folder `d`: the folder escaped, then `tail` (already a regex)
const rx = (d, tail) => {
  if (/["\n]/.test(d)) throw new Error(`cartella non adatta a un profilo: ${d}`);
  return `(regex #"^${d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/${tail}")`;
};

// Case: APFS (case-insensitive) does not tell `.ENV` from `.env` (16/12: `send --file .ENV` sent the secret). Seatbelt
// matches the folded name on these volumes, the way the file system looks it up: a lowercase rule denies `.ENV`,
// `CHIAVE.KEY` on disk, and a name created with the Kelvin sign (U+212A) or the long s (U+017F), which APFS folds to
// `k` and `s` (measured on 16/12, `wall.test.mjs` keeps it). The JS checks, outside the kernel, read the name on disk
// (`realpathSync.native`) and match it with the `i` flag.

// Secret files inside the group folders (decision of 15/12): `.env*` of quadra and of client projects sat in `paths`
// of six groups. Neither claude, nor the Bash, nor `send --file`, nor gh of the broker opens them. The kernel rule
// matches the last component anywhere below a folder; the examples of a `.env` stay readable. The name is the one on
// disk (`realpathSync.native`: a link `note.txt` → `.env` is `.env`) and any case.
const SECRET_SRC = "(\\.env(\\.[^/]+)?|\\.dev\\.vars|[^/]+\\.pem|[^/]+\\.key|id_rsa[^/]*|id_ed25519[^/]*|\\.npmrc|\\.netrc|secrets\\.[^/]+|[^/]+\\.p12)";
const SECRET_OK_SRC = "\\.env\\.(example|sample|template)";
const SECRET_NAME = new RegExp(`^${SECRET_SRC}$`, "i");
const SECRET_OK = new RegExp(`^${SECRET_OK_SRC}$`, "i");
export const isSecretFile = (p) => SECRET_NAME.test(path.basename(p)) && !SECRET_OK.test(path.basename(p));
// read and write: a rename (`mv .env x.txt`) is a write on the secret's path, and would hand it over under another name
const secretRules = (dirs) => [
  `(deny file-read* file-write* ${dirs.map((d) => rx(d, `(.*/)?${SECRET_SRC}$`)).join(" ")})`,
  `(allow file-read* file-write* ${dirs.map((d) => rx(d, `(.*/)?${SECRET_OK_SRC}$`)).join(" ")})`,
];

// Files of the `paths` that the owner, or an agent of his, runs or obeys on its own without choosing them (16/12: a guest
// wrote `.husky/pre-commit` and the owner's commit ran it). The owner's agents run without asking permissions, so an
// instruction file written by a guest is code that runs as him: the guest reads these files, never writes them (the
// owner's decision, 16/12). Denied at any depth; the folders also as a name (a `mv x .husky` is a write on `.husky`),
// `.config` too (one built elsewhere and moved in would bring its lefthook file).
// The guest's work folder is left out: a clone there may carry `.vscode` or `.claude`, and nothing runs it. What stays
// open is the code these files point at (tests, lint configs, npm scripts): see the README. Where each entry comes from,
// read on the Mac on 16/12 (`wall.test.mjs` fails when an agent it knows is installed and has no entry here):
//   git hooks, `~/.config/git/hooks/_dispatch-repo-hook`: lefthook 2 (`lefthook*.{yml,…}`, `.lefthook*`, `.config/lefthook*`
//     and its script folders), `.husky/`, `.pre-commit-config.yaml`, `.githooks/`; direnv: `.envrc` (not installed);
//   Claude Code 2.1.339: `.claude/` (settings with hooks, rules, skills), `.mcp.json`, `CLAUDE.md`, `CLAUDE.local.md`;
//   Codex 0.173: `.codex/` (config.toml, hooks.json), `AGENTS.md`, `AGENTS.override.md`, `.agents/` (skills, plugins);
//   opencode 1.18.18: `.opencode/` (plugins/*.ts loaded on start, tools, agents, opencode.json), `opencode.json(c)`,
//     `AGENTS.md`, `CLAUDE.md`, `CONTEXT.md`, skills in `.claude/` and `.agents/`;
//   jcode 1.4.0: `.jcode/` (mcp.json, config.toml, skills, prompt-overlay.md), `AGENTS.md`, `CONTEXT.md`, `.mcp.json`,
//     `.claude/mcp.json`, `.codex/config.toml`;
//   Gemini CLI 0.55.1: `.gemini/` (settings.json with hooks and MCP, commands, skills), `GEMINI.md`, `.agents/`;
//   Cursor 3.24 and cursor-agent: `.cursor/` (rules, mcp.json, hooks.json), `.cursorrules`, `AGENTS.md`, `.vscode/`;
//   VS Code (Copilot built in): `.vscode/` (tasks run on folder open), `.github/copilot-instructions.md`,
//     `.github/{instructions,prompts,agents,chatmodes,skills,hooks}/`, `AGENTS.md`, `CLAUDE.md`, `.claude/`;
//   GitHub: the whole `.github/`, because `.github/workflows/` runs with the repository's secrets at a push, and a
//     guest pushes to the group's private repos through the broker;
//   Topics: `.topics/` (`worktree.json`: the setup command runs when a worktree is created), `AGENTS.md`, `CLAUDE.md`,
//     `.cursorrules` in the project context;
//   not installed on 16/12, denied anyway because their files are one line each: Zed (`.zed/` tasks and settings,
//     `.rules`, `AGENT.md`), aider (`.aider*`, whose lint and test commands run on their own), Continue (`.continue/`,
//     `.continuerc.json`), Windsurf (`.windsurf/`, `.windsurfrules`), Cline (`.clinerules`), Kiro (`.kiro/` hooks and
//     steering), Qwen Code (`.qwen/`, `QWEN.md`), Crush (`crush.json`, `.crush.json`, `CRUSH.md`), goose
//     (`.goosehints`), Factory droid (`.factory/`).
const AUTO_RUN_SRC = "(.*/)?(" + [
  "\\.(husky|githooks|lefthook(-local)?|claude|codex|cursor|vscode|opencode|jcode|gemini|agents|topics|github|zed|continue|windsurf|kiro|qwen|factory)(/|$)",
  "\\.?lefthook(-local)?\\.(yml|yaml|json|jsonc|toml)$",
  "\\.config$",
  "\\.pre-commit-config\\.ya?ml$",
  "\\.mcp\\.json$",
  "\\.envrc$",
  "opencode\\.jsonc?$",
  "\\.?crush\\.json$",
  "\\.aider[^/]*$",
  "\\.continuerc\\.json$",
  "\\.(cursor|windsurf|cline)?rules$",
  "\\.goosehints$",
  "(CLAUDE(\\.local)?|AGENTS?(\\.override)?|GEMINI|QWEN|CRUSH|CONTEXT)\\.md$",
].join("|") + ")";
// `u`: Unicode case folding, as APFS. A new `.hus<Kelvin>y/pre-commit` keeps its spelling in `resolveReal` (nothing on
// disk to read it from), and APFS would then hand it out as `.husky`
const AUTO_RUN = new RegExp(`^${AUTO_RUN_SRC}`, "iu");
export const isAutoRunPath = (real, repos) => repos.some((r) => real !== r && inside(real, [r]) && AUTO_RUN.test(path.relative(r, real)));
const autoRunRules = (repos) => repos.length ? [`(deny file-write* ${repos.map((d) => rx(d, AUTO_RUN_SRC)).join(" ")})`] : [];

// `.git` of the `paths` (and of any repository below them): a hook (`hooks/`), `config` (core.hooksPath, aliases,
// fsmonitor), `info/` or a submodule's hooks written by a guest run as the owner at the next commit of an agent outside
// the wall (15/12). Writing stays open only on what git needs to commit on the guest's branch: objects (not
// objects/info, whose `alternates` points git elsewhere), refs, logs, the index, HEAD and the commit message.
const GIT_DIR = "(.*/)?\\.git";
const GIT_MOD = "(modules/[^/]+/)*";
const gitRules = (repos) => repos.length ? [
  `(deny file-write* ${repos.map((d) => rx(d, `${GIT_DIR}(/|$)`)).join(" ")})`,
  `(allow file-write* ${repos.map((d) => [rx(d, `${GIT_DIR}/${GIT_MOD}(objects|refs|logs)(/|$)`),
    rx(d, `${GIT_DIR}/${GIT_MOD}(index|HEAD|ORIG_HEAD|packed-refs|COMMIT_EDITMSG|FETCH_HEAD|AUTO_MERGE|MERGE_HEAD|MERGE_MSG|MERGE_MODE)(\\.lock)?$`)].join(" ")).join(" ")})`,
  `(deny file-write* ${repos.map((d) => rx(d, `${GIT_DIR}/${GIT_MOD}objects/info(/|$)`)).join(" ")})`,
] : [];

// Gli antenati di un percorso: la loro sola metadata serve a risolverlo (realpath, getcwd), senza elencarli né leggerli.
function ancestors(list) {
  const out = new Set();
  for (const p of list) {
    for (let d = path.dirname(p); ; d = path.dirname(d)) {
      out.add(d);
      if (d === path.dirname(d)) break;
    }
  }
  return [...out];
}

// Il profilo di sandbox-exec del turno: NEGA TUTTO di default (file, rete, servizi di sistema, segnali ad altri processi)
// e apre solo ciò che serve a eseguire i comandi comuni e le cartelle del gruppo. Fino al 13/12 partiva da
// `(allow default)` e chiudeva solo file e rete: con `open -g` un'app creata nella cartella partiva fuori dal sandbox
// (LaunchServices), `defaults` leggeva le preferenze di ogni app, `pbpaste` gli appunti.
// La metadata (stat) è aperta solo sulle cartelle permesse e sugli antenati letterali che servono a risolverle.
// `ports`: le porte di 127.0.0.1 del turno (broker, ponte di invio, proxy); nessun'altra rete, niente DNS.
// `mark`: il percorso che solo i profili di questo giro nominano (il sorvegliante ritrova così ogni processo rimasto).
// Le radici delle cartelle non si tolgono né si sostituiscono (svuotata e rimpiazzata da un collegamento verso la home,
// al turno dopo la cartella del gruppo sarebbe diventata la home). Nelle `paths` (tutte le cartelle dopo la prima) `.git`
// e la sua configurazione sono di sola lettura: da lì il ponte legge quale repo GitHub è del turno, e l'ospite non deve
// poterlo cambiare.
export function seatbeltProfile({ dirs, files = [], bin, ports = [], mark }) {
  if (!dirs?.length) throw new Error("profilo senza cartelle");
  const roots = [...SYSTEM_READ, ...dirs, ...(bin ? [bin] : []), ...files, ...SYSTEM_READ_FILES];
  const lines = [
    "(version 1)",
    "(deny default)",
    "(allow process-fork)",
    "(allow signal (target same-sandbox))",
    "(allow process-info* (target same-sandbox))",
    "(allow sysctl-read)",
    `(allow file-read-metadata ${lit([...ancestors(roots), ...SYSTEM_LINKS])})`,
    // la radice si legge (dyld la apre all'avvio di ogni programma, senza abortisce): elenca solo /Applications, /Users, …
    `(allow file-read* (literal "/") ${sub(SYSTEM_READ)} ${lit(SYSTEM_READ_FILES)})`,
    `(allow process-exec ${sub([...EXEC, ...dirs, ...(bin ? [bin] : [])])})`,
    `(allow file-map-executable ${sub([...SYSTEM_READ, ...dirs])})`,
    `(deny process-exec ${lit(EXEC_DENY)})`,
    // niente terminali: con /dev/ttys* aperti l'ospite leggeva i tasti di un altro terminale e ci scriveva (14/12)
    `(allow file-read* file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/fd/"))`,
    `(allow file-ioctl (literal "/dev/dtracehelper"))`,
    `(allow file-read* file-write* ${sub(dirs)})`,
    ...gitRules(dirs.slice(1)),
    ...secretRules(dirs),
    ...autoRunRules(dirs.slice(1)),
    `(deny file-write* ${lit(dirs)})`,
    // un link fisico verso un file di fuori, creato dentro la cartella, darebbe il contenuto col percorso di dentro
    "(deny file-link)",
  ];
  if (mark) lines.push(`(allow file-read* ${lit([mark])})`);
  if (bin) lines.push(`(allow file-read* ${sub([bin])})`);
  if (files.length) lines.push(`(allow file-read* ${lit(files)})`);
  if (MACH.length) lines.push(`(allow mach-lookup ${MACH.map((n) => `(global-name ${q(n)})`).join(" ")})`);
  if (ports.length) lines.push("(allow system-socket)", `(allow network-outbound ${ports.map((p) => `(remote ip "localhost:${p}")`).join(" ")})`);
  return lines.join("\n") + "\n";
}

// Il profilo del processo claude del turno murato (e di tutto ciò che lancia: l'hook, la shell del Bash, che però esegue
// i comandi dell'ospite tramite il ponte, nel profilo di `seatbeltProfile`). Gli strumenti di file di Claude Code
// (Read, Write, Edit, Glob, Grep) li controlla wall.mjs prima, ma claude apre il file dopo: un ciclo che scambiava una
// cartella con un collegamento verso la home vinceva la corsa (13/12, 14 letture fuori su 40). Qui il kernel nega ogni
// apertura fuori dalle cartelle del gruppo, chiunque vinca la corsa.
// Legge: sistema, il programma claude, gli strumenti del muro, gli allegati; scrive: le cartelle del gruppo e la sua
// configurazione isolata (CLAUDE_CONFIG_DIR, TMPDIR). Rete: solo le porte di 127.0.0.1 del turno (proxy degli account,
// ponte, proxy verso fuori) e il risolutore DNS per il controllo di WebFetch.
// `mark`: un percorso che solo i profili di questo turno ammettono, per ritrovare a fine turno ogni processo rimasto.

// `run`: la cartella del giro, da cui claude riceve il testo (in) e dove scrive uscita ed errori (out, err): i suoi figli
// che ereditano quei descrittori (node all'avvio li controlla e senza abortisce) li devono poter usare, nient'altro di lì.
export function claudeProfile({ dirs, files = [], own, read = [], exec = [], ports = [], mark, run }) {
  if (!dirs?.length || !own?.length) throw new Error("profilo di claude senza cartelle");
  const roots = [...SYSTEM_READ, ...dirs, ...own, ...read, ...exec, ...files, ...SYSTEM_READ_FILES];
  const lines = [
    "(version 1)",
    "(deny default)",
    "(allow process-fork)",
    "(allow signal (target same-sandbox))",
    "(allow process-info* (target same-sandbox))",
    "(allow sysctl-read)",
    `(allow file-read-metadata ${lit([...ancestors(roots), ...SYSTEM_LINKS])})`,
    `(allow file-read* (literal "/") ${sub(SYSTEM_READ)} ${lit(SYSTEM_READ_FILES)} ${sub([...read, ...exec])})`,
    `(allow process-exec ${sub([...EXEC, ...exec])})`,
    `(allow file-map-executable ${sub([...SYSTEM_READ, ...exec])})`,
    `(deny process-exec ${lit(EXEC_DENY)})`,
    `(allow file-read* file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/fd/"))`,
    `(allow file-ioctl (literal "/dev/dtracehelper"))`,
    `(allow file-read* file-write* ${sub([...dirs, ...own])})`,
    ...gitRules(dirs.slice(1)),
    ...secretRules(dirs),
    ...autoRunRules(dirs.slice(1)),
    `(deny file-write* ${lit([...dirs, ...own])})`,
    "(deny file-link)",
  ];
  if (files.length) lines.push(`(allow file-read* ${lit(files)})`);
  if (mark) lines.push(`(allow file-read* ${lit([mark])})`);
  if (run) lines.push(`(allow file-read* ${lit([path.join(run, "in")])})`, `(allow file-read* file-write* ${lit([path.join(run, "out"), path.join(run, "err")])})`);
  if (CLAUDE_MACH.length) lines.push(`(allow mach-lookup ${CLAUDE_MACH.map((n) => `(global-name ${q(n)})`).join(" ")})`);
  lines.push("(allow system-socket)", `(allow network-outbound (literal "/private/var/run/mDNSResponder")${ports.map((p) => ` (remote ip "localhost:${p}")`).join("")})`);
  return lines.join("\n") + "\n";
}
export const CLAUDE_MACH = [];

// Il profilo di `gh`, che il broker (broker.mjs) esegue fuori dal muro dell'ospite e col token. gh legge file per conto
// dell'ospite (`issue create --body-file`, `pr comment -F`): con un profilo a cartelle vietate un ospite pubblicava su
// GitHub un file della home, o i registri di sistema (/private/var/log, /Library/Logs: 14/12), e li rileggeva.
// Nega tutto di default: legge solo il sistema, la cartella di stato del broker (la configurazione di gh col token) e le
// cartelle del turno; rete verso fuori (gh parla con api.github.com) e i servizi che servono a risolvere i nomi e a
// verificare i certificati (GH_MACH, misurati).
export const GH_MACH = ["com.apple.trustd.agent"];
export function ghProfile({ dirs, state, gh = "/opt/homebrew/bin/gh" }) {
  const read = [...SYSTEM_READ, state, ...dirs];
  // gh assente (un Mac senza Homebrew, Linux in CI): il profilo nomina il percorso com'è invece di far cadere il ponte,
  // che senza indirizzo lasciava partire claude senza ponte
  const ghReal = (() => { try { return realpathSync.native(gh); } catch { return gh; } })();
  return [
    "(version 1)",
    "(deny default)",
    "(allow process-fork)",
    "(allow sysctl-read)",
    "(allow signal (target self))",
    `(allow process-exec ${lit([gh, ghReal])})`,
    `(allow file-read-metadata ${lit([...ancestors(read), ...SYSTEM_LINKS])})`,
    `(allow file-read* (literal "/") ${sub(SYSTEM_READ)} ${lit(SYSTEM_READ_FILES)} (literal "/private/etc/resolv.conf") (literal "/private/var/run/resolv.conf") ${sub(dirs)})`,
    `(allow file-map-executable ${sub(SYSTEM_READ)})`,
    `(allow file-read* file-write* ${sub([state])} (literal "/dev/null") (literal "/dev/dtracehelper"))`,
    // `gh issue create --body-file .env` would publish a secret of the group's folders
    ...secretRules(dirs),
    `(allow mach-lookup ${GH_MACH.map((n) => `(global-name ${q(n)})`).join(" ")})`,
    "(allow system-socket)",
    '(allow network-outbound (remote tcp "*:443") (literal "/private/var/run/mDNSResponder"))',
  ].join("\n") + "\n";
}

// Dentro il sandbox git e gh passano dal broker: ogni remoto GitHub viene riscritto verso il proxy, gh è lo shim.
function brokerEnv(broker) {
  if (!broker) return [];
  const base = `${broker}/git/github.com/`;
  // l'utente ssh di GitHub è «git»: scritto a pezzi, perché il cancello degli indirizzi lo leggerebbe come un account
  const ssh = ["git", "github.com"].join("@");
  const from = ["https://github.com/", `${ssh}:`, `ssh://${ssh}/`];
  const vars = [`GIT_CONFIG_COUNT=${from.length}`, "GIT_TERMINAL_PROMPT=0", `GG_BROKER=${broker}`];
  from.forEach((f, i) => vars.push(`GIT_CONFIG_KEY_${i}=url.${base}.insteadOf`, `GIT_CONFIG_VALUE_${i}=${f}`));
  return vars;
}

// Il comando Bash dell'ospite come lo lancia il ponte: sandbox-exec col profilo del turno e un ambiente intero a elenco
// (niente di quello del ponte né del servizio: token, identità del proprietario). HOME e TMPDIR stanno nella cartella di
// lavoro; TMPPREFIX anche, o zsh non apre i file degli heredoc («can't create temp file for here document», 14/12).
// git: niente configurazione di sistema né del proprietario (GIT_CONFIG_GLOBAL è un file della cartella del gruppo, che
// l'ospite può scrivere), e i commit portano l'identità di Jarvis, non quella del proprietario.
// La cwd è quella di claude se sta in una cartella del turno, altrimenti la cartella di lavoro.
export const GUEST_IDENT = { name: "Jarvis", email: "jarvis@users.noreply.github.com" };
export function guestRun(cmd, { profilePath, broker = "", send = "", proxy = "", work, bin, dirs = [work], cwd }) {
  const tmp = path.join(work, ".tmp");
  const env = {
    HOME: work, TMPDIR: tmp, TMPPREFIX: path.join(tmp, "zsh"), LANG: "en_US.UTF-8",
    PATH: `${bin}:/opt/homebrew/bin:/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
    // certificati e configurazione di OpenSSL dal sistema: quelli di Homebrew stanno in /opt/homebrew/etc, che il muro non apre
    SSL_CERT_FILE: "/private/etc/ssl/cert.pem", OPENSSL_CONF: "/private/etc/ssl/openssl.cnf",
    GIT_CONFIG_GLOBAL: path.join(work, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: GUEST_IDENT.name, GIT_AUTHOR_EMAIL: GUEST_IDENT.email, GIT_COMMITTER_NAME: GUEST_IDENT.name, GIT_COMMITTER_EMAIL: GUEST_IDENT.email,
    ...Object.fromEntries(brokerEnv(broker).map((v) => [v.slice(0, v.indexOf("=")), v.slice(v.indexOf("=") + 1)])),
    ...(send ? { JC_SEND: send } : {}),
    ...(proxy ? Object.fromEntries([...["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "ALL_PROXY"].map((k) => [k, proxy]),
      ["NO_PROXY", "127.0.0.1,localhost"], ["no_proxy", "127.0.0.1,localhost"], ["NODE_USE_ENV_PROXY", "1"]]) : {}),
  };
  const real = (() => { try { return realpathSync.native(cwd); } catch { return null; } })();
  const dir = real && inside(real, dirs) ? real : work;
  // BG_NICE: zsh abbassa la priorità di ciò che va in background, e il sandbox glielo nega con un errore a ogni `&`
  const script = `setopt no_bg_nice\n/bin/mkdir -p "$TMPDIR" 2>/dev/null\n${cmd}`;
  if (process.platform !== "darwin") return unconfinedRun(cmd, script, env, dir);
  return { file: "/usr/bin/sandbox-exec", args: ["-f", profilePath, "/bin/zsh", "-f", "-c", script], env, cwd: dir };
}

// Fuori da macOS non c'è sandbox-exec. Il motore lì rifiuta i turni murati salvo JC_ALLOW_UNCONFINED_GUESTS (prove, o
// una macchina isolata per conto suo): solo allora il comando gira, senza sandbox ma con lo stesso ambiente a elenco;
// senza la variabile si nega. zsh se c'è (lo script usa setopt), altrimenti sh senza le righe di zsh.
function unconfinedRun(cmd, script, env, cwd) {
  if (!process.env.JC_ALLOW_UNCONFINED_GUESTS) {
    return { file: "/bin/sh", args: ["-c", "echo 'muro: su questo sistema il Bash degli ospiti non ha un sandbox' >&2; exit 126"], env, cwd };
  }
  const zsh = ["/bin/zsh", "/usr/bin/zsh"].find((p) => existsSync(p));
  if (zsh) return { file: zsh, args: ["-f", "-c", script], env, cwd };
  return { file: "/bin/sh", args: ["-c", `/bin/mkdir -p "$TMPDIR" 2>/dev/null\n${cmd}`], env, cwd };
}
