/**
 * THE RELEASE BUILD MUST RUN A NODE THAT VITE ACCEPTS.
 *
 * From a login shell (`sh -lc`, as the cron jobs run) the first `node` on PATH
 * was v18 and the client build died with `crypto.hash is not a function`.
 * `pinned-node.sh` picks a Node satisfying engines.node, or fails before building.
 * @covers BOOT-NODE-01
 */
import { describe, it, expect, afterAll } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const scratch: string[] = [];
afterAll(() => { for (const d of scratch) rmSync(d, { recursive: true, force: true }); });

function fakeNode(dir: string, version: string): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, "node");
  writeFileSync(p, `#!/bin/sh\necho v${version}\n`);
  chmodSync(p, 0o755);
  return p;
}

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "pinned-node-"));
  scratch.push(root);
  mkdirSync(join(root, "repo", "scripts"), { recursive: true });
  copyFileSync(join(REPO_ROOT, "scripts", "pinned-node.sh"), join(root, "repo", "scripts", "pinned-node.sh"));
  copyFileSync(join(REPO_ROOT, "package.json"), join(root, "repo", "package.json"));
  const home = join(root, "home");
  mkdirSync(home);
  return { root, home, script: join(root, "repo", "scripts", "pinned-node.sh") };
}

function run(s: { home: string; script: string }, path: string) {
  const r = Bun.spawnSync(["/bin/bash", s.script], { env: { PATH: `${path}:/usr/bin:/bin`, HOME: s.home, PINNED_NODE_KNOWN: "" }, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString() };
}

describe("pinned-node.sh", () => {
  it("declares the minimum in package.json engines.node", () => {
    expect(JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).engines.node).toContain("20.19");
  });

  it("skips a node 18 on PATH and picks a fitting node from the home (nvm)", () => {
    const s = sandbox();
    const old = join(s.root, "old");
    fakeNode(old, "18.14.0");
    const good = fakeNode(join(s.home, ".nvm", "versions", "node", "v26.1.0", "bin"), "26.1.0");
    const r = run(s, old);
    expect(r.code).toBe(0);
    expect(r.out).toBe(good);
  });

  it("fails naming the minimum when only node 18 exists", () => {
    const s = sandbox();
    const old = join(s.root, "old");
    fakeNode(old, "18.14.0");
    const r = run(s, old);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("20.19");
    expect(r.err).toContain("v18.14.0");
  });

  it("rejects 21 and 20.18, accepts 20.19, 22.12 and 24", () => {
    for (const [v, ok] of [["21.0.0", false], ["20.18.9", false], ["20.19.0", true], ["22.12.0", true], ["24.0.0", true]] as const) {
      const s = sandbox();
      const d = join(s.root, "n");
      fakeNode(d, v);
      expect(run(s, d).code === 0).toBe(ok);
    }
  });

  it("prefers the node on PATH when it fits", () => {
    const s = sandbox();
    const onPath = fakeNode(join(s.root, "p"), "22.12.0");
    fakeNode(join(s.home, ".nvm", "versions", "node", "v26.1.0", "bin"), "26.1.0");
    expect(run(s, join(s.root, "p")).out).toBe(onPath);
  });

  it("release.sh uses it before building", () => {
    expect(readFileSync(join(REPO_ROOT, "scripts", "release.sh"), "utf8")).toContain("pinned-node.sh");
  });
});
