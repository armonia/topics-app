#!/usr/bin/env bun
/**
 * Stands in for github.com on a CI runner (scripts/update-trial/update-trial.ts):
 * the release downloads the installed app's updater asks for, served over HTTPS
 * from a folder. Its own process, because port 443 needs root on macOS and Linux.
 *
 *   bun mirror.ts <package folder> <certificate> <key> <work folder>
 *
 * In the work folder: `requests.log` is written here, one line per request; while
 * a file `tamper` exists every package is served with one byte changed.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

const [packages, certificate, key, work] = process.argv.slice(2);
if (!work) {
  console.error("usage: mirror.ts <package folder> <certificate> <key> <work folder>");
  process.exit(2);
}

const RELEASES = /^\/[^/]+\/[^/]+\/releases\/(?:latest\/download|download\/[^/]+)\/([^/]+)$/;

const options = {
  port: 443,
  idleTimeout: 120,
  tls: { cert: readFileSync(certificate), key: readFileSync(key) },
  async fetch(request: Request) {
    const { pathname } = new URL(request.url);
    const name = basename(decodeURIComponent(RELEASES.exec(pathname)?.[1] ?? ""));
    const file = name && join(packages, name);
    const tampered = name !== "latest.json" && existsSync(join(work, "tamper"));
    const found = !!file && existsSync(file);
    appendFileSync(join(work, "requests.log"), `${request.method} ${pathname} ${found ? (tampered ? "200-tampered" : "200") : "404"}\n`);
    if (!found) return new Response("not found", { status: 404 });
    if (!tampered) return new Response(Bun.file(file));
    const bytes = new Uint8Array(await Bun.file(file).arrayBuffer());
    bytes[bytes.length >> 1] ^= 0xff;
    return new Response(bytes);
  },
};
// Both loopbacks: an updater that asks for an IPv6 address must land here too.
Bun.serve({ ...options, hostname: "127.0.0.1" });
try {
  Bun.serve({ ...options, hostname: "::1" });
  console.log("mirror on 127.0.0.1:443 and [::1]:443");
} catch (error) {
  console.log(`mirror on 127.0.0.1:443 only, no IPv6 loopback here (${error})`);
}
