import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import macHealthSource from "./assets/mac-health.py.txt" with { type: "text" };

export const MAC_HEALTH_USAGE = `usage: topics mac-health [--weekly] [--all] [--dry-run] [--report FILE]
Mac health check: startup items, security, backups, free disk, runaway processes.
Prints only the lines that wait for the owner (empty output = nothing to say).
  (none)       full monthly check
  --weekly     startup, security, backup and free disk only
  --all        print the summary even when all is fine
  --dry-run    no cards, state untouched
  --report F   where to write the full report
State, logs and optional helpers (psj, memhog, devreap, memlog, board-card) live under
MAC_HEALTH_HOME (default ~/.topics/mac-health); helpers found there as files are used.`;

const KNOWN = new Set(["--weekly", "--all", "--dry-run", "--report"]);

export function runMacHealth(args: string[]): { code: number; out: string } {
  if (args.includes("--help") || args.includes("-h")) return { code: 0, out: MAC_HEALTH_USAGE };
  for (let i = 0; i < args.length; i++) {
    if (!KNOWN.has(args[i])) return { code: 2, out: `unknown argument: ${args[i]}\n${MAC_HEALTH_USAGE}` };
    if (args[i] === "--report") {
      if (!args[i + 1]) return { code: 2, out: MAC_HEALTH_USAGE };
      i++;
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "mac-health-"));
  try {
    const script = join(dir, "mac-health.py");
    writeFileSync(script, macHealthSource);
    const env = { ...process.env, PATH: `${process.env.PATH ?? ""}:/usr/sbin:/sbin:/opt/homebrew/bin` };
    const r = spawnSync("python3", [script, ...args], { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
    if (r.error) return { code: 2, out: "python3 not found" };
    return { code: r.status ?? 2, out: ((r.stdout ?? "") + (r.stderr ?? "")).trimEnd() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
