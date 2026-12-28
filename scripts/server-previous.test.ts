/**
 * A Rust program that fails gives way to the previous one that worked, without Bun and
 * within a minute. The launch loop of `start-prod.sh`, the check beside it and the choice
 * of the program are the real ones, on a copy in a temporary folder with its own releases
 * and state; the programs and the Bun server are stand-ins. The time limits are the
 * defaults of production: only the minute a program must stay healthy is shortened.
 *
 * @covers RUSTSRV-13
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv } from "../tests/setup/bun-test-preload";
import { treeKey } from "./server-program";

const SCRIPTS = import.meta.dir;
const LIMIT_MS = 60_000;
const teardown: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of teardown.splice(0)) await stop();
});

const put = (path: string, text: string, mode = 0o644) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
};

type Fault = "none" | "crashes" | "hangs";

/** Says its key; then serves healthy, ends at once, or never answers and ignores SIGTERM. */
const program = (key: string, fault: Fault) => `#!${process.execPath}
const { appendFileSync, writeFileSync } = require("node:fs");
if (process.argv[2] === "--program") { console.log(JSON.stringify({ commit: "c", key: "${key}" })); process.exit(0); }
const home = process.env.TOPICS_HOME;
appendFileSync(home + "/ran", "${fault} ${key} " + process.argv[2] + " state=" + (process.env.TOPICS_STATE_ROOT ?? "") + "\\n");
if ("${fault}" === "crashes") process.exit(101);
if ("${fault}" === "hangs") { process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); }
else {
  process.on("SIGTERM", () => process.exit(0));
  const server = Bun.serve({ port: 0, fetch: () => Response.json({ db: "ok", bundle: { ok: true } }) });
  writeFileSync(home + "/daemon-state.json", JSON.stringify({ pid: process.pid, port: server.port, token: "t" }));
}
`;

/** Releases `old` and `next` with different keys, `old` in service, the Rust server on. */
function copy() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "server-previous-")));
  const [app, releases, home, data] = ["app", "releases", "home", "data"].map((name) => join(root, name)) as [string, string, string, string];
  for (const dir of [app, releases, home, data]) mkdirSync(dir);
  const git = (...args: string[]) => {
    const out = spawnSync("git", ["-C", app, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", env: gitEnv() });
    if (out.status !== 0) throw new Error(out.stderr);
    return out.stdout.trim();
  };
  const commit = (path: string) => {
    put(join(app, path), `${path} ${Math.random()}`);
    git("add", "-A");
    git("commit", "-qm", path);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  put(join(app, "server.ts"), 'require("node:fs").appendFileSync(process.env.TOPICS_HOME + "/ran", "bun\\n"); setInterval(() => {}, 1000);');
  for (const path of ["server-rs/lib.rs", "native/lib.rs"]) put(join(app, path), path);
  const release = (path: string) => {
    const sha = commit(path);
    git("worktree", "add", "-q", "--detach", join(releases, sha), sha);
    put(join(releases, sha, ".release-ok"), "{}");
    return { sha, dir: join(releases, sha), key: treeKey(app, sha) };
  };
  const point = (at: { dir: string }) => spawnSync("ln", ["-sfn", at.dir, join(releases, "current")]);
  const old = release("server/db/migrations/1.sql");
  point(old);
  writeFileSync(join(home, "server-engine"), "rust\n");
  new Database(join(data, "topics.db")).run("CREATE TABLE t (id INTEGER)");
  const cached = (key: string) => join(home, "server-rs", key, "topics-server-rs");
  const install = (at: { key: string }, fault: Fault) => put(cached(at.key), program(at.key, fault), 0o755);
  const lock = join(root, "supervisor.lock");
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>), HOME: root, TOPICS_HOME: home, DATA_DIR: data, TOPICS_DATA_DIR: data,
    TOPICS_RELEASES_DIR: releases, TOPICS_RELEASE_REPO: app, TOPICS_STATE_ROOT: app, RELEASE_LOG: join(root, "release.log"),
    TOPICS_SUPERVISOR_LOCK: lock, TOPICS_ENGINE_STABLE_S: "1", ENGINE_HOME: home, BUN: process.execPath,
    CODE_DIR: join(SCRIPTS, ".."), APP_DIR: app, SERVER_PIDFILE: join(root, "server.pid"), STOP: join(root, "stop"),
    TOPICS_ENGINE_BOOT_S: "", TOPICS_ENGINE_EVERY_S: "",
  };
  const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
  const ran = () => read(join(home, "ran")).split("\n").filter(Boolean);
  const verdict = () => {
    try { return JSON.parse(read(join(home, "server-engine-verdict.json"))) as { pid: number; ok: boolean; reason: string }; } catch { return null; }
  };

  let stopRunning: (() => Promise<void>) | null = null;
  /** The supervisor: its launch loop as it is in the file, until `stop`. */
  function supervise() {
    const supervisor = readFileSync(join(SCRIPTS, "start-prod.sh"), "utf8");
    const from = supervisor.indexOf("  ENGINE=bun\n");
    const to = supervisor.indexOf("\ndone", from);
    expect(from).toBeGreaterThan(0);
    const script = `SHUTTING_DOWN=0; BOOT_THRESHOLD=10; BACKOFF_DELAY=2; BACKOFF_MAX=30; _backoff_cur=0
# The lock too: it goes with the folder, so a loop left behind by a killed test ends.
while [ -e "$TOPICS_SUPERVISOR_LOCK" ] && [ ! -e "$STOP" ]; do
  _boot_t="$(date +%s)"; RUN_DIR="$APP_DIR"; RUN_ENV=(); RUN_RELEASE=""
  if _rel=$("$CODE_DIR/scripts/release-run-dir.sh"); then RUN_DIR="$_rel"; RUN_ENV=(TOPICS_STATE_ROOT="$APP_DIR"); fi
${supervisor.slice(from, to)}
done`;
    rmSync(env.STOP!, { force: true });
    writeFileSync(lock, "1");
    const log = join(root, "supervisor.log");
    const loop = Bun.spawn(["bash", "-c", `exec >>"${log}" 2>&1\n${script}`], { env });
    stopRunning = async () => {
      writeFileSync(env.STOP!, "");
      rmSync(lock, { force: true });
      const pid = Number(read(env.SERVER_PIDFILE!));
      // Asked, so that it ends with 0: a kill would count as an unasked exit of the program.
      const end = (signal: NodeJS.Signals) => { try { process.kill(pid, signal); } catch { /* already gone */ } };
      if (pid) end("SIGTERM");
      const late = setTimeout(() => end("SIGKILL"), 2000);
      await loop.exited;
      clearTimeout(late);
      stopRunning = null;
    };
    return { stop: () => stopRunning!() };
  }
  // The loop has ended before its folder goes; the check processes end by themselves then.
  teardown.push(async () => {
    await stopRunning?.();
    rmSync(root, { recursive: true, force: true });
  });

  /** Waits for a healthy verdict on a launch of the program of `key`; gives the time it took. */
  async function healthy(key: string, sinceRuns = 0): Promise<number> {
    const start = Date.now();
    for (;;) {
      const last = ran().slice(sinceRuns).at(-1);
      if (verdict()?.ok && last?.startsWith(`none ${key} `)) return Date.now() - start;
      if (ran().slice(sinceRuns).includes("bun")) throw new Error(`Bun was started: ${read(join(root, "supervisor.log"))}`);
      if (Date.now() - start > LIMIT_MS) throw new Error(`not back in ${LIMIT_MS / 1000}s: ${read(join(root, "supervisor.log"))}`);
      await Bun.sleep(100);
    }
  }
  return {
    root, app, releases, home, env, old, release, point, install, cached, ran, verdict, healthy, supervise,
    selected: () => read(join(home, "server-engine")).trim() || "bun",
    log: () => read(join(root, "supervisor.log")),
  };
}

/** `old` passes its check, then `next` goes in service with a program that has `fault`. */
async function broken(fault: Fault) {
  const c = copy();
  c.install(c.old, "none");
  const first = c.supervise();
  await c.healthy(c.old.key);
  await first.stop();
  rmSync(join(c.home, "server-engine-verdict.json"));
  const next = c.release("server-rs/main.rs");
  c.install(next, fault);
  c.point(next);
  return { ...c, next, since: c.ran().length };
}

describe.skipIf(process.platform === "win32")("a broken Rust program", () => {
  for (const fault of ["crashes", "hangs"] as const) {
    test(`that ${fault}: the previous program is back on its own release, without Bun, in under a minute`, async () => {
      const c = await broken(fault);
      c.supervise();
      const took = await c.healthy(c.old.key, c.since);
      console.log(`[measured] a program that ${fault}: previous one healthy again after ${(took / 1000).toFixed(1)}s`);
      expect(took).toBeLessThan(LIMIT_MS);
      const runs = c.ran().slice(c.since);
      expect(runs[0]).toStartWith(`${fault} ${c.next.key} ${c.next.dir}/ `);
      expect(runs.at(-1)).toBe(`none ${c.old.key} ${c.old.dir}/ state=${c.app}`);
      expect(runs).not.toContain("bun");
      expect(c.selected()).toBe("rust");
      expect(c.log()).toContain("back to the previous Rust program");
    }, 150_000);
  }

  test("that was replaced is not launched again, a newer one is; release.sh keeps the way back", async () => {
    const c = await broken("crashes");
    const first = c.supervise();
    await c.healthy(c.old.key, c.since);
    await first.stop();
    // The next start goes straight to the previous program.
    let since = c.ran().length;
    rmSync(join(c.home, "server-engine-verdict.json"));
    const again = c.supervise();
    await c.healthy(c.old.key, since);
    expect(c.ran().slice(since).join()).not.toContain(c.next.key);
    await again.stop();

    spawnSync("bash", [join(SCRIPTS, "release.sh"), "prune", "0"], { env: c.env });
    expect(existsSync(c.old.dir)).toBe(true);
    expect(existsSync(c.cached(c.old.key))).toBe(true);

    const fixed = c.release("native/fix.rs");
    c.install(fixed, "none");
    c.point(fixed);
    since = c.ran().length;
    rmSync(join(c.home, "server-engine-verdict.json"));
    c.supervise();
    await c.healthy(fixed.key, since);
    expect(c.ran().slice(since)).toHaveLength(1);
  }, 150_000);

  test("an install cut halfway leaves the previous program, which is the one launched", async () => {
    const c = await broken("none");
    // A download that stopped: a truncated file where the program goes, and its leftover.
    put(c.cached(c.next.key), "#!", 0o755);
    put(`${c.cached(c.next.key)}.999.tmp`, "#!", 0o755);
    c.supervise();
    expect(await c.healthy(c.old.key, c.since)).toBeLessThan(LIMIT_MS);
    expect(readdirSync(dirname(c.cached(c.old.key)))).toEqual(["topics-server-rs"]);
  }, 150_000);

  test("Bun only when no previous program can run: its release folder is gone", async () => {
    const c = await broken("crashes");
    rmSync(c.old.dir, { recursive: true });
    c.supervise();
    for (const start = Date.now(); !c.ran().slice(c.since).includes("bun"); await Bun.sleep(100)) {
      if (Date.now() - start > LIMIT_MS) throw new Error(c.log());
    }
    expect(c.selected()).toBe("bun");
  }, 150_000);
});
