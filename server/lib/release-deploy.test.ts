/**
 * One release per main commit, whichever way the land reached main.  @covers RELEASE-09
 *
 * A land through GitHub's merge queue never merges locally: the merge is on
 * origin first and the live checkout's main catches up later. Several cards the
 * queue merged together are all found «already on main» at once and each asks
 * for a release. Here, on real git repos (a bare origin and the live clone):
 * origin wins when it is ahead, the asks of one main give one deploy, a main
 * already in `current` gives none, a newer main gives a new one.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { requestMainRelease, resetMainReleaseMemory } from "./release-deploy";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function commit(repo: string, name: string): string {
  writeFileSync(join(repo, name), `${name}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", name);
  return git(repo, "rev-parse", "HEAD");
}

/** A bare origin, the live checkout cloned from it, and a second clone standing for the merge queue. */
function world() {
  const root = mkdtempSync(join(tmpdir(), "release-deploy-"));
  roots.push(root);
  const origin = join(root, "origin.git");
  const live = join(root, "live");
  const queue = join(root, "queue");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "init", "-q", "-b", "main", live);
  git(live, "config", "user.email", "t@t.t");
  git(live, "config", "user.name", "t");
  git(live, "remote", "add", "origin", origin);
  const base = commit(live, "base.txt");
  git(live, "push", "-q", "-u", "origin", "main");
  git(root, "clone", "-q", origin, queue);
  git(queue, "config", "user.email", "t@t.t");
  git(queue, "config", "user.name", "t");
  const releases = join(root, "releases");
  mkdirSync(releases);
  const env = {
    ...process.env,
    TOPICS_RELEASE_CMD: join(root, "release.sh"),
    TOPICS_LIVE_CHECKOUT: live,
    TOPICS_RELEASES_DIR: releases,
  } as NodeJS.ProcessEnv;
  const deploys: string[] = [];
  const deps = { env, deploy: (_repo: string, _env: NodeJS.ProcessEnv, rev: string) => { deploys.push(rev); return true; } };
  /** The merge queue merges a pull request on origin; the live main does not see it yet. */
  const queueMerge = (name: string) => {
    git(queue, "pull", "-q", "--ff-only", "origin", "main");
    const sha = commit(queue, name);
    git(queue, "push", "-q", "origin", "main");
    return sha;
  };
  const setCurrent = (sha: string) => {
    mkdirSync(join(releases, sha));
    symlinkSync(join(releases, sha), join(releases, "current"));
  };
  return { live, base, deps, deploys, queueMerge, setCurrent };
}

beforeEach(() => resetMainReleaseMemory());

describe("requestMainRelease", () => {
  test("fuori dalla modalità release → off, nessun deploy", async () => {
    const w = world();
    const out = await requestMainRelease(w.live, null, { ...w.deps, env: { ...w.deps.env, TOPICS_LIVE_CHECKOUT: "" } });
    expect(out).toBe("off");
    expect(w.deploys).toEqual([]);
  });

  test("main unito dalla coda solo su origin → rilascio di QUEL commit, non del main locale", async () => {
    const w = world();
    const merged = w.queueMerge("card-a.txt");
    expect(await requestMainRelease(w.live, null, w.deps)).toBe("started");
    expect(w.deploys).toEqual([merged]);
  });

  test("più card unite insieme chiedono insieme → un solo rilascio", async () => {
    const w = world();
    w.queueMerge("card-a.txt");
    const newest = w.queueMerge("card-b.txt");
    const outs = await Promise.all([1, 2, 3].map(() => requestMainRelease(w.live, null, w.deps)));
    expect(outs.filter((o) => o === "started")).toHaveLength(1);
    expect(outs.filter((o) => o === "already")).toHaveLength(2);
    expect(w.deploys).toEqual([newest]);
  });

  test("main già nella release current → nessun rilascio", async () => {
    const w = world();
    const merged = w.queueMerge("card-a.txt");
    w.setCurrent(merged);
    expect(await requestMainRelease(w.live, null, w.deps)).toBe("already");
    expect(w.deploys).toEqual([]);
  });

  test("un commit contenuto nel rilascio già chiesto → already; uno più nuovo → nuovo rilascio", async () => {
    const w = world();
    const first = w.queueMerge("card-a.txt");
    expect(await requestMainRelease(w.live, null, w.deps)).toBe("started");
    expect(await requestMainRelease(w.live, w.base, w.deps)).toBe("already");
    const second = w.queueMerge("card-b.txt");
    expect(await requestMainRelease(w.live, null, w.deps)).toBe("started");
    expect(w.deploys).toEqual([first, second]);
  });

  test("main locale avanti a origin (land non ancora spinta) → vince il locale", async () => {
    const w = world();
    const local = commit(w.live, "local-land.txt");
    expect(await requestMainRelease(w.live, null, w.deps)).toBe("started");
    expect(w.deploys).toEqual([local]);
  });
});
