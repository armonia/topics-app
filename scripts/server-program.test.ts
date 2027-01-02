/**
 * A release runs the program of its own sources or is not switched on; a program that
 * cannot run gives way to the previous one. `release.sh` and the launch block of `start-prod.sh` are the real ones; `gh`, the
 * server, the signing tools and the program are stand-ins.
 *
 * @covers RUSTSRV-11
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { gitEnv } from "../tests/setup/bun-test-preload";
import { hasStableSignature, SIGNING_IDENTIFIER } from "./lib/server-program-signature";
import { BUILD_JOBS, JOBS_EVERY_SYSTEM_NEEDS, treeKey } from "./server-program";

const SCRIPTS = import.meta.dir;
const folders: string[] = [];
const children: ReturnType<typeof Bun.spawn>[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const put = (path: string, text: string, mode = 0o644) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
};

/** Says its key when asked, else writes down that it ran, and on what. */
const program = (key: string) => `#!/bin/bash
if [ "$1" = --program ]; then echo '{"commit":"c","key":"${key}"}'; exit 0; fi
echo "$0 $1" > "$TOPICS_HOME/ran"
`;

/** `runs.json` is what the workflow answers, `artifact-<run>` what a run left; every call is written down. */
const GH = `#!/bin/bash
cd "$FAKE_GH"; echo "$*" >> calls
if [ "$1" = api ]; then
  case "$2" in */jobs?*) run="\${2%/jobs*}"; exec cat "jobs-\${run##*/}.json";; esac
  exec cat runs.json
fi
if [ "$1 $2" = "run download" ] && [ -f "artifact-$3" ]; then
  mkdir -p "$7/server-rs/target/release" && cp "artifact-$3" "$7/server-rs/target/release/topics-server-rs"
  chmod a-x "$7/server-rs/target/release/topics-server-rs"; exit 0
fi
echo "no valid artifacts found to download" >&2; exit 1
`;

/** The app is a file that holds its certificate, a signature a line at the end of the program. */
const CODESIGN = `#!/bin/bash
file="\${@: -1}"; line=$(grep "^# signed " "$file" | tail -1)
case "$*" in
  *--extract-certificates=*) out="$2"; [ -s "$file" ] && cp "$file" "\${out#*=}0"; exit 0;;
  "--force --sign "*) echo "$*" >> "$FAKE_GH/signings"
    if [ -f "$FAKE_GH/locked" ]; then echo "errSecInternalComponent" >&2; exit 1; fi
    echo "# signed $3 $5" >> "$file";;
  "--verify --strict "*) [ -n "$line" ];;
  "-d -r- "*) if [ -z "$line" ]; then echo '# designated => cdhash H"1"'; exit 0; fi
    set -- $line; echo "designated => identifier \\"$4\\" and certificate root = H\\"$3\\"";;
esac
`;

/** healthz answers for the old release until a restart is asked for, then for `current`. */
const SERVER = `
const { appendFileSync, readlinkSync } = require("node:fs"); const { basename } = require("node:path");
const [dir, old] = process.argv.slice(1); let restarts = 0;
const s = Bun.serve({ port: 0, fetch(req) {
  if (req.method === "POST") { restarts++; appendFileSync(dir + "/restarts", "x"); return new Response("", { status: 202 }); }
  return Response.json(restarts ? { pid: 111 + restarts, commit: basename(readlinkSync(dir + "/releases/current")) } : { pid: 111, commit: old });
} });
console.log(s.port);`;

interface FakeRun { commit: string; status?: string; conclusion?: string | null; programKey?: string; jobs?: Record<string, string> }

const green = () => Object.fromEntries(ALL_JOBS.map((name) => [name, "success"]));
const OWN_BUILD = BUILD_JOBS[`${process.platform}-${process.arch}`]!;
const ALL_JOBS = [...new Set([...Object.values(BUILD_JOBS), "build (windows-latest)", ...JOBS_EVERY_SYSTEM_NEEDS])];

/** A repository with two ready releases, `old` in service, and the old one in service. */
async function machine(change: "server-rs/main.rs" | "native/a.rs" | "runtime/db/migrations/2.sql" | "client/app.ts") {
  const root = mkdtempSync(join(tmpdir(), "server-program-"));
  folders.push(root);
  const [repo, releases, home, ghDir] = ["repo", "releases", "home", "gh"].map((name) => join(root, name)) as [string, string, string, string];
  for (const dir of [repo, releases, home, ghDir]) mkdirSync(dir);
  const git = (...args: string[]) => {
    const out = spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", env: gitEnv() });
    if (out.status !== 0) throw new Error(out.stderr);
    return out.stdout.trim();
  };
  const commit = (path: string) => {
    put(join(repo, path), `${path} ${Math.random()}`);
    git("add", "-A");
    git("commit", "-qm", path);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  for (const path of ["server-rs/lib.rs", "native/lib.rs", "runtime/db/migrations/1.sql"]) put(join(repo, path), path);
  const old = commit("client/index.ts");
  const next = commit(change);
  for (const sha of [old, next]) {
    git("worktree", "add", "-q", "--detach", join(releases, sha), sha);
    put(join(releases, sha, ".release-ok"), "{}");
  }
  spawnSync("ln", ["-s", join(releases, old), join(releases, "current")]);
  put(join(root, "bin/gh"), GH, 0o755);
  put(join(root, "bin/codesign"), CODESIGN, 0o755);
  put(join(root, "bin/security"), `#!/bin/bash\ncat "$FAKE_GH/identities" 2>/dev/null\n`, 0o755);
  put(join(home, "daemon-state.json"), JSON.stringify({ token: "t" }));
  const key = (sha: string) => treeKey(repo, sha);
  const cached = (sha: string) => join(home, "server-rs", key(sha), "topics-server-rs");
  put(cached(old), program(key(old)), 0o755);

  const server = Bun.spawn([process.execPath, "-e", SERVER, root, old], { stdout: "pipe", stderr: "inherit" });
  children.push(server);
  const port = new TextDecoder().decode((await server.stdout.getReader().read()).value).trim();
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>), PATH: `${join(root, "bin")}:${process.env.PATH}`, FAKE_GH: ghDir, TOPICS_HOME: home,
    TOPICS_RELEASE_REPO: repo, TOPICS_RELEASES_DIR: releases, TOPICS_STATE_ROOT: repo, RELEASE_LOG: join(root, "release.log"), DATA_DIR: join(root, "data"),
    TOPICS_DATA_DIR: join(root, "data"), TOPICS_RELEASE_DAEMON_STATE: join(home, "daemon-state.json"), TOPICS_RELEASE_URL: `http://127.0.0.1:${port}`,
    RELEASE_BOOT_S: "10", RELEASE_MIRROR_WAIT_S: "0", TOPICS_APP: join(root, "Topics.app"), TOPICS_SERVER_SIGN_IDENTITY: "",
  };
  const runs = (list: FakeRun[]) => {
    writeFileSync(join(ghDir, "runs.json"), JSON.stringify({ workflow_runs: list.map((run, i) => ({
      id: i + 1, head_sha: run.commit, status: run.status ?? "completed", conclusion: run.conclusion === undefined ? "success" : run.conclusion })) }));
    list.forEach((run, i) => put(join(ghDir, `artifact-${i + 1}`), program(run.programKey ?? key(run.commit))));
    // A job not named ends like its run; a run still going has its jobs going too.
    list.forEach((run, i) => put(join(ghDir, `jobs-${i + 1}.json`), JSON.stringify({ jobs: ALL_JOBS.map((name) => {
      const said = run.jobs?.[name] ?? (run.conclusion === undefined ? "success" : run.conclusion);
      return said === null || said === "queued" || said === "in_progress"
        ? { name, status: said ?? run.status, conclusion: null }
        : { name, status: "completed", conclusion: said };
    }) })));
  };
  const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
  return {
    root, repo, releases, home, old, next, env, git, commit, key, cached, runs,
    release: (...args: string[]) => spawnSync("bash", [join(SCRIPTS, "release.sh"), ...args], { env, encoding: "utf8" }),
    current: () => basename(readlinkSync(join(releases, "current"))),
    log: () => read(join(root, "release.log")),
    calls: () => read(join(ghDir, "calls")),
    restarts: () => read(join(root, "restarts")),
    ran: () => read(join(home, "ran")).trim(),
    signings: () => read(join(ghDir, "signings")).trim().split("\n").filter(Boolean),
    fixed: join(home, "server-rs/run/topics-server-rs"),
    /** The installed app is signed with a certificate, whose key is in the keychain or not. */
    app: (inKeychain: boolean) => {
      writeFileSync(join(root, "Topics.app"), "certificate");
      const hash = createHash("sha1").update("certificate").digest("hex").toUpperCase();
      writeFileSync(join(ghDir, "identities"), `  1) ${"A".repeat(40)} "Another"\n${inKeychain ? `  2) ${hash} "The app" (CSSMERR_TP_NOT_TRUSTED)\n` : ""}`);
      return hash;
    },
  };
}
type Machine = Awaited<ReturnType<typeof machine>>;

/** The launch block of the supervisor, as it is in the file, run once on the release in service. */
function launch(m: Machine): string {
  const supervisor = readFileSync(join(SCRIPTS, "start-prod.sh"), "utf8");
  const start = supervisor.indexOf("  # The program of THIS tree");
  const end = supervisor.indexOf("  SERVER_PID=$!\n", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const block = `while true; do\n${supervisor.slice(start, end)}  wait; break\ndone`;
  const env = { ...m.env, BUN: process.execPath, CODE_DIR: join(SCRIPTS, ".."), RUN_DIR: join(m.releases, m.current()), TOPICS_ENGINE_HOLD_S: "0" };
  // With nothing to run the block asks for ever: once is enough here.
  const out = spawnSync("bash", ["-c", `RUN_ENV=(X=1)\nsleep() { exit 3; }\n${block}`], { env, encoding: "utf8" });
  return out.stdout + out.stderr;
}

describe.skipIf(process.platform === "win32")("release.sh and the program of a release", () => {
  test("same key: the program of the release in service is used again, and CI is not asked", async () => {
    const m = await machine("client/app.ts");
    const done = m.release("switch", m.next);
    expect(done.stdout).toContain(`live ${m.next}`);
    expect(m.current()).toBe(m.next);
    expect(m.calls()).toBe("");
    launch(m);
    expect(m.ran()).toBe(`${m.cached(m.old)} ${join(m.releases, m.next)}/`);
  });

  for (const change of ["server-rs/main.rs", "native/a.rs", "runtime/db/migrations/2.sql"] as const) {
    test(`new key (${change}), green run: its program is downloaded, kept and started`, async () => {
      const m = await machine(change);
      // A later commit with the same key was built, not the released one: that is enough.
      const later = m.commit("client/later.ts");
      m.runs([{ commit: m.old }, { commit: later }]);
      expect(m.release("switch", m.next).stdout).toContain(`live ${m.next}`);
      expect(m.calls()).toContain("run download 2 -n topics-server-rs-");
      expect(m.calls()).not.toContain("run download 1 ");
      launch(m);
      expect(m.ran()).toStartWith(`${m.cached(m.next)} `);
      // CI forgets the artifact after seven days, the cache does not.
      m.runs([]);
      expect(m.release("switch", m.next).status).toBe(0);
    });
  }

  for (const [name, run, said] of [
    ["still going", { status: "in_progress", conclusion: null }, "run 1 is in_progress"],
    ["red", { conclusion: "failure" }, "run 1 ended failure"],
    ["cancelled", { conclusion: "cancelled" }, "run 1 ended cancelled"],
    ["never started", null, "no «Rust server» run has built it yet"],
  ] as const) {
    test(`new key, run ${name}: the release waits, the log says for what, the next round tries again`, async () => {
      const m = await machine("server-rs/main.rs");
      m.runs(run ? [{ commit: m.next, ...run }] : []);
      expect(m.release("switch", m.next).status).toBe(5);
      expect(m.current()).toBe(m.old);
      expect(m.restarts()).toBe("");
      expect(m.log()).toContain("WAITING");
      expect(m.log()).toContain(said);
      m.runs([{ commit: m.next }]);
      expect(m.release("switch", m.next).stdout).toContain(`live ${m.next}`);
      expect(m.current()).toBe(m.next);
    });
  }

  const elsewhere = "build (windows-latest)";
  const otherMac = OWN_BUILD === "build (macos arm64)" ? "build (macos-latest)" : "build (macos arm64)";
  for (const [name, run] of [
    ["Windows red", { conclusion: "failure", jobs: { ...green(), [elsewhere]: "failure" } }],
    ["Windows lost, the run still going", { status: "in_progress", conclusion: null, jobs: { ...green(), [elsewhere]: "queued" } }],
    ["the other Mac red", { conclusion: "failure", jobs: { ...green(), [otherMac]: "failure" } }],
  ] as const) {
    test(`new key, ${name}: the release goes live, its own jobs are green`, async () => {
      const m = await machine("server-rs/main.rs");
      m.runs([{ commit: m.next, ...run }]);
      expect(m.release("switch", m.next).stdout).toContain(`live ${m.next}`);
      expect(m.current()).toBe(m.next);
    });
  }

  for (const job of new Set(["build (ubuntu-latest)", "contract (without-bun)", OWN_BUILD])) {
    test(`new key, ${job} red: the release waits and the log names it`, async () => {
      const m = await machine("server-rs/main.rs");
      m.runs([{ commit: m.next, conclusion: "failure", jobs: { ...green(), [job]: "failure" } }]);
      expect(m.release("switch", m.next).status).toBe(5);
      expect(m.current()).toBe(m.old);
      expect(m.log()).toContain(`run 1 ended failure, ${job} ended failure`);
      expect(m.calls()).not.toContain("run download");
    });
  }

  test("an artifact built from other sources, or gone, is not kept", async () => {
    const m = await machine("native/a.rs");
    m.runs([{ commit: m.next, programKey: "f".repeat(40) }]);
    expect(m.release("switch", m.next).status).toBe(5);
    expect(m.log()).toContain("built for key ffffffffff");
    expect(existsSync(m.cached(m.next))).toBe(false);
    rmSync(join(m.root, "gh/artifact-1"));
    expect(m.release("switch", m.next).status).toBe(5);
    expect(m.log()).toContain("no valid artifacts found to download");
  });

  test("only pushes are read, never what a pull request built", async () => {
    const m = await machine("native/a.rs");
    m.runs([]);
    m.release("switch", m.next);
    expect(m.calls()).toContain("/server-rs.yml/runs?event=push&");
  });

  const other = process.platform === "linux" ? "darwin-arm64" : "linux-x64";
  const fetch = (m: Machine, folder: string, system: string = other) =>
    spawnSync(process.execPath, [join(SCRIPTS, "server-program.ts"), "fetch", m.repo, m.next, system, folder], { env: m.env, encoding: "utf8" });

  test("fetch leaves the program of another system in the folder asked for and keeps none of it here", async () => {
    const m = await machine("server-rs/main.rs");
    const folder = join(m.root, "for the node");
    mkdirSync(folder);
    m.runs([{ commit: m.next }]);
    const out = fetch(m, folder);
    expect(out.stdout.trim().startsWith(folder)).toBe(true);
    expect(readFileSync(out.stdout.trim(), "utf8")).toBe(program(m.key(m.next)));
    expect(m.calls()).toContain(`run download 1 -n topics-server-rs-${other === "linux-x64" ? "Linux" : "macOS-arm64"} -D ${folder}`);
    expect(existsSync(m.cached(m.next))).toBe(false);
  });

  test("fetch waits for the build of the system it is asked for, and refuses one CI does not build", async () => {
    const m = await machine("server-rs/main.rs");
    m.runs([{ commit: m.next, conclusion: "failure", jobs: { ...green(), [BUILD_JOBS[other]!]: "failure" } }]);
    const red = fetch(m, m.root);
    expect([red.status, red.stdout]).toEqual([1, expect.stringContaining(`${BUILD_JOBS[other]} ended failure`)]);
    m.runs([{ commit: m.next }]);
    const unknown = fetch(m, m.root, "plan9-mips");
    expect([unknown.status, unknown.stdout]).toEqual([1, expect.stringContaining("CI builds no Rust program for plan9-mips")]);
    expect(m.calls()).not.toContain("run download");
  });

  test("prune keeps the program of every release folder and of the release a live program runs", async () => {
    const m = await machine("native/a.rs");
    const orphan = "e".repeat(40);
    put(join(m.home, "server-rs", orphan, "topics-server-rs"), "x", 0o755);
    m.runs([{ commit: m.next }]);
    expect(m.release("switch", m.next).status).toBe(0);
    expect([m.old, m.next].map((sha) => existsSync(m.cached(sha)))).toEqual([true, true]);
    expect(existsSync(join(m.home, "server-rs", orphan))).toBe(false);
    // The server still runs `old`, named by the argument the supervisor gives it.
    rmSync(join(m.releases, "previous"));
    const live = Bun.spawn(["bash", "-c", "sleep 30; true", "topics-server-rs", `${join(m.releases, m.old)}/`]);
    children.push(live);
    await Bun.sleep(300);
    m.release("prune", "0");
    expect(existsSync(join(m.releases, m.old))).toBe(true);
    expect(existsSync(m.cached(m.old))).toBe(true);
    live.kill("SIGKILL");
    await live.exited;
    m.release("prune", "0");
    expect(existsSync(join(m.releases, m.old))).toBe(false);
    expect(existsSync(m.cached(m.old))).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("the supervisor", () => {
  test("refuses a program of another key and says there is none to start", async () => {
    const m = await machine("server-rs/main.rs");
    put(m.cached(m.old), program("f".repeat(40)), 0o755);
    put(join(m.root, "bin/cargo"), "#!/bin/bash\nexit 1\n", 0o755);
    expect(launch(m)).toContain("no server to start");
    expect(m.ran()).toBe("");
  });

  test("runs the program of the previous release when this one's is not here", async () => {
    const m = await machine("server-rs/main.rs");
    spawnSync("ln", ["-sfn", join(m.releases, m.next), join(m.releases, "current")]);
    spawnSync("ln", ["-sfn", join(m.releases, m.old), join(m.releases, "previous")]);
    expect(launch(m)).toContain("of a previous version");
    expect(m.ran()).toBe(`${m.cached(m.old)} ${realpathSync(join(m.releases, m.old))}/`);
  });
});

describe.skipIf(process.platform === "win32")("the signature macOS knows the program by", () => {
  /** Switches to `next`, whose program CI has, and starts it. */
  const switchAndLaunch = (m: Machine) => {
    m.runs([{ commit: m.next }]);
    expect(m.release("switch", m.next).stdout).toContain(`live ${m.next}`);
    return launch(m);
  };

  test("two versions carry the same identity and run from the same place, signed once each", async () => {
    const m = await machine("native/a.rs");
    const hash = m.app(true);
    // Installed before programs were signed: the next switch to it signs it, no download.
    expect(m.release("switch", m.old).status).toBe(0);
    expect(m.calls()).toBe("");
    launch(m);
    expect(m.ran()).toBe(`${m.fixed} ${join(m.releases, m.old)}/`);
    const before = readFileSync(m.fixed, "utf8");

    switchAndLaunch(m);
    expect(m.ran()).toBe(`${m.fixed} ${join(m.releases, m.next)}/`);
    expect(readFileSync(m.fixed, "utf8")).toBe(readFileSync(m.cached(m.next), "utf8"));
    expect(readFileSync(m.fixed, "utf8")).not.toBe(before);
    launch(m);
    expect(m.signings()).toHaveLength(2);
    for (const line of m.signings()) expect(line).toStartWith(`--force --sign ${hash} --identifier ${SIGNING_IDENTIFIER} `);
  });

  test("the setting wins over the app, and `none` signs nothing", async () => {
    const m = await machine("native/a.rs");
    m.app(true);
    m.env.TOPICS_SERVER_SIGN_IDENTITY = "none";
    switchAndLaunch(m);
    expect(m.signings()).toEqual([]);
    expect(m.ran()).toStartWith(`${m.cached(m.next)} `);
    m.env.TOPICS_SERVER_SIGN_IDENTITY = "Chosen";
    expect(m.release("switch", m.next).status).toBe(0);
    expect(m.signings()).toHaveLength(1);
    expect(m.signings()[0]).toContain("--sign Chosen ");
  });

  for (const [name, prepare] of [
    ["no Topics app", () => {}],
    ["an app signed ad hoc", (m: Machine) => writeFileSync(join(m.root, "Topics.app"), "")],
    ["an app signed by somebody else", (m: Machine) => { m.app(false); }],
    ["a keychain that refuses to sign", (m: Machine) => { m.app(true); writeFileSync(join(m.root, "gh/locked"), ""); }],
  ] as const) {
    test(`${name}: the program stays as CI built it, in the folder of its key`, async () => {
      const m = await machine("native/a.rs");
      prepare(m);
      switchAndLaunch(m);
      expect(readFileSync(m.cached(m.next), "utf8")).toBe(program(m.key(m.next)));
      expect(m.ran()).toStartWith(`${m.cached(m.next)} `);
      expect(existsSync(m.fixed)).toBe(false);
      expect(readdirSync(dirname(m.cached(m.next)))).toEqual(["topics-server-rs"]);
    });
  }

  test("the download is judged before it is signed: one of another key never is", async () => {
    const m = await machine("native/a.rs");
    m.app(true);
    m.runs([{ commit: m.next, programKey: "f".repeat(40) }]);
    expect(m.release("switch", m.next).status).toBe(5);
    expect(m.log()).toContain("built for key ffffffffff");
    expect(m.signings()).toEqual([]);
  });

  test("a file changed in the fixed place is replaced before it runs", async () => {
    const m = await machine("native/a.rs");
    m.app(true);
    switchAndLaunch(m);
    put(m.fixed, program("f".repeat(40)), 0o755);
    launch(m);
    expect(readFileSync(m.fixed, "utf8")).toBe(readFileSync(m.cached(m.next), "utf8"));
  });

  test.skipIf(process.platform !== "darwin")("the real codesign: a system program is not taken for ours", () => {
    expect(hasStableSignature("/usr/bin/true")).toBe(false);
  });
});

test("the jobs a release waits for are the ones the workflow has", () => {
  const workflow = readFileSync(join(SCRIPTS, "../.github/workflows/server-rs.yml"), "utf8");
  const matrix = (key: string) => workflow.match(new RegExp(`^ +${key}: \\[(.+)\\]$`, "m"))![1]!.split(", ");
  const names = [
    ...matrix("os").map((os) => `build (${os})`),
    ...matrix("part").map((part) => `contract (${part})`),
    ...[...workflow.matchAll(/^ {4}name: (build \([^$]+\))$/gm)].map((found) => found[1]!),
  ];
  for (const job of [...Object.values(BUILD_JOBS), ...JOBS_EVERY_SYSTEM_NEEDS]) expect(names).toContain(job);
});
