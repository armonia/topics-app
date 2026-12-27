/**
 * @covers PERSON-SIG-18
 * The requirement is Rust only: this runs its cargo tests (`tests/person_key_admin_anchor.rs`).
 *
 *   bun test native/server-system-around/person_key_admin_anchor.test.ts
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

test("a key the user writes is no key where the administrator can be asked", () => {
  const manifest = join(import.meta.dir, "Cargo.toml");
  const run = Bun.spawnSync(["cargo", "test", "--manifest-path", manifest, "--test", "person_key_admin_anchor"], { stdout: "pipe", stderr: "pipe" });
  expect(run.exitCode, run.stdout.toString() + run.stderr.toString()).toBe(0);
}, 600_000);
