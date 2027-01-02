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
    expect(action.indexOf("actions/cache/save@")).toBeGreaterThan(action.indexOf("--check server-rs/target"));
  });
});
