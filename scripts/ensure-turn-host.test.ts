/**
 * scripts/ensure-turn-host.sh: the Rust turn host is built when its binary is
 * missing or older than a source, and left alone when it is up to date. The
 * build command is a fake that records its calls and writes a binary: cargo
 * never runs here.
 *
 * @covers CCLI-04
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const SCRIPT = resolve(import.meta.dir, "ensure-turn-host.sh");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    // A test may leave the crate read-only, as a release folder is.
    spawnSync("chmod", ["-R", "u+w", root]);
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "topics-ensure-turn-host-"));
  roots.push(root);
  const tree = join(root, "tree");
  const crate = join(tree, "native", "turn-host");
  mkdirSync(join(crate, "src", "shell"), { recursive: true });
  writeFileSync(join(crate, "Cargo.toml"), "[package]\nname = \"fake\"\n");
  writeFileSync(join(crate, "Cargo.lock"), "# lock\n");
  writeFileSync(join(crate, "src", "main.rs"), "fn main() {}\n");
  writeFileSync(join(crate, "src", "shell", "guard.sh"), "# guard\n");
  const calls = join(root, "calls");
  const fake = join(root, "fake-build.sh");
  // Like cargo: writes the binary under $CARGO_TARGET_DIR when set, else ./target.
  writeFileSync(fake, [
    "#!/bin/bash",
    `echo "$PWD" >> ${JSON.stringify(calls)}`,
    'out="${CARGO_TARGET_DIR:-target}/release"',
    'mkdir -p "$out" && printf "#!/bin/sh\\n" > "$out/turn-host" && chmod +x "$out/turn-host"',
  ].join("\n"));
  chmodSync(fake, 0o755);
  const failing = join(root, "failing-build.sh");
  writeFileSync(failing, `#!/bin/bash\necho "$PWD" >> ${JSON.stringify(calls)}\necho "error[E0425]: cannot find value" >&2\nexit 101\n`);
  chmodSync(failing, 0o755);
  const bin = join(crate, "target", "release", "turn-host");
  const run = (env: Record<string, string> = {}) =>
    spawnSync("/bin/bash", [SCRIPT, tree], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: root, TOPICS_TURN_HOST_BUILD_CMD: fake, ...env } });
  const callCount = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").length : 0);
  const age = (path: string, secondsAgo: number) => {
    const t = Date.now() / 1000 - secondsAgo;
    utimesSync(path, t, t);
  };
  return { root, tree, crate, bin, calls, failing, run, callCount, age };
}

describe("ensure-turn-host.sh", () => {
  test("binary missing: it is built in the crate folder", () => {
    const f = fixture();
    const r = f.run();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("binary missing");
    expect(f.callCount()).toBe(1);
    expect(readFileSync(f.calls, "utf8").trim()).toBe(f.crate);
    expect(existsSync(f.bin)).toBe(true);
  });

  test("a source newer than the binary: it is rebuilt", () => {
    const f = fixture();
    expect(f.run().status).toBe(0);
    f.age(f.bin, 60);
    const r = f.run();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("binary older than");
    expect(f.callCount()).toBe(2);
  });

  test("a script under src/ counts as a source too", () => {
    const f = fixture();
    expect(f.run().status).toBe(0);
    for (const p of ["Cargo.toml", "Cargo.lock", "src/main.rs"]) f.age(join(f.crate, p), 120);
    f.age(f.bin, 60);
    const r = f.run();
    expect(r.stdout).toContain("src/shell/guard.sh");
    expect(f.callCount()).toBe(2);
  });

  test("binary up to date: no build, no output", () => {
    const f = fixture();
    expect(f.run().status).toBe(0);
    const r = f.run();
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(f.callCount()).toBe(1);
  });

  test("a failed build says so, exits 1, and is not retried on the same sources", () => {
    const f = fixture();
    const first = f.run({ TOPICS_TURN_HOST_BUILD_CMD: f.failing });
    expect(first.status).toBe(1);
    expect(first.stdout).toContain("NOT BUILT (exit 101)");
    expect(first.stdout).toContain("error[E0425]");
    const again = f.run({ TOPICS_TURN_HOST_BUILD_CMD: f.failing });
    expect(again.status).toBe(1);
    expect(again.stdout).toContain("the last build of these same sources failed");
    expect(f.callCount()).toBe(1);
    // A source changes: the build runs again, and a success clears the marker.
    writeFileSync(join(f.crate, "src", "main.rs"), "fn main() { }\n");
    expect(f.run().status).toBe(0);
    expect(f.callCount()).toBe(2);
    expect(existsSync(join(f.crate, "target", ".ensure-failed"))).toBe(false);
  });

  test("no cargo anywhere: a clear message and exit 1, nothing run", () => {
    const f = fixture();
    const r = spawnSync("/bin/bash", [SCRIPT, f.tree], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: f.root } });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("cargo is not installed");
  });

  test("a shared target dir: the binary is copied into the tree", () => {
    const f = fixture();
    const shared = join(f.root, "shared-target");
    const r = f.run({ TOPICS_TURN_HOST_TARGET_DIR: shared });
    expect(r.status).toBe(0);
    expect(existsSync(join(shared, "release", "turn-host"))).toBe(true);
    expect(existsSync(f.bin)).toBe(true);
  });

  test("a CARGO_TARGET_DIR inherited from the environment does not take the binary away", () => {
    const f = fixture();
    const inherited = join(f.root, "inherited-target");
    const r = f.run({ CARGO_TARGET_DIR: inherited });
    expect(r.status).toBe(0);
    expect(existsSync(f.bin)).toBe(true);
  });

  test("a read-only crate (a release folder) is opened for the build and locked again", () => {
    const f = fixture();
    spawnSync("chmod", ["-R", "a-w", f.crate]);
    const r = f.run();
    expect(r.status).toBe(0);
    expect(existsSync(f.bin)).toBe(true);
    const probe = spawnSync("/bin/bash", ["-c", `[ -w ${JSON.stringify(f.crate)} ]`]);
    expect(probe.status).toBe(1);
  });

  test("a tree without the crate is not an error", () => {
    const f = fixture();
    rmSync(join(f.tree, "native"), { recursive: true, force: true });
    const r = f.run();
    expect(r.status).toBe(0);
    expect(f.callCount()).toBe(0);
  });
});

describe("start-prod.sh runs it before the server", () => {
  test("every launch ensures the binary of the tree it is about to run", () => {
    const src = readFileSync(resolve(import.meta.dir, "start-prod.sh"), "utf8");
    const ensure = src.indexOf('scripts/ensure-turn-host.sh" "$RUN_DIR"');
    const launch = src.indexOf('run "$RUN_DIR/server.ts"');
    expect(ensure).toBeGreaterThan(-1);
    expect(launch).toBeGreaterThan(ensure);
    // The server starts whatever the build says.
    expect(src.slice(ensure, launch)).toMatch(/ensure-turn-host\.sh" "\$RUN_DIR" \|\|/);
  });
});
