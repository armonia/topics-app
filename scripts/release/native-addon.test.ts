/**
 * A release carries the native addon built from its own sources, never the one lying in
 * the checkout. The real `release.sh` builds a fixture repository; the build command is a
 * fake that compiles a five-line C addon, so cargo never runs here but what comes out loads.
 *
 * @covers RELEASE-11
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const REPO = resolve(import.meta.dir, "..", "..");
const FILES = [
  "release.sh", "release/native-addon.ts", "release-turn-host.ts", "ensure-turn-host.sh",
  "fix-node-pty-exec-bit.ts", "heavy-slot.ts", "heavy-slot-client.ts",
];
const ADDON_C = `
typedef void *p;
extern int napi_create_object(p env, p *out);
extern int napi_set_named_property(p env, p object, const char *name, p value);
p napi_register_module_v1(p env, p exports) { p v; napi_create_object(env, &v); napi_set_named_property(env, exports, "Built", v); return exports; }
`;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    spawnSync("chmod", ["-R", "u+w", root]);
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "topics-release-native-addon-")));
  roots.push(root);
  const repo = join(root, "repo");
  const releases = join(root, "releases");
  const state = join(root, "state");
  const write = (path: string, text: string, mode = 0o644) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    chmodSync(path, mode);
  };
  const { scripts } = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> };
  write(join(repo, "package.json"), JSON.stringify({ name: "fixture", version: "0.0.0", scripts: { postinstall: scripts.postinstall } }));
  write(join(repo, "client/package.json"), JSON.stringify({ name: "fixture-client", version: "0.0.0" }));
  mkdirSync(join(repo, "scripts", "release"), { recursive: true });
  for (const name of FILES) copyFileSync(join(REPO, "scripts", name), join(repo, "scripts", name));
  write(join(repo, "scripts/build-node.sh"), "#!/bin/bash\ncommand -v node || command -v bun\n", 0o755);
  write(join(repo, "scripts/server-reload-gate.sh"), "#!/bin/bash\nexit 0\n", 0o755);
  write(join(repo, "scripts/build-client-publish.ts"), "export function publishBundle() { return { broken: false }; }\n");
  write(join(repo, "public/index.html"), "<!doctype html>\n");
  write(join(repo, "native/Cargo.toml"), "[package]\nname = \"fake\"\n");
  write(join(repo, "native/src/lib.rs"), "// one\n");
  // What the checkout has lying around: older than the sources, and not to be used.
  write(join(state, "native/topics_native.node"), "old addon of the checkout\n");

  const calls = join(root, "calls");
  write(join(root, "addon.c"), ADDON_C);
  const link = process.platform === "darwin" ? "-dynamiclib -undefined dynamic_lookup" : "-shared -fPIC";
  const library = process.platform === "darwin" ? "libtopics_native.dylib" : "libtopics_native.so";
  const command = (name: string, body: string) => {
    const path = join(root, name);
    write(path, `#!/bin/bash\necho built >> "${calls}"\nout="$CARGO_TARGET_DIR/release"\nmkdir -p "$out"\n${body}\n`, 0o755);
    return path;
  };
  const good = command("good.sh", `cc ${link} -o "$out/${library}" "${join(root, "addon.c")}"`);
  const failing = command("failing.sh", "echo 'error[E0425]: nope' >&2; exit 101");
  const notLibrary = command("not-library.sh", `echo 'not a library' > "$out/${library}"`);

  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-C", repo, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8", env: gitEnv() });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const env = (build: string) => ({
    PATH: process.env.PATH ?? "", HOME: root, TMPDIR: root,
    TOPICS_RELEASE_REPO: repo, TOPICS_RELEASES_DIR: releases, TOPICS_STATE_ROOT: state,
    TOPICS_BUNDLE_CACHE: join(root, "bundles"), RELEASE_LOG: join(root, "release.log"), RELEASE_SMOKE: "0",
    TOPICS_HEAVY_MAX_WAIT_MS: "0", TOPICS_NATIVE_ADDON_BUILD_CMD: build,
  });
  const commit = (rel?: string, text = "") => {
    if (rel) write(join(repo, rel), text);
    git("add", "-A");
    git("commit", "-q", "-m", "fixture");
    // The client bundle of this tree is already cached: no vite here.
    write(join(root, "bundles", `tree-${git("rev-parse", "HEAD^{tree}")}`, "index.html"), "<!doctype html>\n");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  const sha = commit();
  const build = (rev: string, cmd = good) => spawnSync("/bin/bash", [join(repo, "scripts/release.sh"), "build", rev], { encoding: "utf8", env: env(cmd) });
  const addon = (rev: string) => join(releases, rev, "native/topics_native.node");
  const builds = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").length : 0);
  const log = () => readFileSync(join(root, "release.log"), "utf8");
  return { root, repo, releases, sha, commit, build, addon, builds, log, env, good, failing, notLibrary };
}

describe.skipIf(process.platform === "win32")("the native addon in a release built by release.sh", () => {
  test("it is built from the release, not copied from the checkout, and the cargo folder goes away", () => {
    const f = fixture();
    const r = f.build(f.sha);
    expect(r.status, r.stderr + f.log()).toBe(0);
    expect(f.builds()).toBe(1);
    expect(readFileSync(f.addon(f.sha)).includes("old addon of the checkout")).toBe(false);
    expect(readdirSync(join(f.releases, ".native-addon")).filter((n) => !n.endsWith(".node"))).toEqual([]);
  }, 90_000);

  test("the same sources are compiled once, changed ones again", () => {
    const f = fixture();
    expect(f.build(f.sha).status).toBe(0);
    const second = f.commit("README.md", "nothing native\n");
    expect(f.build(second).status).toBe(0);
    expect(f.builds()).toBe(1);
    expect(readFileSync(f.addon(second)).equals(readFileSync(f.addon(f.sha)))).toBe(true);
    const third = f.commit("native/src/lib.rs", "// two\n");
    expect(f.build(third).status).toBe(0);
    expect(f.builds()).toBe(2);
  }, 120_000);

  test("a build that fails, or an addon that does not load, fails the release and is not kept", () => {
    const f = fixture();
    expect(f.build(f.sha, f.failing).status).not.toBe(0);
    expect(f.log()).toContain("NOT BUILT: the build exited 101");
    expect(f.build(f.sha, f.notLibrary).status).not.toBe(0);
    expect(f.log()).toContain("NOT BUILT: the addon does not load");
    expect(existsSync(join(f.releases, f.sha))).toBe(false);
    const r = f.build(f.sha);
    expect(r.status, r.stderr + f.log()).toBe(0);
  }, 120_000);

  test("an install outside the releases folder builds nothing", () => {
    const f = fixture();
    const r = spawnSync(process.execPath, ["install"], { cwd: f.repo, encoding: "utf8", env: f.env(f.good) });
    expect(r.status, r.stderr).toBe(0);
    expect(f.builds()).toBe(0);
  }, 90_000);
});
