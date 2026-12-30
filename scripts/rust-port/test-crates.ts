/**
 * `cargo test` on several crates of `native/` with one build directory.
 *
 * Each crate has its own lock file and, on its own, its own `target`: testing them one by
 * one rebuilds the same dependencies once per crate, tens of GB per checkout.
 *
 *   bun run test:crates <crate...> [--drop-target-below <GB>]
 *
 * `--drop-target-below` removes the build directory at the end when the disk that holds it
 * has less than that free. Off by default: a developer keeps the warm cache.
 */
import { existsSync, rmSync, statfsSync } from "node:fs";
import { join } from "node:path";

/** Crates whose tests launch the turn host, which is a crate of its own. */
const NEEDS_TURN_HOST = ["server-app", "server-native-agent", "server-worktrees"];
const USAGE = "usage: bun run test:crates <crate...> [--drop-target-below <GB>]";

function refuse(why: string): never {
  console.error(`${why}\n${USAGE}`);
  process.exit(2);
}

const crates: string[] = [];
let floorGb = 0;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--drop-target-below") {
    floorGb = Number(args[++i]);
    if (!(floorGb > 0)) refuse("--drop-target-below wants a number of GB");
  } else if (args[i]!.startsWith("-")) refuse(`unknown option ${args[i]}`);
  else crates.push(args[i]!.replace(/^native[\\/]/, "").replace(/[\\/]$/, ""));
}
if (!crates.length) refuse("name at least one crate");

const root = process.cwd();
const manifest = (crate: string) => join(root, "native", crate, "Cargo.toml");
const unknown = crates.filter((crate) => !existsSync(manifest(crate)));
if (unknown.length) refuse(`no such crate in native/: ${unknown.join(", ")}`);

// Ours alone, whatever CARGO_TARGET_DIR the caller has: it is the one we may delete.
const target = join(root, "native", "target", "crates");
const env: Record<string, string | undefined> = {
  ...process.env,
  CARGO_TARGET_DIR: target,
  // Debug info and incremental state are most of the weight, and a test run reads neither.
  CARGO_PROFILE_DEV_DEBUG: process.env.CARGO_PROFILE_DEV_DEBUG ?? "0",
  CARGO_INCREMENTAL: process.env.CARGO_INCREMENTAL ?? "0",
};

const cargo = Bun.which("cargo", { PATH: process.env.PATH ?? "" }) ?? refuse("cargo is not on PATH");
async function run(command: string, crate: string, extra: string[] = []): Promise<boolean> {
  console.log(`\n== cargo ${command} ${crate}`);
  const child = Bun.spawn([cargo, command, ...extra, "--manifest-path", manifest(crate)], {
    cwd: root,
    env,
    stdio: ["inherit", "inherit", "inherit"],
  });
  return (await child.exited) === 0;
}

const failed: string[] = [];
if (!env.TOPICS_TURN_HOST_BIN && crates.some((crate) => NEEDS_TURN_HOST.includes(crate))) {
  // Their tests look under native/turn-host/target, where a shared target never puts it, and on
  // Linux they skip their measure without failing when it is missing.
  if (await run("build", "turn-host", ["--release"])) {
    env.TOPICS_TURN_HOST_BIN = join(target, "release", process.platform === "win32" ? "turn-host.exe" : "turn-host");
  } else failed.push("turn-host (build)");
}
for (const crate of crates) if (!(await run("test", crate))) failed.push(crate);

console.log(`\n${crates.length} crates, failed: ${failed.join(", ") || "none"}`);
if (floorGb && existsSync(target)) {
  const disk = statfsSync(target);
  const freeGb = (disk.bavail * disk.bsize) / 1e9;
  if (freeGb < floorGb) {
    rmSync(target, { recursive: true, force: true });
    console.log(`removed ${target}: ${freeGb.toFixed(0)} GB free, under ${floorGb}`);
  }
}
process.exit(failed.length ? 1 : 0);
