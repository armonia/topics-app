/**
 * Immutable releases (scripts/release.sh, openspec change release-immutabile).
 *
 * What can fail and these tests catch:
 *   - a build that breaks still moves `current` (production on broken code);
 *   - a switch leaves a moment with no `current`, or loses `previous` (rollback has nowhere to go);
 *   - prune deletes the running release or its rollback;
 *   - release mode turns on for a link to a half-built folder.
 * No server is started: switch runs with RELEASE_NO_RESTART=1, the restart path is proven by
 * the second-instance trial written in the change's tasks.md.
 * @covers RELEASE-09
 */
import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { gitEnv } from "../setup/bun-test-preload";

const SCRIPTS = resolve(import.meta.dir, "../../scripts");
const tmps: string[] = [];
afterEach(() => {
  for (const t of tmps.splice(0)) {
    spawnSync("chmod", ["-R", "u+w", t]);
    rmSync(t, { recursive: true, force: true });
  }
});

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "release-test-"));
  tmps.push(root);
  const repo = join(root, "repo");
  const releases = join(root, "releases");
  mkdirSync(repo);
  const git = (...a: string[]) => spawnSync("git", ["-C", repo, ...a], { encoding: "utf-8", env: gitEnv() });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  mkdirSync(join(repo, "scripts"));
  // A dependency without a lockfile: `bun install --frozen-lockfile` refuses it, i.e. a broken build.
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "x", dependencies: { "left-pad": "1.3.0" } }));
  writeFileSync(join(repo, "scripts", "pinned-bun.sh"), "#!/bin/bash\ncommand -v bun\n", { mode: 0o755 });
  git("add", "-A");
  git("commit", "-qm", "broken");
  const env = {
    ...process.env,
    TOPICS_RELEASE_REPO: repo,
    TOPICS_RELEASES_DIR: releases,
    TOPICS_STATE_ROOT: repo,
    RELEASE_LOG: join(root, "release.log"),
    RELEASE_NO_RESTART: "1",
  };
  const run = (...a: string[]) => spawnSync("bash", [join(SCRIPTS, "release.sh"), ...a], { env, encoding: "utf-8" });
  const head = git("rev-parse", "HEAD").stdout.trim();
  // A ready release made by hand: what a successful build leaves behind.
  const fakeReady = (sha: string) => {
    mkdirSync(join(releases, sha), { recursive: true });
    writeFileSync(join(releases, sha, ".release-ok"), "{}");
  };
  const target = (name: string) => basename(readlinkSync(join(releases, name)));
  return { repo, releases, run, head, fakeReady, target, env, git };
}

describe("release.sh", () => {
  it("a broken build exits 3, leaves `current` where it was and removes its folder", () => {
    const s = sandbox();
    const good = "a".repeat(40);
    s.fakeReady(good);
    mkdirSync(s.releases, { recursive: true });
    spawnSync("ln", ["-s", join(s.releases, good), join(s.releases, "current")]);
    const r = s.run("build", s.head);
    expect(r.status).toBe(3);
    expect(s.target("current")).toBe(good);
    expect(existsSync(join(s.releases, s.head))).toBe(false);
  });

  it("a dirty checkout does not matter: the build reads the commit, not the working tree", () => {
    const s = sandbox();
    writeFileSync(join(s.repo, "stray.txt"), "dirty");
    writeFileSync(join(s.repo, "package.json"), "{ not json");
    const r = s.run("build", s.head);
    // Same outcome as a clean checkout (the commit's own lockless dependency), never "dirty".
    expect(r.status).toBe(3);
    expect(r.stderr).not.toContain("sporco");
  });

  it("switch refuses a release that is not ready (exit 4)", () => {
    const s = sandbox();
    mkdirSync(join(s.releases, s.head), { recursive: true });
    expect(s.run("switch", s.head).status).toBe(4);
    expect(existsSync(join(s.releases, "current"))).toBe(false);
  });

  it("switch moves current and keeps the old one as previous; rollback swaps them back", () => {
    const s = sandbox();
    // Two commits, both "built".
    s.fakeReady(s.head);
    writeFileSync(join(s.repo, "b.txt"), "b");
    s.git("add", "-A");
    s.git("commit", "-qm", "b");
    const b = s.git("rev-parse", "HEAD").stdout.trim();
    s.fakeReady(b);
    expect(s.run("switch", s.head).status).toBe(0);
    expect(s.run("switch", b).status).toBe(0);
    expect(s.target("current")).toBe(b);
    expect(s.target("previous")).toBe(s.head);
    expect(s.run("rollback").status).toBe(0);
    expect(s.target("current")).toBe(s.head);
    expect(s.target("previous")).toBe(b);
  });

  it("prune keeps current, previous and the newest N", () => {
    const s = sandbox();
    const shas = ["1", "2", "3", "4", "5"].map((c) => c.repeat(40));
    for (const sha of shas) s.fakeReady(sha);
    spawnSync("ln", ["-s", join(s.releases, shas[0]), join(s.releases, "current")]);
    spawnSync("ln", ["-s", join(s.releases, shas[1]), join(s.releases, "previous")]);
    // mtimes: 5 newest, 1 oldest.
    shas.forEach((sha, i) => spawnSync("touch", ["-t", `2026010100${String(10 + i)}`, join(s.releases, sha)]));
    expect(s.run("prune", "1").status).toBe(0);
    const left = shas.filter((sha) => existsSync(join(s.releases, sha)));
    expect(left).toEqual([shas[0], shas[1], shas[4]]);
  });
});

describe("release-run-dir.sh", () => {
  const runDir = (env: Record<string, string>) =>
    spawnSync("bash", [join(SCRIPTS, "release-run-dir.sh")], { env: { ...process.env, ...env }, encoding: "utf-8" });

  it("is off without a link, off on a half-built folder, on for a ready one", () => {
    const s = sandbox();
    expect(runDir({ TOPICS_RELEASES_DIR: s.releases }).status).toBe(1);
    mkdirSync(join(s.releases, "half"), { recursive: true });
    spawnSync("ln", ["-s", join(s.releases, "half"), join(s.releases, "current")]);
    expect(runDir({ TOPICS_RELEASES_DIR: s.releases }).status).toBe(1);
    writeFileSync(join(s.releases, "half", ".release-ok"), "{}");
    const on = runDir({ TOPICS_RELEASES_DIR: s.releases });
    expect(on.status).toBe(0);
    expect(basename(on.stdout.trim())).toBe("half");
    expect(runDir({ TOPICS_RELEASES_DIR: s.releases, TOPICS_RELEASES: "0" }).status).toBe(1);
  });
});
