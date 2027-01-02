/** The server program of a checkout: where cargo leaves it, and building it. */
import { spawnSync } from "node:child_process";
import { join } from "node:path";

export function serverBinaryPath(repo: string): string {
  const target = process.env.CARGO_TARGET_DIR || join(repo, "server-rs", "target");
  return join(target, "release", process.platform === "win32" ? "topics-server-rs.exe" : "topics-server-rs");
}

/** Builds it (quick when nothing changed) and returns its path; throws when cargo fails. */
export function buildServerBinary(repo: string): string {
  const manifest = join(repo, "server-rs", "Cargo.toml");
  const built = spawnSync("cargo", ["build", "--release", "--manifest-path", manifest, "--bin", "topics-server-rs"], { stdio: "inherit" });
  if (built.status !== 0) throw new Error(`cargo build of the server failed (${built.error?.message ?? `exit ${built.status}`})`);
  return serverBinaryPath(repo);
}
