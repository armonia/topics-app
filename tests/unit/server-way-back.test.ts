/**
 * The way back from a failing server program, with the real launch block of
 * `start-prod.sh` and the real `server-engine.ts`; only the programs are stand-ins.
 *
 * @covers RUSTSRV-06, RUSTSRV-10, RUSTSRV-11
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv } from "../setup/bun-test-preload";
import { treeKey } from "../../scripts/server-program";
import { ATTEMPTS, ATTEMPTS_MS, choose, fail, forgetFailures, markHealthy, onHold, rejectedKeys, type Candidates } from "../../scripts/server-way-back";

const SCRIPTS = join(import.meta.dir, "../../scripts");
const folders: string[] = [];
const loops: ReturnType<typeof Bun.spawn>[] = [];
afterEach(() => {
  // The loop, its server and its check share a process group.
  for (const loop of loops.splice(0)) {
    try { process.kill(-loop.pid, "SIGKILL"); } catch { /* already gone */ }
  }
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "way-back-"));
  folders.push(dir);
  return dir;
};

describe("which program runs", () => {
  const all = (tree: string | null, previousRelease: string | null = null, here = ["a", "b", "c"]): Candidates =>
    ({ tree, previousRelease, available: (key) => here.includes(key) });

  test("the tree's, until it fails: then the last healthy one, and the tree's again after a retry", () => {
    const home = temp();
    markHealthy(home, "a", "/a");
    expect(choose(home, all("b"))).toBe("b");
    expect(fail(home, "b", "it hangs", all("b"), 0)).toBe("previous");
    expect(choose(home, all("b"))).toBe("a");
    forgetFailures(home);
    expect(choose(home, all("b"))).toBe("b");
  });

  test("with no boot check yet, the program of the previous release is the way back", () => {
    const home = temp();
    expect(fail(home, "b", "it ends", all("b", "a"), 0)).toBe("previous");
    expect(choose(home, all("b", "a"))).toBe("a");
  });

  test("a program that is not on the machine is no way back", () => {
    const home = temp();
    markHealthy(home, "z", "/z");
    expect(fail(home, "b", "it ends", all("b"), 0)).toBe("again");
    expect(rejectedKeys(home)).toEqual([]);
  });

  test("with nothing to go to, the same one again a limited number of times, then it waits", () => {
    const home = temp();
    for (let n = 1; n <= ATTEMPTS; n++) expect(fail(home, "b", "it ends", all("b"), n)).toBe("again");
    expect(fail(home, "b", "it ends", all("b"), ATTEMPTS + 1)).toBe("hold");
    expect(onHold(home, "b", ATTEMPTS + 2)).toBe(true);
    expect(onHold(home, "b", ATTEMPTS_MS + 3)).toBe(false);
  });

  test("when the previous one fails too, it stays on it under the same limit", () => {
    const home = temp();
    markHealthy(home, "a", "/a");
    fail(home, "b", "it ends", all("b"), 0);
    expect(fail(home, "a", "it ends too", all("b"), 1)).toBe("again");
    expect(choose(home, all("b"))).toBe("a");
  });
});

/** What a stand-in does: the word in `mode-<key>` in the world folder. */
const PROGRAM = `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const key = KEY, world = WORLD;
if (process.argv[2] === "--program") { console.log(JSON.stringify({ commit: "c", key })); process.exit(0); }
const mode = () => { try { return readFileSync(world + "/mode-" + key, "utf8").trim(); } catch { return "ok"; } };
appendFileSync(world + "/starts", key + " " + Date.now() + " " + process.env.TOPICS_FRONT_ROOT + "\\n");
if (mode() === "crash") process.exit(101);
process.on("SIGTERM", () => { if (!mode().startsWith("hang")) process.exit(0); });
if (mode() === "hang-at-start") setInterval(() => {}, 1000);
else {
  const server = Bun.serve({ port: 0, idleTimeout: 0, async fetch(req) {
    if (mode() === "hang") await new Promise(() => {});
    if (new URL(req.url).pathname === "/api/notifications") { appendFileSync(world + "/told", (await req.text()) + "\\n"); return Response.json({ ok: true }); }
    if (req.method === "POST") { setTimeout(() => process.exit(76), 50); return new Response("", { status: 202 }); }
    return Response.json({ db: "ok", bundle: { ok: true } });
  } });
  writeFileSync(process.env.TOPICS_HOME + "/daemon-state.json", JSON.stringify({ pid: process.pid, port: server.port, token: "t" }));
  // Above a whole core for as long as the mode says so.
  setInterval(() => { if (mode() !== "cpu") return; const end = Date.now() + 95; while (Date.now() < end); }, 100);
}
`;

interface World { root: string; told(): { title: string; body: string; push: boolean }[]; home: string; old: string; next: string; say(key: string, mode: string): void; starts(): { key: string; at: number; root: string }[]; log(): string; verdict(): { ok: boolean; reason: string } | null }

/** A repository two keys long, the newer checked out, and the supervisor's loop on it. */
function world(programs: ("old" | "next")[], env: Record<string, string> = {}, modes: Partial<Record<"old" | "next", string>> = {}, release = false): World {
  const root = temp();
  let repo = join(root, "repo");
  const [home, data] = ["home", "data"].map((name) => join(root, name)) as [string, string];
  for (const dir of [repo, home, data]) mkdirSync(dir);
  const git = (...args: string[]) => {
    const out = spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", env: gitEnv() });
    if (out.status !== 0) throw new Error(out.stderr);
  };
  const commit = (text: string) => {
    for (const path of ["server-rs/lib.rs", "native/lib.rs", "runtime/db/migrations/1.sql"]) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
    git("add", "-A");
    git("commit", "-qm", text);
    return treeKey(repo);
  };
  git("init", "-q", "-b", "main");
  const old = commit("old");
  const next = commit("next");
  const keys = { old, next };
  const say = (key: string, mode: string) => writeFileSync(join(root, `mode-${key}`), mode);
  for (const which of programs) {
    const path = join(home, "server-rs", keys[which], "topics-server-rs");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, PROGRAM.replace("KEY", JSON.stringify(keys[which])).replace("WORLD", JSON.stringify(root)));
    chmodSync(path, 0o755);
    if (modes[which]) say(keys[which], modes[which]!);
  }
  // The program before this one passed its boot check when it was in service.
  // It ran on a release folder of its own, which has none of the newer migrations.
  // In release mode the two are releases, and the loop runs the one `current` names.
  const releases = join(root, "releases");
  const oldRoot = release ? join(releases, "old") : join(root, "release-old");
  mkdirSync(oldRoot, { recursive: true });
  if (release) {
    writeFileSync(join(oldRoot, ".release-ok"), "");
    writeFileSync(join(repo, ".release-ok"), "");
    const nextRoot = join(releases, "next");
    renameSync(repo, nextRoot);
    repo = nextRoot;
    symlinkSync(nextRoot, join(releases, "current"));
  }
  if (programs.includes("old")) markHealthy(home, old, oldRoot);

  const supervisor = readFileSync(join(SCRIPTS, "start-prod.sh"), "utf8");
  const from = supervisor.indexOf("  # The program of THIS tree");
  const last = 'exited --pid "$SERVER_PID" --key "$ENGINE_KEY" --code "$code"\n';
  const to = supervisor.indexOf(last);
  expect(from).toBeGreaterThan(0);
  expect(to).toBeGreaterThan(from);
  const loop = `RUN_ENV=(X=1); SHUTTING_DOWN=0\nwhile true; do\n${supervisor.slice(from, to + last.length)}  sleep 1\ndone`;
  const log = join(root, "log");
  const child = Bun.spawn(["bash", "-c", `set -m 2>/dev/null; exec bash -c "$LOOP" > "${log}" 2>&1`], {
    detached: true,
    env: {
      ...(process.env as Record<string, string>), LOOP: loop, BUN: process.execPath, CODE_DIR: join(SCRIPTS, ".."), RUN_DIR: repo,
      SERVER_PIDFILE: join(root, "pid"), TOPICS_HOME: home, DATA_DIR: data, TOPICS_DATA_DIR: data, TOPICS_RELEASES_DIR: join(root, "releases"), TOPICS_ALARM_BANNER: "0", TOPICS_ENGINE_HOLD_S: "1", ...env,
    },
  });
  loops.push(child);
  const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
  return {
    root, home, old, next, say,
    told: () => read(join(root, "told")).split("\n").filter(Boolean).map((line) => JSON.parse(line)),
    starts: () => read(join(root, "starts")).split("\n").filter(Boolean).map((line) => ({ key: line.split(" ")[0]!, at: Number(line.split(" ")[1]), root: line.split(" ")[2]! })),
    log: () => read(log),
    verdict: () => { try { return JSON.parse(read(join(home, "server-engine-verdict.json"))); } catch { return null; } },
  };
}

async function until(what: () => boolean, w: World, ms = 45_000): Promise<void> {
  for (const end = Date.now() + ms; !what(); ) {
    if (Date.now() > end) throw new Error(`never happened:\n${w.log()}`);
    await Bun.sleep(50);
  }
}

const FAST = {
  TOPICS_ENGINE_BOOT_S: "3", TOPICS_ENGINE_STABLE_S: "0.3", TOPICS_ENGINE_EVERY_S: "0.1", TOPICS_SENTINEL_EVERY_S: "0.1",
  TOPICS_SENTINEL_CALL_S: "0.5", TOPICS_SENTINEL_STOP_S: "0.5",
};
const running = (w: World) => w.starts().at(-1)?.key;
const healthy = (w: World, key: string) => () => running(w) === key && w.verdict()?.ok === true;

describe.skipIf(process.platform === "win32")("a failing program", () => {
  for (const [mode, said] of [["crash", "code 101"], ["hang-at-start", "not healthy in"]] as const) {
    test(`${mode}: the previous version's program takes over`, async () => {
      const w = world(["old", "next"], FAST, { next: mode });
      await until(healthy(w, w.old), w);
      expect(w.starts()[0]!.key).toBe(w.next);
      expect(w.starts().at(-1)!.root).toEndWith("release-old");
      expect(rejectedKeys(w.home)).toEqual([w.next]);
      expect(w.log()).toContain(said);
      expect(w.log()).toContain("the program of the previous version runs next");
    }, 90_000);
  }

  test("hang after it was healthy: the sentinel goes back to the previous program", async () => {
    const w = world(["old", "next"], FAST);
    await until(healthy(w, w.next), w);
    w.say(w.next, "hang");
    await until(healthy(w, w.old), w);
    expect(rejectedKeys(w.home)).toEqual([w.next]);
    expect(w.log()).toContain("healthz failed 3 times");
    // Said to the app and the phones by the server that took over.
    await until(() => w.told().length > 0, w);
    expect(w.told()[0]).toMatchObject({ push: true, body: expect.stringContaining("the program of the previous version runs next") });
  }, 90_000);

  for (const programs of [["old", "next"], ["next"]] as const) {
    test(`heavy on the CPU with ${programs.length === 2 ? "a" : "no"} previous program: said, never restarted`, async () => {
      const w = world([...programs], { ...FAST, TOPICS_SENTINEL_WINDOW_S: "2", TOPICS_SENTINEL_CPU_PCT: "50", TOPICS_SENTINEL_CALL_S: "5" }, { next: "cpu" });
      await until(() => w.told().some((n) => n.body.includes("CPU at")), w, 80_000);
      await Bun.sleep(5000);
      expect(w.starts().map((s) => s.key)).toEqual([w.next]);
      expect(rejectedKeys(w.home)).toEqual([]);
      expect(w.verdict()?.ok).toBe(true);
    }, 120_000);
  }

  test("in release mode `current` goes back with the program", async () => {
    const w = world(["old", "next"], FAST, { next: "crash" }, true);
    await until(healthy(w, w.old), w);
    const current = join(w.root, "releases", "current");
    expect(realpathSync(current)).toBe(realpathSync(join(w.root, "releases", "old")));
    expect(w.log()).toContain("the release goes back with it");
  }, 90_000);

  test("with no previous program: the same one again, a limited number of times, and it says so", async () => {
    const w = world(["next"], FAST, { next: "crash" });
    await until(() => w.log().includes("no server to start"), w, 60_000);
    expect(w.starts().map((s) => s.key)).toEqual(Array(ATTEMPTS + 1).fill(w.next));
    expect(w.log()).toContain("there is no previous program: the same one starts again");
    expect(w.log()).toContain("failed too often and there is no previous one: waiting");
    await Bun.sleep(2500);
    expect(w.starts()).toHaveLength(ATTEMPTS + 1);
  }, 90_000);
});
