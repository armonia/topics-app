// nice -n 15 node --test tools/wall.test.mjs
// Il muro degli ospiti: decisioni di wall.mjs su ingressi finti, e una prova viva con sandbox-exec.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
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
    const ok = await sh(tight, `cd ${path.join(dir, "gh")} && ls >/dev/null && mkdir -p /Users/user/Projects/.wall-test-$$ && rmdir /Users/user/Projects/.wall-test-$$ && node -e 'console.log(1+1)' && python3 -c 'print(3)' && git --version >/dev/null && echo fine`);
    assert.match(ok.out, /2\n3\nfine$/);
  } finally {
    for (const s of [forbidden, proxy, send, broker, unixSrv]) s.close();
  }
});
