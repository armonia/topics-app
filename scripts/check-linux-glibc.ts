/**
 * Reads the glibc every program inside a built .deb asks for and fails above a
 * ceiling (RELEASE-13).
 *
 *   bun scripts/check-linux-glibc.ts <max, e.g. 2.39> <package.deb>...
 *
 * Needs dpkg-deb and readelf, so Linux only. The loader refuses a program whose
 * version needs the system does not have, so those are what is read.
 */
import { mkdtempSync, openSync, readSync, closeSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

/** Highest GLIBC_x.y in the version needs `readelf -W --version-info` prints, or null. */
export function requiredGlibc(readelf: string): string | null {
  let max: string | null = null;
  // Only the needs section prints `<offset>:   Name:`; a library's own definitions print `Rev:` first.
  for (const m of readelf.matchAll(/^\s*(?:0x)?[0-9a-f]+:\s+Name: GLIBC_(\d+(?:\.\d+)+)\s/gm)) {
    if (max === null || compareVersions(m[1]!, max) > 0) max = m[1]!;
  }
  return max;
}

export function compareVersions(a: string, b: string): number {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function isElf(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(4);
    return readSync(fd, head, 0, 4, 0) === 4 && head.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  } finally {
    closeSync(fd);
  }
}

function run(cmd: string[]): string {
  const p = Bun.spawnSync(cmd, { env: { ...process.env, LC_ALL: "C" } });
  if (p.exitCode !== 0) throw new Error(`${cmd.join(" ")} exited ${p.exitCode}: ${p.stderr.toString()}`);
  return p.stdout.toString();
}

function check(max: string, deb: string): boolean {
  const dir = mkdtempSync(join(tmpdir(), "glibc-"));
  try {
    run(["dpkg-deb", "-x", deb, dir]);
    let read = 0;
    let ok = true;
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name);
      if (!entry.isFile() || !isElf(path)) continue;
      read++;
      const needs = requiredGlibc(run(["readelf", "-W", "--version-info", path]));
      const over = needs !== null && compareVersions(needs, max) > 0;
      console.log(`${over ? "TOO NEW" : "ok     "} ${relative(dir, path)}: ${needs ? `glibc ${needs}` : "no glibc"}`);
      if (over) ok = false;
    }
    if (read === 0) console.error(`${deb}: no program to read`);
    return ok && read > 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [max, ...debs] = process.argv.slice(2);
  if (!max || !/^\d+\.\d+$/.test(max) || debs.length === 0) {
    console.error("usage: bun scripts/check-linux-glibc.ts <max> <package.deb>...");
    process.exit(2);
  }
  const results = debs.map((deb) => check(max, deb));
  if (results.includes(false)) {
    console.error(`::error::the Linux packages do not start on glibc ${max}`);
    process.exit(1);
  }
}
