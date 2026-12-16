// La rete dei turni degli ospiti: il sandbox lascia uscire solo verso 127.0.0.1, e qui c'è il proxy che apre
// verso fuori solo i domini ammessi. curl, git, npm, pip e node (NODE_USE_ENV_PROXY) leggono HTTPS_PROXY.
// Un dominio fuori elenco riceve 403 e una riga in wall.log: prima un ospite poteva mandare dati ovunque (04/11).
import { createServer, request } from "node:http";
import { lookup } from "node:dns/promises";
import net, { BlockList, isIP } from "node:net";

// Indirizzi che dal muro non si raggiungono: loopback, privati, link-local, tailnet (100.64/10), multicast. IPv6: solo
// l'unicast globale 2000::/3, meno 6to4 (2002::/16) e Teredo (2001::/32), che incapsulano un IPv4 qualsiasi.
const PRIVATE = new BlockList();
for (const [o, n] of [[[0, 0, 0, 0], 8], [[10, 0, 0, 0], 8], [[100, 64, 0, 0], 10], [[127, 0, 0, 0], 8], [[169, 254, 0, 0], 16], [[172, 16, 0, 0], 12], [[192, 168, 0, 0], 16], [[224, 0, 0, 0], 4]]) PRIVATE.addSubnet(o.join("."), n, "ipv4");
export const PRIVATE_SUFFIX = [".local", ".localhost", ".internal", ".lan", ".home.arpa", ".ts.net"];
export function isPrivateAddress(addr) {
  const fam = isIP(addr);
  if (fam === 4) return PRIVATE.check(addr, "ipv4");
  if (fam !== 6) return true;
  const first = parseInt(addr.split(":")[0] || "0", 16);
  const second = parseInt(addr.split(":")[1] || "0", 16);
  if (!(first >= 0x2000 && first <= 0x3fff)) return true;
  return first === 0x2002 || (first === 0x2001 && second === 0);
}
// L'indirizzo pubblico a cui collegarsi per `host`, o {why} se il nome è locale o porta a un indirizzo privato. Ci si
// collega all'indirizzo risolto qui, non al nome: un DNS che cambia risposta fra controllo e connessione non porta dentro.
export async function publicTarget(raw) {
  const host = String(raw || "").replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (isIP(host)) return isPrivateAddress(host) ? { why: "indirizzo locale o privato" } : { address: host };
  if (!host.includes(".") || /^[\d.]+$/.test(host) || PRIVATE_SUFFIX.some((s) => host.endsWith(s))) return { why: "nome di rete locale" };
  let addrs;
  try {
    addrs = await Promise.race([lookup(host, { all: true }), new Promise((_, ko) => setTimeout(() => ko(new Error("timeout")), 4000))]);
  } catch { return { why: "il nome non si risolve" }; }
  if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) return { why: "il nome porta a un indirizzo locale o privato" };
  return { address: addrs[0].address };
}

// «github.com» vale anche per i sottodomini; «*.x» solo per i sottodomini
export function allowed(host, list) {
  const h = String(host || "").toLowerCase().replace(/\.$/, "");
  if (!h || net.isIP(h)) return false;
  return list.some((d) => {
    const x = d.toLowerCase().trim();
    if (!x) return false;
    if (x.startsWith("*.")) return h.endsWith(x.slice(1));
    return h === x || h.endsWith("." + x);
  });
}

// `list`: i domini ammessi. `publicOnly`: al posto dell'elenco, ogni nome che porta solo a indirizzi pubblici (il proxy
// del processo claude murato: WebFetch e server MCP remoti; il Bash dell'ospite resta sull'elenco).
export async function startEgress({ list = [], note = () => {}, publicOnly = false }) {
  // dove collegarsi, o {why}
  const target = async (host) => {
    if (publicOnly) return publicTarget(host);
    return allowed(host, list) ? { address: host } : { why: "non è fra i domini ammessi nelle chat di gruppo" };
  };
  const server = createServer(async (req, res) => {
    req.on("error", () => {});
    // HTTP in chiaro: la richiesta arriva con l'URL intero
    let u;
    try { u = new URL(req.url); } catch { res.writeHead(400); return res.end("muro: richiesta non valida\n"); }
    const t = await target(u.hostname);
    if (t.why) {
      note("rete", u.hostname, "negato");
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      return res.end(`muro: ${u.hostname}: ${t.why}.\n`);
    }
    const up = request(u, { method: req.method, headers: req.headers, lookup: (_h, _o, cb) => cb(null, t.address, isIP(t.address) || 4) }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  server.on("connect", async (req, sock, head) => {
    // chi chiude di colpo (curl dopo il 403) non deve far cadere il ponte
    sock.on("error", () => {});
    const [host, port = "443"] = String(req.url).split(/:(?=\d+$)/);
    const t = await target(host);
    if (t.why) {
      note("rete", host, "negato");
      return sock.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nmuro: ${host}: ${t.why}.\n`);
    }
    const up = net.connect(Number(port), t.address, () => {
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) up.write(head);
      up.pipe(sock);
      sock.pipe(up);
    });
    up.on("error", () => sock.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
    sock.on("close", () => up.destroy());
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
