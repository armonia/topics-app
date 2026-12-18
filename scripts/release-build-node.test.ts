// release.sh build must not take the caller's node: with only a Node 18 first in PATH it
// picks a fitting one from the extra dirs, or stops with a clear reason before vite starts.
// Everything runs in a fake HOME, with fake node binaries: production is never touched.
/**
 * @covers RELEASE-09
 */
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..");
const home = mkdtempSync(join(tmpdir(), "release-node-"));
const bunDir = join(home, "bun-bin");
mkdirSync(bunDir);
symlinkSync(process.execPath, join(bunDir, "bun"));

function fakeNode(version: string): string {
  const dir = join(home, `node-${version}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "node"), `#!/bin/sh\necho v${version}\n`);
  chmodSync(join(dir, "node"), 0o755);
  return dir;
}
const old = fakeNode("18.14.0");
const good = fakeNode("22.12.0");
const sha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8", env: process.env }).trim();

function build(name: string, extraDirs: string) {
  const log = join(home, `release-${name}.log`);
  const r = spawnSync("bash", [join(repo, "scripts/release.sh"), "build", sha], {
    encoding: "utf8",
    timeout: 120_000,
    env: {
      HOME: home,
      // Without it bun install drops its node-gyp shim in the real /tmp.
      TMPDIR: tmpdir(),
      PATH: `${old}:${bunDir}:/usr/bin:/bin`,
      TOPICS_NODE_DIRS: extraDirs,
      TOPICS_RELEASE_REPO: repo,
      TOPICS_RELEASES_DIR: join(home, "releases"),
      TOPICS_STATE_ROOT: join(home, "state"),
      TOPICS_BUNDLE_CACHE: join(home, "bundle-cache"),
      RELEASE_LOG: log,
    },
  });
  return { status: r.status, log: readFileSync(log, "utf8") };
}

afterAll(() => {
  spawnSync("git", ["-C", repo, "worktree", "prune"], { env: process.env });
  rmSync(home, { recursive: true, force: true });
});

describe("release.sh build: node for the client build", () => {
  test("only Node 18 around: exit 3 with the reason, before any install", () => {
    const { status, log } = build("none", "");
    expect(status).toBe(3);
    expect(log).toContain(`serve node ^20.19.0 || >=22.12.0 per la build del client, trovato: v18.14.0 in ${old}`);
  }, 130_000);

  test("Node 18 first in PATH, a fitting one elsewhere: that one goes first", () => {
    // The fake 22 cannot run vite, so the build fails later: what matters is which node it chose.
    const { log } = build("good", good);
    expect(log).toContain(`node v22.12.0 da ${good}/node`);
  }, 130_000);
});
