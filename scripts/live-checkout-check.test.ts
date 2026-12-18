/**
 * live-checkout-check.sh: the one check every door that starts the production
 * server goes through (hot reload gate, every launch of start-prod.sh).
 * Real git and a real sqlite board in a temp folder.
 *
 * @covers RGATE-14
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../tests/setup/bun-test-preload";

const CHECK = join(import.meta.dir, "live-checkout-check.sh");
const START_PROD = readFileSync(join(import.meta.dir, "start-prod.sh"), "utf8");
const base = realpathSync(mkdtempSync(join(tmpdir(), "live-check-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const TASK = "9dfee03d-57db-477b-b384-26d7204ccffc";
let n = 0;

function git(cwd: string, ...args: string[]) {
  return Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null", ...args], { env: gitEnv({}) });
}

/** A production checkout on main, level with origin/main, with a board that knows TASK. */
function live(): string {
  const dir = join(base, `live-${n++}`);
  mkdirSync(join(dir, "data"), { recursive: true });
  const db = new Database(join(dir, "data", "topics.db"));
  db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, delivery_commit TEXT, updated_at TEXT)");
  db.run("INSERT INTO tasks VALUES (?, 'done', NULL, strftime('%Y-%m-%dT%H:%M:%fZ','now'))", [TASK]);
  db.close();
  writeFileSync(join(dir, ".gitignore"), "data/\n");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "topics.production", "true");
  git(dir, "add", ".gitignore");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(dir, "switch", "-q", "-c", "topics/card");
  git(dir, "commit", "-q", "--allow-empty", "-m", "card work");
  git(dir, "switch", "-q", "main");
  // The card delivered the tip of topics/card: its land merge brings that commit in.
  const db2 = new Database(join(dir, "data", "topics.db"));
  db2.run("UPDATE tasks SET delivery_commit = ? WHERE id = ?", [new TextDecoder().decode(git(dir, "rev-parse", "topics/card").stdout).trim(), TASK]);
  db2.close();
  return dir;
}

function check(dir: string, env: Record<string, string> = {}) {
  const home = join(base, `home-${n++}`);
  mkdirSync(home);
  // An agent started by the production server inherits TOPICS_PRODUCTION_CHECK=1:
  // these tests decide it themselves, case by case.
  const inherited: Record<string, string | undefined> = { ...process.env };
  delete inherited.TOPICS_PRODUCTION_CHECK;
  const r = Bun.spawnSync(["bash", CHECK, dir], { env: { ...inherited, HOME: home, TOPICS_PORT: "9", TOPICS_ALARM_BANNER: "0", ...env } });
  let log = "";
  try { log = readFileSync(join(home, ".topics", "logs", "live-checkout-refused.log"), "utf8"); } catch { /* no alarm */ }
  return { code: r.exitCode, out: r.stdout.toString(), log };
}

describe("live-checkout-check.sh", () => {
  test("a land merge not pushed yet does not hold production back", () => {
    const dir = live();
    git(dir, "merge", "-q", "--no-ff", "-m", `merge task ${TASK}: x`, "topics/card");
    const r = check(dir);
    expect(r.code).toBe(0);
    expect(r.log).toBe("");
  });

  test("a merge that only borrows the land's message (unknown task) is refused", () => {
    const dir = live();
    git(dir, "merge", "-q", "--no-ff", "-m", "merge task 00000000-0000-0000-0000-000000000000: x", "topics/card");
    expect(check(dir).code).toBe(1);
  });

  test("an agent's own merge or commit on main is refused, with the alarm written", () => {
    const dir = live();
    git(dir, "merge", "-q", "--no-ff", "-m", "Merge remote-tracking branch 'origin/main'", "topics/card");
    const r = check(dir);
    expect(r.code).toBe(1);
    expect(r.log).toContain("production refused");
  });

  test("a land left unpushed past the threshold still runs, but raises the alarm", () => {
    const dir = live();
    git(dir, "merge", "-q", "--no-ff", "-m", `merge task ${TASK}: x`, "topics/card");
    const r = check(dir, { LAND_PUSH_GRACE_S: "-1" });
    expect(r.code).toBe(0);
    expect(r.log).toContain("senza essere su origin");
  });

  test("off main, or with staged changes: refused", () => {
    const a = live();
    git(a, "switch", "-q", "topics/card");
    expect(check(a).code).toBe(1);
    const b = live();
    writeFileSync(join(b, "x.ts"), "x");
    git(b, "add", "x.ts");
    expect(check(b).code).toBe(1);
  });

  test("a land merge forged by hand (real card id, someone else's branch) is refused", () => {
    const dir = live();
    // The card delivered a commit on its own branch; the forged merge brings in another one.
    git(dir, "switch", "-q", "-c", "topics/real");
    git(dir, "commit", "-q", "--allow-empty", "-m", "real delivery");
    const delivered = new TextDecoder().decode(git(dir, "rev-parse", "HEAD").stdout).trim();
    git(dir, "switch", "-q", "main");
    const db = new Database(join(dir, "data", "topics.db"));
    db.run("UPDATE tasks SET delivery_commit = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?", [delivered, TASK]);
    db.close();
    git(dir, "merge", "-q", "--no-ff", "-m", `merge task ${TASK}: forged`, "topics/card");
    expect(check(dir).code).toBe(1);
    // The real land of that card passes.
    git(dir, "reset", "-q", "--hard", "origin/main");
    git(dir, "merge", "-q", "--no-ff", "-m", `merge task ${TASK}: real`, "topics/real");
    expect(check(dir).code).toBe(0);
  });

  test("a checkout not marked as production (a dev clone, CI on a detached PR head) is not judged", () => {
    const dir = live();
    git(dir, "config", "--unset", "topics.production");
    git(dir, "switch", "-q", "--detach");
    expect(check(dir).code).toBe(0);
  });

  test("for a production caller a missing marker is never a silent pass: judged, and alarmed", () => {
    const dir = live();
    git(dir, "config", "--unset", "topics.production");
    git(dir, "switch", "-q", "topics/card");
    const off = check(dir, { TOPICS_PRODUCTION_CHECK: "1" });
    expect(off.code).toBe(1);
    const ok = live();
    git(ok, "config", "--unset", "topics.production");
    const r = check(ok, { TOPICS_PRODUCTION_CHECK: "1" });
    expect(r.code).toBe(0);
    expect(r.log).toContain("marcatore topics.production mancante");
  });

  test("start-prod.sh and the watcher are production callers, and start-prod never ignores a failed marker write", () => {
    expect(START_PROD).toContain("export TOPICS_PRODUCTION_CHECK=1");
    expect(START_PROD).toMatch(/! git config topics\.production true/);
    expect(START_PROD).toContain('pwd -P)"');
    const watch = readFileSync(join(import.meta.dir, "server-watch.sh"), "utf8");
    expect(watch).toContain('TOPICS_PRODUCTION_CHECK=1 "$APP_DIR/scripts/server-reload-gate.sh"');
  });

  test("start-prod.sh asks it before every launch of the server, not only the hot reload", () => {
    const loop = START_PROD.indexOf("scripts/live-checkout-check.sh");
    const spawn = START_PROD.indexOf('"$BUN" run "$RUN_DIR/server.ts" &');
    expect(loop).toBeGreaterThan(0);
    expect(spawn).toBeGreaterThan(loop);
  });

  test("a refused checkout never leaves Topics off: the last good SHA runs from a tree of its own", () => {
    const dir = live();
    const home = join(base, `home-${n++}`);
    mkdirSync(join(home, ".topics"), { recursive: true });
    const good = new TextDecoder().decode(git(dir, "rev-parse", "HEAD").stdout).trim();
    writeFileSync(join(home, ".topics", "last-good-sha"), good + "\n");
    git(dir, "switch", "-q", "topics/card");
    const tree = join(base, `fallback-${n++}`);
    const r = Bun.spawnSync(["bash", join(import.meta.dir, "live-checkout-fallback.sh"), dir], { env: gitEnv({ HOME: home, TOPICS_FALLBACK_TREE: tree }) });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString().trim()).toBe(tree);
    expect(new TextDecoder().decode(git(tree, "rev-parse", "HEAD").stdout).trim()).toBe(good);
    // The live state is linked, not copied: same DB folder.
    expect(realpathSync(join(tree, "data"))).toBe(realpathSync(join(dir, "data")));
    // start-prod waits for nothing: no suspended launch loop.
    expect(START_PROD).not.toContain("avvio SOSPESO");
  });

  test("the same alarm repeats at most once an hour, and again after", () => {
    const dir = live();
    git(dir, "switch", "-q", "topics/card");
    const home = join(base, `home-${n++}`);
    mkdirSync(home);
    const run = (extra: Record<string, string> = {}) => Bun.spawnSync(["bash", CHECK, dir], { env: gitEnv({ HOME: home, TOPICS_PORT: "9", TOPICS_ALARM_BANNER: "0", ...extra }) });
    const lines = () => readFileSync(join(home, ".topics", "logs", "live-checkout-refused.log"), "utf8").trim().split("\n").length;
    run(); run();
    expect(lines()).toBe(1);
    run({ ALARM_REPEAT_S: "0" });
    expect(lines()).toBe(2);
  });

  test("in fallback mode the live checkout stays the production root (native guard, isolation, periodic alarm)", () => {
    const dir = live();
    const guard = join(import.meta.dir, "..", "server", "lib", "live-checkout-branch-guard.ts");
    const r = Bun.spawnSync(["bun", "-e", `import { PRODUCTION_CHECKOUT_ROOT } from ${JSON.stringify(guard)}; console.log(PRODUCTION_CHECKOUT_ROOT)`], { env: gitEnv({ TOPICS_LIVE_CHECKOUT: dir }) });
    expect(r.stdout.toString().trim()).toBe(dir);
    // And that root, off main, is refused with the alarm.
    git(dir, "switch", "-q", "topics/card");
    const c = check(dir);
    expect(c.code).toBe(1);
    expect(c.log).toContain("production refused");
  });

  test("the fallback tree moves to a new SHA even when it tracks a path linked in the round before", () => {
    const dir = live();
    const home = join(base, `home-${n++}`);
    mkdirSync(join(home, ".topics"), { recursive: true });
    const tree = join(base, `fallback-${n++}`);
    const fb = () => Bun.spawnSync(["bash", join(import.meta.dir, "live-checkout-fallback.sh"), dir], { env: gitEnv({ HOME: home, TOPICS_FALLBACK_TREE: tree }) });
    const sha = () => new TextDecoder().decode(git(dir, "rev-parse", "HEAD").stdout).trim();
    writeFileSync(join(dir, "extra.txt"), "untracked in round one\n");
    writeFileSync(join(home, ".topics", "last-good-sha"), sha());
    expect(fb().exitCode).toBe(0);
    git(dir, "add", "extra.txt");
    git(dir, "commit", "-q", "-m", "track extra");
    writeFileSync(join(home, ".topics", "last-good-sha"), sha());
    expect(fb().exitCode).toBe(0);
    expect(new TextDecoder().decode(git(tree, "rev-parse", "HEAD").stdout).trim()).toBe(sha());
  });

  test("a passing check records the last good SHA", () => {
    const dir = live();
    const home = join(base, `home-${n++}`);
    mkdirSync(home);
    Bun.spawnSync(["bash", CHECK, dir], { env: gitEnv({ HOME: home, TOPICS_PORT: "9", TOPICS_ALARM_BANNER: "0" }) });
    expect(readFileSync(join(home, ".topics", "last-good-sha"), "utf8").trim()).toBe(new TextDecoder().decode(git(dir, "rev-parse", "HEAD").stdout).trim());
  });
});
