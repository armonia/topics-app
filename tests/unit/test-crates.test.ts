/**
 * `bun run test:crates`, run as a process against a fake checkout and a fake cargo that
 * writes down what it was asked and with which build directory.
 *
 * @covers SYSTEM-DISK-12
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const SCRIPT = join(dirname(dirname(import.meta.dir)), "scripts", "rust-port", "test-crates.ts");
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function checkout() {
  const root = mkdtempSync(join(tmpdir(), "test-crates-"));
  made.push(root);
  for (const crate of ["server-app", "server-db", "server-worktrees", "turn-host"]) {
    mkdirSync(join(root, "native", crate), { recursive: true });
    writeFileSync(join(root, "native", crate, "Cargo.toml"), "");
  }
  const bin = join(root, "bin");
  mkdirSync(bin);
  const fake = join(bin, "fake.js");
  writeFileSync(
    fake,
    `const fs = require("node:fs");
const e = process.env;
fs.mkdirSync(e.CARGO_TARGET_DIR, { recursive: true });
const args = process.argv.slice(2);
const call = { args, target: e.CARGO_TARGET_DIR, host: e.TOPICS_TURN_HOST_BIN ?? null };
fs.appendFileSync(e.FAKE_LOG, JSON.stringify(call) + "\\n");
process.exit(args.some((a) => a.includes("server-db")) ? 101 : 0);
`,
  );
  if (process.platform === "win32") writeFileSync(join(bin, "cargo.cmd"), `@"${process.execPath}" "${fake}" %*\r\n`);
  else {
    writeFileSync(join(bin, "cargo"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
    chmodSync(join(bin, "cargo"), 0o755);
  }
  return { root, bin, log: join(root, "cargo.log"), target: join(root, "native", "target", "crates") };
}

type Call = { args: string[]; target: string; host: string | null };

function run(at: ReturnType<typeof checkout>, ...args: string[]) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    // Windows spells it `Path`: one spelling only, or the fake is not found first.
    if (value !== undefined && key.toUpperCase() !== "PATH" && key !== "TOPICS_TURN_HOST_BIN") env[key] = value;
  }
  env.PATH = `${at.bin}${delimiter}${process.env.PATH}`;
  env.FAKE_LOG = at.log;
  const child = Bun.spawnSync([process.execPath, SCRIPT, ...args], { cwd: at.root, env });
  const lines = existsSync(at.log) ? readFileSync(at.log, "utf8").trim().split("\n") : new Array<string>();
  return { code: child.exitCode, calls: lines.map((line) => JSON.parse(line) as Call) };
}

describe("test:crates", () => {
  test("every crate builds in one directory, a red one does not stop the others", () => {
    const at = checkout();
    const { code, calls } = run(at, "server-db", "native/server-app");

    expect(code).toBe(1);
    expect(calls.map((c) => c.args[0])).toEqual(["build", "test", "test"]);
    expect(new Set(calls.map((c) => c.target.toLowerCase())).size).toBe(1);
    expect(calls[2]!.host).toContain(join("target", "crates", "release", "turn-host"));
    expect(existsSync(at.target)).toBe(true);
  });

  test("the build directory goes away only when the disk is under the floor", () => {
    const at = checkout();
    expect(run(at, "server-app", "--drop-target-below", "0.000001").code).toBe(0);
    expect(existsSync(at.target)).toBe(true);

    expect(run(at, "server-app", "--drop-target-below", "1000000000").code).toBe(0);
    expect(existsSync(at.target)).toBe(false);
  });

  test("the worktree tests get the turn host too", () => {
    const { calls } = run(checkout(), "server-worktrees");
    expect(calls.map((c) => c.args[0])).toEqual(["build", "test"]);
  });

  test("a crate that does not exist stops before cargo", () => {
    const { code, calls } = run(checkout(), "server-app", "nope");
    expect(code).toBe(2);
    expect(calls).toEqual(new Array());
  });
});
