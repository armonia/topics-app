#!/usr/bin/env node
// Il comando Bash dell'ospite, visto da claude: claude gira in un sandbox (il suo profilo, `claudeProfile`) e un secondo
// sandbox dentro il primo macOS non lo apre (sandbox_apply: Operation not permitted). Il comando lo esegue quindi il
// ponte, fuori, nel profilo del Bash; qui si manda e si riceve l'uscita, con l'esito del comando.
//   node run-client.mjs <indirizzo-del-ponte> <comando in base64> <cwd in base64>
// Un segnale (claude che ferma il comando, il turno che scade) chiude la connessione, e il ponte ferma il comando.
import http from "node:http";

const [base, cmd64, cwd64] = process.argv.slice(2);
const body = JSON.stringify({ cmd: Buffer.from(cmd64 || "", "base64").toString("utf8"), cwd: Buffer.from(cwd64 || "", "base64").toString("utf8") });
const url = new URL(`${base}/run`);
const req = http.request(url, { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
  res.on("data", (c) => process.stdout.write(c));
  res.on("end", () => {
    const code = Number(res.trailers["x-exit"] ?? res.headers["x-exit"] ?? 1);
    process.exitCode = Number.isInteger(code) ? code : 1;
  });
});
req.on("error", (e) => {
  process.stderr.write(`muro: il ponte del turno non risponde (${e.code || e.message})\n`);
  process.exitCode = 1;
});
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => { req.destroy(); process.exit(128 + ({ SIGTERM: 15, SIGINT: 2, SIGHUP: 1 })[sig]); });
req.end(body);
