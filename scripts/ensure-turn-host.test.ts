/**
 * scripts/ensure-turn-host.sh: the Rust turn host is built when its binary is
 * missing or older than a source, and left alone when it is up to date. The
 * build command is a fake that records its calls and writes a binary: cargo
 * never runs here.
 *
 * @covers CCLI-04
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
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
  // The crate the turn host builds on: its sources count as the host's.
  mkdirSync(join(tree, "native", "server-js", "src"), { recursive: true });
  writeFileSync(join(tree, "native", "server-js", "Cargo.toml"), "[package]\nname = \"fake-js\"\n");
  writeFileSync(join(tree, "native", "server-js", "src", "lib.rs"), "// js\n");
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
  return { root, tree, crate, bin, calls, fake, failing, run, callCount, age };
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

  test("a failed build is tried again after a while, with no source touched", () => {
    const f = fixture();
    // The script counts as a source of the marker: run an old copy of it, or a
    // fresh checkout would retry whatever the marker's age.
    const script = join(f.root, "ensure-turn-host.sh");
    copyFileSync(SCRIPT, script);
    f.age(script, 3600);
    const run = (env: Record<string, string> = {}) =>
      spawnSync("/bin/bash", [script, f.tree], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: f.root, ...env } });
    expect(run({ TOPICS_TURN_HOST_BUILD_CMD: f.failing }).status).toBe(1);
    expect(run({ TOPICS_TURN_HOST_BUILD_CMD: f.fake }).status).toBe(1);
    expect(f.callCount()).toBe(1);
    // The cause was outside the sources (network, disk): the marker grows old.
    for (const p of ["Cargo.toml", "Cargo.lock", "src/main.rs", "src/shell/guard.sh"]) f.age(join(f.crate, p), 3600);
    f.age(join(f.crate, "target", ".ensure-failed"), 11 * 60);
    expect(run({ TOPICS_TURN_HOST_BUILD_CMD: f.fake }).status).toBe(0);
    expect(f.callCount()).toBe(2);
    expect(existsSync(f.bin)).toBe(true);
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

  test("a shared target dir: the new binary replaces the old file, it is not written over it", () => {
    const f = fixture();
    const env = { TOPICS_TURN_HOST_TARGET_DIR: join(f.root, "shared-target") };
    expect(f.run(env).status).toBe(0);
    // Held open as a running host holds it, so the inode cannot be handed out again.
    const held = openSync(f.bin, "r");
    const before = statSync(f.bin).ino;
    f.age(f.bin, 60);
    expect(f.run(env).status).toBe(0);
    expect(statSync(f.bin).ino).not.toBe(before);
    closeSync(held);
    expect(readdirSync(join(f.crate, "target", "release"))).toEqual(["turn-host"]);
  });

  /** Another release folder with the same sources, checked out later. */
  const nextRelease = (f: ReturnType<typeof fixture>, name: string) => {
    const tree = join(f.root, name);
    const crate = join(tree, "native", "turn-host");
    cpSync(join(f.crate, "src"), join(crate, "src"), { recursive: true });
    for (const file of ["Cargo.toml", "Cargo.lock"]) copyFileSync(join(f.crate, file), join(crate, file));
    cpSync(join(f.tree, "native", "server-js"), join(tree, "native", "server-js"), { recursive: true });
    const run = (env: Record<string, string> = {}) =>
      spawnSync("/bin/bash", [SCRIPT, tree], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: f.root, TOPICS_TURN_HOST_BUILD_CMD: f.fake, TOPICS_TURN_HOST_TARGET_DIR: join(f.root, "shared-target"), ...env } });
    return { tree, crate, bin: join(crate, "target", "release", "turn-host"), run };
  };

  test("a shared target dir: the next release with the same sources copies the binary and builds nothing", () => {
    const f = fixture();
    expect(f.run({ TOPICS_TURN_HOST_TARGET_DIR: join(f.root, "shared-target") }).status).toBe(0);
    const next = nextRelease(f, "next");
    // Not even a build command that fails, or a missing cargo, is in the way.
    const r = next.run({ TOPICS_TURN_HOST_BUILD_CMD: f.failing });
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain("same sources as an earlier build");
    expect(f.callCount()).toBe(1);
    expect(readFileSync(next.bin, "utf8")).toBe(readFileSync(f.bin, "utf8"));
    expect(statSync(next.bin).mode & 0o111).not.toBe(0);
    // And the launch after it finds the binary up to date.
    expect(next.run().stdout).toBe("");
  });

  test.each([
    ["a source", "native/turn-host/src/main.rs"],
    ["a script under src/", "native/turn-host/src/shell/guard.sh"],
    ["the lock", "native/turn-host/Cargo.lock"],
    ["the crate it builds on", "native/server-js/src/lib.rs"],
    ["the cargo configuration of the tree", ".cargo/config.toml"],
  ])("a shared target dir: %s that differs is built, never served by the kept binary", (_what, file) => {
    const f = fixture();
    expect(f.run({ TOPICS_TURN_HOST_TARGET_DIR: join(f.root, "shared-target") }).status).toBe(0);
    const next = nextRelease(f, "next");
    mkdirSync(join(next.tree, ".cargo"), { recursive: true });
    writeFileSync(join(next.tree, file), "# changed\n");
    const r = next.run();
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain("built in");
    expect(f.callCount()).toBe(2);
  });

  test("a shared target dir: a build that fails is not kept", () => {
    const f = fixture();
    const shared = join(f.root, "shared-target");
    expect(f.run({ TOPICS_TURN_HOST_TARGET_DIR: shared, TOPICS_TURN_HOST_BUILD_CMD: f.failing }).status).toBe(1);
    expect(existsSync(join(shared, "by-source"))).toBe(false);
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
