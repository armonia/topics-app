/**
 * The server of the tests is compiled once per tree of Rust: its key moves with everything
 * compiled in, a file read from elsewhere is red, and only main writes the entry.
 *
 * @covers GATE-50
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv } from "../setup/bun-test-preload";

const ROOT = join(import.meta.dir, "..", "..");
const SCRIPT = "scripts/ci-test-server-key.sh";
let repo = "";

function run(...cmd: string[]) {
  const r = Bun.spawnSync(cmd, { cwd: repo, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString() };
}
function put(path: string, text: string) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
  run("git", "add", path);
}
const key = () => run("bash", SCRIPT).out;

beforeAll(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "test-server-key-")));
  run("git", "init", "-q");
  mkdirSync(join(repo, "scripts"));
  copyFileSync(join(ROOT, SCRIPT), join(repo, SCRIPT));
  put("native/server-db/src/lib.rs", "fn a() {}");
  put("runtime/db/migrations/001.sql", "select 1;");
  put("client/src/app.ts", "1");
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe("the key of the compiled test server", () => {
  it.if(Bun.which("rustc") !== null)("moves with a source and with a migration, and stays with the client", () => {
    const first = key();
    expect(first).toMatch(/^test-server-bin-v1-[0-9a-f]{40}$/);
    put("client/src/app.ts", "2");
    expect(key()).toBe(first);
    put("runtime/db/migrations/001.sql", "select 2;");
    const second = key();
    expect(second).not.toBe(first);
    put("native/server-db/src/lib.rs", "fn b() {}");
    expect(key()).not.toBe(second);
  });

  it("with no tree to read there is no key, not one key for every tree", () => {
    const bare = realpathSync(mkdtempSync(join(tmpdir(), "test-server-bare-")));
    mkdirSync(join(bare, "scripts"));
    copyFileSync(join(ROOT, SCRIPT), join(bare, SCRIPT));
    const r = Bun.spawnSync(["/bin/bash", join(bare, SCRIPT)], { cwd: bare, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
    rmSync(bare, { recursive: true, force: true });
    expect([r.exitCode === 0, r.stdout.toString()]).toEqual([false, ""]);
  });

  it("a file compiled in from outside the key is red and named, a crate of the registry is not", () => {
    const listing = join(repo, "server.d");
    const inside = `${repo}/target/server: ${repo}/native/server-db/src/lib.rs ${repo}/native/server-db/../../runtime/db/migrations/001.sql /home/x/.cargo/registry/y.rs`;
    writeFileSync(listing, `${inside}\n`);
    expect(run("bash", SCRIPT, "--check", listing)).toMatchObject({ code: 0, err: "" });
    writeFileSync(listing, `${inside} ${repo}/client/src/app.ts\n`);
    const red = run("bash", SCRIPT, "--check", listing);
    expect(red.code).toBe(1);
    expect(red.err).toContain("client/src/app.ts");
  });
});

describe("whose program is run", () => {
  const FETCH = "scripts/ci-test-server-fetch.sh";
  const KEY = "test-server-bin-v1-x";
  const from = (id: number, branch: string, owner = 1, expired = false) => ({ id, expired, workflow_run: { head_branch: branch, head_repository_id: owner, repository_id: 1 } });
  function fetched(...artifacts: object[]) {
    const bin = join(repo, "bin");
    mkdirSync(bin, { recursive: true });
    copyFileSync(join(ROOT, FETCH), join(repo, FETCH));
    writeFileSync(join(repo, "list.json"), JSON.stringify({ artifacts }));
    // The download names the artifact and brings nothing: here only the choice counts.
    writeFileSync(join(bin, "gh"), `#!/bin/sh\ncase "$2" in *name=${KEY}*) cat list.json ;; *) echo "asked $2" >&2; exit 9 ;; esac\n`, { mode: 0o755 });
    return Bun.spawnSync(["/bin/bash", FETCH, KEY], {
      cwd: repo,
      env: { ...gitEnv(), PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GITHUB_REF_NAME: "mine" },
      stdout: "pipe",
      stderr: "pipe",
    }).stderr.toString();
  }
  it.if(Bun.which("jq") !== null)("one of main or of this branch, never of a fork, of another branch or expired", () => {
    expect(fetched(from(1, "main", 2), from(2, "other"), from(3, "main", 1, true))).toBe("");
    expect(fetched(from(1, "main", 2), from(4, "main"))).toContain("artifacts/4/zip");
    expect(fetched(from(1, "mine", 2), from(5, "mine"))).toContain("artifacts/5/zip");
  });
});

describe("who writes the entry", () => {
  const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
  const uses = (path: string) => [...read(path).matchAll(/uses: \.\/\.github\/actions\/build-test-server\n(?:\s+if: .*\n)?(?:\s+with:\n\s+save: '(\w+)')?/g)].map((m) => m[1]);
  it("main saves, every reader only reads", () => {
    expect(uses(".github/workflows/ci-cache-warm.yml")).toEqual(["true"]);
    for (const reader of ["ci.yml", "visual.yml", "e2e-nightly.yml", "clip-consegna.yml"]) {
      const found = uses(`.github/workflows/${reader}`);
      expect(found.length).toBeGreaterThan(0);
      expect(found.filter(Boolean)).toEqual([]);
    }
  });
  it("the build checks what it read before anybody can keep it", () => {
    const action = read(".github/actions/build-test-server/action.yml");
    expect(action.indexOf("--check server-rs/target")).toBeGreaterThan(action.indexOf("cargo build"));
    expect(action.indexOf("actions/upload-artifact@")).toBeGreaterThan(action.indexOf("--check server-rs/target"));
  });
});
