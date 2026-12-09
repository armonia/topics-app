/**
 * live-checkout-check.sh: the one check every door that starts the production
 * server goes through (hot reload gate, every launch of start-prod.sh).
 * Real git and a real sqlite board in a temp folder.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHECK = join(import.meta.dir, "live-checkout-check.sh");
const START_PROD = readFileSync(join(import.meta.dir, "start-prod.sh"), "utf8");
const base = realpathSync(mkdtempSync(join(tmpdir(), "live-check-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const TASK = "9dfee03d-57db-477b-b384-26d7204ccffc";
let n = 0;

function git(cwd: string, ...args: string[]) {
  return Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null", ...args]);
}

/** A production checkout on main, level with origin/main, with a board that knows TASK. */
function live(): string {
  const dir = join(base, `live-${n++}`);
  mkdirSync(join(dir, "data"), { recursive: true });
  const db = new Database(join(dir, "data", "topics.db"));
  db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT)");
  db.run("INSERT INTO tasks VALUES (?, 'done')", [TASK]);
  db.close();
  writeFileSync(join(dir, ".gitignore"), "data/\n");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", ".gitignore");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(dir, "switch", "-q", "-c", "topics/card");
  git(dir, "commit", "-q", "--allow-empty", "-m", "card work");
  git(dir, "switch", "-q", "main");
  return dir;
}

function check(dir: string, env: Record<string, string> = {}) {
  const home = join(base, `home-${n++}`);
  mkdirSync(home);
  const r = Bun.spawnSync(["bash", CHECK, dir], { env: { ...process.env, HOME: home, TOPICS_PORT: "9", TOPICS_ALARM_BANNER: "0", ...env } });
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

  test("start-prod.sh asks it before every launch of the server, not only the hot reload", () => {
    const loop = START_PROD.indexOf("scripts/live-checkout-check.sh");
    const spawn = START_PROD.indexOf('"$BUN" run "$APP_DIR/server.ts" &');
    expect(loop).toBeGreaterThan(0);
    expect(loop).toBeLessThan(spawn);
  });
});
