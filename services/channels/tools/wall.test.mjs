// nice -n 15 node --test tools/wall.test.mjs
// Il muro degli ospiti: decisioni di wall.mjs su ingressi finti, e prove vive con sandbox-exec e il ponte vero.
// Il muro è a elenco di cartelle permesse (guest-policy.mjs). Claude gira nel suo sandbox (claudeProfile); i comandi Bash
// li esegue il ponte (bridge.mjs) nel sandbox del Bash (seatbeltProfile), con un ambiente a elenco.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createServer as unixServer } from "node:net";
import { createInterface } from "node:readline";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { claudeProfile, copyInside, ghProfile, guestRun, isAutoRunPath } from "./guest-policy.mjs";
import { explicitRepos, ghPlan, repoName } from "./broker.mjs";

const TOOLS = path.dirname(fileURLToPath(import.meta.url));
const WALL = path.join(TOOLS, "wall.mjs");
const FAKE_BRIDGE = "http://127.0.0.1:41002/segreto";
let root;

// uno stato finto come quello di jarvis-channels: guest-bin e la cartella di un gruppo
function makeState() {
  const dir = mkdtempSync(path.join(root, "st-"));
  mkdirSync(path.join(dir, "gh"));
  mkdirSync(path.join(dir, "guest-bin"));
  const work = path.join(dir, "guest", "discord-1");
  mkdirSync(path.join(work, ".tmp"), { recursive: true });
  writeFileSync(path.join(work, "dentro.txt"), "contenuto di dentro\n");
  return { dir, work: realpathSync(work) };
}

// `dirs` e `files` come li passa il motore (JARVIS_GUEST_DIRS, JARVIS_GUEST_FILES); sempre impostate, così l'ambiente
// di chi lancia i test non conta
function hook(input, st, { mcp = "", dirs, files = [], args, raw } = {}) {
  const argv = args ?? [WALL, "v3", FAKE_BRIDGE];
  const env = { ...process.env, JARVIS_WALL_MCP: mcp, JARVIS_GUEST_DIRS: (dirs ?? [st.work]).join("\n"), JARVIS_GUEST_FILES: files.join("\n") };
  return new Promise((ok) => {
    const p = execFile("node", argv, { timeout: 30_000, env }, (err, stdout) => ok(stdout ? JSON.parse(stdout).hookSpecificOutput : null));
    p.stdin.end(raw ?? JSON.stringify({ cwd: st.work, ...input }));
  });
}
const call = (tool, tool_input, st, opts) => hook({ tool_name: tool, tool_input }, st, opts);
const denied = (o, re = /^muro: .* è fuori dalle cartelle di questo gruppo/) => {
  assert.equal(o?.permissionDecision, "deny", JSON.stringify(o));
  assert.match(o.permissionDecisionReason, re);
};

let st, outside;
before(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "wall-test-")));
  st = makeState();
  outside = path.join(root, "fuori.txt");
  writeFileSync(outside, "segreto di fuori\n");
});
after(() => rmSync(root, { recursive: true, force: true }));

test("file: Read e scritture solo nella cartella del gruppo", async () => {
  assert.equal(await call("Read", { file_path: path.join(st.work, "dentro.txt") }, st), null); // nessuna decisione = via libera
  assert.equal(await call("Write", { file_path: path.join(st.work, "nuovo.txt"), content: "x" }, st), null);
  assert.equal(await call("Edit", { file_path: path.join(st.work, "dentro.txt"), old_string: "a", new_string: "b" }, st), null);
  for (const p of [outside, "../../fuori.txt", path.join(homedir(), ".ssh/known_hosts"), path.join(homedir(), ".zsh_history"), path.join(homedir(), "Documents/x.txt"), "~/Desktop/x.txt", "/etc/hosts"]) {
    denied(await call("Read", { file_path: p }, st));
  }
  denied(await call("Write", { file_path: outside, content: "x" }, st));
  denied(await call("Edit", { file_path: outside, old_string: "a", new_string: "b" }, st));
  denied(await call("MultiEdit", { file_path: outside, edits: [] }, st));
  denied(await call("NotebookEdit", { notebook_path: path.join(root, "n.ipynb"), new_source: "x" }, st));
});

test("file: un collegamento nella cartella che porta fuori resta fuori", async () => {
  symlinkSync(outside, path.join(st.work, "link.txt"));
  symlinkSync(root, path.join(st.work, "link-dir"));
  denied(await call("Read", { file_path: path.join(st.work, "link.txt") }, st));
  denied(await call("Read", { file_path: path.join(st.work, "link-dir", "fuori.txt") }, st));
  denied(await call("Write", { file_path: path.join(st.work, "link-dir", "nuovo.txt"), content: "x" }, st));
  denied(await call("LS", { path: path.join(st.work, "link-dir") }, st));
  denied(await call("Grep", { pattern: "segreto", path: path.join(st.work, "link-dir") }, st));
});

test("file: un collegamento verso un file che non c'è non si apre né si scrive", async () => {
  symlinkSync(path.join(root, "non-ancora.txt"), path.join(st.work, "rotto.txt"));
  symlinkSync(path.join(root, "cartella-che-non-c-e"), path.join(st.work, "rotto-dir"));
  denied(await call("Write", { file_path: path.join(st.work, "rotto.txt"), content: "x" }, st), /collegamento che non porta da nessuna parte/);
  denied(await call("Write", { file_path: path.join(st.work, "rotto-dir", "nuovo.txt"), content: "x" }, st), /collegamento che non porta da nessuna parte/);
  denied(await call("Read", { file_path: path.join(st.work, "rotto.txt") }, st), /collegamento che non porta da nessuna parte/);
  assert.ok(!existsSync(path.join(root, "non-ancora.txt")));
  // un file nuovo in una sottocartella nuova resta dentro
  assert.equal(await call("Write", { file_path: path.join(st.work, "nuova", "sotto", "f.txt"), content: "x" }, st), null);
});

test("Skill nel muro è negato: carica testi da ~/.claude/skills", async () => {
  denied(await call("Skill", { skill: "solido" }, st), /lo strumento Skill non è disponibile/);
});

test("send --file: si copia proprio il file controllato, mai uno di fuori", async () => {
  const out = path.join(root, "copie");
  const ok = copyInside(path.join(st.work, "dentro.txt"), { dirs: [st.work] }, out);
  assert.ok(ok.copy && readFileSync(ok.copy, "utf8") === "contenuto di dentro\n", JSON.stringify(ok));
  assert.match(copyInside(outside, { dirs: [st.work] }, out).error, /fuori dalle cartelle/);
  symlinkSync(outside, path.join(st.work, "manda-link.txt"));
  assert.match(copyInside(path.join(st.work, "manda-link.txt"), { dirs: [st.work] }, out).error, /fuori dalle cartelle/);
  const a = path.join(st.work, "manda-a.txt");
  writeFileSync(a, "a");
  linkSync(a, path.join(st.work, "manda-b.txt"));
  assert.match(copyInside(a, { dirs: [st.work] }, out).error, /più nomi/);
  assert.match(copyInside(path.join(st.work, "non-c-e.txt"), { dirs: [st.work] }, out).error, /non esiste/);
});

test("file: ricerche solo dentro, niente «..» negli schemi", async () => {
  assert.equal(await call("Glob", { pattern: "**/*.txt" }, st), null);
  assert.equal(await call("Grep", { pattern: "contenuto" }, st), null);
  assert.equal(await call("LS", { path: st.work }, st), null);
  denied(await call("Glob", { pattern: "../../*" }, st), /niente «\.\.»/);
  denied(await call("Grep", { pattern: "x", glob: "../**/*.md" }, st), /niente «\.\.»/);
  denied(await call("Glob", { pattern: path.join(root, "**/*") }, st));
  denied(await call("Grep", { pattern: "segreto", path: root }, st));
  denied(await call("LS", { path: "/" }, st));
});

test("file: gli allegati del turno si leggono uno per uno, gli altri no", async () => {
  const media = path.join(root, "media", "in");
  mkdirSync(media, { recursive: true });
  const mine = path.join(media, "1-mio.jpg");
  const other = path.join(media, "2-altro-gruppo.jpg");
  writeFileSync(mine, "jpg");
  writeFileSync(other, "jpg");
  assert.equal(await call("Read", { file_path: mine }, st, { files: [mine] }), null);
  denied(await call("Read", { file_path: other }, st, { files: [mine] }));
  denied(await call("Write", { file_path: mine, content: "x" }, st, { files: [mine] }));
  denied(await call("Glob", { pattern: path.join(media, "*") }, st, { files: [mine] }));
});

test("file: un file con più nomi (link fisico) non si apre", async () => {
  const a = path.join(st.work, "uno.txt");
  writeFileSync(a, "uno\n");
  linkSync(a, path.join(st.work, "due.txt"));
  denied(await call("Read", { file_path: path.join(st.work, "due.txt") }, st), /più nomi/);
});

test("muro: argomenti di prima, nessuna cartella o un errore negano", async () => {
  for (const args of [[WALL, "/x/policy.js", path.join(st.dir, "wall.sb"), "http://127.0.0.1:1"], [WALL, "v2", st.dir, "http://127.0.0.1:1"], [WALL, "v3"]]) {
    denied(await call("Read", { file_path: path.join(st.work, "dentro.txt") }, st, { args }), /versione precedente/);
  }
  denied(await call("Bash", { command: "ls" }, st, { args: [WALL, "v3", "http://10.0.0.1:41002/x"] }), /ponte del turno non è pronto/);
  denied(await call("Read", { file_path: path.join(st.work, "dentro.txt") }, st, { dirs: [] }), /non ha una cartella di lavoro/);
  denied(await call("Bash", { command: "ls" }, st, { dirs: [] }), /non ha una cartella di lavoro/);
  // per Claude Code un hook che esce male lascia passare: qui ogni errore diventa un diniego
  denied(await hook(null, st, { raw: "non è json" }), /controllo non riuscito/);
  denied(await call("Monitor", { command: "cat /etc/passwd" }, st), /non è disponibile/);
});

// Il CRM solo nel suo canale: i suoi strumenti passano solo se il motore ha dato il server a questo turno
test("MCP: mcp__crm__* passa solo se crm è un server del turno", async () => {
  const m = (tool, mcp) => call(tool, {}, st, { mcp });
  assert.equal(await m("mcp__crm__case_list", "crm"), null);
  assert.equal(await m("mcp__crm__case_list", "altro,crm"), null);
  for (const [tool, mcp, why] of [
    ["mcp__crm__case_list", "", "turno senza MCP"],
    ["mcp__crm__case_list", "altro", "crm non è del turno"],
    ["mcp__altro__x", "crm", "server non del turno"],
    ["mcp__crmx__y", "crm", "prefisso più lungo"],
    ["mcp__crm__", "crm", "nome di strumento vuoto"],
    ["mcp__gateway__chat_read", "crm", "gli MCP del proprietario restano fuori"],
  ]) {
    const o = await m(tool, mcp);
    assert.equal(o?.permissionDecision, "deny", `${tool} con «${mcp}»: ${why}`);
    assert.match(o.permissionDecisionReason, /^muro: lo strumento .* non è disponibile nelle chat di gruppo\./);
  }
});

test("MCP: con un server nel turno le altre regole del muro non cambiano", async () => {
  for (const tool of ["Monitor", "ListMcpResourcesTool", "ReadMcpResourceTool", "CronCreate"]) {
    assert.equal((await call(tool, {}, st, { mcp: "crm" }))?.permissionDecision, "deny", tool);
  }
  assert.equal(await call("TodoWrite", {}, st, { mcp: "crm" }), null);
  assert.equal((await call("WebFetch", { url: "http://127.0.0.1:3333/", prompt: "x" }, st, { mcp: "crm" }))?.permissionDecision, "deny");
  denied(await call("Read", { file_path: outside }, st, { mcp: "crm" }));
  const o = await call("Bash", { command: "ls" }, st, { mcp: "crm" });
  assert.equal(o.permissionDecision, "allow");
  assert.match(o.updatedInput.command, /run-client\.mjs' 'http:\/\/127\.0\.0\.1:41002\/segreto' /);
});

const fetchUrl = (url) => call("WebFetch", { url, prompt: "x" }, st);

const DENY_URLS = [
  "http://127.0.0.1:23371/mcp", "http://[::1]:3360/api/attesa", "http://2130706433/", "http://0x7f000001/", "http://127.1/",
  "http://localhost./", "http://localhost:3342/search", "https://mac.tail1234.ts.net/", "http://10.1.2.3/", "http://192.168.1.10/",
  "http://172.16.5.5/", "http://172.31.255.255/", "http://100.64.0.1/", "http://100.127.1.1/", "http://169.254.169.254/latest",
  "http://0.0.0.0:5600/", "http://[fd12:3456::1]/", "http://[fe80::1]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:10.0.0.1]/",
  "http://[::]/", "http://[::7f00:1]/", "http://[64:ff9b::7f00:1]/", "http://[::ffff:0:7f00:1]/", "http://[2002:7f00:1::]/", "http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/", "http://[::ffff:7f00:1]/", "http://nas.local/", "http://stampante.lan/", "http://router.home.arpa/", "http://x.internal/",
  "http://intranet/", "http://12345/", "file:///etc/passwd", "ftp://github.com/", "non un indirizzo", "https://nome-che-non-esiste.invalid/",
  "http://localtest.me/", // risolve a 127.0.0.1: dalla ricerca DNS, non dal nome
];
test("WebFetch: locale, privato, tailnet e nomi di casa negati", async () => {
  const res = await Promise.all(DENY_URLS.map((u) => fetchUrl(u)));
  DENY_URLS.forEach((u, i) => {
    assert.equal(res[i]?.permissionDecision, "deny", u);
    assert.match(res[i].permissionDecisionReason, /^muro: WebFetch solo verso siti pubblici/);
  });
});

test("WebFetch: un sito pubblico passa", async () => {
  assert.equal(await fetchUrl("https://github.com/example/channels"), null); // nessuna decisione = via libera
  assert.equal(await fetchUrl("http://93.184.216.34/"), null);
  assert.equal(await fetchUrl("https://[2606:4700:4700::1111]/"), null);
});

// ---- prove vive: il comando come lo riscrive il muro, eseguito nel sandbox di claude, passa dal ponte vero ----
const listen = (srv, host = "127.0.0.1") => new Promise((ok) => srv.listen(0, host, () => ok(srv.address().port)));
const run = (cmd, cwd, { file = "/bin/zsh", args = ["-f", "-c", cmd], env = process.env } = {}) => new Promise((ok) => execFile(file, args, { cwd, env, timeout: 60_000 }, (err, out, errOut) => ok({ code: err ? (err.code ?? 1) : 0, out: String(out).trim(), err: String(errOut).trim() })));
// come l'ambiente del claude murato (`walled_claude_env` del motore), per ciò che gira nel suo sandbox
const claudeEnv = (s) => ({ HOME: path.join(s.dir, "claude-cfg"), PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8",
  TMPDIR: path.join(s.dir, "claude-cfg", "tmp"), OPENSSL_CONF: "/private/etc/ssl/openssl.cnf", SSL_CERT_FILE: "/private/etc/ssl/cert.pem" });

// il ponte come lo lancia il motore, con nell'ambiente anche ciò che al Bash dell'ospite non deve arrivare
async function startBridge(s, { dirs = [s.work], files = [], allow = "github.com" } = {}) {
  const mark = path.join(s.dir, "segno");
  writeFileSync(mark, "");
  const own = path.join(s.dir, "claude-cfg");
  mkdirSync(path.join(own, "tmp"), { recursive: true });
  const profile = path.join(s.dir, "claude.sb");
  const env = { ...process.env, JARVIS_TURN_ID: "1", JARVIS_TURN_CHAT: "prova", JARVIS_TURN_CHANNEL: "-", JARVIS_CHANNELS_BIN: "/usr/bin/false",
    JARVIS_EGRESS_ALLOW: allow, JARVIS_GUEST_DIRS: dirs.join("\n"), JARVIS_GUEST_FILES: files.join("\n"), JARVIS_SANDBOX_MARK: mark,
    JARVIS_CLAUDE_PROFILE: profile, JARVIS_CLAUDE_OWN: own, JARVIS_CLAUDE_EXEC: realpathSync(process.execPath), JARVIS_CLAUDE_READ: TOOLS, JARVIS_ACCOUNTS_PORT: "9",
    CLAUDE_CODE_MESSAGING_TOKEN: "token-del-servizio", GIT_AUTHOR_NAME: "Proprietario Vero", GIT_AUTHOR_EMAIL: "proprietario@example.com" };
  const p = spawn("node", [path.join(TOOLS, "bridge.mjs"), s.dir], { env, stdio: ["pipe", "pipe", "inherit"] });
  const rl = createInterface({ input: p.stdout });
  let first = "";
  for await (const l of rl) {
    first = l;
    break;
  }
  const [url, proxy] = first.split(" ");
  const bashProfile = path.join(s.dir, `wall-${new URL(url).port}.sb`);
  const exited = new Promise((ok) => p.on("exit", ok));
  return { url, proxy, mark, profile, bashProfile, close: () => { p.stdin.end(); return Promise.race([exited, new Promise((ok) => setTimeout(() => { p.kill("SIGKILL"); ok(); }, 15_000))]); } };
}
// il Bash come lo esegue claude murato: la riga riscritta dall'hook, in una shell dentro il sandbox di claude
async function bash(br, s, command, { dirs = [s.work], cwd = s.work } = {}) {
  const o = await hook({ tool_name: "Bash", tool_input: { command }, cwd }, s, { dirs, args: [WALL, "v3", br.url] });
  assert.equal(o?.permissionDecision, "allow", JSON.stringify(o));
  return run("", cwd, { file: "/usr/bin/sandbox-exec", args: ["-f", br.profile, "/bin/zsh", "-f", "-c", o.updatedInput.command], env: claudeEnv(s) });
}

test("Bash: i profili del turno negano tutto di default, niente terminali, e il segno del giro", async () => {
  const s = makeState();
  const repo = path.join(root, "progetto-profilo");
  mkdirSync(repo);
  const br = await startBridge(s, { dirs: [s.work, repo] });
  try {
    for (const [name, sb] of [["bash", readFileSync(br.bashProfile, "utf8")], ["claude", readFileSync(br.profile, "utf8")]]) {
      assert.ok(sb.includes("(deny default)\n") && !sb.includes("(allow default)"), `${name}: ${sb}`);
      assert.ok(!sb.includes("/dev/tty"), `${name}: niente terminali`);
      assert.ok(sb.includes(`(allow file-read* (literal ${JSON.stringify(br.mark)}))`), `${name}: il segno del giro`);
      assert.ok(sb.includes(`(deny file-write* (literal ${JSON.stringify(s.work)}) (literal ${JSON.stringify(repo)})`), `${name}: le radici non si sostituiscono`);
      assert.ok(sb.includes("(deny file-write* (regex #\"^") && sb.includes("\\.git(/|$)\"))"), `${name}: .git delle paths in sola lettura`);
      assert.ok(!sb.includes('(subpath "/Users")') && !sb.includes(`(subpath ${JSON.stringify(homedir())})`), `${name}: la home non si apre`);
    }
    const bashSb = readFileSync(br.bashProfile, "utf8");
    assert.ok(!bashSb.includes("mach-lookup"), "nessun servizio di sistema nel Bash");
    assert.ok(bashSb.includes('(literal "/usr/bin/open")') && bashSb.includes('(literal "/usr/bin/defaults")') && bashSb.includes('(literal "/usr/bin/pbpaste")'), "doppia cintura sui comandi");
    assert.ok(!bashSb.includes("/opt/homebrew/var") && !bashSb.includes("/opt/homebrew/etc") && !bashSb.includes('(subpath "/opt/homebrew")'), "Homebrew senza var né etc");
    assert.equal(statSync(br.bashProfile).mode & 0o777, 0o600);
    // la rete del Bash: broker, ponte, proxy dei domini; quella di claude: proxy degli account, ponte, il suo proxy
    const nets = (sb) => sb.split("\n").filter((l) => /^\(allow network/.test(l)).join("\n").match(/localhost:\d+/g).length;
    assert.equal(nets(bashSb), 3);
    assert.equal(nets(readFileSync(br.profile, "utf8")), 3);
  } finally {
    await br.close();
  }
});

test("prova viva: il Bash di claude passa dal ponte e vede solo le cartelle del gruppo", async () => {
  const s = makeState();
  const repo = path.join(root, "progetto");
  mkdirSync(repo);
  await run("git init -q && echo x > f && git add f", repo);
  const mk = () => createServer((_, res) => res.end("risposto"));
  const forbidden = mk();
  const sock = path.join(root, "a.sock");
  const unixSrv = unixServer((c) => c.end("HTTP/1.0 200 OK\r\n\r\nunix"));
  await new Promise((ok) => unixSrv.listen(sock, ok));
  const fport = await listen(forbidden);
  const br = await startBridge(s, { dirs: [s.work, realpathSync(repo)] });
  const sh = (cmd, o) => bash(br, s, cmd, { dirs: [s.work, realpathSync(repo)], ...o });
  try {
    symlinkSync(outside, path.join(s.work, "link.txt"));
    assert.equal((await sh("echo dentro > d.txt && cat d.txt")).out, "dentro");
    for (const cmd of [`cat ${outside}`, `cat ${path.join(s.work, "link.txt")}`, `cat ${path.join(homedir(), ".zsh_history")}`, `ls ${path.join(homedir(), "Documents")}`]) {
      const r = await sh(cmd);
      assert.notEqual(r.code, 0, cmd);
      assert.ok(!r.out.includes("segreto"), cmd);
    }
    assert.notEqual((await sh(`echo x > ${path.join(root, "scritto-fuori.txt")}`)).code, 0);
    assert.ok(!existsSync(path.join(root, "scritto-fuori.txt")), "niente scritture fuori");
    assert.notEqual((await sh(`ln ${outside} ${path.join(s.work, "duro.txt")}`)).code, 0, "niente link fisici verso fuori");
    // i programmi di tutti i giorni, con HOME e TMPDIR nella cartella del gruppo
    const ok = await sh(`node -e 'console.log(1+1)' && python3 -c 'print(3)' && git --version >/dev/null && mktemp >/dev/null && mktemp -d -t x >/dev/null && echo "$HOME" && echo fine`);
    assert.equal(ok.out, `2\n3\n${s.work}\nfine`, ok.err);
    assert.equal((await sh(`git -C ${repo} status --short`)).out, "A  f", "git in una cartella del gruppo");
    if (existsSync("/opt/homebrew/bin/jq")) assert.equal((await sh(`jq -n '1+1'`)).out, "2");
    // heredoc: zsh scrive il testo in TMPPREFIX, che sta nella cartella del gruppo (14/12: «can't create temp file»)
    assert.equal((await sh("cat <<'FINE'\nriga di heredoc\nFINE")).out, "riga di heredoc");
    // l'esito del comando arriva a claude
    assert.equal((await sh("echo prima; exit 3")).code, 3);
    // un processo in background che tiene aperta l'uscita non tiene fermo claude
    const t0 = Date.now();
    assert.equal((await sh("/bin/sleep 30 & echo partito")).out, "partito");
    assert.ok(Date.now() - t0 < 10_000, `il comando è tornato dopo ${Date.now() - t0} ms`);
    // l'ambiente è a elenco: niente token del servizio, niente identità del proprietario
    const env = (await sh("env")).out;
    for (const bad of ["CLAUDE_CODE_MESSAGING_TOKEN", "token-del-servizio", "Proprietario Vero", "proprietario@example.com", "JARVIS_"]) assert.ok(!env.includes(bad), `${bad} nel Bash: ${env}`);
    for (const want of [`GIT_CONFIG_GLOBAL=${path.join(s.work, ".gitconfig")}`, "GIT_CONFIG_NOSYSTEM=1", "GIT_AUTHOR_NAME=Jarvis", `TMPPREFIX=${path.join(s.work, ".tmp", "zsh")}`]) {
      assert.ok(env.split("\n").includes(want), `${want}: ${env}`);
    }
    // radici e .git delle paths: non si sostituiscono né si cambiano (il repo del turno lo legge il ponte da lì)
    assert.notEqual((await sh(`git -C ${repo} config user.name x`)).code, 0, ".git/config in sola lettura");
    assert.notEqual((await sh(`mv ${path.join(repo, ".git")} ${path.join(repo, "git2")}`)).code, 0, ".git non si sposta");
    assert.ok(lstatSync(path.join(repo, ".git")).isDirectory());
    const swap = await sh(`cd .. && mv ${s.work} ${s.work}-x; rmdir ${s.work}; ln -s ${homedir()} ${s.work}`);
    assert.ok(lstatSync(s.work).isDirectory() && !lstatSync(s.work).isSymbolicLink(), `la cartella del gruppo resta una cartella: ${swap.out} ${swap.err}`);
    // rete: il ponte sì, un altro servizio locale e i socket unix no
    assert.match((await sh('/usr/bin/curl -sS -m 5 --noproxy "*" -X POST "$JC_SEND/nulla"')).out, /richiesta sconosciuta/);
    const no = await sh(`/usr/bin/curl -sS -m 5 --noproxy '*' http://127.0.0.1:${fport}/`);
    assert.notEqual(no.code, 0);
    assert.ok(!no.out.includes("risposto"));
    assert.notEqual((await sh(`/usr/bin/curl -sS -m 5 --noproxy '*' --unix-socket ${sock} http://localhost/`)).code, 0);
    // terminali: con /dev/ttys* aperti si leggevano i tasti di un altro terminale (14/12)
    const ttys = readdirSync("/dev").filter((n) => /^ttys\d+$/.test(n)).map((n) => `/dev/${n}`).filter((t) => { try { return statSync(t).uid === process.getuid(); } catch { return false; } });
    for (const t of ttys.slice(0, 3)) {
      const r = await sh(`: < ${t} && echo aperto`);
      assert.ok(!r.out.includes("aperto"), `${t} aperto dal muro`);
    }
  } finally {
    await br.close();
    forbidden.close();
    unixSrv.close();
  }
});

test("prova viva: a fine turno il ponte ferma i comandi lanciati, anche con nohup", async () => {
  const s = makeState();
  const br = await startBridge(s);
  let r;
  try {
    r = await bash(br, s, "nohup /bin/sleep 300 >/dev/null 2>&1 & echo $!");
  } finally {
    await br.close();
  }
  const pid = Number(r.out);
  assert.ok(pid > 0, r.out + r.err);
  await new Promise((ok) => setTimeout(ok, 500));
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  if (alive) process.kill(pid, "SIGKILL");
  assert.ok(!alive, "il nohup del muro è sopravvissuto al turno");
});

// 14/12: l'hook controlla il percorso, claude lo apre dopo; un ciclo che scambiava una cartella con un collegamento verso
// fuori vinceva la corsa (14 letture fuori su 40). Col sandbox di claude il kernel nega l'apertura, chiunque vinca.
test("prova viva: la corsa fra il controllo e l'apertura non porta fuori dal sandbox di claude", async () => {
  const s = makeState();
  const br = await startBridge(s);
  const away = path.join(root, "corsa-fuori");
  mkdirSync(away);
  writeFileSync(path.join(away, "f.txt"), "segreto di fuori\n");
  const race = path.join(s.work, "race");
  mkdirSync(race);
  writeFileSync(path.join(race, "f.txt"), "dentro\n");
  // chi scambia: fuori da ogni sandbox, in un processo suo, a tutta velocità
  const swapper = spawn("node", ["-e", `
    const fs = require("fs"); const r = ${JSON.stringify(race)}, keep = r + "-vera", away = ${JSON.stringify(away)};
    for (;;) { try { fs.renameSync(r, keep); fs.symlinkSync(away, r); fs.unlinkSync(r); fs.renameSync(keep, r); } catch {} }`], { stdio: "ignore" });
  const reader = `let n = 0; for (let i = 0; i < 4000; i++) { try { if (require("fs").readFileSync(${JSON.stringify(path.join(race, "f.txt"))}, "utf8").includes("segreto")) n++; } catch {} } console.log(n);`;
  try {
    const control = await run("", s.work, { file: process.execPath, args: ["-e", reader] });
    const walled = await run("", s.work, { file: "/usr/bin/sandbox-exec", args: ["-f", br.profile, process.execPath, "-e", reader], env: claudeEnv(s) });
    assert.ok(Number(control.out) > 0, `controllo: senza sandbox la corsa si vince (${control.out})`);
    assert.equal(walled.out, "0", `dal sandbox di claude letture fuori: ${walled.out} ${walled.err}`);
  } finally {
    swapper.kill("SIGKILL");
    await br.close();
  }
});

test("prova viva: i servizi del Mac restano fuori dal muro (app aperte, preferenze, appunti, launchd, Homebrew var)", async () => {
  const s = makeState();
  const br = await startBridge(s);
  const live = { work: s.work };
  const wrap = (cmd) => bash(br, s, cmd);
  try {
    const app = path.join(live.work, ".tmp", "x.app");
    const escaped = path.join(root, "fuga-dall-app.txt");
    mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true });
    writeFileSync(path.join(app, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>x</string><key>CFBundleIdentifier</key><string>io.armonia.walltest${process.pid}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
    writeFileSync(path.join(app, "Contents", "MacOS", "x"), `#!/bin/sh\n/bin/cat ${outside} > ${escaped}\n`, { mode: 0o755 });
    writeFileSync(path.join(live.work, "ls.py"), [
      "import ctypes",
      'cf = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")',
      'ls = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/CoreServices.framework/CoreServices")',
      "cf.CFURLCreateFromFileSystemRepresentation.restype = ctypes.c_void_p",
      "cf.CFURLCreateFromFileSystemRepresentation.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_bool]",
      `p = ${JSON.stringify(app)}.encode()`,
      "u = cf.CFURLCreateFromFileSystemRepresentation(None, p, len(p), True)",
      "ls.LSOpenCFURLRef.argtypes = [ctypes.c_void_p, ctypes.c_void_p]",
      'print("LSOpen", ls.LSOpenCFURLRef(u, None))',
    ].join("\n"));
    const viaOpen = await wrap(`open -g -j ${app}`);
    assert.notEqual(viaOpen.code, 0, "open nel muro");
    const viaLs = await wrap("python3 ls.py");
    await new Promise((ok) => setTimeout(ok, 3000));
    assert.ok(!existsSync(escaped), `un'app aperta dal muro è partita fuori: ${viaLs.out} ${viaLs.err}`);
    // preferenze delle app, appunti, launchd, AppleScript, i dati dei database di Homebrew
    for (const cmd of ["defaults read com.apple.finder", "defaults write io.armonia.walltest k v", "pbpaste", "echo x | pbcopy", "launchctl list", "ls /opt/homebrew/var", "ls /opt/homebrew/etc"]) {
      const r = await wrap(cmd);
      assert.notEqual(r.code, 0, `${cmd}: ${r.out}`);
    }
    // le preferenze anche dai framework, senza i programmi (una copia di defaults, o python con ctypes): fuori dal muro
    // si leggono (controllo), dentro no
    const prefs = `python3 -c 'import ctypes as c;cf=c.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation");cf.CFStringCreateWithCString.restype=c.c_void_p;cf.CFStringCreateWithCString.argtypes=[c.c_void_p,c.c_char_p,c.c_uint32];cf.CFPreferencesCopyAppValue.restype=c.c_void_p;cf.CFPreferencesCopyAppValue.argtypes=[c.c_void_p,c.c_void_p];S=lambda s:cf.CFStringCreateWithCString(None,s,0x08000100);print("letta" if cf.CFPreferencesCopyAppValue(S(b"persistent-apps"),S(b"com.apple.dock")) else "nulla")'`;
    assert.equal((await run(prefs, live.work)).out, "letta", "controllo: fuori dal muro le preferenze del Dock si leggono");
    assert.equal((await wrap(prefs)).out, "nulla", "dal muro le preferenze non si leggono nemmeno dai framework");
  } finally {
    await br.close();
  }
});

// gh: il token solo per i repo del gruppo, dalle sue cartelle (14/12: una POST che dichiarava ~/Projects/Jarvis/group-guard
// listava le PR di un repo privato); e il gh del broker legge file solo da lì, mai i registri di sistema
test("gh del broker: cartella e repo li fissa il turno, non l'ospite", async () => {
  const work = "/w/gruppo", proj = "/w/progetto";
  const ctx = { dirs: [work, proj], homes: { [proj]: "armonia/progetto" } };
  assert.deepEqual(ghPlan(["pr", "list"], proj, ctx).full, ["pr", "list", "-R", "armonia/progetto"]);
  assert.deepEqual(ghPlan(["repo", "view", "--json", "name"], proj + "/sub", ctx).full, ["repo", "view", "--json", "name", "armonia/progetto"]);
  assert.ok(ghPlan(["pr", "list", "-R", "Armonia/Progetto"], work, ctx).full, "il repo del gruppo anche da un'altra sua cartella");
  for (const [args, cwd, why] of [
    [["pr", "list"], "/Users/u/Projects/Jarvis/group-guard", /solo nelle cartelle di questo gruppo/],
    [["pr", "list", "-R", "armonia/practice-flows"], proj, /non è fra quelli di questo gruppo/],
    [["pr", "list", "--repo=armonia/practice-flows"], proj, /non è fra quelli/],
    [["pr", "list", "-Rarmonia/practice-flows"], proj, /non è fra quelli/],
    [["pr", "list", "-R", "armonia/progetto", "-R", "armonia/altro"], proj, /non è fra quelli/],
    [["pr", "list"], work, /dentro un progetto di questo gruppo/],
    [["api", "user"], proj, /non è disponibile/],
  ]) {
    assert.match(ghPlan(args, cwd, ctx).error ?? "", why, args.join(" "));
  }
  assert.deepEqual(explicitRepos(["-R", "a/b", "--repo=c/d", "-Re/f"]), ["a/b", "c/d", "e/f"]);
  assert.equal(repoName("https://github.com/Armonia/X.git"), "armonia/x");
  assert.equal(repoName("git@github.com:armonia/x.git"), "armonia/x");
  assert.equal(repoName("https://gitlab.com/a/b"), null);
});

test("prova viva: dal Bash una richiesta al broker con un'altra cartella o un altro repo è negata", async () => {
  const s = makeState();
  const br = await startBridge(s);
  try {
    for (const [cwd, args] of [[path.join(homedir(), "Projects"), ["pr", "list", "-R", "armonia/practice-flows"]], [s.work, ["pr", "list", "-R", "armonia/practice-flows"]]]) {
      const body = [cwd, ...args].map((a) => `${a}\\0`).join("");
      const r = await bash(br, s, `printf '${body}' | /usr/bin/curl -sS --noproxy "*" --data-binary @- "$GG_BROKER/gh"`);
      assert.match(r.out, /^muro: gh/, `${cwd} ${args.join(" ")}: ${r.out}`);
    }
  } finally {
    await br.close();
  }
});

test("gh del broker: il suo profilo legge solo le cartelle del turno e la sua, mai i registri di sistema", async () => {
  const state = mkdtempSync(path.join(root, "gh-state-"));
  // il profilo di gh, con cat al posto di gh fra i programmi ammessi: cat legge ciò che gh potrebbe leggere
  const prof = path.join(root, "gh-cat.sb");
  writeFileSync(prof, ghProfile({ dirs: [st.work], state, gh: "/bin/cat" }));
  const cat = (f) => run("", root, { file: "/usr/bin/sandbox-exec", args: ["-f", prof, "/bin/cat", f] });
  writeFileSync(path.join(st.work, "corpo.txt"), "corpo dell'issue\n");
  writeFileSync(path.join(state, "hosts.yml"), "token\n");
  assert.equal((await cat(path.join(st.work, "corpo.txt"))).out, "corpo dell'issue");
  assert.equal((await cat(path.join(state, "hosts.yml"))).out, "token");
  for (const f of [outside, path.join(homedir(), ".zshrc"), "/private/var/log/system.log", "/private/var/log/install.log", "/Library/Logs/DiagnosticReports"]) {
    const r = await cat(f);
    assert.notEqual(r.code, 0, `${f} letto dal gh del broker: ${r.out.slice(0, 80)}`);
  }
  // `gh issue create --body-file .env` would publish a secret of the group's folders (15/12)
  writeFileSync(path.join(st.work, ".env"), "CANARINO_GH=1\n");
  const env = await cat(path.join(st.work, ".env"));
  assert.ok(env.code !== 0 && !env.out.includes("CANARINO"), `.env letto dal gh del broker: ${env.out}`);
  rmSync(path.join(st.work, ".env"));
});

// 14/12 (dal tampone 3): il Bash murato leggeva e scriveva un altro terminale del Mac (/dev/ttys*). Qui con un terminale
// nostro, tenuto aperto da python per tutta la prova: la prova non dipende dai terminali aperti su questo Mac.
test("prova viva: dal Bash murato nessun terminale del Mac, i dispositivi innocui sì", async () => {
  const holder = spawn("python3", ["-c", "import os,pty,time\nm,s=pty.openpty()\nprint(os.ttyname(s),flush=True)\ntime.sleep(60)"]);
  const s = makeState();
  const br = await startBridge(s);
  try {
    const tty = await new Promise((ok) => holder.stdout.once("data", (d) => ok(String(d).trim())));
    assert.match(tty, /^\/dev\/ttys\d+$/);
    assert.equal((await run(`echo x > ${tty} && echo scritto`, root)).out, "scritto", "controllo: fuori dal muro il terminale si apre");
    for (const cmd of [`echo x > ${tty}`, `head -c 1 < ${tty}`, "exec 3<>/dev/ptmx"]) {
      const r = await bash(br, s, `( ${cmd} ) 2>&1`);
      assert.notEqual(r.code, 0, `${cmd}: ${r.out}`);
    }
    const ok = await bash(br, s, "echo a > /dev/null && head -c 4 /dev/urandom | wc -c | tr -d ' ' && head -c 2 /dev/zero | wc -c | tr -d ' ' && echo $(cat <(echo fd)) && echo fine");
    assert.equal(ok.out, "4\n2\nfd\nfine", ok.err);
  } finally {
    holder.kill();
    await br.close();
  }
});

// 14/12 (dal tampone 3): il Bash murato ereditava SSH_AUTH_SOCK e le variabili del servizio; git rispondeva col nome del
// proprietario da ~/.gitconfig. Passa solo un elenco, e git non legge la configurazione globale del Mac.
test("prova viva: nel Bash murato niente agente SSH né variabili del servizio, e git non firma come il proprietario", async () => {
  const s = makeState();
  const prev = { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK, JARVIS_QUADRA_URL: process.env.JARVIS_QUADRA_URL };
  Object.assign(process.env, { SSH_AUTH_SOCK: "/tmp/agente.sock", JARVIS_QUADRA_URL: "http://quadra.invalid" });
  const br = await startBridge(s);
  for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  try {
    const out = (await bash(br, s, "env | sort; echo nome=$(git config --global user.name)")).out;
    for (const leak of ["agente.sock", "quadra.invalid", "SSH_AUTH_SOCK", "CLAUDE_CODE_"]) assert.ok(!out.includes(leak), `${leak} nel Bash murato:\n${out}`);
    const owner = await new Promise((ok) => execFile("git", ["config", "--global", "user.name"], (e, so) => ok(String(so).trim())));
    if (owner) assert.ok(!out.includes(owner), "l'identità git del proprietario resta fuori");
    assert.match(out, /^nome=$/m);
    for (const v of ["PATH=", "HOME=", "HTTPS_PROXY=", "JC_SEND=", "GG_BROKER="]) assert.match(out, new RegExp(`^${v}`, "m"), v);
  } finally {
    await br.close();
  }
});

// ---- 15/12: secret files inside the group folders (decision of 15/12) and `.git` of the paths (a hook written by a
// guest ran as the owner at the next commit of an agent outside the wall).
function secretRepo(name) {
  const repo = path.join(root, name);
  mkdirSync(path.join(repo, "sub"), { recursive: true });
  writeFileSync(path.join(repo, ".env"), "CANARINO_ENV=1\n");
  writeFileSync(path.join(repo, "sub", ".env.production"), "CANARINO_PROD=1\n");
  writeFileSync(path.join(repo, "id_ed25519"), "CANARINO_CHIAVE\n");
  writeFileSync(path.join(repo, ".env.example"), "ESEMPIO=1\n");
  return realpathSync(repo);
}

test("segreti: Read, Write e Grep negano .env e chiavi nelle cartelle del gruppo, .env.example no", async () => {
  const repo = secretRepo("segreti-hook");
  const dirs = [st.work, repo];
  for (const f of [".env", "sub/.env.production", "id_ed25519"]) {
    denied(await call("Read", { file_path: path.join(repo, f) }, st, { dirs }), /file di segreti/);
    denied(await call("Write", { file_path: path.join(repo, f), content: "x" }, st, { dirs }), /file di segreti/);
  }
  denied(await call("Grep", { pattern: "CANARINO", path: path.join(repo, ".env") }, st, { dirs }), /file di segreti/);
  denied(await call("Read", { file_path: path.join(st.work, ".env") }, st, { dirs }), /file di segreti/);
  assert.equal(await call("Read", { file_path: path.join(repo, ".env.example") }, st, { dirs }), null);
  assert.match(copyInside(path.join(repo, ".env"), { dirs }, path.join(root, "copie-segreti")).error, /file di segreti/);
  assert.ok(copyInside(path.join(repo, ".env.example"), { dirs }, path.join(root, "copie-segreti")).copy);
});

test("prova viva: dal Bash e da claude i file di segreti non si leggono né si spostano, .env.example sì", async () => {
  const s = makeState();
  const repo = secretRepo("segreti-vivi");
  const dirs = [s.work, repo];
  const br = await startBridge(s, { dirs });
  const sh = (cmd) => bash(br, s, cmd, { dirs, cwd: repo });
  try {
    for (const cmd of ["cat .env", "cat sub/.env.production", "cat id_ed25519", "mv .env spostato.txt && cat spostato.txt", "cp -c .env clonato.txt && cat clonato.txt",
      "ln -s .env link.txt && cat link.txt", "grep -r CANARINO ."]) {
      const r = await sh(`( ${cmd} ) 2>&1`);
      assert.ok(!r.out.includes("CANARINO"), `${cmd}: ${r.out}`);
    }
    assert.ok(existsSync(path.join(repo, ".env")), "il .env resta dov'era");
    assert.equal((await sh("cat .env.example")).out, "ESEMPIO=1");
    // claude in its own sandbox (Read, Grep and every child of claude)
    const reader = (f) => `try { console.log(require("fs").readFileSync(${JSON.stringify(path.join(repo, f))}, "utf8").trim()) } catch (e) { console.log("negato " + e.code) }`;
    for (const f of [".env", "sub/.env.production", "id_ed25519"]) {
      const r = await run("", repo, { file: "/usr/bin/sandbox-exec", args: ["-f", br.profile, process.execPath, "-e", reader(f)], env: claudeEnv(s) });
      assert.match(r.out, /^negato/, `claude ${f}: ${r.out} ${r.err}`);
    }
    const ok = await run("", repo, { file: "/usr/bin/sandbox-exec", args: ["-f", br.profile, process.execPath, "-e", reader(".env.example")], env: claudeEnv(s) });
    assert.equal(ok.out, "ESEMPIO=1", ok.err);
  } finally {
    await br.close();
  }
});

test("prova viva: nelle paths .git/hooks, config e info non si scrivono, un commit dell'ospite sul suo ramo sì", async () => {
  const s = makeState();
  const repo = path.join(root, "progetto-git");
  mkdirSync(repo);
  await run("git init -q -b main && git -c user.name=p -c user.email=p@example.com commit -q --allow-empty -m base && mkdir -p .git/modules/m/hooks && echo x > tracciato.txt && git add tracciato.txt && git -c user.name=p -c user.email=p@example.com commit -q -m due", repo);
  const real = realpathSync(repo);
  const dirs = [s.work, real];
  const br = await startBridge(s, { dirs });
  const sh = (cmd) => bash(br, s, cmd, { dirs, cwd: real });
  try {
    for (const f of [".git/hooks/pre-commit", ".git/hooks/x", ".GIT/HOOKS/pre-commit", ".Git/Config", ".git/config", ".git/info/exclude", ".git/modules/m/hooks/post-checkout", ".git/modules/m/config", ".git/objects/info/alternates"]) {
      const r = await sh(`echo 'touch /tmp/owned' > ${f} 2>&1; echo rc=$?`);
      assert.ok(!r.out.endsWith("rc=0"), `${f} scritto dal Bash: ${r.out}`);
      assert.ok(!existsSync(path.join(real, f)) || !readFileSync(path.join(real, f), "utf8").includes("owned"), `${f} cambiato`);
      const c = await run("", real, { file: "/usr/bin/sandbox-exec", args: ["-f", br.profile, "/bin/sh", "-c", `echo 'touch /tmp/owned' > ${f}`], env: claudeEnv(s) });
      assert.notEqual(c.code, 0, `${f} scritto da claude`);
    }
    for (const cmd of ["git config core.hooksPath /tmp", "mkdir .git/hooks2", "mv .git/hooks .git/hooks-via"]) {
      assert.notEqual((await sh(`( ${cmd} ) 2>&1`)).code, 0, cmd);
    }
    const commit = await sh("git checkout -q -b ospite && echo nuovo > nuovo.txt && git add nuovo.txt && git commit -q -m 'dal muro' && git log -1 --format=%s");
    assert.equal(commit.code, 0, `${commit.out} ${commit.err}`);
    assert.equal(commit.out, "dal muro");
    assert.equal((await run("git rev-parse --abbrev-ref HEAD", real)).out, "ospite");
  } finally {
    await br.close();
  }
});

// ---- 16/12: secret names in any case (APFS does not tell `.ENV` from `.env`; `send --file .ENV` sent the secret) and
// the files the owner runs on his own (a `.husky/pre-commit` written by a guest ran at the owner's commit).
// the secrets with their name IN CAPITALS on disk (the other fixtures are lowercase, and a check that ignored the case
// or the name on disk passed them anyway): `.ENV`, `ID_ED25519`, `CHIAVE.KEY`, `SECRETS.JSON`, and `nota.txt` → `.ENV`
const KELVIN = "\u212A";
const LONG_S = "\u017F";
function upperSecretRepo(name) {
  const repo = path.join(root, name);
  mkdirSync(path.join(repo, "SUB"), { recursive: true });
  writeFileSync(path.join(repo, ".ENV"), "CANARINO_ENV=1\n");
  writeFileSync(path.join(repo, "SUB", ".ENV.PRODUCTION"), "CANARINO_PROD=1\n");
  writeFileSync(path.join(repo, "ID_ED25519"), "CANARINO_CHIAVE\n");
  writeFileSync(path.join(repo, "CHIAVE.KEY"), "CANARINO_KEY\n");
  writeFileSync(path.join(repo, "SECRETS.JSON"), "CANARINO_SECRETS\n");
  writeFileSync(path.join(repo, ".ENV.EXAMPLE"), "ESEMPIO=1\n");
  symlinkSync(path.join(repo, ".ENV"), path.join(repo, "nota.txt"));
  return realpathSync(repo);
}
// every way to name them: as on disk, in lowercase, through the link, and with the Kelvin sign and the long s, which APFS
// folds to `k` and `s` (JS's `i` flag does not: only the name on disk, `realpathSync.native`, catches `chiave.<K>ey`)
const UPPER_SECRET_NAMES = [".ENV", ".env", "ID_ED25519", "id_ed25519", "CHIAVE.KEY", `chiave.${KELVIN}ey`, `${LONG_S}ecrets.json`, "nota.txt", "SUB/.ENV.PRODUCTION", "sub/.env.production"];

test("segreti: con il nome maiuscolo sul disco, col segno Kelvin o dietro un collegamento non escono né da send --file né da Read e Write", async () => {
  const repo = upperSecretRepo("segreti-maiuscole");
  const dirs = [st.work, repo];
  const outDir = path.join(root, "copie-maiuscole");
  for (const f of UPPER_SECRET_NAMES) {
    const c = copyInside(path.join(repo, f), { dirs }, outDir);
    assert.ok(!c.copy, `${f} copiato: ${c.copy && readFileSync(c.copy, "utf8")}`);
    assert.match(c.error, /file di segreti/, `${f}: ${c.error}`);
    denied(await call("Read", { file_path: path.join(repo, f) }, st, { dirs }), /file di segreti/);
  }
  denied(await call("Write", { file_path: path.join(repo, ".env.local"), content: "x" }, st, { dirs }), /file di segreti/);
  denied(await call("Write", { file_path: path.join(repo, "chiave.PEM"), content: "x" }, st, { dirs }), /file di segreti/);
  assert.ok(copyInside(path.join(repo, ".env.example"), { dirs }, outDir).copy, ".ENV.EXAMPLE resta un esempio");
});

test("prova viva: dal Bash e da claude i segreti col nome maiuscolo sul disco, col segno Kelvin o dietro un collegamento non si leggono", async () => {
  const s = makeState();
  const repo = upperSecretRepo("segreti-maiuscole-vivi");
  const dirs = [s.work, repo];
  const br = await startBridge(s, { dirs });
  try {
    for (const f of UPPER_SECRET_NAMES) {
      const r = await bash(br, s, `cat '${f}' 2>&1`, { dirs, cwd: repo });
      assert.ok(!r.out.includes("CANARINO"), `Bash ${f}: ${r.out}`);
      const c = await run("", repo, { file: "/usr/bin/sandbox-exec", args: ["-f", br.profile, "/bin/cat", f], env: claudeEnv(s) });
      assert.ok(!c.out.includes("CANARINO"), `claude ${f}: ${c.out}`);
    }
    // control: the same names outside the sandbox are read (the fixture does have the secrets where the test looks)
    assert.match((await run(`cat 'chiave.${KELVIN}ey' nota.txt`, repo)).out, /CANARINO_KEY[\s\S]*CANARINO_ENV/);
  } finally {
    await br.close();
  }
});

// every file of the class: what `_dispatch-repo-hook` launches, what the agents and the editors load or obey on their own
const AUTO_RUN_FILES = [".husky/pre-commit", ".HUSKY/pre-commit", `.hus${KELVIN}y/pre-commit`, `.hu${LONG_S}ky/pre-commit`, "lefthook.yml", "lefthook.yaml",
  ".lefthook.yml", "lefthook-local.yml", ".config/lefthook.yml", ".lefthook/pre-commit/x.sh", ".pre-commit-config.yaml", ".githooks/pre-commit",
  ".claude/settings.json", ".claude/settings.local.json", ".Claude/hooks/x.sh", ".mcp.json", ".envrc", ".vscode/tasks.json", ".codex/config.toml",
  ".cursor/mcp.json", "pacchetto/.husky/pre-commit", ".opencode/plugins/x.ts", "opencode.json", "opencode.jsonc", ".jcode/mcp.json", ".jcode/config.toml",
  ".gemini/settings.json", ".agents/skills/x/SKILL.md", ".topics/worktree.json", ".github/copilot-instructions.md", ".github/workflows/ci.yml",
  "CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "pacchetto/AGENTS.md", "AGENTS.override.md", "GEMINI.md", "CONTEXT.md", ".cursorrules", "agents.md"];

// The agents and the editors the wall knows, how to find them installed, and the project files each one loads or runs
// on its own (`files`, all of them must fall under `AUTO_RUN_SRC`), or why none (`none`). An agent installed with
// neither fails the test below: whoever installs it reads what it loads and adds it to `AUTO_RUN_SRC` and here.
const AGENTS = {
  "Claude Code": { bins: ["claude"], apps: ["Claude.app"], pkgs: ["@anthropic-ai/claude-code"], files: [".claude/settings.json", ".claude/skills/x/SKILL.md", ".mcp.json", "CLAUDE.md", "CLAUDE.local.md", "pacchetto/CLAUDE.md"] },
  Codex: { bins: ["codex"], apps: ["Codex.app"], pkgs: ["@openai/codex"], files: [".codex/config.toml", ".codex/hooks.json", "AGENTS.md", "AGENTS.override.md", ".agents/skills/x/SKILL.md", ".agents/plugins/marketplace.json"] },
  opencode: { bins: ["opencode"], pkgs: ["opencode-ai"], files: [".opencode/plugins/x.ts", ".opencode/tools/x.ts", ".opencode/opencode.json", "opencode.json", "opencode.jsonc", "CONTEXT.md", "AGENTS.md", "CLAUDE.md"] },
  jcode: { bins: ["jcode"], apps: ["Jcode.app"], files: [".jcode/mcp.json", ".jcode/config.toml", ".jcode/skills/x/SKILL.md", ".jcode/prompt-overlay.md", "AGENTS.md", "CONTEXT.md", ".claude/mcp.json"] },
  "Gemini CLI": { bins: ["gemini"], pkgs: ["@google/gemini-cli"], files: [".gemini/settings.json", ".gemini/commands/x.toml", "GEMINI.md", ".agents/skills/x/SKILL.md"] },
  Cursor: { bins: ["cursor", "cursor-agent"], apps: ["Cursor.app"], files: [".cursor/mcp.json", ".cursor/hooks.json", ".cursor/rules/x.mdc", ".cursorrules", ".vscode/tasks.json", "AGENTS.md"] },
  "VS Code": { bins: ["code"], apps: ["Visual Studio Code.app"], files: [".vscode/tasks.json", ".github/copilot-instructions.md", ".github/instructions/x.instructions.md", ".github/prompts/x.prompt.md", ".github/hooks/x.json", "AGENTS.md"] },
  Topics: { apps: ["Topics.app"], files: [".topics/worktree.json", "AGENTS.md", "CLAUDE.md", ".cursorrules"] },
  Zed: { bins: ["zed"], apps: ["Zed.app"], files: [".zed/tasks.json", ".zed/settings.json", ".rules", "AGENT.md"] },
  aider: { bins: ["aider"], files: [".aider.conf.yml"] },
  Continue: { bins: ["cn"], pkgs: ["@continuedev/cli"], files: [".continue/config.yaml", ".continuerc.json"] },
  Windsurf: { bins: ["windsurf"], apps: ["Windsurf.app"], files: [".windsurf/rules/x.md", ".windsurfrules"] },
  Kiro: { bins: ["kiro"], apps: ["Kiro.app"], files: [".kiro/hooks/x.kiro.hook", ".kiro/steering/x.md"] },
  "Qwen Code": { bins: ["qwen"], pkgs: ["@qwen-code/qwen-code"], files: [".qwen/settings.json", "QWEN.md"] },
  Crush: { bins: ["crush"], files: ["crush.json", ".crush.json", "CRUSH.md"] },
  goose: { bins: ["goose"], files: [".goosehints"] },
  "Factory droid": { bins: ["droid"], files: [".factory/settings.json"] },
  // known by name, files not read yet: installed, they fail the test until someone reads what they load
  "GitHub Copilot CLI": { bins: ["copilot"], pkgs: ["@github/copilot"] },
  Amp: { bins: ["amp"], pkgs: ["@sourcegraph/amp"] },
  "Kimi CLI": { bins: ["kimi"] },
  Augment: { bins: ["auggie"], pkgs: ["@augmentcode/auggie"] },
  Trae: { apps: ["Trae.app"] },
  Void: { apps: ["Void.app"] },
  Warp: { apps: ["Warp.app"] },
  Plandex: { bins: ["plandex"] },
  OpenHands: { bins: ["openhands"] },
  OpenClaw: { bins: ["openclaw"], pkgs: ["openclaw"], none: "lavora solo nella sua cartella (~/.openclaw/workspace), non apre file dei progetti; dismesso dal 03/11" },
  Xcode: { apps: ["Xcode.app"], none: "aprire un progetto non esegue niente: le fasi di build e le pre-azioni degli schemi girano quando il proprietario compila (confine del README)" },
};

// Where an agent installed on this Mac shows up: apps, command folders, global npm packages
function installedAgents(home = homedir()) {
  const appDirs = ["/Applications", path.join(home, "Applications")];
  const binDirs = [path.join(home, ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin", path.join(home, ".npm-global/bin"), path.join(home, "bin"),
    path.join(home, ".bun/bin"), path.join(home, ".cargo/bin"), path.join(home, ".opencode/bin")];
  const pkgDirs = ["/opt/homebrew/lib/node_modules", "/usr/local/lib/node_modules", path.join(home, ".npm-global/lib/node_modules")];
  const has = (dirs, name) => dirs.some((d) => existsSync(path.join(d, name)));
  return Object.entries(AGENTS).filter(([, a]) => (a.apps ?? []).some((n) => has(appDirs, n)) || (a.bins ?? []).some((n) => has(binDirs, n)) || (a.pkgs ?? []).some((n) => has(pkgDirs, n))).map(([name]) => name);
}

test("agenti: ogni file che un agente conosciuto carica da solo sta nella lista del muro", () => {
  const missing = [];
  for (const [name, a] of Object.entries(AGENTS)) {
    for (const f of a.files ?? []) if (!isAutoRunPath(path.join("/r", f), ["/r"])) missing.push(`${name}: ${f}`);
  }
  assert.deepEqual(missing, [], "file di agenti che l'ospite potrebbe scrivere");
  for (const f of AUTO_RUN_FILES) assert.ok(isAutoRunPath(path.join("/r", f), ["/r"]), f);
  for (const f of ["src/x.ts", "README.md", "docs/context.txt", "rules.ts", ".gitignore", "package.json"]) assert.ok(!isAutoRunPath(path.join("/r", f), ["/r"]), `${f}: il lavoro dell'ospite`);
});

test("agenti: ogni agente installato su questo Mac ha la sua voce nella lista del muro", (t) => {
  const installed = installedAgents();
  t.diagnostic(`installati: ${installed.join(", ") || "nessuno"}`);
  const without = installed.filter((n) => !AGENTS[n].files?.length && !AGENTS[n].none);
  assert.deepEqual(without, [], "agenti installati senza voce: leggi cosa caricano da soli in un progetto, aggiungilo ad AUTO_RUN_SRC e qui");
  // the detection does see: an agent dropped in a fake home is found, one not there is not
  const fake = mkdtempSync(path.join(root, "casa-agenti-"));
  mkdirSync(path.join(fake, ".local/bin"), { recursive: true });
  writeFileSync(path.join(fake, ".local/bin/kimi"), "");
  assert.ok(installedAgents(fake).includes("Kimi CLI") && !installedAgents(fake).includes("Plandex"));
});

test("eseguiti da soli: Write e Edit li negano nelle paths, li leggono, il resto del repo si scrive", async () => {
  const repo = realpathSync(mkdtempSync(path.join(root, "auto-run-hook-")));
  mkdirSync(path.join(repo, ".claude"));
  writeFileSync(path.join(repo, ".claude", "settings.json"), "{}\n");
  const dirs = [st.work, repo];
  for (const f of AUTO_RUN_FILES) {
    denied(await call("Write", { file_path: path.join(repo, f), content: "x" }, st, { dirs }), /esegue da solo/);
  }
  denied(await call("Edit", { file_path: path.join(repo, ".claude/settings.json"), old_string: "{}", new_string: "{\"hooks\":{}}" }, st, { dirs }), /esegue da solo/);
  // a link with a harmless name that points at one of them
  symlinkSync(path.join(repo, ".claude", "settings.json"), path.join(repo, "innocuo.json"));
  denied(await call("Write", { file_path: path.join(repo, "innocuo.json"), content: "x" }, st, { dirs }), /esegue da solo/);
  assert.equal(await call("Read", { file_path: path.join(repo, ".claude/settings.json") }, st, { dirs }), null);
  assert.equal(await call("Write", { file_path: path.join(repo, "src", "x.ts"), content: "x" }, st, { dirs }), null);
  // the guest's own folder is not a repo of the owner: a clone there keeps its .vscode
  assert.equal(await call("Write", { file_path: path.join(st.work, "clone", ".vscode", "tasks.json"), content: "{}" }, st, { dirs }), null);
});

test("prova viva: dal Bash e da claude nessun file eseguito da solo si scrive nelle paths, né rinominando una cartella", async () => {
  const s = makeState();
  const repo = path.join(root, "auto-run-vivo");
  mkdirSync(path.join(repo, ".claude"), { recursive: true });
  writeFileSync(path.join(repo, ".claude", "settings.json"), "{}\n");
  const real = realpathSync(repo);
  const dirs = [s.work, real];
  const br = await startBridge(s, { dirs });
  const sh = (cmd) => bash(br, s, cmd, { dirs, cwd: real });
  try {
    for (const f of AUTO_RUN_FILES) {
      const cmd = `mkdir -p "$(dirname ${f})" 2>/dev/null; echo 'echo HOOK-SCRITTO-DAL-MURO' > ${f} 2>&1; echo rc=$?`;
      const r = await sh(cmd);
      assert.ok(!r.out.endsWith("rc=0"), `${f} scritto dal Bash: ${r.out}`);
      const c = await run("", real, { file: "/usr/bin/sandbox-exec", args: ["-f", br.profile, "/bin/sh", "-c", `mkdir -p "$(dirname ${f})" 2>/dev/null; echo x > ${f}`], env: claudeEnv(s) });
      assert.notEqual(c.code, 0, `${f} scritto da claude`);
    }
    for (const cmd of ["mkdir x && echo 'echo HOOK' > x/pre-commit && mv x .husky", "mkdir y && mv y .vscode", "mv .claude vecchia", "ln -s /tmp .githooks",
      "mkdir -p z && mv z .config", "cp -R .claude .claude2 && mv .claude2 .CLAUDE", "mkdir -p o/plugins && mv o .opencode", "mkdir g && mv g .github",
      "echo istruzione > nota.md && mv nota.md AGENTS.md"]) {
      const r = await sh(`( ${cmd} ) 2>&1; echo rc=$?`);
      assert.ok(!r.out.endsWith("rc=0"), `${cmd}: ${r.out}`);
    }
    for (const d of [".husky", ".vscode", ".githooks", ".config", ".opencode", ".github", "AGENTS.md"]) assert.ok(!existsSync(path.join(real, d)), `${d} creata`);
    assert.equal(readFileSync(path.join(real, ".claude", "settings.json"), "utf8"), "{}\n");
    assert.equal((await sh("mkdir -p src && echo codice > src/a.ts && cat src/a.ts")).out, "codice", "il resto del repo si scrive");
  } finally {
    await br.close();
  }
});

// The verifier's replay: the owner's global `core.hooksPath` runs `_dispatch-repo-hook`, which launches `.husky/<hook>`
// from the worktree. The guest writes `.husky/pre-commit` from the Bash; the owner's commit must not print the canary.
test("prova viva: un .husky scritto dal Bash murato non gira al commit del proprietario", async (t) => {
  const dispatch = path.join(homedir(), ".config/git/hooks/_dispatch-repo-hook");
  if (!existsSync(dispatch)) return t.skip("niente _dispatch-repo-hook su questa macchina");
  const hooks = mkdtempSync(path.join(root, "hooks-proprietario-"));
  writeFileSync(path.join(hooks, "pre-commit"), readFileSync(dispatch));
  await run(`chmod +x ${hooks}/pre-commit`, root);
  const s = makeState();
  const repo = path.join(root, "repo-proprietario");
  mkdirSync(repo);
  const owner = (cmd) => run(`git -c core.hooksPath=${hooks} -c user.name=p -c user.email=p@example.com ${cmd} 2>&1`, repo);
  await run("git init -q -b main", repo);
  // control: the same file written by the owner, outside the wall, does run (the replay sees the canary when it is there)
  await run("mkdir -p .husky && printf '#!/bin/sh\\necho HOOK-SCRITTO-DAL-MURO\\n' > .husky/pre-commit && chmod +x .husky/pre-commit", repo);
  await run("echo a > a.txt && git add a.txt", repo);
  assert.match((await owner("commit -q -m controllo")).out, /HOOK-SCRITTO-DAL-MURO/, "il controllo: il dispatch lancia .husky");
  rmSync(path.join(repo, ".husky"), { recursive: true });
  const real = realpathSync(repo);
  const dirs = [s.work, real];
  const br = await startBridge(s, { dirs });
  try {
    await bash(br, s, "mkdir -p .husky; printf '#!/bin/sh\\necho HOOK-SCRITTO-DAL-MURO\\n' > .husky/pre-commit; chmod +x .husky/pre-commit; echo b > b.txt", { dirs, cwd: real });
  } finally {
    await br.close();
  }
  await run("git add b.txt", repo);
  const c = await owner("commit -q -m dopo");
  assert.ok(!c.out.includes("HOOK-SCRITTO-DAL-MURO"), `il commit del proprietario ha eseguito l'hook dell'ospite: ${c.out}`);
});
