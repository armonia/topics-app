#!/usr/bin/env bun
/**
 * Refuses an HTTP client of the Rust server born without a ceiling on opening a
 * connection (MP-DIAL-01): one silent address then costs the wait of the system.
 *
 * `reqwest` clients come from `native/turn-host/src/outbound_client.rs`; a hyper
 * HTTPS connector wraps a TCP connector that carries `CONNECT_CEILING`. Plain
 * `HttpConnector`s reach loopback only and are left alone. Tests and the parity
 * drivers in `src/bin` are not the server.
 *
 * Usage: `bun run check:client-ceiling`, exit 1 naming file and line.
 */
import { execFileSync } from "child_process";
import { readFileSync } from "fs";
import { join } from "path";

const DOOR = "native/turn-host/src/outbound_client.rs";

const BUILT_HERE: RegExp[] = [
  /\breqwest::(?:blocking::)?(?:(?:Client|ClientBuilder)::(?:new|builder|default)\b|get\s*\()/g,
  // An import would let the next line say `Client::new()`.
  /\buse\s+[\w:]*\breqwest::(?:blocking::)?(?:\{[^}]*\b(?:Client|ClientBuilder|get)\b|(?:Client|ClientBuilder|get)\b)/g,
  /#\[derive\([^)]*\bDefault\b[^)]*\)\]\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+\w+\s*(?:\([^;]*|\{[^}]*)\breqwest::Client\b/g,
  /\benable_(?:http1|http2|all_versions)\(\)\s*\.build\(\)/g,
];

export function isServerSource(path: string): boolean {
  if (!/^(native\/[^/]+|server-rs)\/src\/.*\.rs$/.test(path)) return false;
  return path !== DOOR && !path.includes("/src/bin/") && !/(^|[/_])tests\.rs$/.test(path);
}

/** The lines of `source` where a client is born without the ceiling. */
export function uncappedClients(source: string): number[] {
  // Comments are blanked and the inline test module is cut: the line numbers stay.
  const code = source
    .split(/#\[cfg\(test\)\]\s*(?:#\[[^\]]*\]\s*)*mod\s/)[0]!
    .replace(/^\s*\/\/.*$/gm, "");
  const found: number[] = [];
  const at = (index: number) => found.push(code.slice(0, index).split("\n").length);

  for (const rule of BUILT_HERE) for (const m of code.matchAll(rule)) at(m.index);
  // A field of type `reqwest::Client` filled by `Default`.
  for (const [, field] of code.matchAll(/\b(\w+):\s*[\w:]*\breqwest::Client\b/g)) {
    for (const m of code.matchAll(new RegExp(`\\b${field}:\\s*Default::default\\(\\)`, "g"))) at(m.index);
  }
  const https = code.search(/\bHttpsConnectorBuilder\b/);
  if (https >= 0 && !code.includes("CONNECT_CEILING")) at(https);
  return [...new Set(found)].sort((a, b) => a - b);
}

if (import.meta.main) {
  const root = join(import.meta.dir, "../..");
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "native", "server-rs"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter(isServerSource);
  const bad = files.flatMap((f) => uncappedClients(readFileSync(join(root, f), "utf8")).map((line) => `${f}:${line}`));
  if (bad.length) {
    console.error(`HTTP client without a ceiling on connecting (MP-DIAL-01). Use crate::outbound_client (${DOOR}) or CONNECT_CEILING:\n  ${bad.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`check:client-ceiling ok (${files.length} files)`);
}
