/**
 * The first release after the Rust turn host lands is built by the `release.sh`
 * already in production, which has no step for it: the release still comes out
 * with the binary, built by what that script does run (`bun install`). The real
 * `release.sh` builds a fixture repository; the build command is a fake that
 * writes a binary, so cargo never runs here.
 *
 * @covers CCLI-04
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { gitEnv } from "../tests/setup/bun-test-preload";

const REPO = resolve(import.meta.dir, "..");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    spawnSync("chmod", ["-R", "u+w", root]);
    rmSync(root, { recursive: true, force: true });
  }
});

/** A repository with just what `release.sh build` reads, and the tracked files under test as they are. */
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "topics-release-turn-host-")));
  roots.push(root);
  const repo = join(root, "repo");
  const releases = join(root, "releases");
  const write = (rel: string, text: string, mode?: number) => {
    const path = join(repo, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    if (mode) chmodSync(path, mode);
  };
  const { scripts } = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> };
  write("package.json", JSON.stringify({ name: "fixture", version: "0.0.0", scripts: { postinstall: scripts.postinstall } }));
  write("client/package.json", JSON.stringify({ name: "fixture-client", version: "0.0.0" }));
  mkdirSync(join(repo, "scripts", "release"), { recursive: true });
  for (const name of ["release.sh", "ensure-turn-host.sh", "release-turn-host.ts", "release/native-addon.ts", "fix-node-pty-exec-bit.ts"]) {
    if (existsSync(join(REPO, "scripts", name))) copyFileSync(join(REPO, "scripts", name), join(repo, "scripts", name));
  }
  write("scripts/build-node.sh", "#!/bin/bash\ncommand -v node || command -v bun\n", 0o755);
  write("scripts/server-reload-gate.sh", "#!/bin/bash\nexit 0\n", 0o755);
  write("scripts/build-client-publish.ts", "export function publishBundle() { return { broken: false }; }\n");
  write("public/index.html", "<!doctype html>\n");
  write("native/turn-host/Cargo.toml", "[package]\nname = \"fake\"\n");
  write("native/turn-host/Cargo.lock", "# lock\n");
  write("native/turn-host/src/main.rs", "fn main() {}\n");
  const calls = join(root, "calls");
  const fake = join(root, "fake-build.sh");
  writeFileSync(fake, `#!/bin/bash\necho "$PWD" >> ${JSON.stringify(calls)}\nout="\${CARGO_TARGET_DIR:-target}/release"\nmkdir -p "$out" && printf '#!/bin/sh\\n' > "$out/turn-host" && chmod +x "$out/turn-host"\n`);
  chmodSync(fake, 0o755);
  const env = (build: string) => ({
    PATH: process.env.PATH ?? "", HOME: root, TMPDIR: root,
    TOPICS_RELEASE_REPO: repo, TOPICS_RELEASES_DIR: releases, TOPICS_STATE_ROOT: join(root, "state"),
    TOPICS_BUNDLE_CACHE: join(root, "bundles"), RELEASE_LOG: join(root, "release.log"), RELEASE_SMOKE: "0",
    TOPICS_TURN_HOST_BUILD_CMD: build,
  });
  mkdirSync(join(root, "state"), { recursive: true });
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-C", repo, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8", env: gitEnv() });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  const sha = git("rev-parse", "HEAD");
  // The client bundle of this tree is already cached: no vite here.
  write(`../bundles/tree-${git("rev-parse", "HEAD^{tree}")}/index.html`, "<!doctype html>\n");
  const build = (cmd = fake) => spawnSync("/bin/bash", [join(repo, "scripts", "release.sh"), "build", sha], { encoding: "utf8", env: env(cmd) });
  return { root, repo, releases, sha, calls, build, env, fake };
}

describe("the turn host in a release built by release.sh", () => {
  test("release.sh has no turn-host step of its own: the one in production builds the first release", () => {
    expect(readFileSync(join(REPO, "scripts", "release.sh"), "utf8")).not.toContain("turn-host");
  });

  test("the release comes out with an executable binary, frozen with the rest of the code", () => {
    const f = fixture();
    const r = f.build();
    expect(r.status, r.stderr).toBe(0);
    const bin = join(f.releases, f.sha, "native", "turn-host", "target", "release", "turn-host");
    expect(existsSync(bin)).toBe(true);
    expect(statSync(bin).mode & 0o111).not.toBe(0);
    expect(statSync(bin).mode & 0o222).toBe(0);
  }, 60_000);

  test("a build that fails fails the release: the one in service stays, instead of one whose every turn fails", () => {
    const f = fixture();
    const failing = join(f.root, "failing.sh");
    writeFileSync(failing, "#!/bin/bash\necho 'error[E0425]: nope' >&2\nexit 101\n");
    chmodSync(failing, 0o755);
    const r = f.build(failing);
    expect(r.status).not.toBe(0);
    expect(readFileSync(join(f.root, "release.log"), "utf8")).toContain("NOT BUILT");
  }, 60_000);

  test("an install outside the releases folder builds nothing", () => {
    const f = fixture();
    const r = spawnSync(process.execPath, ["install"], { cwd: f.repo, encoding: "utf8", env: f.env(f.fake) });
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(f.calls)).toBe(false);
  }, 60_000);
});
