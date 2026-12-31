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
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { gitEnv } from "../setup/bun-test-preload";

const SCRIPTS = resolve(import.meta.dir, "../../scripts");
const tmps: string[] = [];
const kids: ChildProcess[] = [];
afterEach(() => {
  for (const k of kids.splice(0)) k.kill("SIGKILL");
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
    // Never the switch of this computer: with the Rust server on, a release also needs its program.
    TOPICS_HOME: join(root, "home"),
    RELEASE_LOG: join(root, "release.log"),
    RELEASE_NO_RESTART: "1",
    TOPICS_RELEASE_DAEMON_STATE: join(root, "daemon-state.json"),
    // Nothing listens here unless a test starts the fake server below.
    TOPICS_RELEASE_URL: "http://127.0.0.1:9",
  } as Record<string, string>;
  const run = (...a: string[]) => spawnSync("bash", [join(SCRIPTS, "release.sh"), ...a], { env, encoding: "utf-8" });
  const head = git("rev-parse", "HEAD").stdout.trim();
  // A ready release made by hand: what a successful build leaves behind.
  const fakeReady = (sha: string) => {
    mkdirSync(join(releases, sha), { recursive: true });
    writeFileSync(join(releases, sha, ".release-ok"), "{}");
  };
  const target = (name: string) => basename(readlinkSync(join(releases, name)));
  const second = () => {
    writeFileSync(join(repo, "b.txt"), "b");
    git("add", "-A");
    git("commit", "-qm", "b");
    return git("rev-parse", "HEAD").stdout.trim();
  };
  const link = (name: string, sha: string) => spawnSync("ln", ["-sfn", join(releases, sha), join(releases, name)]);
  return { root, repo, releases, run, head, fakeReady, target, env, git, second, link };
}

/**
 * A stand-in for the production server's daemon API: healthz answers what `state` says, and
 * restart-when-idle accepts (202) and does nothing, like a server whose agents are at work.
 */
async function fakeServer(root: string, state: { pid: number; commit: string }) {
  const file = join(root, "server-state.json");
  writeFileSync(file, JSON.stringify(state));
  writeFileSync(join(root, "daemon-state.json"), JSON.stringify({ token: "t" }));
  const code = `const f=process.argv[1];const s=Bun.serve({port:0,fetch(r){const u=new URL(r.url);
    if(u.pathname==="/__daemon/healthz")return Response.json(JSON.parse(require("fs").readFileSync(f,"utf8")));
    if(u.pathname==="/__daemon/restart-when-idle")return new Response("",{status:202});
    return new Response("",{status:404});}});console.log(s.port);`;
  const p = spawn(process.execPath, ["-e", code, file], { stdio: ["ignore", "pipe", "inherit"] });
  kids.push(p);
  const port = await new Promise<string>((res) => p.stdout!.once("data", (d) => res(String(d).trim())));
  return `http://127.0.0.1:${port}`;
}

// @covers RELEASE-10
describe("release.sh switch: a pending index on a large table", () => {
  const MIGRATION = "20261223224431-person-stats-covering-indexes.sql";

  /** A ready release carrying the real migration and reader, and a state database with `rows` messages. */
  function staged(rows: number, applied: boolean) {
    const s = sandbox();
    s.fakeReady(s.head);
    const d = join(s.releases, s.head);
    mkdirSync(join(d, "scripts"), { recursive: true });
    mkdirSync(join(d, "runtime", "db", "migrations"), { recursive: true });
    copyFileSync(join(SCRIPTS, "release-warm-indexes.ts"), join(d, "scripts", "release-warm-indexes.ts"));
    copyFileSync(resolve(SCRIPTS, "../runtime/db/migrations", MIGRATION), join(d, "runtime", "db", "migrations", MIGRATION));
    mkdirSync(join(s.repo, "data"));
    const db = new Database(join(s.repo, "data", "topics.db"));
    db.run("CREATE TABLE schema_migrations (version INTEGER NOT NULL, name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
    db.run("CREATE TABLE messages (id TEXT)");
    db.query("INSERT INTO messages (rowid, id) VALUES (?, 'last')").run(rows);
    if (applied) db.query("INSERT INTO schema_migrations VALUES (1, ?, 'now')").run(MIGRATION);
    db.close();
    return s;
  }
  const log = (s: ReturnType<typeof sandbox>) => readFileSync(s.env.RELEASE_LOG!, "utf8");

  /** `switch` through the restart path, against a server that still waits for its agents. */
  async function restarting(s: ReturnType<typeof sandbox>) {
    s.env.TOPICS_RELEASE_URL = await fakeServer(s.root, { pid: 111, commit: "a".repeat(40) });
    Object.assign(s.env, { RELEASE_NO_RESTART: "0", RELEASE_BOOT_S: "1", RELEASE_MIRROR_WAIT_S: "0" });
    return s.run("switch", s.head);
  }
  const warmedBeforeRestart = (text: string) => {
    expect(text).toContain("index on messages pending: read");
    expect(text.indexOf("index on messages pending")).toBeLessThan(text.indexOf("IN ATTESA DI RIAVVIO"));
  };

  it("reads the database before asking the server to restart", async () => {
    const s = staged(60_000, false);
    expect((await restarting(s)).status).toBe(0);
    warmedBeforeRestart(log(s));
  });

  it("reads it even when an older release.sh already moved `current`", async () => {
    const s = staged(60_000, false);
    // First pass, as the old script did it: `current` moves and nothing is read.
    s.link("current", s.head);
    // Second pass, this script.
    expect((await restarting(s)).status).toBe(0);
    warmedBeforeRestart(log(s));
  });

  it("reads nothing for a small table or an applied migration", async () => {
    for (const s of [staged(10, false), staged(60_000, true)]) {
      expect((await restarting(s)).status).toBe(0);
      expect(log(s)).not.toContain("pending: read");
    }
  });

  it("a reader that fails does not stop the release", async () => {
    const s = staged(60_000, false);
    writeFileSync(join(s.repo, "data", "topics.db"), "not a database");
    const r = await restarting(s);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`pending ${s.head}`);
    expect(s.target("current")).toBe(s.head);
    expect(log(s)).toContain("il rilascio prosegue");
  });
});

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

describe("release.sh: the restart waits for the agents", () => {
  it("a restart deferred past the boot window keeps `current` on the new release, exit 0, `pending`", async () => {
    const s = sandbox();
    const b = s.second();
    s.fakeReady(s.head);
    s.fakeReady(b);
    s.link("current", s.head);
    // The old server keeps serving the old commit: restart-when-idle is waiting for the agents.
    s.env.TOPICS_RELEASE_URL = await fakeServer(s.root, { pid: 111, commit: s.head });
    s.env.RELEASE_NO_RESTART = "0";
    s.env.RELEASE_BOOT_S = "2";
    const r = s.run("switch", b);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`pending ${b}`);
    expect(r.stderr).toContain("IN ATTESA DI RIAVVIO");
    expect(s.target("current")).toBe(b);
    expect(s.target("previous")).toBe(s.head);
  });

  it("a pending switch hands the release's bundle to the checkout's public/ once the server runs it", async () => {
    const s = sandbox();
    const b = s.second();
    s.fakeReady(s.head);
    s.fakeReady(b);
    s.link("current", s.head);
    const rel = join(s.releases, b, "public");
    mkdirSync(join(rel, "assets"), { recursive: true });
    writeFileSync(join(rel, "index.html"), "NEW");
    writeFileSync(join(rel, "assets", "new.js"), "n");
    mkdirSync(join(s.repo, "public"), { recursive: true });
    writeFileSync(join(s.repo, "public", "index.html"), "OLD");
    s.env.TOPICS_RELEASE_URL = await fakeServer(s.root, { pid: 111, commit: s.head });
    s.env.RELEASE_NO_RESTART = "0";
    s.env.RELEASE_BOOT_S = "2";
    s.env.RELEASE_MIRROR_WAIT_S = "30";
    expect(s.run("switch", b).stdout).toContain(`pending ${b}`);
    // Still the old server: the window must not get a bundle the server does not announce.
    expect(readFileSync(join(s.repo, "public", "index.html"), "utf-8")).toBe("OLD");
    // The agents stop, the server comes back on the new release.
    writeFileSync(join(s.root, "server-state.json"), JSON.stringify({ pid: 222, commit: b }));
    let html = "OLD";
    for (let i = 0; i < 40 && html !== "NEW"; i++) {
      await Bun.sleep(250);
      html = readFileSync(join(s.repo, "public", "index.html"), "utf-8");
    }
    expect(html).toBe("NEW");
    expect(existsSync(join(s.repo, "public", "assets", "new.js"))).toBe(true);
  });

  it("exit 9 only when the server came back on another release (the boot check rolled back)", async () => {
    const s = sandbox();
    const b = s.second();
    s.fakeReady(s.head);
    s.fakeReady(b);
    s.link("current", s.head);
    // The pid changed, the commit is still the old one: a new process, on the previous release.
    const url = await fakeServer(s.root, { pid: 111, commit: s.head });
    s.env.TOPICS_RELEASE_URL = url;
    s.env.RELEASE_NO_RESTART = "0";
    s.env.RELEASE_BOOT_S = "2";
    const run = spawn("bash", [join(SCRIPTS, "release.sh"), "switch", b], { env: s.env });
    await Bun.sleep(800);
    writeFileSync(join(s.root, "server-state.json"), JSON.stringify({ pid: 222, commit: s.head }));
    const code = await new Promise<number | null>((res) => run.on("exit", res));
    expect(code).toBe(9);
  });
});

describe("release-boot-check.sh: the health check on the real restart", () => {
  const check = (s: ReturnType<typeof sandbox>, sha: string, extra: Record<string, string> = {}) =>
    spawnSync("bash", [join(SCRIPTS, "release-boot-check.sh"), sha], {
      env: { ...s.env, RELEASE_BOOT_S: "2", ...extra },
      encoding: "utf-8",
    });

  it("a release that does not answer healthz goes back to the previous one, logs it, stops the server", async () => {
    const s = sandbox();
    const b = s.second();
    s.fakeReady(s.head);
    s.fakeReady(b);
    s.link("previous", s.head);
    s.link("current", b);
    const server = spawn("sleep", ["60"]);
    kids.push(server);
    const pidFile = join(s.root, "server.pid");
    writeFileSync(pidFile, String(server.pid));
    const r = check(s, b, { SERVER_PIDFILE: pidFile });
    expect(r.status).toBe(2);
    expect(s.target("current")).toBe(s.head);
    expect(readFileSync(join(s.root, "release.log"), "utf-8")).toContain("ROLLBACK AL RIAVVIO");
    const stopped = await Promise.race([
      new Promise<string | null>((res) => (server.exitCode !== null || server.signalCode ? res(server.signalCode) : server.on("exit", (_c, sig) => res(sig)))),
      Bun.sleep(3000).then(() => "still running"),
    ]);
    expect(stopped).toBe("SIGTERM");
  });

  it("a release that answers is marked healthy and keeps `current`", async () => {
    const s = sandbox();
    const b = s.second();
    s.fakeReady(s.head);
    s.fakeReady(b);
    s.link("previous", s.head);
    s.link("current", b);
    s.env.TOPICS_RELEASE_URL = await fakeServer(s.root, { pid: 5, commit: b });
    const r = check(s, b);
    expect(r.status).toBe(0);
    expect(s.target("current")).toBe(b);
    expect(readFileSync(join(s.releases, ".healthy"), "utf-8").trim()).toBe(b);
  });

  it("a release that answers hands its bundle to the checkout's public/, the folder the desktop shell serves", async () => {
    const s = sandbox();
    const b = s.second();
    s.fakeReady(b);
    s.link("current", b);
    const rel = join(s.releases, b, "public");
    mkdirSync(join(rel, "assets"), { recursive: true });
    writeFileSync(join(rel, "index.html"), "NEW");
    writeFileSync(join(rel, "assets", "new.js"), "n");
    mkdirSync(join(s.repo, "public", "assets"), { recursive: true });
    writeFileSync(join(s.repo, "public", "index.html"), "OLD");
    writeFileSync(join(s.repo, "public", "assets", "old.js"), "o");
    s.env.TOPICS_RELEASE_URL = await fakeServer(s.root, { pid: 5, commit: b });
    expect(check(s, b).status).toBe(0);
    expect(readFileSync(join(s.repo, "public", "index.html"), "utf-8")).toBe("NEW");
    expect(existsSync(join(s.repo, "public", "assets", "new.js"))).toBe(true);
    // An open window may still load the chunks of the bundle it booted.
    expect(existsSync(join(s.repo, "public", "assets", "old.js"))).toBe(true);
  });
});

describe("release.sh prune after a deploy", () => {
  it("default keeps current, previous, 2 more, and never a release a live process runs from", () => {
    const s = sandbox();
    const shas = ["1", "2", "3", "4", "5", "6"].map((c) => c.repeat(40));
    for (const sha of shas) s.fakeReady(sha);
    s.link("current", shas[0]);
    s.link("previous", shas[1]);
    // mtimes: 6 newest; 3 is the oldest of the rest but a supervisor still runs from it.
    shas.forEach((sha, i) => spawnSync("touch", ["-t", `2026010100${String(10 + i)}`, join(s.releases, sha)]));
    const live = spawn("bash", ["-c", "sleep 30; true", join(s.releases, shas[2], "scripts/start-prod.sh")]);
    kids.push(live);
    spawnSync("sleep", ["0.3"]);
    expect(s.run("prune").status).toBe(0);
    const left = shas.filter((sha) => existsSync(join(s.releases, sha)));
    expect(left).toEqual([shas[0], shas[1], shas[2], shas[4], shas[5]]);
  });

  it("switch prunes after it succeeds", () => {
    const s = sandbox();
    const old = ["7", "8", "9"].map((c) => c.repeat(40));
    for (const sha of old) s.fakeReady(sha);
    old.forEach((sha) => spawnSync("touch", ["-t", "202601010000", join(s.releases, sha)]));
    s.fakeReady(s.head);
    const b = s.second();
    s.fakeReady(b);
    expect(s.run("switch", s.head).status).toBe(0);
    expect(s.run("switch", b).status).toBe(0);
    expect(old.filter((sha) => existsSync(join(s.releases, sha)))).toHaveLength(1);
  });
});

describe("release.sh leave", () => {
  it("refreshes the checkout's public/ from the running release before going back to it", () => {
    const s = sandbox();
    s.fakeReady(s.head);
    const rel = join(s.releases, s.head, "public");
    mkdirSync(join(rel, "assets"), { recursive: true });
    writeFileSync(join(rel, "index.html"), "NEW");
    writeFileSync(join(rel, "assets", "new.js"), "n");
    mkdirSync(join(s.repo, "public", "assets"), { recursive: true });
    writeFileSync(join(s.repo, "public", "index.html"), "OLD");
    writeFileSync(join(s.repo, "public", "assets", "old.js"), "o");
    s.link("current", s.head);
    const r = spawnSync("bash", [join(SCRIPTS, "release.sh"), "leave"], {
      env: { ...s.env, RELEASE_BOOT_S: "1" },
      encoding: "utf-8",
    });
    expect(r.status).toBe(0);
    expect(readFileSync(join(s.repo, "public", "index.html"), "utf-8")).toBe("NEW");
    expect(existsSync(join(s.repo, "public", "assets", "new.js"))).toBe(true);
    expect(existsSync(join(s.repo, "public", "assets", "old.js"))).toBe(true);
    expect(existsSync(join(s.releases, "current"))).toBe(false);
  });
});

describe("start-prod.sh in release mode", () => {
  const src = readFileSync(join(SCRIPTS, "start-prod.sh"), "utf-8");
  it("re-runs itself from the release, and the watcher and the boot check come from there", () => {
    expect(src).toContain('exec /bin/bash "$_rel/scripts/start-prod.sh"');
    expect(src).toContain('"$CODE_DIR/scripts/server-watch-supervisor.sh"');
    expect(src).toContain('TOPICS_SERVER_WATCH_SCRIPT="$CODE_DIR/scripts/server-watch.sh"');
    expect(src).toContain('"$CODE_DIR/scripts/release-boot-check.sh"');
    expect(src).toContain('TOPICS_STATE_ROOT="$APP_DIR" /bin/bash "$CODE_DIR/scripts/release-boot-check.sh"');
    expect(src).not.toMatch(/"\$APP_DIR\/scripts\//);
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

describe("release.sh smoke under the production environment", () => {
  // 18/12: the deploy started by the production server inherited TOPICS_TUNNEL_PORT=3434, the
  // smoke's test server tried to open it next to production and the release was refused
  // ("Failed to start server. Is port 3434 in use?"). The ports here are held by this test.
  const listeners: Server[] = [];
  afterEach(() => { for (const l of listeners.splice(0)) l.close(); });
  const busyPort = () => new Promise<number>((done) => {
    const l = createServer().listen(0, "127.0.0.1", () => done((l.address() as { port: number }).port));
    listeners.push(l);
  });

  it.skipIf(process.platform === "win32")("boots the release's test server even when the tunnel ports are taken", async () => {
    const s = sandbox();
    // A release tree: this checkout's code, linked, with a built bundle of its own.
    const repoRoot = resolve(SCRIPTS, "..");
    const tree = join(s.root, "tree");
    mkdirSync(join(tree, "public", "assets"), { recursive: true });
    for (const e of readdirSync(repoRoot)) {
      if (e !== "public" && e !== ".git") symlinkSync(join(repoRoot, e), join(tree, e));
    }
    writeFileSync(join(tree, "public", "index.html"), '<script type="module" src="/assets/index-smoke.js"></script>');
    writeFileSync(join(tree, "public", "assets", "index-smoke.js"), "");
    const env: Record<string, string> = {
      ...s.env,
      TOPICS_TUNNEL_PORT: String(await busyPort()),
      TOPICS_TUNNEL_HTTP_PORT: String(await busyPort()),
      RELEASE_SMOKE_S: "150",
    };
    const child = spawn("bash", [join(SCRIPTS, "release.sh"), "smoke", tree], { env, stdio: "ignore" });
    kids.push(child);
    const code = await new Promise<number | null>((done) => child.on("exit", (c) => done(c)));
    const log = existsSync(env.RELEASE_LOG) ? readFileSync(env.RELEASE_LOG, "utf-8") : "";
    expect({ code, log }).toEqual({ code: 0, log: "" });
  }, 240_000);
});

describe("release-mirror-public.sh sweep", () => {
  const SH = join(SCRIPTS, "release-mirror-public.sh");
  const old = new Date(Date.now() - 2 * 3600_000);
  function setup(withAssets = true) {
    const root = mkdtempSync(join(tmpdir(), "mirror-"));
    tmps.push(root);
    const src = join(root, "src");
    const dest = join(root, "dest");
    mkdirSync(join(dest, "assets"), { recursive: true });
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "index.html"), "new");
    if (withAssets) {
      mkdirSync(join(src, "assets"));
      writeFileSync(join(src, "assets", "keep-new.js"), "x");
    }
    return { src, dest };
  }
  const put = (dest: string, name: string, aged: boolean) => {
    const f = join(dest, "assets", name);
    writeFileSync(f, "x");
    if (aged) utimesSync(f, old, old);
  };
  const run = (src: string, dest: string) => spawnSync("/bin/bash", [SH, src, dest]).status;

  it("drops old chunks the release lacks, keeps old ones it has and recent ones", () => {
    const { src, dest } = setup();
    writeFileSync(join(src, "assets", "shared.js"), "x");
    put(dest, "gone.js", true);
    put(dest, "shared.js", true);
    put(dest, "fresh-open.js", false);
    expect(run(src, dest)).toBe(0);
    expect(readdirSync(join(dest, "assets")).sort()).toEqual(["fresh-open.js", "keep-new.js", "shared.js"]);
  });

  it("drops nothing when the release has no assets", () => {
    const { src, dest } = setup(false);
    put(dest, "old.js", true);
    expect(run(src, dest)).toBe(0);
    expect(existsSync(join(dest, "assets", "old.js"))).toBe(true);
  });

  it("copies the dotfile generations ledger", () => {
    const { src, dest } = setup();
    writeFileSync(join(src, ".bundle-generations.json"), "new");
    writeFileSync(join(dest, ".bundle-generations.json"), "old");
    expect(run(src, dest)).toBe(0);
    expect(readFileSync(join(dest, ".bundle-generations.json"), "utf-8")).toBe("new");
  });
});

/** @covers RUSTSRV-06 */
describe("a release whose server program was given up on", () => {
  it("is not switched on again until the failure is forgotten", () => {
    const s = sandbox();
    const key = "c".repeat(40);
    s.fakeReady(s.head);
    s.run("switch", s.head);
    const next = s.second();
    s.fakeReady(next);
    mkdirSync(join(s.releases, next, "server-rs"));
    // `server-program.ts` is asked for the program of the release: a stand-in answers.
    const scripts = join(s.root, "scripts");
    mkdirSync(scripts);
    copyFileSync(join(SCRIPTS, "release.sh"), join(scripts, "release.sh"));
    writeFileSync(join(scripts, "pinned-bun.sh"), `#!/bin/bash\ncommand -v bun\n`, { mode: 0o755 });
    writeFileSync(join(scripts, "server-program.ts"), `if (process.argv[2] === "ensure") console.log("/programs/${key}/topics-server-rs");\n`);
    const home = join(s.root, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "server-engine-rejected"), `${key} it hangs\n`);
    const run = () => spawnSync("bash", [join(scripts, "release.sh"), "switch", next], { env: s.env, encoding: "utf-8" });

    const refused = run();
    expect(refused.status).toBe(5);
    expect(refused.stderr).toContain("REFUSED");
    expect(s.target("current")).toBe(s.head);

    rmSync(join(home, "server-engine-rejected"));
    expect(run().status).toBe(0);
    expect(s.target("current")).toBe(next);
  });
});
