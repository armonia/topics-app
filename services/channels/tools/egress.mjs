// La rete dei turni degli ospiti: il sandbox lascia uscire solo verso 127.0.0.1, e qui c'è il proxy che apre
// verso fuori solo i domini ammessi. curl, git, npm, pip e node (NODE_USE_ENV_PROXY) leggono HTTPS_PROXY.
// Un dominio fuori elenco riceve 403 e una riga in wall.log: prima un ospite poteva mandare dati ovunque (04/11).
import { createServer, request } from "node:http";
import net from "node:net";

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

export async function startEgress({ list, note = () => {} }) {
  const server = createServer((req, res) => {
    req.on("error", () => {});
    // HTTP in chiaro: la richiesta arriva con l'URL intero
    let u;
    try { u = new URL(req.url); } catch { res.writeHead(400); return res.end("muro: richiesta non valida\n"); }
    if (!allowed(u.hostname, list)) {
      note("rete", u.hostname, "negato");
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      return res.end(`muro: ${u.hostname} non è fra i domini ammessi nelle chat di gruppo.\n`);
    }
    const up = request(u, { method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  server.on("connect", (req, sock, head) => {
    // chi chiude di colpo (curl dopo il 403) non deve far cadere il ponte
    sock.on("error", () => {});
    const [host, port = "443"] = String(req.url).split(/:(?=\d+$)/);
    if (!allowed(host, list)) {
      note("rete", host, "negato");
      return sock.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nmuro: ${host} non è fra i domini ammessi nelle chat di gruppo.\n`);
    }
    const up = net.connect(Number(port), host, () => {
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
