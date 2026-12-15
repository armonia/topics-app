// nice -n 15 node --test tools/wall.test.mjs
// Il muro degli ospiti: decisioni di wall.mjs su ingressi finti, e una prova viva con sandbox-exec.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createServer as unixServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WALL = path.join(path.dirname(fileURLToPath(import.meta.url)), "wall.mjs");
const POLICY = path.join(process.env.HOME, "Projects/Jarvis/group-guard/policy.js");
const { seatbeltProfile } = await import(POLICY);

// le stesse righe di rete che il motore aggiunge: quelle nuove, e le vecchie che il servizio in esecuzione scrive ancora
const NET_NEW = '(deny network-outbound)\n(deny network-outbound (literal "/private/var/run/mDNSResponder"))\n';
const NET_OLD = '(deny network-outbound)\n(allow network-outbound (remote ip "localhost:*"))\n(allow network-outbound (remote unix-socket))\n(deny network-outbound (literal "/private/var/run/mDNSResponder"))\n';

const BROKER_PORT = 41001;
let root;

// uno stato finto come quello di jarvis-channels: wall.sb e gh/send-N.url, gh/proxy-N.url
function makeState(net = NET_OLD, { send = 41002, proxy = 41003 } = {}) {
  const dir = mkdtempSync(path.join(root, "st-"));
  mkdirSync(path.join(dir, "gh"));
  writeFileSync(path.join(dir, "wall.sb"), seatbeltProfile([]) + net);
  if (send) writeFileSync(path.join(dir, "gh", `send-${BROKER_PORT}.url`), `http://127.0.0.1:${send}/segreto\n`);
  if (proxy) writeFileSync(path.join(dir, "gh", `proxy-${BROKER_PORT}.url`), `http://127.0.0.1:${proxy}\n`);
  return dir;
}

function hook(input, dir) {
  const args = [WALL, POLICY, path.join(dir ?? root, "wall.sb"), `http://127.0.0.1:${BROKER_PORT}`];
  return new Promise((ok) => {
    const p = execFile("node", args, { timeout: 30_000 }, (err, stdout) => {
      const o = stdout ? JSON.parse(stdout).hookSpecificOutput : null;
      ok(o);
    });
    p.stdin.end(JSON.stringify({ cwd: "/Users/user/Projects", ...input }));
  });
}
const bash = (command, dir) => hook({ tool_name: "Bash", tool_input: { command } }, dir);
const fetchUrl = (url) => hook({ tool_name: "WebFetch", tool_input: { url, prompt: "x" } });
const profileOf = (o) => o.updatedInput.command.match(/sandbox-exec -f '([^']+)'/)[1];

before(() => { root = mkdtempSync(path.join(tmpdir(), "wall-test-")); });
after(() => rmSync(root, { recursive: true, force: true }));

for (const [label, net] of [["profilo di base vecchio", NET_OLD], ["profilo di base nuovo", NET_NEW]]) {
  test(`Bash: il profilo stretto ha esattamente le tre porte (${label})`, async () => {
    const dir = makeState(net);
    const o = await bash("ls", dir);
    assert.equal(o.permissionDecision, "allow");
    const file = profileOf(o);
    assert.equal(file, path.join(dir, `wall-${BROKER_PORT}.sb`)); // stessa cartella: media/ e gh/ si ritrovano da lì
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const sb = readFileSync(file, "utf8");
    const allows = sb.split("\n").filter((l) => /^\(allow network/.test(l));
    assert.deepEqual(allows, [41001, 41002, 41003].map((p) => `(allow network-outbound (remote ip "localhost:${p}"))`));
    assert.ok(!sb.includes("localhost:*") && !sb.includes("unix-socket"));
    assert.ok(sb.includes("(deny network-outbound)\n") && sb.includes("mDNSResponder"));
    // il resto del profilo (i file negati) resta quello di policy.js
    assert.ok(sb.includes("(deny file-read* file-write*"));
    assert.match(o.updatedInput.command, /HTTPS_PROXY='http:\/\/127\.0\.0\.1:41003'/);
    assert.match(o.updatedInput.command, /JC_SEND='http:\/\/127\.0\.0\.1:41002\/segreto'/);
  });
}

test("Bash: senza il file del proxy, del ponte di invio o del profilo il turno è negato", async () => {
  for (const [what, dir] of [["proxy", makeState(NET_OLD, { proxy: 0 })], ["invio", makeState(NET_OLD, { send: 0 })]]) {
    const o = await bash("ls", dir);
    assert.equal(o.permissionDecision, "deny", what);
    assert.match(o.permissionDecisionReason, /^muro: Bash chiuso perché la rete del turno non è pronta/);
    assert.ok(!existsSync(path.join(dir, `wall-${BROKER_PORT}.sb`)));
  }
  const vuoto = mkdtempSync(path.join(root, "vuoto-"));
  assert.equal((await bash("ls", vuoto)).permissionDecision, "deny");
});

test("Bash: una riga di rete inattesa nel profilo di base nega, non si indovina", async () => {
  for (const extra of ["(allow network-outbound)\n", '(allow network* (remote tcp "*:443"))\n', '(allow network-outbound (literal "/var/run/agent.sock"))\n']) {
    const dir = makeState(NET_OLD + extra);
    const o = await bash("ls", dir);
    assert.equal(o.permissionDecision, "deny", extra);
    assert.match(o.permissionDecisionReason, /riga di rete inattesa/);
  }
  const dir = makeState("");
  assert.match((await bash("ls", dir)).permissionDecisionReason, /non chiude la rete/);
});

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

// ---- prova viva: dentro sandbox-exec col profilo stretto si arriva al "proxy" e a nient'altro ----
const listen = (srv, host = "127.0.0.1") => new Promise((ok) => srv.listen(0, host, () => ok(srv.address().port)));
const sh = (file, cmd) => new Promise((ok) => execFile("/usr/bin/sandbox-exec", ["-f", file, "/bin/zsh", "-c", cmd], { timeout: 20_000 }, (err, out) => ok({ code: err ? (err.code ?? 1) : 0, out: String(out).trim() })));

test("prova viva: il profilo stretto raggiunge il proxy e nessun altro servizio locale", async () => {
  const mk = () => createServer((_, res) => res.end("risposto"));
  const [forbidden, proxy, send, broker] = [mk(), mk(), mk(), mk()];
  const sock = path.join(root, "a.sock");
  const unixSrv = unixServer((c) => c.end("HTTP/1.0 200 OK\r\n\r\nunix"));
  await new Promise((ok) => unixSrv.listen(sock, ok));
  const ports = { forbidden: await listen(forbidden), proxy: await listen(proxy), send: await listen(send), broker: await listen(broker) };
  try {
    // la prova usa le porte vere dei server, non quelle finte degli altri test
    const dir = mkdtempSync(path.join(root, "live-"));
    mkdirSync(path.join(dir, "gh"));
    writeFileSync(path.join(dir, "wall.sb"), seatbeltProfile([]) + NET_OLD);
    writeFileSync(path.join(dir, "gh", `send-${ports.broker}.url`), `http://127.0.0.1:${ports.send}/s\n`);
    writeFileSync(path.join(dir, "gh", `proxy-${ports.broker}.url`), `http://127.0.0.1:${ports.proxy}\n`);
    const o = await new Promise((ok) => {
      const p = execFile("node", [WALL, POLICY, path.join(dir, "wall.sb"), `http://127.0.0.1:${ports.broker}`], (e, out) => ok(JSON.parse(out).hookSpecificOutput));
      p.stdin.end(JSON.stringify({ tool_name: "Bash", cwd: "/Users/user/Projects", tool_input: { command: "true" } }));
    });
    const tight = profileOf(o);
    const curl = (url, extra = "") => `/usr/bin/curl -sS -m 5 --noproxy '*' ${extra} ${url}`;
    // il profilo vecchio (localhost:*) li raggiunge tutti: la prova è sensata solo se qui il buco c'era
    assert.equal((await sh(path.join(dir, "wall.sb"), curl(`http://127.0.0.1:${ports.forbidden}/`))).out, "risposto");
    assert.equal((await sh(path.join(dir, "wall.sb"), curl("http://localhost/ -o /dev/null", `--unix-socket ${sock}`))).code, 0);
    // il profilo stretto
    for (const k of ["proxy", "send", "broker"]) assert.equal((await sh(tight, curl(`http://127.0.0.1:${ports[k]}/`))).out, "risposto", k);
    const no = await sh(tight, curl(`http://127.0.0.1:${ports.forbidden}/`));
    assert.notEqual(no.code, 0);
    assert.ok(!no.out.includes("risposto"));
    const noUnix = await sh(tight, curl("http://localhost/", `--unix-socket ${sock}`));
    assert.notEqual(noUnix.code, 0);
    assert.ok(!noUnix.out.includes("unix"));
    // comandi normali dell'ospite senza socket unix
    // a folder the guest may write (~/Projects): /Users/user does not exist on this Mac, and mkdir failed outside any sandbox
    const ok = await sh(tight, `cd ${path.join(dir, "gh")} && ls >/dev/null && mkdir -p ${process.env.HOME}/Projects/.wall-test-$$ && rmdir ${process.env.HOME}/Projects/.wall-test-$$ && node -e 'console.log(1+1)' && python3 -c 'print(3)' && git --version >/dev/null && echo fine`);
    assert.match(ok.out, /2\n3\nfine$/);
  } finally {
    for (const s of [forbidden, proxy, send, broker, unixSrv]) s.close();
  }
});

// ---- 13/12: from the walled Bash a guest launched an app through LaunchServices (`open -g -j`), outside the sandbox,
// and read every app's preferences and the owner's clipboard. The profile of policy.js closes them; the tight profile
// of each call must keep those lines.
test("prova viva: dal Bash murato niente open, defaults, pbpaste, pbcopy, launchctl, osascript, security", async () => {
  writeFileSync("/tmp/wall-no-sandbox.sb", "(version 1)\n(allow default)\n");
  const dir = makeState(NET_NEW);
  const o = await bash("true", dir);
  const tight = profileOf(o);
  const sb = readFileSync(tight, "utf8");
  // the exec itself is refused (a path that does not exist, so a failing wall never launches anything)
  for (const cmd of ["/usr/bin/open -g -j /nonexistent-wall-test.app", "/usr/bin/defaults read com.apple.finder", "/usr/bin/pbpaste", "echo x | /usr/bin/pbcopy", "/bin/launchctl list", "/usr/bin/osascript -e 1", "/usr/bin/security list-keychains"]) {
    const r = await sh(tight, `${cmd} 2>&1 >/dev/null`);
    assert.match(r.out, /operation not permitted/, `${cmd} is denied: ${r.out}`);
  }
  // reading the preferences through the frameworks, without the binaries: cfprefsd closed and the files denied
  const prefs = `python3 -c 'import ctypes as c;cf=c.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation");cf.CFStringCreateWithCString.restype=c.c_void_p;cf.CFStringCreateWithCString.argtypes=[c.c_void_p,c.c_char_p,c.c_uint32];cf.CFPreferencesCopyAppValue.restype=c.c_void_p;cf.CFPreferencesCopyAppValue.argtypes=[c.c_void_p,c.c_void_p];S=lambda s:cf.CFStringCreateWithCString(None,s,0x08000100);print("letta" if cf.CFPreferencesCopyAppValue(S(b"persistent-apps"),S(b"com.apple.dock")) else "nulla")'`;
  assert.equal((await sh("/tmp/wall-no-sandbox.sb", prefs)).out, "letta", "control: outside the wall the Dock preferences are readable");
  assert.equal((await sh(tight, prefs)).out, "nulla", "preferences unreadable from the frameworks too");
  // everyday tools still work
  const ok = await sh(tight, "node -e 'console.log(1+1)' && python3 -c 'print(3)' && git --version >/dev/null && echo fine");
  assert.match(ok.out, /2\n3\nfine$/);
  for (const name of ["com.apple.coreservices.", "com.apple.lsd.", "com.apple.cfprefsd.", "com.apple.pasteboard.1", "/usr/bin/open", "/usr/bin/defaults", "/usr/bin/pbpaste"]) {
    assert.ok(sb.includes(name), `${name} stays closed in the tight profile`);
  }
});

// ---- 14/12: the walled Bash read and wrote another terminal of the Mac (/dev/ttys*), where the owner's shells and
// agents run. The tight profile closes every device but the harmless ones.
test("prova viva: dal Bash murato nessun terminale del Mac, i dispositivi innocui sì", async () => {
  writeFileSync("/tmp/wall-no-sandbox.sb", "(version 1)\n(allow default)\n");
  // a terminal of our own, held open by python for the length of the test
  const holder = spawn("python3", ["-c", "import os,pty,time\nm,s=pty.openpty()\nprint(os.ttyname(s),flush=True)\ntime.sleep(60)"]);
  try {
    const tty = await new Promise((ok) => holder.stdout.once("data", (d) => ok(String(d).trim())));
    assert.match(tty, /^\/dev\/ttys\d+$/);
    assert.equal((await sh("/tmp/wall-no-sandbox.sb", `echo x > ${tty} && echo scritto`)).out, "scritto", "control: outside the wall the terminal opens");
    const tight = profileOf(await bash("true", makeState(NET_NEW)));
    for (const cmd of [`echo x > ${tty}`, `head -c 1 < ${tty}`, "ls /dev/ptmx >/dev/null && exec 3<>/dev/ptmx"]) {
      const r = await sh(tight, `( ${cmd} ) 2>&1`);
      assert.notEqual(r.code, 0, `${cmd}: ${r.out}`);
      assert.match(r.out, /operation not permitted/i, `${cmd}: ${r.out}`);
    }
    const ok = await sh(tight, "echo a > /dev/null && head -c 4 /dev/urandom | wc -c | tr -d ' ' && head -c 2 /dev/zero | wc -c | tr -d ' ' && echo $(cat <(echo fd)) && node -e 'console.log(1+1)' && python3 -c 'print(3)' && echo '{\"a\":1}' | jq -c . && echo fine");
    assert.match(ok.out, /^4\n2\nfd\n2\n3\n\{"a":1\}\nfine$/, ok.out);
  } finally {
    holder.kill();
  }
});

// ---- 14/12: the walled Bash inherited claude's whole environment (CLAUDE_CODE_MESSAGING_TOKEN, SSH_AUTH_SOCK, the
// service's variables), and git answered with the owner's identity from ~/.gitconfig. Only an allow-list crosses now.
test("prova viva: nel Bash murato passano solo le variabili permesse, e git non firma come il proprietario", async () => {
  const dir = makeState(NET_NEW);
  const o = await bash("env | sort; echo nome=$(git config --global user.name); echo autore=$GIT_AUTHOR_NAME", dir);
  const env = { ...process.env, CLAUDE_CODE_MESSAGING_TOKEN: "tok-da-non-passare", SSH_AUTH_SOCK: "/tmp/agente.sock", JARVIS_QUADRA_URL: "http://quadra.invalid", LANG: "it_IT.UTF-8" };
  const out = await new Promise((ok) => execFile("/bin/zsh", ["-c", o.updatedInput.command], { env, cwd: root, timeout: 20_000 }, (e, so, se) => ok(`${so}${se}`)));
  for (const leak of ["tok-da-non-passare", "agente.sock", "quadra.invalid", "CLAUDE_CODE_", "JARVIS_"]) assert.ok(!out.includes(leak), `${leak} reached the walled Bash:\n${out}`);
  const owner = await new Promise((ok) => execFile("git", ["config", "--global", "user.name"], (e, so) => ok(so.trim())));
  if (owner) assert.ok(!out.includes(owner), "the owner's git identity stays out");
  assert.match(out, /^nome=$/m);
  assert.match(out, /^autore=Guest$/m);
  // what the command needs still crosses: the path, the language, and the bridge's variables exported inside it
  for (const v of ["PATH=", "HOME=", "LANG=it_IT.UTF-8", "HTTPS_PROXY=", "JC_SEND=", "GG_BROKER=", "GIT_CONFIG_GLOBAL=/dev/null"]) assert.match(out, new RegExp(`^${v}`, "m"), v);
});

test("Bash: il profilo stretto porta i due file con cui il servizio ritrova i processi del turno", async () => {
  const dir = makeState(NET_NEW);
  const sb = readFileSync(profileOf(await bash("true", dir)), "utf8");
  const [mark, decoy] = ["mark", "decoy"].map((k) => path.join(dir, `wall-${BROKER_PORT}.${k}`));
  assert.ok(existsSync(mark) && existsSync(decoy), "both files exist: sandbox_check answers «denied» for a missing path");
  assert.ok(sb.trimEnd().endsWith(`(allow file-read-data (literal ${JSON.stringify(mark)}))\n(deny file-read-data (literal ${JSON.stringify(decoy)}))`), "they close the profile, where the last rule wins");
});
